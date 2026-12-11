import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WaitlistEntry } from '../../domain/entities/waitlist-entry.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { Profile } from '@contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '@contexts/identity/user-management/domain/entities/provider-profile.entity';
import { UserRole, UserStatus } from '@contexts/identity/domain/value-objects/user-role.vo';
import { VerificationStatus } from '@contexts/identity/user-management/domain/value-objects/user-enums.vo';
import { AuthService } from '@contexts/identity/application/services/auth.service';
import { WaitlistRole } from '../dto/waitlist.dto';
import { WaitlistDatabaseService } from '../../infrastructure/waitlist-database.service';

@Injectable()
export class WaitlistPromotionService {
  private readonly logger = new Logger(WaitlistPromotionService.name);

  constructor(
    private readonly waitlistDatabaseService: WaitlistDatabaseService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Profile)
    private readonly profileRepository: Repository<Profile>,
    @InjectRepository(ProviderProfile)
    private readonly providerProfileRepository: Repository<ProviderProfile>,
    private readonly authService: AuthService,
  ) {}

  async promoteAll(limit = 100): Promise<{ promoted: number; skipped: number; failed: number }> {
    const waitlistRepository = await this.getWaitlistRepository();
    const entries = await waitlistRepository.find({
      where: { isPromoted: false },
      order: { createdAt: 'ASC' },
      take: limit,
    });

    let promoted = 0;
    let skipped = 0;
    let failed = 0;

    for (const entry of entries) {
      try {
        const result = await this.promoteOne(entry.id);
        if (result === 'promoted') {
          promoted += 1;
        } else {
          skipped += 1;
        }
      } catch (error) {
        failed += 1;
        this.logger.error(`Failed to promote waitlist entry ${entry.email}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return { promoted, skipped, failed };
  }

  async promoteOne(entryId: string): Promise<'promoted' | 'skipped'> {
    const waitlistRepository = await this.getWaitlistRepository();
    const entry = await waitlistRepository.findOne({ where: { id: entryId } });
    if (!entry || entry.isPromoted) {
      return 'skipped';
    }

    const existingUser = await this.userRepository.findOne({ where: { email: entry.email } });
    if (existingUser) {
      // Link only: never overwrite an existing account's role, password or
      // verification state when a waitlist entry is converted into it.
      entry.isPromoted = true;
      entry.promotedUserId = existingUser.id;
      entry.promotedAt = new Date();
      await waitlistRepository.save(entry);
      return 'promoted';
    }

    const user = this.userRepository.create({ email: entry.email });

    user.phoneNumber = entry.phoneNumber ?? user.phoneNumber;
    user.passwordHash = entry.passwordHash;
    user.role = entry.role === WaitlistRole.PROVIDER ? UserRole.PROVIDER : UserRole.USER;
    user.status = UserStatus.ACTIVE;
    user.emailVerified = false;
    user.phoneVerified = false;
    user.mustResetPassword = true;

    let savedUser;
    try {
      savedUser = await this.userRepository.save(user);
    } catch (error: any) {
      // Concurrent conversion won the email unique race: link to that account.
      if (error?.code === '23505') {
        const winner = await this.userRepository.findOne({ where: { email: entry.email } });
        if (winner) {
          entry.isPromoted = true;
          entry.promotedUserId = winner.id;
          entry.promotedAt = new Date();
          await waitlistRepository.save(entry);
          return 'promoted';
        }
      }
      throw error;
    }

    const profile =
      (await this.profileRepository.findOne({ where: { userId: savedUser.id } })) ||
      this.profileRepository.create({ userId: savedUser.id });

    profile.fullName = entry.fullName ?? profile.fullName;
    profile.displayName = entry.displayName ?? profile.displayName;
    profile.bio = entry.bio ?? profile.bio;
    profile.avatarUrl = entry.avatarUrl ?? profile.avatarUrl;
    profile.coverImageUrl = entry.coverImageUrl ?? profile.coverImageUrl;
    profile.birthdate = entry.birthdate ?? profile.birthdate;
    profile.gender = entry.gender ?? profile.gender;
    profile.location = entry.location ?? profile.location;
    profile.country = entry.country ?? profile.country;
    profile.city = entry.city ?? profile.city;
    profile.website = entry.website ?? profile.website;
    profile.university = entry.university ?? profile.university;
    profile.socialLinks = entry.socialLinks ?? profile.socialLinks;
    profile.verificationStatus = VerificationStatus.UNVERIFIED;
    profile.verificationDocumentUrl = entry.verificationDocumentUrl ?? profile.verificationDocumentUrl;

    await this.profileRepository.save(profile);

    if (savedUser.role === UserRole.PROVIDER) {
      const providerProfile =
        (await this.providerProfileRepository.findOne({ where: { userId: savedUser.id } })) ||
        this.providerProfileRepository.create({ userId: savedUser.id });

      providerProfile.businessName = entry.businessName ?? providerProfile.businessName;
      providerProfile.description = entry.description ?? providerProfile.description;
      providerProfile.skills = entry.skills ?? providerProfile.skills;
      providerProfile.certifications = entry.certifications ?? providerProfile.certifications;
      providerProfile.yearsOfExperience = entry.yearsOfExperience ?? providerProfile.yearsOfExperience;
      providerProfile.portfolio = entry.portfolio ?? providerProfile.portfolio;
      providerProfile.hourlyRate = entry.hourlyRate ?? providerProfile.hourlyRate;
      providerProfile.currency = entry.currency ?? providerProfile.currency;
      providerProfile.responseTimeHours = entry.responseTimeHours ?? providerProfile.responseTimeHours;
      providerProfile.availabilityHours = entry.availabilityHours ?? providerProfile.availabilityHours;

      await this.providerProfileRepository.save(providerProfile);
    }

    entry.isPromoted = true;
    entry.promotedUserId = savedUser.id;
    entry.promotedAt = new Date();
    await waitlistRepository.save(entry);

    try {
      await this.authService.requestPasswordReset({ email: savedUser.email });
    } catch (error) {
      // The account and linkage are already committed; a mail failure must
      // not retroactively fail the conversion (reset can be re-requested).
      this.logger.warn(
        `Password reset email failed for promoted user ${savedUser.email}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return 'promoted';
  }

  private async getWaitlistRepository(): Promise<Repository<WaitlistEntry>> {
    try {
      return await this.waitlistDatabaseService.getRepository();
    } catch (error) {
      this.logger.warn('Waitlist database is unavailable');
      throw new ServiceUnavailableException('Waitlist database is unavailable');
    }
  }
}

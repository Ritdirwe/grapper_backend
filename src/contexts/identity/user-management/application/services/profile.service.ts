import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { UserStatus } from '@contexts/identity/domain/value-objects/user-role.vo';
import { RefreshToken } from '@contexts/identity/domain/entities/refresh-token.entity';
import { PasswordHasherService } from '@contexts/identity/domain/services/password-hasher.service';
import { Profile } from '../../domain/entities/profile.entity';
import { ProviderProfile } from '../../domain/entities/provider-profile.entity';
import { UpdateProfileDto, ProfileResponseDto } from '../dto/profile.dto';
import { SubmitVerificationDto, VerificationResponseDto } from '../dto/verification.dto';
import { StripeService } from '@contexts/billing/payment/infrastructure/gateways/stripe.service';
import { VerificationRequest } from '../../domain/entities/verification-request.entity';
import { VerificationStatus } from '../../domain/value-objects/user-enums.vo';
import { PublicProfileDto } from '../dto/public-profile.dto';

@Injectable()
export class ProfileService {
  constructor(
    @InjectRepository(Profile)
    private profileRepository: Repository<Profile>,
    @InjectRepository(ProviderProfile)
    private providerRepository: Repository<ProviderProfile>,
    @InjectRepository(VerificationRequest)
    private verificationRepository: Repository<VerificationRequest>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(RefreshToken)
    private refreshTokenRepository: Repository<RefreshToken>,
    private stripeService: StripeService,
    private passwordHasher: PasswordHasherService,
  ) {}

  async getOrCreateProfile(userId: string): Promise<Profile> {
    let profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (!profile) {
      profile = this.profileRepository.create({ userId });
      await this.profileRepository.save(profile);
    }

    return profile;
  }

  async getProfile(userId: string): Promise<ProfileResponseDto> {
    const profile = await this.getOrCreateProfile(userId);
    const latestVerification = await this.getLatestVerification(profile.id);
    return this.mapToResponseDto(profile, latestVerification);
  }

  async deleteOwnAccount(userId: string, password: string): Promise<{ message: string }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isPasswordValid = await this.passwordHasher.verify(user.passwordHash, password);
    if (!isPasswordValid) {
      throw new BadRequestException('Password is incorrect');
    }

    // Revoke every refresh token so all sessions end immediately.
    const tokens = await this.refreshTokenRepository.find({ where: { user: { id: userId } } });
    for (const token of tokens) {
      token.revoke();
    }
    if (tokens.length) {
      await this.refreshTokenRepository.save(tokens);
    }

    // Scrub personal identifiers. Transaction and booking records are retained
    // in anonymized form to meet payment and tax record obligations.
    const profile = await this.profileRepository.findOne({ where: { userId } });
    if (profile) {
      profile.fullName = undefined;
      profile.displayName = 'Deleted user';
      profile.bio = undefined;
      profile.avatarUrl = undefined;
      profile.coverImageUrl = undefined;
      profile.birthdate = undefined;
      profile.gender = undefined;
      profile.location = undefined;
      profile.country = undefined;
      profile.city = undefined;
      profile.website = undefined;
      profile.university = undefined;
      profile.socialLinks = undefined;
      await this.profileRepository.save(profile);
    }

    user.email = `deleted-${user.id}@deleted.invalid`;
    user.phoneNumber = undefined;
    user.passwordHash = await this.passwordHasher.hash(randomUUID());
    user.status = UserStatus.DELETED;
    user.sessionVersion += 1;
    user.lastLoginAt = undefined;
    await this.userRepository.save(user);

    return { message: 'Account deleted' };
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<ProfileResponseDto> {
    const profile = await this.getOrCreateProfile(userId);

    Object.assign(profile, dto);
    await this.profileRepository.save(profile);

    const latestVerification = await this.getLatestVerification(profile.id);
    return this.mapToResponseDto(profile, latestVerification);
  }

  async getPublicProfile(userId: string): Promise<PublicProfileDto> {
    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('Profile not found');
    }

    const provider = await this.providerRepository.findOne({ where: { userId } });
    return {
      id: profile.userId,
      displayName: profile.displayName || profile.fullName || 'User',
      avatarUrl: profile.avatarUrl,
      ...(provider
        ? {
            provider: {
              businessName: provider.businessName,
              rating: Number(provider.averageRating),
              reviewCount: provider.totalReviews,
              skills: provider.skills || [],
            },
          }
        : {}),
    };
  }

  async submitVerification(
    userId: string,
    dto: SubmitVerificationDto,
  ): Promise<VerificationResponseDto> {
    if (!dto.credentialData && (!dto.documentUrls || dto.documentUrls.length === 0)) {
      throw new BadRequestException('Provide credentialData or at least one document URL');
    }

    const profile = await this.getOrCreateProfile(userId);

    const pendingRequest = await this.verificationRepository.findOne({
      where: { userId, status: VerificationStatus.PENDING },
      order: { createdAt: 'DESC' },
    });

    if (pendingRequest) {
      throw new BadRequestException('A verification request is already pending review');
    }

    const verification = this.verificationRepository.create({
      userId,
      profileId: profile.id,
      status: VerificationStatus.PENDING,
      credentialType: dto.credentialType,
      credentialData: dto.credentialData,
      documentUrls: dto.documentUrls,
      submittedAt: new Date(),
    });

    const saved = await this.verificationRepository.save(verification);

    profile.verificationStatus = VerificationStatus.PENDING;
    await this.profileRepository.save(profile);

    return this.mapVerificationToDto(saved);
  }

  async getVerificationHistory(userId: string): Promise<VerificationResponseDto[]> {
    const profile = await this.getOrCreateProfile(userId);
    const verifications = await this.verificationRepository.find({
      where: { profileId: profile.id },
      order: { createdAt: 'DESC' },
      take: 20,
    });

    return verifications.map((verification) => this.mapVerificationToDto(verification));
  }

  async setupStripeConnect(userId: string) {
    let provider = await this.providerRepository.findOne({ where: { userId } });
    if (!provider) {
      throw new NotFoundException('Provider profile not found');
    }

    if (!provider.stripeAccountId) {
      const email = await this.getUserEmail(userId);
      const account = await this.stripeService.createConnectAccount(userId, email);
      provider.stripeAccountId = account.id;
      await this.providerRepository.save(provider);
    }

    return this.getStripeOnboardingLink(userId);
  }

  async getStripeOnboardingLink(userId: string) {
    const provider = await this.providerRepository.findOne({ where: { userId } });
    if (!provider || !provider.stripeAccountId) {
      throw new BadRequestException('Stripe account not initialized');
    }

    const link = await this.stripeService.createAccountLink(
      provider.stripeAccountId,
      'http://localhost:3000/api/profiles/stripe-refresh', // TODO: use config
      'http://localhost:3000/api/profiles/stripe-return',
    );

    return { url: link.url };
  }

  async getVerificationStatus(userId: string) {
    const provider = await this.providerRepository.findOne({ where: { userId } });
    if (!provider || !provider.stripeAccountId) {
      return { status: 'none' };
    }

    const account = await this.stripeService.getAccount(provider.stripeAccountId);
    if (account.details_submitted && !provider.stripeOnboardingComplete) {
      provider.stripeOnboardingComplete = true;
      await this.providerRepository.save(provider);
    }

    return {
      onboardingComplete: provider.stripeOnboardingComplete,
      detailsSubmitted: account.details_submitted,
      payoutsEnabled: account.payouts_enabled,
    };
  }

  private async getUserEmail(userId: string): Promise<string> {
    const profile = await this.profileRepository.findOne({
      where: { userId },
      relations: ['user'],
    });
    return profile?.user?.email || '';
  }

  private mapToResponseDto(
    profile: Profile,
    latestVerification?: VerificationRequest,
    verificationHistory?: VerificationRequest[],
  ): ProfileResponseDto {
    return {
      id: profile.id,
      userId: profile.userId,
      fullName: profile.fullName,
      displayName: profile.displayName,
      bio: profile.bio,
      avatarUrl: profile.avatarUrl,
      coverImageUrl: profile.coverImageUrl,
      birthdate: profile.birthdate,
      gender: profile.gender,
      location: profile.location,
      country: profile.country,
      city: profile.city,
      website: profile.website,
      university: profile.university,
      preferredSavedPaymentMethodId: profile.preferredSavedPaymentMethodId,
      socialLinks: profile.socialLinks,
      verificationStatus: profile.verificationStatus,
      isVerified: profile.isVerified(),
      strikeCount: profile.strikeCount,
      isFeatured: profile.isFeatured,
      followersCount: profile.followersCount,
      followingCount: profile.followingCount,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      latestVerification: latestVerification
        ? this.mapVerificationToDto(latestVerification)
        : undefined,
      verificationHistory: verificationHistory
        ? verificationHistory.map((verification) => this.mapVerificationToDto(verification))
        : undefined,
    };
  }

  private async getLatestVerification(profileId: string): Promise<VerificationRequest | undefined> {
    return this.verificationRepository.findOne({
      where: { profileId },
      order: { createdAt: 'DESC' },
    });
  }

  private mapVerificationToDto(verification: VerificationRequest): VerificationResponseDto {
    return {
      id: verification.id,
      userId: verification.userId,
      profileId: verification.profileId,
      status: verification.status,
      credentialType: verification.credentialType,
      credentialData: verification.credentialData,
      documentUrls: verification.documentUrls,
      submittedAt: verification.submittedAt,
      reviewedAt: verification.reviewedAt,
      reviewedBy: verification.reviewedBy,
      reviewNote: verification.reviewNote,
      createdAt: verification.createdAt,
      updatedAt: verification.updatedAt,
    };
  }
}

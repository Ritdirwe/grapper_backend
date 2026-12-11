import {
  Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { WaitlistEntry } from '../../domain/entities/waitlist-entry.entity';
import { WaitlistDatabaseService } from '../../infrastructure/waitlist-database.service';
import { WaitlistPromotionService } from './waitlist-promotion.service';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { AdminCreateWaitlistEntryDto, AdminWaitlistQueryDto } from '../dto/admin-waitlist.dto';
import { WaitlistService } from './waitlist.service';
import { WaitlistRole } from '../dto/waitlist.dto';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Administrative waitlist management (staff boundary enforced by the
 * controller decorators). Password hashes are never projected. Conversion
 * delegates to WaitlistPromotionService (idempotent, link-only for
 * existing accounts) and is audited after the cross-database writes
 * commit; the entry, not the audit, is the conversion record of truth.
 */
@Injectable()
export class AdminWaitlistService {
  private readonly logger = new Logger(AdminWaitlistService.name);

  constructor(
    private readonly waitlistDatabaseService: WaitlistDatabaseService,
    private readonly promotionService: WaitlistPromotionService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional()
    private readonly waitlistService?: WaitlistService,
  ) {}

  private async repository(): Promise<Repository<WaitlistEntry>> {
    try {
      return await this.waitlistDatabaseService.getRepository();
    } catch {
      throw new ServiceUnavailableException('Waitlist service is temporarily unavailable');
    }
  }

  private mapEntry(entry: WaitlistEntry) {
    return {
      id: entry.id,
      email: entry.email,
      phoneNumber: entry.phoneNumber ?? undefined,
      role: entry.role,
      fullName: entry.fullName ?? undefined,
      displayName: entry.displayName ?? undefined,
      bio: entry.bio ?? undefined,
      avatarUrl: entry.avatarUrl ?? undefined,
      location: entry.location ?? undefined,
      country: entry.country ?? undefined,
      city: entry.city ?? undefined,
      website: entry.website ?? undefined,
      university: entry.university ?? undefined,
      businessName: entry.businessName ?? undefined,
      description: entry.description ?? undefined,
      skills: entry.skills ?? undefined,
      yearsOfExperience: entry.yearsOfExperience ?? undefined,
      hourlyRate: entry.hourlyRate !== undefined && entry.hourlyRate !== null ? Number(entry.hourlyRate) : undefined,
      currency: entry.currency ?? undefined,
      verificationStatus: entry.verificationStatus,
      hasVerificationDocument: Boolean(entry.verificationDocumentUrl),
      isPromoted: entry.isPromoted,
      promotedUserId: entry.promotedUserId ?? undefined,
      promotedAt: entry.promotedAt ?? undefined,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  async listEntries(query: AdminWaitlistQueryDto) {
    const repository = await this.repository();
    const page = Math.max(1, Math.trunc(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit) || 20)));
    const qb = repository.createQueryBuilder('entry');

    if (query.role) qb.andWhere('entry.role = :role', { role: query.role });
    if (query.status === 'pending') qb.andWhere('entry.isPromoted = false');
    if (query.status === 'promoted') qb.andWhere('entry.isPromoted = true');
    if (query.search?.trim()) {
      const term = `%${escapeLike(query.search.trim())}%`;
      qb.andWhere(
        "(entry.email ILIKE :term ESCAPE '\\' OR entry.fullName ILIKE :term ESCAPE '\\' OR entry.displayName ILIKE :term ESCAPE '\\')",
        { term },
      );
    }

    qb.orderBy('entry.createdAt', 'DESC').addOrderBy('entry.id', 'DESC')
      .skip((page - 1) * limit).take(limit);
    const [rows, total] = await qb.getManyAndCount();
    return {
      data: rows.map((row) => this.mapEntry(row)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getEntryDetail(id: string) {
    const repository = await this.repository();
    const entry = await repository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Waitlist entry not found');
    return this.mapEntry(entry);
  }

  /**
   * Admin-created waitlist entry. Registration uniqueness (live users and
   * existing waitlist emails/phones) and the random temporary credential
   * handling are shared with the public flow via WaitlistService.register;
   * the admin reason is audited on the main database after creation.
   */
  async createEntry(
    dto: AdminCreateWaitlistEntryDto,
    actor: { userId: string; requestId?: string },
  ) {
    if (!this.waitlistService) {
      throw new ServiceUnavailableException('Waitlist registration is unavailable');
    }
    const registered = await this.waitlistService.register({
      email: dto.email,
      phoneNumber: dto.phoneNumber,
      role: dto.role as WaitlistRole,
      fullName: dto.fullName,
      businessName: dto.role === 'provider' ? dto.businessName : undefined,
      skills: dto.role === 'provider' ? dto.skills : undefined,
    } as any);

    if (this.audit) {
      try {
        await this.source.transaction(async (manager) => {
          await this.audit!.write(manager, {
            eventKey: `waitlist-create:${randomUUID()}`,
            actorId: actor.userId,
            action: AuditAction.SYSTEM_ACTION,
            targetType: 'waitlist_entry',
            targetId: registered.id,
            requestId: actor.requestId,
            metadata: {
              outcome: 'entry_created',
              email: dto.email,
              role: dto.role,
              reason: dto.reason,
            },
          });
        });
      } catch (error) {
        this.logger.error(
          `Waitlist creation audit failed for entry ${registered.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return this.getEntryDetail(registered.id);
  }

  async convertEntry(
    id: string,
    actor: { userId: string; requestId?: string },
  ) {
    const repository = await this.repository();
    const entry = await repository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Waitlist entry not found');

    if (entry.isPromoted && entry.promotedUserId) {
      return {
        entryId: entry.id,
        userId: entry.promotedUserId,
        email: entry.email,
        role: entry.role,
        outcome: 'already_promoted' as const,
      };
    }

    const existingUser = await this.userRepository.findOne({ where: { email: entry.email } });
    const outcome = await this.promotionService.promoteOne(entry.id);
    if (outcome !== 'promoted') {
      // Lost a concurrent conversion race; re-read the linked result.
      const raced = await repository.findOne({ where: { id } });
      if (raced?.isPromoted && raced.promotedUserId) {
        return {
          entryId: raced.id,
          userId: raced.promotedUserId,
          email: raced.email,
          role: raced.role,
          outcome: 'already_promoted' as const,
        };
      }
      throw new NotFoundException('Waitlist entry not found');
    }

    const converted = await repository.findOne({ where: { id } });
    const userId = converted?.promotedUserId ?? existingUser?.id;
    const result = {
      entryId: entry.id,
      userId: userId ?? '',
      email: entry.email,
      role: entry.role,
      outcome: existingUser ? ('linked' as const) : ('created' as const),
    };

    if (this.audit) {
      try {
        await this.source.transaction(async (manager) => {
          await this.audit!.write(manager, {
            eventKey: `waitlist-convert:${randomUUID()}`,
            actorId: actor.userId,
            action: AuditAction.SYSTEM_ACTION,
            targetType: 'waitlist_entry',
            targetId: entry.id,
            requestId: actor.requestId,
            metadata: {
              outcome: result.outcome,
              userId: result.userId,
              email: entry.email,
              role: entry.role,
            },
          });
        });
      } catch (error) {
        this.logger.error(
          `Waitlist conversion audit failed for entry ${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return result;
  }
}

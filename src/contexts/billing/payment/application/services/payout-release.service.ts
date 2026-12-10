import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';
import { NotificationType } from '@contexts/community/notification/domain/value-objects/notification-type.vo';
import {
  PayoutRelease,
  PayoutReleaseMode,
  PayoutReleaseSourceType,
} from '../../domain/entities/payout-release.entity';
import {
  CreatePayoutReleaseDto,
  PayoutReleaseResponseDto,
} from '../dto/payout.dto';
import { PayoutEligibilityService } from './payout-eligibility.service';
import { fromMinorUnits, toMinorUnits } from '../../domain/services/money.service';

@Injectable()
export class PayoutReleaseService {
  constructor(
    @InjectRepository(PayoutRelease)
    private readonly payoutReleaseRepository: Repository<PayoutRelease>,
    private readonly dataSource: DataSource,
    private readonly notificationOrchestratorService: NotificationOrchestratorService,
    private readonly eligibility: PayoutEligibilityService,
  ) {}

  /**
   * Legacy direct creation (milestone auto-release and gated admin route).
   * Creation is transactional with the source row locked; notification is
   * best-effort AFTER commit so a notification failure can never trick a
   * caller into retrying and double-releasing.
   */
  async createRelease(
    dto: CreatePayoutReleaseDto,
    releasedBy: string,
  ): Promise<PayoutReleaseResponseDto> {
    const release = await this.dataSource.transaction(async (manager) =>
      this.createReleaseInTransaction(dto, releasedBy, manager),
    );
    await this.notifyRelease(release).catch(() => undefined);
    return this.mapToResponse(release);
  }

  /**
   * Transactional creation used by the operation executor. The caller must
   * already hold the source lock ordering (source row locked in this tx);
   * the source is (re)locked here FOR UPDATE regardless.
   */
  async createReleaseInTransaction(
    dto: CreatePayoutReleaseDto,
    releasedBy: string,
    manager: EntityManager,
  ): Promise<PayoutRelease> {
    const sourceContext = await this.eligibility.getSourceContext(
      dto.sourceType, dto.sourceId, manager, true,
    );
    if (!sourceContext) {
      throw new NotFoundException('Release source not found');
    }
    if (sourceContext.providerId !== dto.providerId) {
      throw new BadRequestException('Provider does not match source owner');
    }

    const currency = sourceContext.currency;
    const grossMinor = BigInt(toMinorUnits(
      String(dto.grossAmount != null ? dto.grossAmount : dto.amount), currency,
    ));
    const penaltyMinor = BigInt(toMinorUnits(String(Math.max(Number(dto.penaltyAmount || 0), 0)), currency));
    if (penaltyMinor > grossMinor) {
      throw new BadRequestException('Penalty amount exceeds gross release amount');
    }
    const netMinor = grossMinor - penaltyMinor;

    const alreadyReleasedGross = await this.eligibility.getReleasedGrossMinor(
      dto.sourceType, dto.sourceId, currency, manager,
    );
    const remainingMinor = sourceContext.maxReleasableMinor - alreadyReleasedGross;
    if (grossMinor > remainingMinor) {
      throw new BadRequestException(
        `Release amount exceeds remaining releasable amount (${fromMinorUnits(remainingMinor > 0n ? remainingMinor : 0n, currency)})`,
      );
    }
    if (netMinor <= 0n) {
      throw new BadRequestException('Release amount must be greater than zero');
    }

    if (sourceContext.milestones.length > 0) {
      if (dto.releaseMode !== PayoutReleaseMode.MILESTONE) {
        throw new BadRequestException('Sources with milestones only allow milestone-based release');
      }
      if (!dto.milestoneId) {
        throw new BadRequestException('milestoneId is required for milestone releases');
      }
      const milestone = sourceContext.milestones.find((m) => m.id === dto.milestoneId);
      if (!milestone) {
        throw new BadRequestException('Milestone does not belong to source');
      }
      if (milestone.status !== 'approved') {
        throw new BadRequestException('Only approved milestones can be released');
      }
      const expectedMinor = milestone.percent != null
        ? (sourceContext.maxReleasableMinor * BigInt(Math.round(milestone.percent * 10000))) / 1000000n
        : (milestone.amountMinor ?? 0n);
      if (grossMinor !== expectedMinor) {
        throw new BadRequestException('Milestone release amount must match milestone allocation');
      }
      const existing = await manager.getRepository(PayoutRelease).findOne({
        where: { sourceType: dto.sourceType, sourceId: dto.sourceId, milestoneId: dto.milestoneId },
      });
      if (existing) {
        throw new BadRequestException('This milestone has already been released');
      }
    } else {
      if (dto.releaseMode !== PayoutReleaseMode.MANUAL) {
        throw new BadRequestException('Sources without milestones only allow manual release');
      }
      if (!dto.reason || dto.reason.trim().length === 0) {
        throw new BadRequestException('Manual release requires a reason');
      }
    }

    const release = manager.getRepository(PayoutRelease).create({
      providerId: dto.providerId,
      sourceType: dto.sourceType,
      sourceId: dto.sourceId,
      releaseMode: dto.releaseMode,
      milestoneId: dto.milestoneId,
      amount: Number(fromMinorUnits(netMinor, currency)),
      grossAmount: Number(fromMinorUnits(grossMinor, currency)),
      penaltyAmount: Number(fromMinorUnits(penaltyMinor, currency)),
      penaltyReason: dto.penaltyReason,
      currency,
      progressPercent: dto.progressPercent,
      reason: dto.reason,
      releasedBy,
      metadata: { sourceStatus: sourceContext.status },
    });

    try {
      return await manager.getRepository(PayoutRelease).save(release);
    } catch (error: any) {
      // DB partial-unique index backstop for milestone double-release races.
      if (error?.code === '23505' && dto.milestoneId) {
        throw new BadRequestException('This milestone has already been released');
      }
      throw error;
    }
  }

  async notifyRelease(release: PayoutRelease): Promise<void> {
    await this.notificationOrchestratorService.notifyUser(release.providerId, {
      category: NotificationCategory.PAYMENT,
      type: NotificationType.PAYOUT_RELEASE_CREATED,
      title: 'Payout release created',
      body: `A payout release of ${release.currency} ${Number(release.amount).toFixed(2)} has been created.`,
      data: {
        entityType: 'payout_release',
        entityId: release.id,
        actionUrl: `/payouts/releases/${release.id}`,
      },
      deepLink: `/payouts/releases/${release.id}`,
    });
  }

  async listReleasesForProvider(providerId: string): Promise<PayoutReleaseResponseDto[]> {
    const releases = await this.payoutReleaseRepository.find({
      where: { providerId },
      order: { createdAt: 'DESC' },
    });
    return releases.map((release) => this.mapToResponse(release));
  }

  async listReleasesAdmin(filters?: {
    providerId?: string;
    sourceType?: PayoutReleaseSourceType;
    sourceId?: string;
  }): Promise<PayoutReleaseResponseDto[]> {
    const query = this.payoutReleaseRepository.createQueryBuilder('release');

    if (filters?.providerId) {
      query.andWhere('release.provider_id = :providerId', {
        providerId: filters.providerId,
      });
    }

    if (filters?.sourceType) {
      query.andWhere('release.source_type = :sourceType', {
        sourceType: filters.sourceType,
      });
    }

    if (filters?.sourceId) {
      query.andWhere('release.source_id = :sourceId', {
        sourceId: filters.sourceId,
      });
    }

    const releases = await query.orderBy('release.created_at', 'DESC').getMany();
    return releases.map((release) => this.mapToResponse(release));
  }

  /** Legacy mixed-currency total kept for existing consumers; prefer currency-scoped eligibility reads. */
  async getReleasedTotalForProvider(providerId: string): Promise<number> {
    const result = await this.payoutReleaseRepository
      .createQueryBuilder('release')
      .where('release.provider_id = :providerId', { providerId })
      .select('COALESCE(SUM(release.amount), 0)', 'total')
      .getRawOne<{ total: string }>();

    return Number(result?.total || 0);
  }

  private mapToResponse(release: PayoutRelease): PayoutReleaseResponseDto {
    return {
      id: release.id,
      providerId: release.providerId,
      sourceType: release.sourceType,
      sourceId: release.sourceId,
      releaseMode: release.releaseMode,
      milestoneId: release.milestoneId,
      amount: Number(release.amount),
      grossAmount: release.grossAmount != null ? Number(release.grossAmount) : undefined,
      penaltyAmount: release.penaltyAmount != null ? Number(release.penaltyAmount) : undefined,
      penaltyReason: release.penaltyReason,
      currency: release.currency,
      progressPercent: release.progressPercent ? Number(release.progressPercent) : undefined,
      reason: release.reason,
      releasedBy: release.releasedBy,
      createdAt: release.createdAt,
    };
  }
}

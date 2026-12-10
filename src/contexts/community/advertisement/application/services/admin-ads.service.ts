import {
  ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
  Optional, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Advertisement } from '../../domain/entities/advertisement.entity';
import { AdStatus } from '../../domain/value-objects/ad-enums.vo';
import { AdminAdsQueryDto, ReviewAdDto, SetAdStatusDto } from '../dto/admin-ads.dto';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

export interface AdminAdActor {
  userId: string;
  requestId?: string;
  permissions?: string[];
}

/**
 * Global advertising administration (Task 23): explicit reads of every
 * advertiser's ads, maker-reviewed approve/reject, and pause/resume/end.
 * Counters and spend come from the actual impression/click records and
 * budget columns — never from client- or sample-supplied figures.
 */
@Injectable()
export class AdminAdsService {
  constructor(
    private readonly source: DataSource,
    @InjectRepository(Advertisement)
    private readonly ads: Repository<Advertisement>,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional()
    private readonly notifier?: NotificationOrchestratorService,
  ) {}

  private async notifyAdvertiser(
    advertiserId: string,
    adId: string,
    title: string,
    body: string,
  ): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier.notifyUser(advertiserId, {
        category: NotificationCategory.SYSTEM,
        title,
        body,
        data: { entityType: 'advertisement', entityId: adId },
      } as any);
    } catch {
      // Notification failures never break the moderation decision.
    }
  }

  private requireAudit(): AuditWriteContract {
    if (!this.audit) throw new Error('Audit writer is not configured for ad administration');
    return this.audit;
  }

  private async countsFor(adIds: string[]) {
    if (!adIds.length) return new Map<string, { impressions: number; clicks: number }>();
    const [impressions, clicks] = await Promise.all([
      this.source.query(
        'SELECT ad_id, COUNT(*)::int AS c FROM ad_impressions WHERE ad_id = ANY($1::uuid[]) GROUP BY ad_id',
        [adIds],
      ),
      this.source.query(
        'SELECT ad_id, COUNT(*)::int AS c FROM ad_clicks WHERE ad_id = ANY($1::uuid[]) GROUP BY ad_id',
        [adIds],
      ),
    ]);
    const map = new Map<string, { impressions: number; clicks: number }>();
    for (const row of impressions) map.set(row.ad_id, { impressions: row.c, clicks: 0 });
    for (const row of clicks) {
      const entry = map.get(row.ad_id) ?? { impressions: 0, clicks: 0 };
      entry.clicks = row.c;
      map.set(row.ad_id, entry);
    }
    return map;
  }

  private mapAdminAd(
    ad: Advertisement,
    counts: { impressions: number; clicks: number } | undefined,
    viewerPermissions: string[],
  ) {
    const budget = Number(ad.budget);
    const remaining = Number(ad.remainingBudget);
    return {
      id: ad.id,
      advertiserId: ad.userId,
      advertiserEmail: viewerPermissions.includes('ops.user-management.read') ? (ad as any).advertiserEmail ?? null : null,
      title: ad.title,
      content: ad.content,
      mediaUrls: ad.mediaUrls ?? [],
      ctaUrl: ad.ctaUrl,
      adType: ad.adType,
      status: ad.status,
      currency: ad.currency || 'NGN',
      budget: budget.toFixed(2),
      remainingBudget: remaining.toFixed(2),
      spend: (budget - remaining).toFixed(2),
      costPerClick: ad.costPerClick !== undefined ? Number(ad.costPerClick).toFixed(2) : undefined,
      costPerImpression: ad.costPerImpression !== undefined ? Number(ad.costPerImpression).toFixed(2) : undefined,
      targetingRules: ad.targetingRules ?? undefined,
      startDate: ad.startDate,
      endDate: ad.endDate ?? undefined,
      reviewReason: ad.reviewReason ?? undefined,
      reviewedBy: ad.reviewedBy ?? undefined,
      reviewedAt: ad.reviewedAt ?? undefined,
      submittedAt: ad.submittedAt ?? undefined,
      version: ad.version ?? 1,
      actualImpressions: counts?.impressions ?? 0,
      actualClicks: counts?.clicks ?? 0,
      createdAt: ad.createdAt,
      updatedAt: ad.updatedAt,
    };
  }

  async listAds(query: AdminAdsQueryDto, viewerPermissions: string[] = []) {
    const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 20) || 20));
    const qb = this.ads.createQueryBuilder('ad');

    if (query.status) qb.andWhere('ad.status = :status', { status: query.status });
    if (query.advertiserId) qb.andWhere('ad.userId = :advertiserId', { advertiserId: query.advertiserId });
    if (query.search?.trim()) {
      qb.andWhere("ad.title ILIKE :search ESCAPE '\\'", { search: `%${escapeLike(query.search.trim())}%` });
    }

    qb.orderBy('ad.createdAt', 'DESC').addOrderBy('ad.id', 'DESC').skip((page - 1) * limit).take(limit);
    const [rows, total] = await qb.getManyAndCount();
    const counts = await this.countsFor(rows.map((r) => r.id));
    const emails = await this.emailsFor(rows.map((r) => r.userId));
    return {
      data: rows.map((row) => this.mapAdminAd(
        { ...row, advertiserEmail: emails.get(row.userId) } as Advertisement & { advertiserEmail?: string },
        counts.get(row.id),
        viewerPermissions,
      )),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  private async emailsFor(userIds: string[]) {
    const unique = [...new Set(userIds.filter(Boolean))];
    if (!unique.length) return new Map<string, string>();
    const rows = await this.source.query(
      'SELECT id::text AS id, email FROM users WHERE id::text = ANY($1::text[])',
      [unique],
    );
    return new Map<string, string>(rows.map((r: any) => [r.id, r.email]));
  }

  async getAdDetail(id: string, viewerPermissions: string[] = []) {
    const ad = await this.ads.findOne({ where: { id } });
    if (!ad) throw new NotFoundException('Advertisement not found');
    const counts = await this.countsFor([id]);
    const emails = await this.emailsFor([ad.userId]);
    return this.mapAdminAd(
      { ...ad, advertiserEmail: emails.get(ad.userId) } as Advertisement & { advertiserEmail?: string },
      counts.get(id),
      viewerPermissions,
    );
  }

  private async transition(
    id: string,
    expectedVersion: number,
    actor: AdminAdActor,
    apply: (ad: Advertisement) => { action: AuditAction; eventKeyPrefix: string; metadata: Record<string, unknown> },
    after: (ad: Advertisement) => Promise<unknown>,
  ) {
    const audit = this.requireAudit();
    await this.source.transaction(async (manager) => {
      const repository = manager.getRepository(Advertisement);
      const ad = await repository.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!ad) throw new NotFoundException('Advertisement not found');
      if ((ad.version ?? 1) !== expectedVersion) {
        throw new ConflictException('Advertisement changed since it was loaded; reload before retrying');
      }
      const before = { status: ad.status, version: ad.version ?? 1 };
      const { action, eventKeyPrefix, metadata } = apply(ad);
      ad.version = (ad.version ?? 1) + 1;
      await repository.save(ad);
      await audit.write(manager, {
        eventKey: `${eventKeyPrefix}:${randomUUID()}`,
        actorId: actor.userId,
        action,
        targetType: 'advertisement',
        targetId: id,
        requestId: actor.requestId,
        metadata: { ...metadata, before, after: { status: ad.status, version: ad.version } },
      });
      await after(ad);
    });
    return this.getAdDetail(id, actor.permissions ?? []);
  }

  async reviewAd(id: string, dto: ReviewAdDto, actor: AdminAdActor) {
    if (dto.decision === 'reject' && (!dto.reason || dto.reason.trim().length < 3)) {
      throw new UnprocessableEntityException('A reason of at least 3 characters is required to reject an advertisement');
    }
    const reviewed = await this.transition(
      id,
      dto.expectedVersion,
      actor,
      (ad) => {
        if (ad.userId === actor.userId) {
          throw new ForbiddenException('Advertisers cannot approve their own advertisements');
        }
        if (ad.status !== AdStatus.PENDING_REVIEW) {
          throw new ConflictException(`Cannot review an advertisement in status ${ad.status}`);
        }
        ad.status = dto.decision === 'approve' ? AdStatus.ACTIVE : AdStatus.REJECTED;
        ad.reviewedBy = actor.userId;
        ad.reviewedAt = new Date();
        ad.reviewReason = dto.reason?.trim() || null;
        return {
          action: AuditAction.AD_REVIEWED,
          eventKeyPrefix: 'ad-review',
          metadata: { decision: dto.decision, reason: dto.reason ?? null, advertiserId: ad.userId },
        };
      },
      async () => undefined,
    );
    const detail: any = reviewed;
    await this.notifyAdvertiser(
      detail.advertiserId,
      id,
      dto.decision === 'approve' ? 'Advertisement approved' : 'Advertisement rejected',
      dto.decision === 'approve'
        ? 'Your advertisement was approved and can now deliver within its schedule and remaining budget.'
        : `Your advertisement was rejected.${dto.reason ? ` Reason: ${dto.reason.trim()}` : ''} Revise the creative and resubmit it for review.`,
    );
    return reviewed;
  }

  async setStatus(id: string, dto: SetAdStatusDto, actor: AdminAdActor) {
    if (dto.action !== 'resume' && (!dto.reason || dto.reason.trim().length < 3)) {
      throw new UnprocessableEntityException(
        `A reason of at least 3 characters is required to ${dto.action} an advertisement`,
      );
    }
    const transitioned = await this.transition(
      id,
      dto.expectedVersion,
      actor,
      (ad) => {
        if (dto.action === 'pause') {
          if (ad.status !== AdStatus.ACTIVE) {
            throw new ConflictException(`Cannot pause an advertisement in status ${ad.status}`);
          }
          ad.status = AdStatus.PAUSED;
        } else if (dto.action === 'resume') {
          if (ad.status !== AdStatus.PAUSED) {
            throw new ConflictException(`Cannot resume an advertisement in status ${ad.status}`);
          }
          ad.status = AdStatus.ACTIVE;
        } else {
          if (ad.status !== AdStatus.ACTIVE && ad.status !== AdStatus.PAUSED) {
            throw new ConflictException(`Cannot end an advertisement in status ${ad.status}`);
          }
          ad.status = AdStatus.COMPLETED;
        }
        if (dto.reason) ad.reviewReason = dto.reason.trim();
        return {
          action: AuditAction.AD_STATUS_CHANGED,
          eventKeyPrefix: 'ad-status',
          metadata: { action: dto.action, reason: dto.reason ?? null, advertiserId: ad.userId },
        };
      },
      async () => undefined,
    );
    const detail: any = transitioned;
    const titles: Record<string, string> = {
      pause: 'Advertisement paused',
      resume: 'Advertisement resumed',
      end: 'Advertisement ended',
    };
    const bodies: Record<string, string> = {
      pause: `Your advertisement was paused by moderation.${dto.reason ? ` Reason: ${dto.reason.trim()}` : ''} It will not deliver or spend while paused.`,
      resume: 'Your advertisement was resumed and can deliver within its schedule and remaining budget.',
      end: `Your advertisement was ended.${dto.reason ? ` Reason: ${dto.reason.trim()}` : ''}`,
    };
    await this.notifyAdvertiser(detail.advertiserId, id, titles[dto.action], bodies[dto.action]);
    return transitioned;
  }
}

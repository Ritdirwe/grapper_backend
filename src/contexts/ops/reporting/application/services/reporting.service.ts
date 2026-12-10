import {
  Inject,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditLog } from '../../domain/entities/audit-log.entity';
import { AuditAction, AnalyticsPeriod } from '../../domain/value-objects/reporting-enums.vo';
import { BookingStatus } from '@contexts/marketplace/booking/domain/value-objects/booking-enums.vo';
import { redactAuditValue } from '@shared/utils/audit-redaction';
import { AuditLogReadDto } from '../dto/audit-log-read.dto';
import { toCsv } from '@common/serialization/csv';
import {
  PLATFORM_READ_CONTRACT,
  PlatformReadContract,
  MobileDashboardResult,
  MobileDashboardRole,
} from '@shared/contracts/platform-read.contract';

@Injectable()
export class ReportingService {
  constructor(
    @InjectRepository(AuditLog)
    private auditLogRepository: Repository<AuditLog>,
    @Inject(PLATFORM_READ_CONTRACT)
    private platformReadService: PlatformReadContract,
  ) {}

  /** @deprecated Legacy non-atomic logger. New mutations must use AuditWriteContract inside their transaction. */
  async log(
    actorId: string,
    action: AuditAction,
    targetType?: string,
    targetId?: string,
    metadata?: Record<string, any>,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<AuditLog> {
    const log = this.auditLogRepository.create({
      actorId,
      action,
      targetType,
      targetId,
      metadata: metadata ? redactAuditValue(metadata) : undefined,
      ipAddress,
      userAgent,
    });
    return this.auditLogRepository.save(log);
  }

  async getAuditLogs(
    page = 1,
    limit = 20,
    filters: {
      actorId?: string; action?: string; targetType?: string; targetId?: string;
      requestId?: string; from?: string; to?: string;
    } = {},
  ): Promise<{ logs: AuditLogReadDto[]; total: number }> {
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
    const where: Record<string, unknown> = {};
    if (filters.actorId) where.actorId = filters.actorId;
    if (filters.action && (Object.values(AuditAction) as string[]).includes(filters.action)) {
      where.action = filters.action;
    }
    if (filters.targetType) where.targetType = filters.targetType;
    if (filters.targetId) where.targetId = filters.targetId;
    if (filters.requestId) where.requestId = filters.requestId;
    const range: Record<string, unknown> = {};
    if (filters.from && !Number.isNaN(Date.parse(filters.from))) range.from = new Date(filters.from);
    if (filters.to && !Number.isNaN(Date.parse(filters.to))) range.to = new Date(filters.to);
    const hasFilters = Object.keys(where).length > 0 || range.from || range.to;
    if (!hasFilters) {
      // Legacy unfiltered contract preserved exactly (logs/total, nullable actors).
      const [logs, total] = await this.auditLogRepository.findAndCount({
        relations: ['actor'],
        select: {
          id: true, createdAt: true, updatedAt: true, actorId: true, action: true,
          targetType: true, targetId: true, metadata: true, ipAddress: true,
          userAgent: true, eventKey: true, requestId: true,
          actor: { id: true, email: true, role: true },
        },
        order: { createdAt: 'DESC' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      });
      return {
        logs: logs.map(log => ({
          ...log,
          actor: log.actor ? { id: log.actor.id, email: log.actor.email, role: log.actor.role } : null,
          targetType: log.targetType ? redactAuditValue(log.targetType) : log.targetType,
          targetId: log.targetId ? redactAuditValue(log.targetId) : log.targetId,
          metadata: log.metadata ? redactAuditValue(log.metadata) : log.metadata,
          userAgent: log.userAgent ? redactAuditValue(log.userAgent) : log.userAgent,
        })),
        total,
      };
    }
    const qb = this.auditLogRepository.createQueryBuilder('log')
      .leftJoinAndSelect('log.actor', 'actor')
      .select([
        'log.id', 'log.createdAt', 'log.updatedAt', 'log.actorId', 'log.action',
        'log.targetType', 'log.targetId', 'log.metadata', 'log.ipAddress',
        'log.userAgent', 'log.eventKey', 'log.requestId',
        'actor.id', 'actor.email', 'actor.role',
      ])
      .orderBy('log.createdAt', 'DESC')
      .addOrderBy('log.id', 'DESC')
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit);

    if (where.actorId) qb.andWhere('log.actorId = :actorId', { actorId: where.actorId });
    if (where.action) qb.andWhere('log.action = :action', { action: where.action });
    if (where.targetType) qb.andWhere('log.targetType = :targetType', { targetType: where.targetType });
    if (where.targetId) qb.andWhere('log.targetId = :targetId', { targetId: where.targetId });
    if (where.requestId) qb.andWhere('log.requestId = :requestId', { requestId: where.requestId });
    if (range.from) qb.andWhere('log.createdAt >= :from', { from: range.from });
    if (range.to) qb.andWhere('log.createdAt < :to', { to: range.to });

    const [logs, total] = await qb.getManyAndCount();
    return {
      logs: logs.map(log => ({
        ...log,
        actor: log.actor ? { id: log.actor.id, email: log.actor.email, role: log.actor.role } : null,
        targetType: log.targetType ? redactAuditValue(log.targetType) : log.targetType,
        targetId: log.targetId ? redactAuditValue(log.targetId) : log.targetId,
        metadata: log.metadata ? redactAuditValue(log.metadata) : log.metadata,
        userAgent: log.userAgent ? redactAuditValue(log.userAgent) : log.userAgent,
      })),
      total,
    };
  }

  async getUserGrowth(period: AnalyticsPeriod): Promise<any> {
    return this.platformReadService.getUserGrowth(this.mapPeriod(period));
  }

  async getRevenueAnalytics(period: AnalyticsPeriod): Promise<any> {
    return this.platformReadService.getRevenueAnalytics(this.mapPeriod(period));
  }

  async getServicePerformance(): Promise<any> {
    return this.platformReadService.getServicePerformance(10);
  }

  async exportData(entity: 'users' | 'bookings' | 'services'): Promise<string> {
    const data = await this.platformReadService.exportData(entity);
    if (!data || data.length === 0) return '';

    // Hardened serializer: quoted cells and formula-injection neutralization.
    return toCsv(Object.keys(data[0]), data as Array<Record<string, unknown>>);
  }

  async getPerformanceMetrics(userId: string, role: string): Promise<any> {
    const isProvider = role === 'provider';

    if (isProvider) {
      const totalJobs = await this.platformReadService.getProviderCompletedJobsCount(
        userId,
        BookingStatus.COMPLETED,
      );

      const totalEarnings = await this.platformReadService.getProviderTotalEarnings(
        userId,
        BookingStatus.COMPLETED,
      );

      return {
        role: 'provider',
        providerMetrics: {
          totalJobsCompleted: totalJobs,
          totalEarnings,
          averageRating: 4.8,
          completionRate: 98,
          onTimeDelivery: 95,
        },
      };
    }

    const totalSpent = await this.platformReadService.getClientTotalSpent(
      userId,
      BookingStatus.COMPLETED,
    );

    const activeContracts = await this.platformReadService.getClientActiveContracts(userId, [
      BookingStatus.CONFIRMED,
      BookingStatus.IN_PROGRESS,
    ]);

    return {
      role: 'client',
      clientMetrics: {
        totalSpent,
        activeContracts,
        jobsPosted: 12,
      },
    };
  }

  async getMobileDashboard(userId: string, role: MobileDashboardRole): Promise<MobileDashboardResult> {
    return this.platformReadService.getMobileDashboard(userId, role);
  }

  async getClientSpending(userId: string): Promise<any> {
    const totalSpent = await this.platformReadService.getClientTotalSpent(
      userId,
      BookingStatus.COMPLETED,
    );

    const monthly = await this.platformReadService.getClientMonthlySpending(
      userId,
      BookingStatus.COMPLETED,
    );

    return {
      totalSpent,
      monthlyTrend: monthly,
    };
  }

  async getProviderEarnings(userId: string): Promise<any> {
    const totalEarnings = await this.platformReadService.getProviderTotalEarnings(
      userId,
      BookingStatus.COMPLETED,
    );

    const pendingClearance = await this.platformReadService.getProviderPendingClearance(
      userId,
      BookingStatus.COMPLETED,
    );

    return {
      totalEarnings,
      pendingClearance,
      availableForWithdrawal: totalEarnings,
    };
  }

  private mapPeriod(period: AnalyticsPeriod): string {
    switch (period) {
      case AnalyticsPeriod.DAILY:
        return 'day';
      case AnalyticsPeriod.WEEKLY:
        return 'week';
      case AnalyticsPeriod.MONTHLY:
        return 'month';
      case AnalyticsPeriod.YEARLY:
        return 'year';
      default:
        return 'day';
    }
  }
}

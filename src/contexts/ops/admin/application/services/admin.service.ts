import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { ReviewModerationStatus } from '@contexts/marketplace/reviews/domain/entities/review.entity';
import { ReviewService } from '@contexts/marketplace/reviews/application/services/review.service';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { ModerationReport } from '../../domain/entities/moderation-report.entity';
import { Review } from '@contexts/marketplace/reviews/domain/entities/review.entity';
import {
  AdminBookingListDto,
  AdminBookingsQueryDto,
  AdminReviewListDto,
  AdminReviewResponseDto,
  AdminReviewsQueryDto,
  AdminDisputeListDto,
  AdminPaymentListDto,
  CreateReportDto,
  ReportResponseDto,
  AdminUpdateBookingStatusDto,
  ResolveDisputeAdminDto,
  ModerateReviewDto,
  ResolveReportDto,
  SystemStatsDto,
} from '../dto/admin.dto';
import { ReportStatus } from '../../domain/value-objects/moderation-enums.vo';
import { UserStatus } from '@contexts/identity/domain/value-objects/user-role.vo';
import { ReportingService } from '@contexts/ops/reporting/application/services/reporting.service';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import {
  PLATFORM_READ_CONTRACT,
  PlatformReadContract,
} from '@shared/contracts/platform-read.contract';
import type {
  AdminOverviewResult,
  RecountPostCommentsResult,
} from '@shared/contracts/platform-read.contract';
import { AdminBookingOperationsService } from '@contexts/marketplace/booking/application/services/admin-booking-operations.service';
import { AdminCatalogReadService } from './admin-catalog-read.service';
import type { AdminBookingDetail, AdminBookingStatusTransition } from '@shared/contracts/booking-operations.contract';

@Injectable()
export class AdminService {
  constructor(
    @InjectRepository(ModerationReport)
    private reportRepository: Repository<ModerationReport>,
    @InjectRepository(Review)
    private reviewRepository: Repository<Review>,
    private reportingService: ReportingService,
    @Inject(PLATFORM_READ_CONTRACT)
    private platformReadService: PlatformReadContract,
    private readonly bookingOperations: AdminBookingOperationsService,
    private readonly source: DataSource,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private readonly reviewService: ReviewService,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional() private readonly catalog?: AdminCatalogReadService,
  ) {}

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited moderation operations are unavailable');
    }
    return this.audit;
  }

  async getDashboardStats(): Promise<SystemStatsDto> {
    const now = new Date();
    const todayStart = new Date(now.setHours(0, 0, 0, 0));
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [snapshot, pendingReports] = await Promise.all([
      this.platformReadService.getDashboardSnapshot(todayStart, monthStart, UserStatus.ACTIVE),
      this.reportRepository.count({ where: { status: ReportStatus.PENDING } }),
    ]);

    return {
      users: {
        total: snapshot.totalUsers,
        active: snapshot.activeUsers,
        newToday: snapshot.newUsersToday,
      },
      services: {
        total: snapshot.totalServices,
        active: snapshot.activeServices,
      },
      revenue: {
        total: snapshot.revenueTotal,
        today: snapshot.revenueToday,
        thisMonth: snapshot.revenueMonth,
      },
      activity: {
        posts: snapshot.totalPosts,
        bookings: snapshot.totalBookings,
        reports: pendingReports,
      },
      bookings: {
        total: snapshot.totalBookings,
        pending: snapshot.pendingBookings,
        inProgress: snapshot.inProgressBookings,
        completed: snapshot.completedBookings,
        disputed: snapshot.disputedBookings,
      },
      payments: {
        totalTransactions: snapshot.totalTransactions,
        totalVolume: snapshot.totalTransactionVolume,
        pendingPayouts: snapshot.pendingPayouts,
        completedPayouts: snapshot.completedPayouts,
      },
    };
  }

  async getBookings(query: AdminBookingsQueryDto = {}): Promise<AdminBookingListDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const status = query.status;
    const search = query.search;
    return this.platformReadService.getAdminBookings(page, limit, status, search);
  }

  async getBookingDetail(bookingId: string): Promise<AdminBookingDetail> {
    return this.bookingOperations.getDetail(bookingId);
  }

  async getBookingTimeline(bookingId: string, page?: number, limit?: number) {
    return this.bookingOperations.getTimeline(bookingId, page, limit);
  }

  async listBookingEvidence(bookingId: string, page?: number, limit?: number) {
    return this.bookingOperations.listEvidence(bookingId, page, limit);
  }

  async updateBookingStatus(
    adminId: string,
    bookingId: string,
    dto: AdminUpdateBookingStatusDto,
    requestId?: string,
  ): Promise<void> {
    await this.bookingOperations.transitionStatus(
      bookingId,
      { status: dto.status as AdminBookingStatusTransition['status'], reason: dto.reason, expectedVersion: dto.expectedVersion },
      { userId: adminId, requestId },
    );
  }

  async getPayments(page = 1, limit = 20): Promise<AdminPaymentListDto> {
    return this.platformReadService.getAdminPayments(page, limit);
  }

  async getPaymentSummary(period: 'day' | 'week' | 'month' = 'month'): Promise<Record<string, unknown>> {
    return this.platformReadService.getAdminPaymentSummary(period);
  }

  async getDisputes(page = 1, limit = 20, status?: string): Promise<AdminDisputeListDto> {
    return this.platformReadService.getAdminDisputes(page, limit, status);
  }

  async getDisputeDetail(disputeId: string): Promise<Record<string, unknown>> {
    const detail = await this.platformReadService.getAdminDisputeDetail(disputeId);
    if (!detail) {
      throw new NotFoundException('Dispute not found');
    }
    return detail;
  }

  async resolveDispute(adminId: string, disputeId: string, dto: ResolveDisputeAdminDto): Promise<void> {
    const resolved = await this.platformReadService.resolveAdminDispute(
      disputeId,
      dto.resolution,
      adminId,
      dto.adminNotes,
      dto.refundAmount,
    );

    if (!resolved) {
      throw new NotFoundException('Dispute not found');
    }
  }

  async getOverview(): Promise<AdminOverviewResult> {
    return this.platformReadService.getAdminOverview();
  }

  async recountComments(): Promise<RecountPostCommentsResult> {
    return this.platformReadService.recountPostComments();
  }

  async getUsers(page = 1, limit = 20): Promise<any> {
    return this.platformReadService.getUsersWithProfiles(page, limit);
  }

  async updateUserStatus(userId: string, status: UserStatus): Promise<any> {
    const user = await this.platformReadService.updateUserStatus(userId, status);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    await this.reportingService.log(
      'SYSTEM',
      status === UserStatus.BANNED ? AuditAction.USER_BANNED : AuditAction.USER_SUSPENDED,
      'user',
      userId,
      { status },
    );

    return user;
  }

  async reportContent(reporterId: string, dto: CreateReportDto): Promise<ReportResponseDto> {
    const report = this.reportRepository.create({
      reporterId,
      targetType: dto.targetType,
      targetId: dto.targetId,
      reason: dto.reason,
      description: dto.description,
    });
    await this.reportRepository.save(report);
    return this.mapToReportDto(report);
  }

  async getReports(status?: ReportStatus, page = 1, limit = 20): Promise<any> {
    const where = status ? { status } : {};
    const [reports, total] = await this.reportRepository.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { reports: reports.map((r) => this.mapToReportDto(r)), total };
  }

  /**
   * Report detail with role-masked reporter identity: email is exposed only
   * to viewers holding user-management read; everyone else gets the id only.
   */
  async getReportDetail(reportId: string, viewerPermissions: string[]): Promise<ReportResponseDto> {
    const report = await this.reportRepository.findOne({ where: { id: reportId } });
    if (!report) throw new NotFoundException('Report not found');

    const canSeeReporter = viewerPermissions.includes('ops.user-management.read');
    let reporterEmail: string | null = null;
    if (canSeeReporter) {
      const reporter = await this.userRepository.findOne({
        where: { id: report.reporterId },
        select: ['id', 'email'],
      });
      reporterEmail = reporter?.email ?? null;
    }

    return {
      ...this.mapToReportDto(report),
      reporter: {
        id: report.reporterId,
        email: reporterEmail,
        masked: !canSeeReporter,
      },
    };
  }

  /**
   * Compare-and-set resolution: version check + pending-only transition in
   * one transaction with audit. Dismissing touches only the report row —
   * reported content is never modified by a dismissal.
   */
  async resolveReport(
    adminId: string,
    reportId: string,
    dto: ResolveReportDto,
    requestId?: string,
  ): Promise<ReportResponseDto> {
    const audit = this.requireAudit();
    if (dto.status !== ReportStatus.RESOLVED && dto.status !== ReportStatus.DISMISSED) {
      throw new UnprocessableEntityException('Reports can only be resolved or dismissed');
    }
    return this.source.transaction(async (manager) => {
      const report = await manager.getRepository(ModerationReport).findOne({
        where: { id: reportId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!report) throw new NotFoundException('Report not found');
      if ((report.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException('Report changed since it was loaded; reload before resolving');
      }
      if (report.status !== ReportStatus.PENDING) {
        throw new ConflictException(`Report is already ${report.status}`);
      }

      const before = report.status;
      report.status = dto.status;
      report.resolutionNotes = dto.resolutionNotes;
      report.resolvedById = adminId;
      report.resolvedAt = new Date();
      report.version = (report.version ?? 1) + 1;
      await manager.getRepository(ModerationReport).save(report);

      await audit.write(manager, {
        eventKey: `report-resolve:${randomUUID()}`,
        actorId: adminId,
        action: dto.status === ReportStatus.DISMISSED ? AuditAction.REPORT_DISMISSED : AuditAction.REPORT_RESOLVED,
        targetType: 'moderation_report',
        targetId: reportId,
        requestId,
        metadata: {
          before,
          after: dto.status,
          version: report.version,
          targetType: report.targetType,
          targetId: report.targetId,
        },
      });

      return this.mapToReportDto(report);
    });
  }

  /**
   * Safe review projections for moderation. Author email is exposed only to
   * viewers holding user-management read; raw user/service/booking joins and
   * credential fields are never serialized.
   */
  async getReviews(
    query: AdminReviewsQueryDto = {},
    viewerPermissions: string[] = [],
  ): Promise<AdminReviewListDto> {
    const page = query.page ?? 1;
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const where: Record<string, unknown> = {};
    if (query.reviewType) where.reviewType = query.reviewType;
    if (query.moderationStatus) where.moderationStatus = query.moderationStatus;

    const [reviews, total] = await this.reviewRepository.findAndCount({
      where,
      relations: ['user', 'service'],
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const canSeeAuthorEmail = viewerPermissions.includes('ops.user-management.read');
    return {
      reviews: reviews.map((review) => this.mapToReviewDto(review, canSeeAuthorEmail)),
      total,
    };
  }

  private mapToReviewDto(review: Review, canSeeAuthorEmail: boolean): AdminReviewResponseDto {
    return {
      id: review.id,
      serviceId: review.serviceId,
      userId: review.userId,
      reviewType: review.reviewType,
      bookingId: review.bookingId,
      rating: review.rating,
      comment: review.comment,
      response: review.response ?? undefined,
      helpfulCount: review.helpfulCount,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
      moderationStatus: review.moderationStatus ?? ReviewModerationStatus.VISIBLE,
      moderatedAt: review.moderatedAt ?? undefined,
      moderatedBy: review.moderatedBy ?? undefined,
      moderationReason: review.moderationReason ?? undefined,
      authorEmail: canSeeAuthorEmail ? (review.user?.email ?? null) : null,
      serviceTitle: (review.service as { title?: string } | undefined)?.title,
      version: review.version ?? 1,
    };
  }

  /**
   * Hide/restore/remove with optimistic versioning. Removed reviews remain
   * as auditable tombstones and leave public reads and rating aggregates;
   * aggregates recompute through the catalogue owner (ReviewService) in the
   * same transaction.
   */
  async moderateReview(
    reviewId: string,
    dto: ModerateReviewDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminReviewResponseDto> {
    const audit = this.requireAudit();
    const targetStatus = {
      hide: ReviewModerationStatus.HIDDEN,
      restore: ReviewModerationStatus.VISIBLE,
      remove: ReviewModerationStatus.REMOVED,
    }[dto.action];

    return this.source.transaction(async (manager) => {
      const review = await manager.getRepository(Review).findOne({
        where: { id: reviewId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!review) throw new NotFoundException('Review not found');
      if ((review.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException('Review changed since it was loaded; reload before retrying');
      }
      const current = review.moderationStatus ?? ReviewModerationStatus.VISIBLE;
      const allowed: Record<ReviewModerationStatus, readonly ReviewModerationStatus[]> = {
        [ReviewModerationStatus.VISIBLE]: [ReviewModerationStatus.HIDDEN, ReviewModerationStatus.REMOVED],
        [ReviewModerationStatus.HIDDEN]: [ReviewModerationStatus.VISIBLE, ReviewModerationStatus.REMOVED],
        [ReviewModerationStatus.REMOVED]: [],
      };
      if (!allowed[current].includes(targetStatus)) {
        throw new UnprocessableEntityException(
          current === ReviewModerationStatus.REMOVED
            ? 'Removed reviews are terminal tombstones and cannot change state'
            : `Cannot move a ${current} review to ${targetStatus}`,
        );
      }

      review.moderationStatus = targetStatus;
      review.version = (review.version ?? 1) + 1;
      if (targetStatus === ReviewModerationStatus.VISIBLE) {
        review.moderatedAt = null;
        review.moderatedBy = null;
        review.moderationReason = null;
      } else {
        review.moderatedAt = new Date();
        review.moderatedBy = actorId;
        review.moderationReason = dto.reason;
      }
      await manager.getRepository(Review).save(review);

      await this.reviewService.recomputeServiceRating(review.serviceId, manager);

      await audit.write(manager, {
        eventKey: `review-moderate:${randomUUID()}`,
        actorId,
        action: AuditAction.REVIEW_MODERATED,
        targetType: 'review',
        targetId: reviewId,
        requestId,
        metadata: { before: current, after: targetStatus, action: dto.action, reason: dto.reason, version: review.version },
      });

      const fresh = await manager.getRepository(Review).findOne({
        where: { id: reviewId },
        relations: ['user', 'service'],
      });
      return this.mapToReviewDto(fresh ?? review, false);
    });
  }

  async deleteContent(actorId: string, targetType: string, targetId: string): Promise<void> {
    switch (targetType) {
      case 'post':
        await this.catalog.tombstoneLegacy('post', targetId, actorId);
        break;
      case 'comment':
        await this.catalog.tombstoneLegacy('comment', targetId, actorId);
        break;
      case 'ad':
        await this.platformReadService.deleteContent('ad', targetId);
        break;
      case 'review': {
        const existing = await this.reviewRepository.findOne({ where: { id: targetId } });
        if (!existing) throw new NotFoundException('Review not found');
        await this.moderateReview(targetId, {
          action: 'remove',
          reason: 'Removed via content delete endpoint',
          expectedVersion: existing.version ?? 1,
        }, actorId);
        break;
      }
      default:
        throw new BadRequestException('Invalid target type');
    }

    await this.reportingService.log(
      actorId,
      AuditAction.CONTENT_DELETED,
      targetType,
      targetId,
    );
  }

  async manageService(serviceId: string, action: 'activate' | 'deactivate' | 'delete', actorId?: string): Promise<void> {
    const exists = await this.platformReadService.serviceExists(serviceId);
    if (!exists) throw new NotFoundException('Service not found');

    if (action === 'activate') {
      await this.platformReadService.updateServiceStatus(serviceId, 'active');
    } else if (action === 'deactivate') {
      await this.platformReadService.updateServiceStatus(serviceId, 'paused');
    } else {
      // Legacy delete becomes archive: the row (and booking references) remain.
      await this.catalog.archiveLegacy(serviceId, actorId ?? 'admin');
    }
  }

  private mapToReportDto(report: ModerationReport): ReportResponseDto {
    return {
      id: report.id,
      reporterId: report.reporterId,
      targetType: report.targetType,
      targetId: report.targetId,
      reason: report.reason,
      description: report.description,
      status: report.status,
      resolvedById: report.resolvedById,
      resolutionNotes: report.resolutionNotes,
      resolvedAt: report.resolvedAt,
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
      version: report.version ?? 1,
    };
  }
}

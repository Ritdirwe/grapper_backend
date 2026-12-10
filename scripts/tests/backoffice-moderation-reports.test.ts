import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminService } from '../../src/contexts/ops/admin/application/services/admin.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { ModerationReport } from '../../src/contexts/ops/admin/domain/entities/moderation-report.entity';
import { ReportReason, ReportStatus } from '../../src/contexts/ops/admin/domain/value-objects/moderation-enums.vo';
import { Review, ReviewModerationStatus, ReviewType } from '../../src/contexts/marketplace/reviews/domain/entities/review.entity';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Booking } from '../../src/contexts/marketplace/booking/domain/entities/booking.entity';
import { BookingCorrection } from '../../src/contexts/marketplace/booking/domain/entities/booking-correction.entity';
import { BookingFile } from '../../src/contexts/marketplace/booking/domain/entities/booking-file.entity';
import { BookingMessage } from '../../src/contexts/marketplace/booking/domain/entities/booking-message.entity';
import { BookingMilestone } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone.entity';
import { BookingMilestoneEvidence } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone-evidence.entity';
import { Dispute } from '../../src/contexts/marketplace/booking/domain/entities/dispute.entity';
import { Order } from '../../src/contexts/marketplace/booking/domain/entities/order.entity';
import { Milestone } from '../../src/contexts/marketplace/booking/domain/entities/milestone.entity';
import { Service } from '../../src/contexts/marketplace/service-catalog/domain/entities/service.entity';
import { Category } from '../../src/contexts/marketplace/service-catalog/domain/entities/category.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  ModerationReport, Review, Booking, BookingCorrection, BookingFile, BookingMessage,
  BookingMilestone, BookingMilestoneEvidence, Dispute, Order, Milestone,
  Service, Category, AuditLog,
];

function makeService(source: any) {
  return new AdminService(
    source.getRepository(ModerationReport),
    source.getRepository(Review),
    { log: async () => undefined } as any,
    {} as any,
    {} as any,
    source,
    source.getRepository(User),
    { recomputeServiceRating: async () => ({ averageRating: 0, totalReviews: 0 }) } as any,
    new AuditWriterService(),
    {} as any,
  );
}

test('PostgreSQL moderation reports: masked detail and compare-and-set resolution', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const service = makeService(source);
    const userRepo = source.getRepository(User);

    async function seed(email: string): Promise<User> {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role: UserRole.USER,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const reporter = await seed('reporter@example.com');
    const actor = await seed('moderator@example.com');
    const category = await source.getRepository(Category).save(
      source.getRepository(Category).create({ name: 'Lessons', slug: 'lessons' } as any) as unknown as Category,
    );
    const provider = await seed('provider@example.com');
    const svc = await source.getRepository(Service).save(source.getRepository(Service).create({
      providerId: provider.id, categoryId: category.id, title: 'Tutoring', slug: 'tutoring',
      description: 'desc', price: 100,
    } as any) as unknown as Service);
    const review = await source.getRepository(Review).save(source.getRepository(Review).create({
      serviceId: svc.id, userId: provider.id, reviewType: ReviewType.CUSTOMER,
      rating: 5, comment: 'Great', moderationStatus: ReviewModerationStatus.VISIBLE, version: 1,
    } as any) as unknown as Review);

    const auditCount = async (action?: string) =>
      (await source.query(
        `SELECT count(*)::int AS c FROM audit_logs WHERE target_type = 'moderation_report' ${action ? `AND action = '${action}'` : ''}`,
      ))[0].c;

    const created = await service.reportContent(reporter.id, {
      targetType: 'review', targetId: review.id, reason: ReportReason.SPAM,
      description: 'Promotional comment',
    } as any);
    assert.equal(created.version, 1);
    assert.equal(created.status, ReportStatus.PENDING);

    // Masked without user-management.read; identified with it.
    const masked = await service.getReportDetail(created.id, ['ops.moderation.report.read']);
    assert.equal(masked.reporter?.masked, true);
    assert.equal(masked.reporter?.email, null);
    assert.equal(masked.reporter?.id, reporter.id);
    const identified = await service.getReportDetail(created.id, ['ops.user-management.read']);
    assert.equal(identified.reporter?.masked, false);
    assert.equal(identified.reporter?.email, 'reporter@example.com');

    // Stale version conflicts and writes no audit.
    await assert.rejects(
      service.resolveReport(actor.id, created.id, {
        status: ReportStatus.DISMISSED, expectedVersion: 99,
      }),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(await auditCount(), 0);

    // Pending-target guard at service level.
    await assert.rejects(
      service.resolveReport(actor.id, created.id, {
        status: ReportStatus.PENDING, expectedVersion: 1,
      } as any),
      (error: any) => error.getStatus() === 422,
    );

    // Dismissal changes only the report — the reported review is untouched.
    const dismissed = await service.resolveReport(actor.id, created.id, {
      status: ReportStatus.DISMISSED, expectedVersion: 1, resolutionNotes: 'No violation found',
    }, randomUUID());
    assert.equal(dismissed.status, ReportStatus.DISMISSED);
    assert.equal(dismissed.version, 2);
    assert.equal(await auditCount('report_dismissed'), 1);
    const reviewAfter = await source.getRepository(Review).findOne({ where: { id: review.id } });
    assert.equal(reviewAfter!.moderationStatus, ReviewModerationStatus.VISIBLE);
    assert.equal(reviewAfter!.version, 1);

    // Already decided reports cannot resolve again.
    await assert.rejects(
      service.resolveReport(actor.id, created.id, {
        status: ReportStatus.RESOLVED, expectedVersion: 2,
      }),
      (error: any) => error.getStatus() === 409,
    );

    // Concurrent resolution on a fresh report: exactly one winner.
    const second = await service.reportContent(reporter.id, {
      targetType: 'review', targetId: review.id, reason: ReportReason.OTHER,
    } as any);
    const outcomes = await Promise.allSettled([
      service.resolveReport(actor.id, second.id, { status: ReportStatus.RESOLVED, expectedVersion: 1 }),
      service.resolveReport(actor.id, second.id, { status: ReportStatus.DISMISSED, expectedVersion: 1 }),
    ]);
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    const loser = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    assert.equal((loser.reason as any).getStatus(), 409);
    assert.equal(await auditCount(), 2, 'one dismiss audit + one race winner audit');
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

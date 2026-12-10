import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminService } from '../../src/contexts/ops/admin/application/services/admin.service';
import { ReviewService } from '../../src/contexts/marketplace/reviews/application/services/review.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { ModerationReport } from '../../src/contexts/ops/admin/domain/entities/moderation-report.entity';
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

test('PostgreSQL review moderation: safe projections, tombstones, aggregate recompute', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const reviewRepo = source.getRepository(Review);
    const serviceRepo = source.getRepository(Service);
    const reviewService = new ReviewService(
      reviewRepo, serviceRepo, source.getRepository(Booking), {} as any,
    );
    const admin = new AdminService(
      source.getRepository(ModerationReport),
      reviewRepo,
      { log: async () => undefined } as any,
      {} as any,
      {} as any,
      source,
      userRepo,
      reviewService,
      new AuditWriterService(),
      {} as any,
    );

    async function seedUser(email: string, role: UserRole): Promise<User> {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'secret-hash-value', role,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const actor = await seedUser('moderator@example.com', UserRole.ADMIN);
    const provider = await seedUser('provider@example.com', UserRole.PROVIDER);
    const customer = await seedUser('customer@example.com', UserRole.USER);
    const category = await source.getRepository(Category).save(
      source.getRepository(Category).create({ name: 'Lessons', slug: 'lessons' } as any) as unknown as Category,
    );
    const svc = await serviceRepo.save(serviceRepo.create({
      providerId: provider.id, categoryId: category.id, title: 'Tutoring', slug: 'tutoring',
      description: 'desc', price: 100, averageRating: 0, totalReviews: 0,
    } as any) as unknown as Service);

    async function seedReview(rating: number, moderationStatus = ReviewModerationStatus.VISIBLE) {
      return reviewRepo.save(reviewRepo.create({
        serviceId: svc.id, userId: customer.id, reviewType: ReviewType.CUSTOMER,
        rating, comment: `rating ${rating}`, moderationStatus, version: 1,
      } as any) as unknown as Review);
    }
    const r5 = await seedReview(5);
    const r3 = await seedReview(3);
    const r4 = await seedReview(4);
    const r1 = await seedReview(1);
    const r2 = await seedReview(2);

    // Baseline aggregate over visible customer reviews.
    const baseline = await reviewService.recomputeServiceRating(svc.id);
    assert.deepEqual(baseline, { averageRating: 3, totalReviews: 5 });

    // Hide r1 (rating 1): aggregate excludes it; public list excludes it.
    const hidden = await admin.moderateReview(r1.id, {
      action: 'hide', reason: 'Unverified purchase claim', expectedVersion: 1,
    }, actor.id, randomUUID());
    assert.equal(hidden.moderationStatus, 'hidden');
    assert.equal(hidden.version, 2);
    assert.equal(hidden.authorEmail, null, 'moderate response never leaks author email');
    let storedSvc = await serviceRepo.findOne({ where: { id: svc.id } });
    assert.equal(storedSvc!.totalReviews, 4);
    assert.equal(Number(storedSvc!.averageRating), 3.5);
    let publicList = await reviewService.findAllByService(svc.id, 1, 20);
    assert.equal(publicList.meta.total, 4);
    assert.ok(!publicList.data.some((r: any) => r.id === r1.id));

    // Stale version conflicts.
    await assert.rejects(
      admin.moderateReview(r1.id, { action: 'restore', reason: 'retry', expectedVersion: 1 }, actor.id),
      (error: any) => error.getStatus() === 409,
    );

    // Remove r2: tombstone row remains, auditable, excluded everywhere.
    const removed = await admin.moderateReview(r2.id, {
      action: 'remove', reason: 'Policy violation', expectedVersion: 1,
    }, actor.id);
    assert.equal(removed.moderationStatus, 'removed');
    const tombstone = await reviewRepo.findOne({ where: { id: r2.id } });
    assert.ok(tombstone, 'removed review row remains as tombstone');
    assert.equal(tombstone!.moderatedBy, actor.id);
    assert.equal(tombstone!.moderationReason, 'Policy violation');
    storedSvc = await serviceRepo.findOne({ where: { id: svc.id } });
    assert.equal(storedSvc!.totalReviews, 3);
    assert.equal(Number(storedSvc!.averageRating), 4);
    // Removed is terminal.
    await assert.rejects(
      admin.moderateReview(r2.id, { action: 'restore', reason: 'undo', expectedVersion: removed.version }, actor.id),
      (error: any) => error.getStatus() === 422,
    );

    // Restore hidden r1: aggregate includes it again.
    const restored = await admin.moderateReview(r1.id, {
      action: 'restore', reason: 'Verified purchase', expectedVersion: 2,
    }, actor.id);
    assert.equal(restored.moderationStatus, 'visible');
    storedSvc = await serviceRepo.findOne({ where: { id: svc.id } });
    assert.equal(storedSvc!.totalReviews, 4);
    assert.equal(Number(storedSvc!.averageRating), 3.25);

    // Safe projections: no credential fields, author email masked by permission.
    const maskedList = await admin.getReviews({ page: 1, limit: 20 }, ['ops.moderation.review.read']);
    const maskedJson = JSON.stringify(maskedList);
    assert.ok(!maskedJson.includes('secret-hash-value'), 'password hashes never serialized');
    assert.ok(!maskedJson.includes('customer@example.com'), 'author email masked without user-management read');
    assert.ok(maskedList.reviews.every((r) => r.authorEmail === null));
    const identifiedList = await admin.getReviews({ page: 1, limit: 20 }, ['ops.user-management.read']);
    assert.ok(identifiedList.reviews.some((r) => r.authorEmail === 'customer@example.com'));
    const removedOnly = await admin.getReviews({ moderationStatus: 'removed', page: 1, limit: 20 }, []);
    assert.deepEqual(removedOnly.reviews.map((r) => r.id), [r2.id]);

    // Legacy delete endpoint now tombstones instead of hard-deleting.
    await admin.deleteContent(actor.id, 'review', r3.id);
    const deletedTombstone = await reviewRepo.findOne({ where: { id: r3.id } });
    assert.ok(deletedTombstone, 'deleteContent keeps a tombstone row');
    assert.equal(deletedTombstone!.moderationStatus, ReviewModerationStatus.REMOVED);
    storedSvc = await serviceRepo.findOne({ where: { id: svc.id } });
    assert.equal(storedSvc!.totalReviews, 3);
    assert.ok(Math.abs(Number(storedSvc!.averageRating) - (5 + 4 + 1) / 3) < 0.01);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

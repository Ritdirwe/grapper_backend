import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminCatalogReadService } from '../../src/contexts/ops/admin/application/services/admin-catalog-read.service';
import { ServiceService } from '../../src/contexts/marketplace/service-catalog/application/services/service.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Service } from '../../src/contexts/marketplace/service-catalog/domain/entities/service.entity';
import { ServiceImage } from '../../src/contexts/marketplace/service-catalog/domain/entities/service-image.entity';
import { Category } from '../../src/contexts/marketplace/service-catalog/domain/entities/category.entity';
import { ContentModerationStatus, ServiceStatus } from '../../src/contexts/marketplace/service-catalog/domain/value-objects/service-enums.vo';
import { Booking } from '../../src/contexts/marketplace/booking/domain/entities/booking.entity';
import { BookingCorrection } from '../../src/contexts/marketplace/booking/domain/entities/booking-correction.entity';
import { BookingFile } from '../../src/contexts/marketplace/booking/domain/entities/booking-file.entity';
import { BookingMessage } from '../../src/contexts/marketplace/booking/domain/entities/booking-message.entity';
import { BookingMilestone } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone.entity';
import { BookingMilestoneEvidence } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone-evidence.entity';
import { Dispute } from '../../src/contexts/marketplace/booking/domain/entities/dispute.entity';
import { Order } from '../../src/contexts/marketplace/booking/domain/entities/order.entity';
import { Milestone } from '../../src/contexts/marketplace/booking/domain/entities/milestone.entity';
import { Post } from '../../src/contexts/community/social/domain/entities/post.entity';
import { Comment } from '../../src/contexts/community/social/domain/entities/comment.entity';
import { Like } from '../../src/contexts/community/social/domain/entities/like.entity';
import { Share } from '../../src/contexts/community/social/domain/entities/share.entity';
import { Hashtag } from '../../src/contexts/community/social/domain/entities/hashtag.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { BookingStatus } from '../../src/contexts/marketplace/booking/domain/value-objects/booking-enums.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  Service, ServiceImage, Category,
  Booking, BookingCorrection, BookingFile, BookingMessage, BookingMilestone,
  BookingMilestoneEvidence, Dispute, Order, Milestone,
  Post, Comment, Like, Share, Hashtag, AuditLog,
];

test('PostgreSQL catalogue: global lists, archive-vs-delete, public exclusion', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const serviceRepo = source.getRepository(Service);
    const audit = new AuditWriterService();
    const catalog = new AdminCatalogReadService(
      serviceRepo, source.getRepository(Post), source.getRepository(Comment), source, audit,
    );
    const publicServices = new ServiceService(
      serviceRepo,
      source.getRepository(ServiceImage),
      source.getRepository(Category),
      {} as any,
      { getProfileByUserId: async () => null } as any,
      source.getRepository(Booking),
    );

    async function seedUser(email: string, role: UserRole) {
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

    async function seedService(slug: string, extra: Record<string, unknown> = {}) {
      return serviceRepo.save(serviceRepo.create({
        providerId: provider.id, categoryId: category.id, title: slug, slug,
        description: 'desc', price: 100, status: ServiceStatus.ACTIVE,
        moderationStatus: ContentModerationStatus.VISIBLE, version: 1, ...extra,
      } as any) as unknown as Service);
    }
    const s1 = await seedService('math-tutoring');
    const s2 = await seedService('physics-coaching');
    const s3 = await seedService('hidden-gems', { moderationStatus: ContentModerationStatus.HIDDEN });
    const s4 = await seedService('draft-course', { status: ServiceStatus.DRAFT });

    const booking = await source.getRepository(Booking).save(source.getRepository(Booking).create({
      customerId: customer.id, providerId: provider.id, serviceId: s1.id,
      status: BookingStatus.CONFIRMED, amount: 100, currency: 'NGN', version: 1,
    } as any) as unknown as Booking);

    const auditServiceCount = async () =>
      (await source.query(`SELECT count(*)::int AS c FROM audit_logs WHERE target_type = 'service'`))[0].c;

    // Admin list sees everything; emails are not part of the service projection.
    const list = await catalog.listServices({ page: 1, limit: 20 });
    assert.equal(list.meta.total, 4);
    assert.ok(!JSON.stringify(list).includes('secret-hash-value'));
    assert.ok(!JSON.stringify(list).includes('provider@example.com'));

    // Detail keeps booking references resolvable and masks provider email by permission.
    const masked = await catalog.getServiceDetail(s1.id, []);
    assert.equal(masked.bookingCount, 1);
    assert.equal(masked.providerEmail, null);
    const identified = await catalog.getServiceDetail(s1.id, ['ops.user-management.read']);
    assert.equal(identified.providerEmail, 'provider@example.com');

    // Public search excludes hidden + non-active; public detail 404s hidden.
    const publicSearch = await publicServices.search({ page: 1, limit: 20 } as any);
    const publicIds = publicSearch.data.map((s) => s.id);
    assert.ok(publicIds.includes(s1.id) && publicIds.includes(s2.id));
    assert.ok(!publicIds.includes(s3.id), 'hidden service absent from public search');
    assert.ok(!publicIds.includes(s4.id), 'draft absent from public search');
    await assert.rejects(publicServices.findById(s3.id), (e: any) => e.getStatus() === 404);
    assert.equal((await publicServices.findById(s1.id)).id, s1.id);

    // Archive: row remains, booking reference intact, public search drops it (status).
    const archived = await catalog.moderate('service', s1.id, {
      action: 'archive', reason: 'Provider closed shop', expectedVersion: 1,
    }, { userId: actor.id }) as any;
    assert.equal(archived.status, 'archived');
    assert.equal(archived.version, 2);
    assert.equal(archived.bookingCount, 1, 'archived service remains booking-referenced');
    const stillThere = await serviceRepo.findOne({ where: { id: s1.id } });
    assert.ok(stillThere, 'archive never physically deletes');
    assert.equal(await auditServiceCount(), 1);
    const afterArchive = await publicServices.search({ page: 1, limit: 20 } as any);
    assert.ok(!afterArchive.data.some((s) => s.id === s1.id));

    // Hide + restore s2 with version conflicts.
    const hidden = await catalog.moderate('service', s2.id, {
      action: 'hide', reason: 'Misleading claims', expectedVersion: 1,
    }, { userId: actor.id });
    assert.equal(hidden.moderationStatus, 'hidden');
    await assert.rejects(publicServices.findById(s2.id), (e: any) => e.getStatus() === 404);
    await assert.rejects(
      catalog.moderate('service', s2.id, { action: 'restore', reason: 'retry', expectedVersion: 1 }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );
    const restored = await catalog.moderate('service', s2.id, {
      action: 'restore', reason: 'Claims corrected', expectedVersion: 2,
    }, { userId: actor.id });
    assert.equal(restored.moderationStatus, 'visible');
    assert.equal((await publicServices.findById(s2.id)).id, s2.id);

    // Archive action is service-only.
    await assert.rejects(
      catalog.moderate('post', s2.id, { action: 'archive', reason: 'wrong kind', expectedVersion: 1 }, { userId: actor.id }),
      (error: any) => error.getStatus() === 422,
    );

    // Legacy delete endpoint adaptation: draft s4 archives instead of deleting.
    await catalog.archiveLegacy(s4.id, actor.id);
    const s4After = await serviceRepo.findOne({ where: { id: s4.id } });
    assert.ok(s4After, 'legacy delete keeps the row');
    assert.equal(s4After!.status, ServiceStatus.ARCHIVED);

    // Tombstone: remove s3 (already hidden) — staff detail still works, public never will.
    const currentS3 = await serviceRepo.findOne({ where: { id: s3.id } });
    const removed = await catalog.moderate('service', s3.id, {
      action: 'remove', reason: 'Confirmed policy violation', expectedVersion: currentS3!.version ?? 1,
    }, { userId: actor.id });
    assert.equal(removed.moderationStatus, 'removed');
    await assert.rejects(
      catalog.moderate('service', s3.id, { action: 'restore', reason: 'undo', expectedVersion: removed.version }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal((await catalog.getServiceDetail(s3.id, [])).moderationStatus, 'removed');
    assert.ok((await source.query('SELECT count(*)::int AS c FROM bookings WHERE service_id = $1', [s1.id]))[0].c >= 1);
    assert.ok(booking.id);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

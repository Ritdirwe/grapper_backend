import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { PayoutReleaseService } from '../../src/contexts/billing/payment/application/services/payout-release.service';
import { PayoutEligibilityService } from '../../src/contexts/billing/payment/application/services/payout-eligibility.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { PayoutRelease, PayoutReleaseMode, PayoutReleaseSourceType } from '../../src/contexts/billing/payment/domain/entities/payout-release.entity';
import { Order } from '../../src/contexts/marketplace/booking/domain/entities/order.entity';
import { Milestone } from '../../src/contexts/marketplace/booking/domain/entities/milestone.entity';
import { Booking } from '../../src/contexts/marketplace/booking/domain/entities/booking.entity';
import { BookingCorrection } from '../../src/contexts/marketplace/booking/domain/entities/booking-correction.entity';
import { BookingFile } from '../../src/contexts/marketplace/booking/domain/entities/booking-file.entity';
import { BookingMessage } from '../../src/contexts/marketplace/booking/domain/entities/booking-message.entity';
import { BookingMilestone } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone.entity';
import { BookingMilestoneEvidence } from '../../src/contexts/marketplace/booking/domain/entities/booking-milestone-evidence.entity';
import { Dispute } from '../../src/contexts/marketplace/booking/domain/entities/dispute.entity';
import { Service } from '../../src/contexts/marketplace/service-catalog/domain/entities/service.entity';
import { Category } from '../../src/contexts/marketplace/service-catalog/domain/entities/category.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { BookingStatus, OrderStatus, PaymentStatus } from '../../src/contexts/marketplace/booking/domain/value-objects/booking-enums.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  PayoutRelease, Order, Milestone, Booking, BookingCorrection, BookingFile,
  BookingMessage, BookingMilestone, BookingMilestoneEvidence, Dispute, Service, Category,
];

test('PostgreSQL payout releases: gross locking, milestone uniqueness, discrepancy report', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    // DB-level milestone uniqueness (migration parity).
    await source.query(
      `CREATE UNIQUE INDEX "UQ_payout_releases_milestone"
       ON "payout_releases" ("source_type", "source_id", "milestone_id")
       WHERE "milestone_id" IS NOT NULL`,
    );

    const notifications: any[] = [];
    let notifyShouldFail = false;
    const releases = new PayoutReleaseService(
      source.getRepository(PayoutRelease),
      source,
      {
        notifyUser: async (userId: string, payload: any) => {
          notifications.push({ userId, payload });
          if (notifyShouldFail) throw new Error('notification backend down');
        },
      } as any,
      new PayoutEligibilityService(source),
    );
    const eligibility = new PayoutEligibilityService(source);

    const userRepo = source.getRepository(User);
    async function seedUser(email: string, role: UserRole) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role, status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const actor = await seedUser('admin@example.com', UserRole.ADMIN);
    const provider = await seedUser('provider@example.com', UserRole.PROVIDER);
    const customer = await seedUser('customer@example.com', UserRole.USER);
    const category = await source.getRepository(Category).save(
      source.getRepository(Category).create({ name: 'Lessons', slug: 'lessons' } as any) as unknown as Category,
    );
    const svc = await source.getRepository(Service).save(source.getRepository(Service).create({
      providerId: provider.id, categoryId: category.id, title: 'Tutoring', slug: 'tutoring',
      description: 'desc', price: 1000,
    } as any) as unknown as Service);

    async function seedOrder(providerEarnings: number, extra: Record<string, unknown> = {}) {
      return source.getRepository(Order).save(source.getRepository(Order).create({
        orderNumber: `ORD-${randomUUID()}`, customerId: customer.id, providerId: provider.id,
        serviceId: svc.id, description: 'Order', amount: providerEarnings + 100,
        providerEarnings, currency: 'NGN', status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.COMPLETED, ...extra,
      } as any) as unknown as Order);
    }

    // Gross accounting: 600 gross - 100 penalty leaves 300 gross entitlement.
    const order = await seedOrder(900);
    const first = await releases.createRelease({
      providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: order.id,
      releaseMode: PayoutReleaseMode.MANUAL, grossAmount: 600, penaltyAmount: 100,
      penaltyReason: 'Damage', reason: 'Delivered', amount: 500,
    } as any, actor.id);
    assert.equal(first.amount, 500);
    assert.equal(first.grossAmount, 600);
    await assert.rejects(
      releases.createRelease({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: order.id,
        releaseMode: PayoutReleaseMode.MANUAL, grossAmount: 301, reason: 'over gross',
      } as any, actor.id),
      (e: any) => e.getStatus() === 400,
    );

    // Concurrent creates cannot overspend: 800 + 800 against 1000 entitlement.
    const raceOrder = await seedOrder(1000);
    const race = await Promise.allSettled([
      releases.createRelease({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: raceOrder.id,
        releaseMode: PayoutReleaseMode.MANUAL, grossAmount: 800, reason: 'race A',
      } as any, actor.id),
      releases.createRelease({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: raceOrder.id,
        releaseMode: PayoutReleaseMode.MANUAL, grossAmount: 800, reason: 'race B',
      } as any, actor.id),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(race.filter((r) => r.status === 'rejected').length, 1);

    // Notification failure after commit neither loses nor duplicates the release.
    notifyShouldFail = true;
    const order2 = await seedOrder(500);
    const notified = await releases.createRelease({
      providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: order2.id,
      releaseMode: PayoutReleaseMode.MANUAL, grossAmount: 200, reason: 'notify fails',
    } as any, actor.id);
    assert.ok(notified.id);
    notifyShouldFail = false;
    assert.equal(
      (await source.query('SELECT count(*)::int AS c FROM payout_releases WHERE source_id = $1', [order2.id]))[0].c,
      1,
    );

    // Milestone uniqueness at service and DB level (booking source with percent milestone).
    const booking = await source.getRepository(Booking).save(source.getRepository(Booking).create({
      customerId: customer.id, providerId: provider.id, serviceId: svc.id,
      status: BookingStatus.CONFIRMED, amount: 1000, platformFee: 100, currency: 'NGN',
      depositPaid: true, version: 1,
    } as any) as unknown as Booking);
    const milestone = await source.getRepository(BookingMilestone).save(
      source.getRepository(BookingMilestone).create({
        bookingId: booking.id, createdBy: provider.id, title: 'Half', description: 'Half done',
        percent: 50, estimatedAmount: 450, status: 'approved',
      } as any) as unknown as BookingMilestone,
    );
    const milestoneRelease = await releases.createRelease({
      providerId: provider.id, sourceType: PayoutReleaseSourceType.BOOKING, sourceId: booking.id,
      releaseMode: PayoutReleaseMode.MILESTONE, milestoneId: milestone.id, grossAmount: 450,
    } as any, actor.id);
    assert.equal(milestoneRelease.grossAmount, 450);
    await assert.rejects(
      releases.createRelease({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.BOOKING, sourceId: booking.id,
        releaseMode: PayoutReleaseMode.MILESTONE, milestoneId: milestone.id, grossAmount: 450,
      } as any, actor.id),
      (e: any) => e.getStatus() === 400,
    );
    await assert.rejects(
      source.getRepository(PayoutRelease).save(source.getRepository(PayoutRelease).create({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.BOOKING, sourceId: booking.id,
        releaseMode: PayoutReleaseMode.MILESTONE, milestoneId: milestone.id,
        amount: 450, grossAmount: 450, currency: 'NGN', releasedBy: actor.id,
      } as any) as unknown as PayoutRelease),
      (e: any) => e.code === '23505',
    );

    // Discrepancy report finds a legacy over-release inserted bypassing checks.
    const legacyOrder = await seedOrder(300);
    await source.getRepository(PayoutRelease).save(source.getRepository(PayoutRelease).create({
      providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: legacyOrder.id,
      releaseMode: PayoutReleaseMode.MANUAL, amount: 500, grossAmount: 500, currency: 'NGN',
      reason: 'legacy', releasedBy: actor.id,
    } as any) as unknown as PayoutRelease);
    const report = await eligibility.discrepancyReport();
    assert.ok(report.some((r) => r.sourceId === legacyOrder.id && r.sourceType === 'order'));
    assert.ok(!report.some((r) => r.sourceId === order.id), 'healthy sources are not flagged');
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

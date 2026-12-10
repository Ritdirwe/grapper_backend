import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminBookingOperationsService } from '../../src/contexts/marketplace/booking/application/services/admin-booking-operations.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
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
import { BookingStatus, OrderStatus } from '../../src/contexts/marketplace/booking/domain/value-objects/booking-enums.vo';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';

test('PostgreSQL booking operations: transitions, settled-payment guard, detail/timeline/evidence', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    Booking, BookingCorrection, BookingFile, BookingMessage, BookingMilestone,
    BookingMilestoneEvidence, Dispute, Order, Milestone, Service, Category,
    Transaction, AuditLog,
  ]);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const bookingRepo = source.getRepository(Booking);
    const operations = new AdminBookingOperationsService(
      bookingRepo, source, new AuditWriterService(),
    );

    async function seedUser(email: string, role: UserRole) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role, status: UserStatus.ACTIVE, emailVerified: true,
      }));
    }
    const actor = await seedUser('owner@example.com', UserRole.ADMIN);
    const customer = await seedUser('customer@example.com', UserRole.USER);
    const provider = await seedUser('provider@example.com', UserRole.PROVIDER);
    const category = await source.getRepository(Category).save(
      source.getRepository(Category).create({ name: 'Lessons', slug: 'lessons' } as any) as unknown as Category,
    );
    const service = await source.getRepository(Service).save(source.getRepository(Service).create({
      providerId: provider.id, categoryId: category.id, title: 'Math tutoring', slug: 'math-tutoring',
      description: 'desc', price: 100,
    } as any) as unknown as Service);

    async function seedBooking(status: BookingStatus, extra: Record<string, unknown> = {}) {
      return bookingRepo.save(bookingRepo.create({
        customerId: customer.id, providerId: provider.id, serviceId: service.id,
        status, amount: 150, currency: 'NGN', version: 1, ...extra,
      } as any) as unknown as Booking);
    }

    const auditCount = async () =>
      (await source.query('SELECT count(*)::int AS c FROM audit_logs'))[0].c;

    // --- Cancel happy path + replay -------------------------------------------
    const b1 = await seedBooking(BookingStatus.CONFIRMED);
    const cancelled = await operations.transitionStatus(b1.id, {
      status: BookingStatus.CANCELLED, reason: 'Customer request', expectedVersion: 1,
    }, { userId: actor.id, requestId: randomUUID() });
    assert.deepEqual(cancelled, { id: b1.id, status: 'cancelled', version: 2 });
    const storedB1 = await bookingRepo.findOne({ where: { id: b1.id } });
    assert.equal(storedB1!.cancellationReason, 'Customer request');
    assert.equal(storedB1!.cancelledBy, actor.id);
    assert.equal(await auditCount(), 1);
    await assert.rejects(
      operations.transitionStatus(b1.id, {
        status: BookingStatus.CANCELLED, reason: 'Replay', expectedVersion: 1,
      }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(await auditCount(), 1, 'replay writes no duplicate audit');

    // --- Settled payment blocks cancel; transactions untouched ------------------
    const b2 = await seedBooking(BookingStatus.PENDING_DEPOSIT, { depositPaid: true });
    const txRepo = source.getRepository(Transaction);
    await txRepo.save(txRepo.create({
      reference: `ref-${randomUUID()}`, userId: customer.id,
      type: TransactionType.BOOKING_PAYMENT, amount: 50, currency: 'NGN',
      status: TransactionStatus.COMPLETED, gateway: PaymentGateway.PAYSTACK,
      bookingId: b2.id, gatewayResponse: { secret: 'gateway-payload' },
      metadata: { secret: 'meta' },
    } as any));
    await assert.rejects(
      operations.transitionStatus(b2.id, {
        status: BookingStatus.CANCELLED, reason: 'Changed mind', expectedVersion: 1,
      }, { userId: actor.id }),
      (error: any) => error.getStatus() === 422,
    );
    const b2After = await bookingRepo.findOne({ where: { id: b2.id } });
    assert.equal(b2After!.status, BookingStatus.PENDING_DEPOSIT);
    const [txAfter] = await source.query('SELECT status FROM transactions WHERE booking_id = $1', [b2.id]);
    assert.equal(txAfter.status, 'completed', 'cancellation never fabricates a refund');
    assert.equal(await auditCount(), 1);

    // --- Wrong-state matrix ---------------------------------------------------------
    const inProgress = await seedBooking(BookingStatus.IN_PROGRESS);
    await assert.rejects(
      operations.transitionStatus(inProgress.id, {
        status: BookingStatus.CANCELLED, reason: 'Stop work', expectedVersion: 1,
      }, { userId: actor.id }),
      (error: any) => error.getStatus() === 422,
    );
    const disputed = await operations.transitionStatus(inProgress.id, {
      status: BookingStatus.DISPUTED, reason: 'Quality dispute', expectedVersion: 1,
    }, { userId: actor.id });
    assert.equal(disputed.status, 'disputed');

    const completed = await seedBooking(BookingStatus.COMPLETED);
    await assert.rejects(
      operations.transitionStatus(completed.id, {
        status: BookingStatus.DISPUTED, reason: 'Late dispute', expectedVersion: 1,
      }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );

    await assert.rejects(
      operations.transitionStatus(inProgress.id, {
        status: BookingStatus.COMPLETED, reason: 'Bypass', expectedVersion: 2,
      } as any, { userId: actor.id }),
      (error: any) => error.getStatus() === 422,
    );
    await assert.rejects(
      operations.transitionStatus(randomUUID(), {
        status: BookingStatus.CANCELLED, reason: 'Ghost', expectedVersion: 1,
      }, { userId: actor.id }),
      (error: any) => error.getStatus() === 404,
    );

    // --- Detail: booking vs order ids, no secrets ------------------------------------
    const order = await source.getRepository(Order).save(source.getRepository(Order).create({
      orderNumber: `ORD-${randomUUID()}`, customerId: customer.id, providerId: provider.id,
      serviceId: service.id, description: 'Order', amount: 150, providerEarnings: 130, status: OrderStatus.PAID,
    } as any) as unknown as Order);
    const b3 = await seedBooking(BookingStatus.CONFIRMED, { stripeSessionId: 'stripe-secret-value' });
    await txRepo.save(txRepo.create({
      reference: `ref-${randomUUID()}`, userId: customer.id,
      type: TransactionType.ORDER_PAYMENT, amount: 150, currency: 'NGN',
      status: TransactionStatus.COMPLETED, gateway: PaymentGateway.PAYSTACK,
      bookingId: b3.id, orderId: order.id, gatewayResponse: { secret: 'gateway-payload' },
    } as any));

    const detail = await operations.getDetail(b3.id);
    assert.equal(detail.bookingId, b3.id);
    assert.deepEqual(detail.orderIds, [order.id]);
    assert.notEqual(detail.orderIds[0], detail.bookingId);
    const serialized = JSON.stringify(detail);
    assert.ok(!serialized.includes('stripe-secret-value'), 'gateway session ids never serialized');
    assert.ok(!serialized.includes('gateway-payload'), 'raw gateway payloads never serialized');
    assert.equal(detail.transactions[0].orderId, order.id);
    assert.deepEqual(detail.allowedActions, ['disputed'], 'settled payment blocks cancel but not dispute');
    const cancelledDetail = await operations.getDetail(b1.id);
    assert.deepEqual(cancelledDetail.allowedActions, []);

    // --- Timeline + evidence ------------------------------------------------------------
    await source.getRepository(BookingMilestone).save(source.getRepository(BookingMilestone).create({
      bookingId: b3.id, createdBy: provider.id, title: 'First draft', description: 'Draft milestone', percent: 50,
      estimatedAmount: 75,
    } as any));
    await source.getRepository(Dispute).save(source.getRepository(Dispute).create({
      orderId: order.id, raisedBy: customer.id, reason: 'poor_quality', description: 'Bad quality',
    } as any));
    await source.getRepository(BookingFile).save(source.getRepository(BookingFile).create({
      bookingId: b3.id, uploadedBy: provider.id, filename: 'draft.pdf', url: 'https://files.example/secret-path.pdf',
      originalName: 'draft.pdf', mimeType: 'application/pdf', size: 1024,
    } as any));
    const milestone = await source.getRepository(BookingMilestone).findOne({ where: { bookingId: b3.id } });
    await source.getRepository(BookingMilestoneEvidence).save(
      source.getRepository(BookingMilestoneEvidence).create({
        bookingId: b3.id, milestoneId: milestone!.id, uploadedBy: provider.id,
        storagePath: 'internal/secret/path.pdf', url: 'internal/secret/path.pdf', originalName: 'proof.pdf', mimeType: 'application/pdf', size: 2048,
      } as any),
    );

    const timeline = await operations.getTimeline(b3.id, 1, 20);
    assert.ok(timeline.data.some((e) => e.kind === 'milestone'));
    assert.ok(timeline.data.some((e) => e.kind === 'dispute'), 'dispute linked via transaction order id');
    assert.equal(timeline.meta.total, 2);

    const evidence = await operations.listEvidence(b3.id, 1, 20);
    assert.deepEqual(evidence.data.map((e) => e.kind).sort(), ['booking_file', 'milestone_evidence']);
    const evidenceJson = JSON.stringify(evidence);
    assert.ok(!evidenceJson.includes('secret-path'), 'storage paths never serialized');
    assert.ok(!evidenceJson.includes('files.example'), 'file URLs never serialized');

    await assert.rejects(operations.getDetail(randomUUID()), (error: any) => error.getStatus() === 404);
    await assert.rejects(operations.getTimeline(randomUUID()), (error: any) => error.getStatus() === 404);
  } finally {
    // Later suites create their own minimal users table in this shared
    // disposable database; leave no synchronized schema behind.
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

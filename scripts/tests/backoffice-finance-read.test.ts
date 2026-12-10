import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminFinanceReadService } from '../../src/contexts/billing/payment/application/services/admin-finance-read.service';
import { fromMinorUnits, toMinorUnits } from '../../src/contexts/billing/payment/domain/services/money.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { Refund } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { Payout } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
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
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

test('money conversions are exact and reject over-precision', () => {
  assert.equal(toMinorUnits('19.99', 'NGN'), '1999');
  assert.equal(toMinorUnits('100', 'JPY'), '100');
  assert.equal(toMinorUnits('0.01', 'USD'), '1');
  assert.equal(fromMinorUnits('1999', 'NGN'), '19.99');
  assert.equal(fromMinorUnits('-105', 'NGN'), '-1.05');
  assert.throws(() => toMinorUnits('1.005', 'NGN'), /cannot be represented/);
  assert.throws(() => toMinorUnits('10.5', 'JPY'), /cannot be represented/);
  assert.throws(() => toMinorUnits('10', 'XXX'), /Unsupported currency/);
});

test('PostgreSQL finance reads: pending is not revenue, currencies never summed', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    Transaction, Refund, Payout, PayoutMethod, AuditLog,
    Booking, BookingCorrection, BookingFile, BookingMessage, BookingMilestone,
    BookingMilestoneEvidence, Dispute, Order, Milestone, Service, Category,
  ]);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const txRepo = source.getRepository(Transaction);
    const reads = new AdminFinanceReadService(txRepo, source.getRepository(Payout), source);

    const customer = await userRepo.save(userRepo.create({
      email: 'customer@example.com', passwordHash: 'x', role: UserRole.USER,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    async function seedTx(partial: Record<string, unknown>) {
      return txRepo.save(txRepo.create({
        reference: `ref-${randomUUID()}`, userId: customer.id,
        type: TransactionType.ORDER_PAYMENT, amount: 0, currency: 'NGN',
        status: TransactionStatus.COMPLETED, gateway: PaymentGateway.PAYSTACK,
        ...partial,
      } as any) as unknown as Transaction);
    }
    await seedTx({ amount: 1000, status: TransactionStatus.COMPLETED });
    await seedTx({ amount: 500, status: TransactionStatus.PENDING });
    await seedTx({ amount: 200, status: TransactionStatus.FAILED });
    const usd = await seedTx({ amount: 100, currency: 'USD', status: TransactionStatus.COMPLETED, gatewayReference: 'gw-secret-ref-1234', gatewayResponse: { secret: 'payload' } } as any);
    await source.getRepository(Refund).save(source.getRepository(Refund).create({
      transactionId: usd.id, amount: 25, currency: 'USD', status: 'succeeded',
      gateway: 'paystack', requestedBy: customer.id, reason: 'partial',
    } as any) as unknown as Refund);

    const summary = await reads.getSummary();
    const ngn = summary.find((r) => r.currency === 'NGN')!;
    const usdRow = summary.find((r) => r.currency === 'USD')!;
    assert.deepEqual(ngn, { currency: 'NGN', captured: '1000.00', refunded: '0.00', pending: '500.00', failed: '200.00' });
    assert.deepEqual(usdRow, { currency: 'USD', captured: '100.00', refunded: '25.00', pending: '0.00', failed: '0.00' });

    const list = await reads.listTransactions({ status: TransactionStatus.COMPLETED, page: 1, limit: 20 });
    assert.ok(list.data.every((t) => t.status === 'completed'));
    assert.ok(!JSON.stringify(list).includes('gw-secret-ref-1234'), 'gateway references masked in list');
    assert.ok(!JSON.stringify(list).includes('payload'), 'gateway payloads never serialized');

    const detail = await reads.getTransactionDetail(usd.id, []);
    assert.equal(detail.id, usd.id);
    assert.equal(detail.gatewayReferenceMasked, '••••1234');
    assert.ok(!('gatewayResponse' in detail));
    assert.equal(detail.customerEmail, null);
    const identified = await reads.getTransactionDetail(usd.id, ['ops.user-management.read']);
    assert.equal(identified.customerEmail, 'customer@example.com');

    await assert.rejects(reads.getTransactionDetail(randomUUID(), []), (e: any) => e.getStatus() === 404);
    await assert.rejects(reads.getSummary({ from: 'not-a-date' }), (e: any) => e.getStatus() === 400);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

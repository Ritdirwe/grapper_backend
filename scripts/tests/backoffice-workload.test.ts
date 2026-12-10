import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminWorkloadService } from '../../src/contexts/ops/admin/application/services/admin-workload.service';
import { AdminSettingsService } from '../../src/contexts/ops/admin/application/services/admin-settings.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { OPERATION_ENTITIES } from '../../src/infrastructure/operations/operations.module';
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
import { ModerationReport } from '../../src/contexts/ops/admin/domain/entities/moderation-report.entity';
import { SupportTicket } from '../../src/contexts/ops/admin/domain/entities/support-ticket.entity';
import { SupportTicketMessage } from '../../src/contexts/ops/admin/domain/entities/support-ticket-message.entity';
import { AccountRiskFlag } from '../../src/contexts/ops/admin/domain/entities/account-risk-flag.entity';
import { AdminGeneralSetting } from '../../src/contexts/ops/admin/domain/entities/admin-general-setting.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { Refund } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { Payout } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { Advertisement } from '../../src/contexts/community/advertisement/domain/entities/advertisement.entity';
import { AdImpression } from '../../src/contexts/community/advertisement/domain/entities/ad-impression.entity';
import { AdClick } from '../../src/contexts/community/advertisement/domain/entities/ad-click.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  Booking, BookingCorrection, BookingFile, BookingMessage, BookingMilestone,
  BookingMilestoneEvidence, Dispute, Order, Milestone, Service, Category,
  ModerationReport, SupportTicket, SupportTicketMessage, AccountRiskFlag,
  AdminGeneralSetting, Transaction, Refund, Payout, PayoutMethod,
  Advertisement, AdImpression, AdClick, AuditLog, ...OPERATION_ENTITIES,
];

test('PostgreSQL workload: capability filtering, overdue SLA, unavailable is not zero', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const settings = new AdminSettingsService(
      source, source.getRepository(AdminGeneralSetting), new AuditWriterService(),
    );
    const workload = new AdminWorkloadService(source, settings);

    const user = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'customer@example.com', passwordHash: 'x', role: UserRole.USER,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    const profile = await source.getRepository(Profile).save(
      source.getRepository(Profile).create({ userId: user.id } as any) as unknown as Profile,
    );
    await source.getRepository(VerificationRequest).save(
      source.getRepository(VerificationRequest).create({
        userId: user.id, profileId: profile.id, credentialType: 'national_id', status: 'pending',
      } as any) as unknown as VerificationRequest,
    );
    await source.query(
      `INSERT INTO moderation_reports(id, reporter_id, target_type, target_id, reason, status, created_at, updated_at)
       VALUES ($1, $2, 'post', $3, 'spam', 'pending', now(), now())`,
      [randomUUID(), user.id, randomUUID()],
    );
    // Support ticket: created 100h ago, never answered -> overdue at default 48h SLA.
    const ticket = source.getRepository(SupportTicket).create({
      ticketNumber: `TKT-${randomUUID()}`,
      creatorId: user.id, subject: 'Help', description: 'Need help',
      status: 'open', priority: 'normal',
    } as any);
    const savedTicket = await source.getRepository(SupportTicket).save(ticket) as unknown as SupportTicket;
    await source.query('UPDATE support_tickets SET created_at = now() - interval \'100 hours\' WHERE id = $1', [savedTicket.id]);

    const tx = await source.getRepository(Transaction).save(source.getRepository(Transaction).create({
      reference: `ref-${randomUUID()}`, userId: user.id, type: TransactionType.ORDER_PAYMENT,
      amount: 100, currency: 'NGN', status: TransactionStatus.COMPLETED, gateway: PaymentGateway.PAYSTACK,
    } as any) as unknown as Transaction);
    await source.getRepository(Refund).save(source.getRepository(Refund).create({
      transactionId: tx.id, amount: 10, currency: 'NGN', status: 'unknown',
      gateway: 'paystack', requestedBy: user.id, reason: 'timeout case',
    } as any) as unknown as Refund);
    await source.getRepository(Advertisement).save(source.getRepository(Advertisement).create({
      userId: user.id, title: 'Ad', content: 'c', ctaUrl: 'https://example.com',
      adType: 'banner', status: 'pending_review', budget: 100, remainingBudget: 100,
      currency: 'NGN', version: 1, startDate: new Date(),
    } as any) as unknown as Advertisement);

    // Support-only viewer: only the support queue exists; finance counts cannot be inferred.
    const supportView = await workload.getWorkload(['ops.support.ticket.read']);
    assert.deepEqual(supportView.queues.map((q) => q.key), ['support']);
    assert.equal(supportView.queues[0].count, 1);
    assert.equal(supportView.queues[0].details?.awaiting_first_response_over_sla, 1);
    assert.ok(!JSON.stringify(supportView).includes('finance_exceptions'));
    assert.ok(!JSON.stringify(supportView).includes('unknown_refunds'));

    // No permissions -> no queues at all.
    const none = await workload.getWorkload([]);
    assert.equal(none.queues.length, 0);

    // Fully privileged viewer sees every queue with correct counts.
    const all = await workload.getWorkload([
      'ops.user-verification-queue.read', 'ops.moderation.report.read',
      'ops.admin.dispute-list.read', 'ops.support.ticket.read',
      'billing.admin.transaction.read', 'ops.admin.ads.read', 'ops.admin.flag.read',
    ]);
    const byKey = Object.fromEntries(all.queues.map((q) => [q.key, q]));
    assert.equal(byKey.verifications.count, 1);
    assert.equal(byKey.reports.count, 1);
    assert.equal(byKey.disputes.count, 0);
    assert.equal(byKey.support.count, 1);
    assert.equal(byKey.finance_exceptions.count, 1);
    assert.equal(byKey.finance_exceptions.details?.unknown_refunds, 1);
    assert.equal(byKey.finance_exceptions.details?.pending_approvals, 0);
    assert.equal(byKey.ads_review.count, 1);
    assert.equal(byKey.flagged_accounts.count, 0);
    assert.ok(byKey.verifications.oldestAt);

    // Tightening the SLA setting to 200h makes the same ticket not overdue.
    await settings.update(
      { 'support.first_response_sla_hours': 200 },
      { 'support.first_response_sla_hours': 0 },
      'Raise SLA target',
      { userId: user.id },
    );
    const relaxed = await workload.getWorkload(['ops.support.ticket.read']);
    assert.equal(relaxed.slaHours, 200);
    assert.equal(relaxed.queues[0].details?.awaiting_first_response_over_sla, 0);

    // A permitted queue whose source disappeared reports unavailable, never zero.
    await source.query('DROP TABLE IF EXISTS advertisements CASCADE');
    const degraded = await workload.getWorkload(['ops.admin.ads.read']);
    assert.equal(degraded.queues[0].available, false);
    assert.equal(degraded.queues[0].count, null);
    assert.equal(degraded.queues[0].error, 'unavailable');
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { FinancialOperationsService } from '../../src/contexts/billing/payment/application/services/financial-operations.service';
import { PayoutEligibilityService } from '../../src/contexts/billing/payment/application/services/payout-eligibility.service';
import { AdminOperationService } from '../../src/infrastructure/operations/application/services/admin-operation.service';
import { IdempotencyService } from '../../src/infrastructure/operations/application/services/idempotency.service';
import { OutboxService } from '../../src/infrastructure/operations/application/services/outbox.service';
import { FinancialOperationPolicyService } from '../../src/infrastructure/operations/adapters/financial-operation-policy.service';
import { FinancialOperationAuditAdapter } from '../../src/infrastructure/operations/adapters/financial-operation-audit.adapter';
import { OPERATION_ENTITIES } from '../../src/infrastructure/operations/operations.module';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { StaffSecurityStateEntity } from '../../src/common/authz/domain/entities/staff-security-state.entity';
import { StaffRoleAssignmentEntity } from '../../src/common/authz/domain/entities/staff-role-assignment.entity';
import { StaffRoleDefinitionEntity } from '../../src/common/authz/domain/entities/staff-role-definition.entity';
import { StaffRolePermissionEntity } from '../../src/common/authz/domain/entities/staff-role-permission.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { Refund, RefundStatus } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { Payout } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

class FakePaystack {
  mode: 'success' | 'httpFail' | 'timeout' = 'success';
  calls = 0;
  async refundPayment(_reference: string, _amount?: number) {
    this.calls += 1;
    if (this.mode === 'timeout') throw new Error('socket hang up');
    if (this.mode === 'httpFail') {
      throw Object.assign(new Error('Insufficient funds'), {
        response: { data: { message: 'Insufficient funds' } },
      });
    }
    return { success: true, refundReference: `REFUND-${this.calls}` };
  }
}

test('PostgreSQL refunds: maker-checker kernel flow, idempotency, unknown outcomes', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    StaffSecurityStateEntity, StaffRoleAssignmentEntity, StaffRoleDefinitionEntity, StaffRolePermissionEntity,
    Transaction, Refund, Payout, PayoutMethod, AuditLog, ...OPERATION_ENTITIES,
  ]);
  try {
    await source.synchronize(true);
    await source.query(`CREATE TABLE staff_sessions (
      id uuid PRIMARY KEY, user_id uuid NOT NULL, access_revision integer NOT NULL DEFAULT 1,
      access_generation integer NOT NULL DEFAULT 1, credential_fingerprint varchar(64) NOT NULL,
      session_version integer NOT NULL DEFAULT 1,
      expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour',
      revoked_at timestamptz, last_mfa_at timestamptz DEFAULT now()
    )`);

    const userRepo = source.getRepository(User);
    const txRepo = source.getRepository(Transaction);
    const audit = new AuditWriterService();
    const kernel = new AdminOperationService(
      new FinancialOperationAuditAdapter(audit),
      new FinancialOperationPolicyService(),
      new IdempotencyService(),
      new OutboxService(),
    );
    const paystack = new FakePaystack();
    const config = { get: (key: string) => (key === 'FINANCIAL_EXECUTION_ENABLED' ? 'true' : undefined) };
    const finance = new FinancialOperationsService(
      source, kernel,
      source.getRepository(Refund),
      source.getRepository(Payout),
      new PayoutEligibilityService(source),
      {} as any,
      {} as any,
      paystack as any,
      config as any,
    );

    async function seedStaff(email: string) {
      const user = await userRepo.save(userRepo.create({
        email, passwordHash: 'test-password-hash-v1', role: UserRole.ADMIN,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
      await source.query('INSERT INTO staff_role_definitions(role_key,label) VALUES ($1,$1) ON CONFLICT DO NOTHING', ['finance']);
      await source.query('INSERT INTO staff_security_state(user_id,mfa_enrolled) VALUES ($1,true)', [user.id]);
      await source.query("INSERT INTO staff_role_assignments(user_id,role_key) VALUES ($1,'finance')", [user.id]);
      await source.query(
        `INSERT INTO staff_role_permissions(role_key,permission_key)
         SELECT 'finance', unnest(array['billing.admin.refund.request','billing.admin.refund.approve','billing.admin.payout.request','billing.admin.payout.approve'])
         ON CONFLICT DO NOTHING`,
      );
      const sessionId = randomUUID();
      await source.query(
        `INSERT INTO staff_sessions(id,user_id,credential_fingerprint)
         SELECT $1,id,encode(sha256(convert_to(password_hash,'UTF8')),'hex') FROM users WHERE id=$2`,
        [sessionId, user.id],
      );
      return {
        userId: user.id, sessionId, accessGeneration: 1, accessRevision: 1, sessionVersion: 1,
        requestId: randomUUID(),
      };
    }
    const maker = await seedStaff('maker@example.com');
    const checker = await seedStaff('checker@example.com');
    const customer = await userRepo.save(userRepo.create({
      email: 'customer@example.com', passwordHash: 'x', role: UserRole.USER,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    async function seedTx(overrides: Record<string, unknown> = {}) {
      return txRepo.save(txRepo.create({
        reference: `ref-${randomUUID()}`, userId: customer.id,
        type: TransactionType.ORDER_PAYMENT, amount: 200, currency: 'NGN',
        status: TransactionStatus.COMPLETED, gateway: PaymentGateway.PAYSTACK,
        ...overrides,
      } as any) as unknown as Transaction);
    }

    // --- Request-time guards ---------------------------------------------------
    const pendingTx = await seedTx({ status: TransactionStatus.PENDING });
    await assert.rejects(
      finance.requestRefund({ transactionId: pendingTx.id, amount: '10.00', reason: 'x' }, maker, randomUUID()),
      (e: any) => e.getStatus() === 422,
    );
    const flwTx = await seedTx({ gateway: PaymentGateway.FLUTTERWAVE });
    await assert.rejects(
      finance.requestRefund({ transactionId: flwTx.id, amount: '10.00', reason: 'x' }, maker, randomUUID()),
      (e: any) => e.getStatus() === 422,
    );
    const tx1 = await seedTx({});
    await assert.rejects(
      finance.requestRefund({ transactionId: tx1.id, amount: '200.01', reason: 'too much' }, maker, randomUUID()),
      (e: any) => e.getStatus() === 422,
    );
    await assert.rejects(
      finance.requestRefund({ transactionId: tx1.id, amount: '10.00', reason: 'x' }, maker, ''),
      (e: any) => e.getStatus() === 400,
    );

    // --- Happy request + replay ----------------------------------------------------
    const key = randomUUID();
    const first = await finance.requestRefund(
      { transactionId: tx1.id, amount: '50.00', reason: 'Partial refund' }, maker, key,
    );
    assert.equal(first.refund.status, RefundStatus.PENDING_APPROVAL);
    assert.ok(first.operation?.id);
    const replay = await finance.requestRefund(
      { transactionId: tx1.id, amount: '50.00', reason: 'Partial refund' }, maker, key,
    );
    assert.equal(replay.refund.id, first.refund.id, 'same idempotency key returns the same refund');
    assert.equal(replay.operation?.id, first.operation?.id);
    assert.equal((await source.query('SELECT count(*)::int AS c FROM refunds WHERE transaction_id = $1', [tx1.id]))[0].c, 1);

    // --- Maker-checker --------------------------------------------------------------
    await assert.rejects(
      finance.decideRefund(first.refund.id, 'approve', first.operation!.version, maker),
      (e: any) => e.getStatus() === 403,
    );
    await assert.rejects(
      finance.decideRefund(first.refund.id, 'approve', 99, checker),
      (e: any) => e.getStatus() === 409,
    );
    const approved = await finance.decideRefund(first.refund.id, 'approve', first.operation!.version, checker);
    assert.equal(approved.status, 'approved');
    const afterApprove = await finance.getRefund(first.refund.id);
    assert.equal(afterApprove.status, 'approved');
    assert.equal(afterApprove.approvedBy, checker.userId);

    // --- Execute: partial refund succeeds, tx stays completed -------------------------
    const opRow = await source.query('SELECT id, version FROM admin_operation_requests WHERE id = $1', [first.operation!.id]);
    await finance.executeRefundOperation(first.operation!.id);
    const executed = await finance.getRefund(first.refund.id);
    assert.equal(executed.status, 'succeeded');
    assert.equal(executed.gatewayReference ? true : false, true);
    let storedTx = await txRepo.findOne({ where: { id: tx1.id } });
    assert.equal(storedTx!.status, TransactionStatus.COMPLETED, 'partial refund does not flip transaction');

    // Remaining refundable is now 150; requesting 151 fails, 150 succeeds and flips tx.
    await assert.rejects(
      finance.requestRefund({ transactionId: tx1.id, amount: '151.00', reason: 'over' }, maker, randomUUID()),
      (e: any) => e.getStatus() === 422,
    );
    const second = await finance.requestRefund(
      { transactionId: tx1.id, amount: '150.00', reason: 'Remainder' }, maker, randomUUID(),
    );
    const secondApproved = await finance.decideOperation(second.operation!.id, 'approve', second.operation!.version, checker);
    void secondApproved;
    await finance.executeRefundOperation(second.operation!.id);
    storedTx = await txRepo.findOne({ where: { id: tx1.id } });
    assert.equal(storedTx!.status, TransactionStatus.REFUNDED, 'fully refunded transaction flips status');

    // --- Timeout stays unknown and is never redispatchable ----------------------------
    const tx3 = await seedTx({});
    const third = await finance.requestRefund(
      { transactionId: tx3.id, amount: '20.00', reason: 'timeout case' }, maker, randomUUID(),
    );
    await finance.decideOperation(third.operation!.id, 'approve', third.operation!.version, checker);
    paystack.mode = 'timeout';
    const callsBefore = paystack.calls;
    await finance.executeRefundOperation(third.operation!.id);
    const unknown = await finance.getRefund(third.refund.id);
    assert.equal(unknown.status, 'unknown');
    assert.equal(paystack.calls, callsBefore + 1);
    await assert.rejects(
      finance.executeRefundOperation(third.operation!.id),
      (e: any) => e.getStatus() === 409 || e.getStatus() === 422 || e.getStatus() === 403,
    );
    assert.equal(paystack.calls, callsBefore + 1, 'unknown outcome is never blindly redispatched');
    paystack.mode = 'success';

    // --- Definitive gateway failure -------------------------------------------------------
    const tx4 = await seedTx({});
    const fourth = await finance.requestRefund(
      { transactionId: tx4.id, amount: '10.00', reason: 'fail case' }, maker, randomUUID(),
    );
    await finance.decideOperation(fourth.operation!.id, 'approve', fourth.operation!.version, checker);
    paystack.mode = 'httpFail';
    await finance.executeRefundOperation(fourth.operation!.id);
    const failed = await finance.getRefund(fourth.refund.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.failureReason || '', /Insufficient funds/);
    paystack.mode = 'success';

    // --- Concurrent full-amount requests cannot both be created -------------------------------
    const tx5 = await seedTx({});
    const results = await Promise.allSettled([
      finance.requestRefund({ transactionId: tx5.id, amount: '200.00', reason: 'race A' }, maker, randomUUID()),
      finance.requestRefund({ transactionId: tx5.id, amount: '200.00', reason: 'race B' }, maker, randomUUID()),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1);

    // --- Execution gate off ---------------------------------------------------------------------
    const gated = new FinancialOperationsService(
      source, kernel, source.getRepository(Refund), source.getRepository(Payout),
      new PayoutEligibilityService(source), {} as any, {} as any, paystack as any,
      { get: () => undefined } as any,
    );
    await assert.rejects(gated.executeRefundOperation(second.operation!.id), (e: any) => e.getStatus() === 503);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { PayoutService } from '../../src/contexts/billing/payment/application/services/payout.service';
import { PayoutEligibilityService } from '../../src/contexts/billing/payment/application/services/payout-eligibility.service';
import { FinancialOperationsService } from '../../src/contexts/billing/payment/application/services/financial-operations.service';
import { AdminOperationService } from '../../src/infrastructure/operations/application/services/admin-operation.service';
import { IdempotencyService } from '../../src/infrastructure/operations/application/services/idempotency.service';
import { OutboxService } from '../../src/infrastructure/operations/application/services/outbox.service';
import { FinancialOperationPolicyService } from '../../src/infrastructure/operations/adapters/financial-operation-policy.service';
import { FinancialOperationAuditAdapter } from '../../src/infrastructure/operations/adapters/financial-operation-audit.adapter';
import { OPERATION_ENTITIES } from '../../src/infrastructure/operations/operations.module';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { Payout, PayoutStatus } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutRelease, PayoutReleaseMode, PayoutReleaseSourceType } from '../../src/contexts/billing/payment/domain/entities/payout-release.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { StaffSecurityStateEntity } from '../../src/common/authz/domain/entities/staff-security-state.entity';
import { StaffRoleAssignmentEntity } from '../../src/common/authz/domain/entities/staff-role-assignment.entity';
import { StaffRoleDefinitionEntity } from '../../src/common/authz/domain/entities/staff-role-definition.entity';
import { StaffRolePermissionEntity } from '../../src/common/authz/domain/entities/staff-role-permission.entity';
import { Refund } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { PayoutProvider } from '../../src/contexts/identity/user-management/domain/value-objects/user-enums.vo';
import { UserRole, UserStatus, UserRole as BizRole } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

class FakePaystackTransfers {
  mode: 'success' | 'pending' | 'network' | 'httpFail' = 'success';
  initiateCalls = 0;
  async createTransferRecipient() { return { recipientCode: 'RCP_1', recipientId: 42 }; }
  async initiateTransfer(_params: any) {
    this.initiateCalls += 1;
    if (this.mode === 'network') throw new Error('socket hang up');
    if (this.mode === 'httpFail') {
      throw Object.assign(new Error('Insufficient balance'), { response: { data: { message: 'Insufficient balance' } } });
    }
    return { success: true, transferCode: 'TRF_1', transferId: 7, reference: _params.reference };
  }
  async verifyTransfer(_reference: string) {
    if (this.mode === 'pending') return { success: false, status: 'pending', amount: 0, recipientCode: 'RCP_1' };
    if (this.mode === 'network') throw new Error('socket hang up');
    return { success: true, status: 'success', amount: 0, recipientCode: 'RCP_1' };
  }
  async refundPayment() { return { success: true, refundReference: 'REF' }; }
}

test('PostgreSQL payout processing: currency balances, locked creation, CAS claim, unknown stays processing', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    StaffSecurityStateEntity, StaffRoleAssignmentEntity, StaffRoleDefinitionEntity, StaffRolePermissionEntity,
    Payout, PayoutMethod, PayoutRelease, Transaction, Refund, AuditLog, ...OPERATION_ENTITIES,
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
    const payoutRepo = source.getRepository(Payout);
    const methodRepo = source.getRepository(PayoutMethod);
    const eligibility = new PayoutEligibilityService(source);
    const paystack = new FakePaystackTransfers();
    const flutterwaveStub = { initiateTransfer: async () => { throw new Error('not used'); }, verifyTransfer: async () => ({ success: true, status: 'success', gatewayResponse: {} }) };
    const payouts = new PayoutService(
      payoutRepo, methodRepo, paystack as any, flutterwaveStub as any, {} as any, source, eligibility,
    );
    const audit = new AuditWriterService();
    const kernel = new AdminOperationService(
      new FinancialOperationAuditAdapter(audit),
      new FinancialOperationPolicyService(),
      new IdempotencyService(),
      new OutboxService(),
    );
    const finance = new FinancialOperationsService(
      source, kernel,
      source.getRepository(Refund), payoutRepo,
      eligibility, {} as any, payouts, paystack as any,
      { get: (k: string) => (k === 'FINANCIAL_EXECUTION_ENABLED' ? 'true' : undefined) } as any,
    );

    async function seedUser(email: string, role: UserRole) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'test-password-hash-v1', role,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const provider = await seedUser('provider@example.com', BizRole.PROVIDER);
    const method = await methodRepo.save(methodRepo.create({
      userId: provider.id, provider: PayoutProvider.PAYSTACK,
      accountName: 'Provider One', accountNumber: '0123456789', bankCode: '058',
      isDefault: true, isVerified: true,
    } as any) as unknown as PayoutMethod);

    async function seedRelease(amount: number, currency: string) {
      return source.getRepository(PayoutRelease).save(source.getRepository(PayoutRelease).create({
        providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: randomUUID(),
        releaseMode: PayoutReleaseMode.MANUAL, amount, grossAmount: amount, currency,
        reason: 'seed', releasedBy: provider.id,
      } as any) as unknown as PayoutRelease);
    }
    await seedRelease(1000, 'NGN');
    await seedRelease(200, 'USD');
    await payoutRepo.save(payoutRepo.create({
      reference: `PAYOUT-${randomUUID()}`, providerId: provider.id, payoutMethodId: method.id,
      amount: 30000, currency: 'NGN', status: PayoutStatus.COMPLETED, version: 1,
    } as any) as unknown as Payout);

    // Currency-partitioned balances (amounts on payouts are minor units).
    const balance = await payouts.getProviderBalance(provider.id, 'NGN');
    assert.equal(balance.availableBalance, 700);
    assert.equal(balance.balancesByCurrency?.['USD']?.availableBalance, 200);
    assert.equal(balance.balancesByCurrency?.['NGN']?.completedPayouts, 300);

    // Concurrent creations cannot overspend the 700.00 NGN available (70000 minor).
    const race = await Promise.allSettled([
      payouts.createPayout(provider.id, { amount: 50000 } as any),
      payouts.createPayout(provider.id, { amount: 50000 } as any),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(race.filter((r) => r.status === 'rejected').length, 1);
    const created = (race.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
    assert.equal(created.status, 'pending', 'creation never auto-processes a transfer');

    // CAS claim: exactly one processor wins; success verifies then completes.
    const processed = await payouts.processPayout(created.id);
    assert.equal(processed.status, 'completed');
    assert.equal(paystack.initiateCalls, 1);
    const storedAfterFirst = await payoutRepo.findOne({ where: { id: created.id } });
    assert.equal(storedAfterFirst?.status, PayoutStatus.COMPLETED,
      `DB status after finalize must be completed, got ${storedAfterFirst?.status} version=${storedAfterFirst?.version}`);
    try {
      const again = await payouts.processPayout(created.id);
      assert.fail(`second processPayout resolved instead of rejecting: status=${again.status} id=${again.id} initiateCalls=${paystack.initiateCalls}`);
    } catch (error: any) {
      if (error instanceof assert.AssertionError) throw error;
      const status = typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
      assert.ok(status === 409 || status === 400, `expected 409/400, got ${status}: ${error?.message}`);
    }
    assert.equal(paystack.initiateCalls, 1, 'no double-send after completion');

    // Pending verification stays processing and is not retryable as new.
    const second = await payouts.createPayout(provider.id, { amount: 10000 } as any);
    paystack.mode = 'pending';
    const pendingResult = await payouts.processPayout(second.id);
    assert.equal(pendingResult.status, 'processing');
    const callsAfterPending = paystack.initiateCalls;
    await assert.rejects(payouts.processPayout(second.id));
    assert.equal(paystack.initiateCalls, callsAfterPending, 'unknown/pending transfer is never re-initiated');
    paystack.mode = 'success';

    // Facade transfer flow: maker-checker through the kernel, then execution.
    async function seedStaff(email: string) {
      const user = await seedUser(email, BizRole.ADMIN);
      await source.query('INSERT INTO staff_role_definitions(role_key,label) VALUES ($1,$1) ON CONFLICT DO NOTHING', ['finance']);
      await source.query('INSERT INTO staff_security_state(user_id,mfa_enrolled) VALUES ($1,true)', [user.id]);
      await source.query("INSERT INTO staff_role_assignments(user_id,role_key) VALUES ($1,'finance')", [user.id]);
      await source.query(
        `INSERT INTO staff_role_permissions(role_key,permission_key)
         SELECT 'finance', unnest(array['billing.admin.payout.request','billing.admin.payout.approve'])
         ON CONFLICT DO NOTHING`,
      );
      const sessionId = randomUUID();
      await source.query(
        `INSERT INTO staff_sessions(id,user_id,credential_fingerprint)
         SELECT $1,id,encode(sha256(convert_to(password_hash,'UTF8')),'hex') FROM users WHERE id=$2`,
        [sessionId, user.id],
      );
      return { userId: user.id, sessionId, accessGeneration: 1, accessRevision: 1, sessionVersion: 1 };
    }
    const maker = await seedStaff('maker@example.com');
    const checker = await seedStaff('checker@example.com');

    const third = await payouts.createPayout(provider.id, { amount: 10000 } as any);
    const requested = await finance.requestPayoutTransfer(third.id, maker, randomUUID());
    assert.equal(requested.operation.status, 'pending_approval');
    await assert.rejects(
      finance.decideOperation(requested.operation.id, 'approve', requested.operation.version, maker),
      (e: any) => e.getStatus() === 403,
    );
    await finance.decideOperation(requested.operation.id, 'approve', requested.operation.version, checker);
    const callsBefore = paystack.initiateCalls;
    await finance.executeOperation(requested.operation.id);
    assert.equal(paystack.initiateCalls, callsBefore + 1);
    const storedThird = await payoutRepo.findOne({ where: { id: third.id } });
    assert.equal(storedThird!.status, PayoutStatus.COMPLETED);

    // Re-requesting a payout whose operation already completed is a conflict, not a new send.
    await assert.rejects(
      finance.requestPayoutTransfer(third.id, maker, randomUUID()),
      (e: any) => e.getStatus() === 409,
    );
    assert.equal(paystack.initiateCalls, callsBefore + 1);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminIntegrationsService } from '../../src/contexts/ops/admin/application/services/admin-integrations.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { OPERATION_ENTITIES } from '../../src/infrastructure/operations/operations.module';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';

const ENTITIES = [...OPERATION_ENTITIES, AuditLog, User, RefreshToken, Profile, ProviderProfile, VerificationRequest];

async function seedOperation(source: any, status: string) {
  const id = randomUUID();
  await source.query(
    `INSERT INTO admin_operation_requests
       (id, kind, scope, requester_id, target_type, target_id, target_version, reason, payload, payload_hash, status, version, expires_at)
     VALUES ($1, 'finance.payout_transfer', $2, $3, 'payout', $4, 1, 'test', '{}'::jsonb, $5, $6, 1, now() + interval '1 hour')`,
    [id, `scope-${id}`, randomUUID(), randomUUID(), 'a'.repeat(64), status],
  );
  return id;
}

async function seedOutbox(source: any, operationId: string, status: string, leaseExpired = true) {
  const id = randomUUID();
  await source.query(
    `INSERT INTO outbox_events (id, operation_id, topic, payload, status, lease_token, lease_expires_at, attempts, created_at, updated_at)
     VALUES ($1, $2, 'operation.execute', $3::jsonb, $4, $5, $6, 0, now(), now())`,
    [
      id,
      operationId,
      JSON.stringify({ operationId, externalReference: 'ref-1' }),
      status,
      status === 'leased' ? randomUUID() : null,
      status === 'leased' ? new Date(Date.now() + (leaseExpired ? -60000 : 60000)) : null,
    ],
  );
  return id;
}

test('PostgreSQL integration events: evidence reads and guarded retries only', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const service = new AdminIntegrationsService(source, new AuditWriterService());
    const actorUser = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'ops@example.com', passwordHash: 'x', role: 'admin' as any,
      status: 'active' as any, emailVerified: true,
    } as any) as unknown as User);
    const actor = { userId: actorUser.id };

    const approvedOp = await seedOperation(source, 'approved');
    const unknownOp = await seedOperation(source, 'unknown');
    const pendingOp = await seedOperation(source, 'pending_approval');
    const succeededOp = await seedOperation(source, 'succeeded');

    const stuckApproved = await seedOutbox(source, approvedOp, 'leased', true);
    const stuckUnknown = await seedOutbox(source, unknownOp, 'leased', true);
    const pendingApprovalEvent = await seedOutbox(source, pendingOp, 'pending');
    const deliveredSucceeded = await seedOutbox(source, succeededOp, 'delivered');
    const secondApprovedOp = await seedOperation(source, 'approved');
    const activeLease = await seedOutbox(source, secondApprovedOp, 'leased', false);

    const gatewayId = randomUUID();
    await source.query(
      `INSERT INTO gateway_events (id, provider, event_id_hash, operation_id, payload_hash)
       VALUES ($1, 'paystack', $2, $3, $4)`,
      [gatewayId, 'b'.repeat(64), approvedOp, 'c'.repeat(64)],
    );

    // Reads expose eligibility honestly and never leak raw payloads.
    const stuckView = await service.getEvent('outbox_event', stuckApproved);
    assert.equal(stuckView.canRetry, true);
    const activeView = await service.getEvent('outbox_event', activeLease);
    assert.equal(activeView.canRetry, false);
    const gatewayView = await service.getEvent('gateway_event', gatewayId) as any;
    assert.equal(gatewayView.canRetry, false);
    assert.equal(gatewayView.eventIdHash, 'b'.repeat(64));
    assert.ok(!JSON.stringify(gatewayView).includes('payload'));

    const list = await service.listEvents({ page: 1, limit: 20 });
    assert.equal(list.meta.total, 6);
    assert.ok(list.data.some((e: any) => e.id === gatewayId && e.kind === 'gateway_event'));

    // Gateway receipts are evidence: retry is refused with an explanation.
    await assert.rejects(
      service.retryEvent('gateway_event', gatewayId, actor),
      (e: any) => e.getStatus() === 422,
    );

    // Unknown financial outcomes reconcile; they are never re-dispatched.
    await assert.rejects(
      service.retryEvent('outbox_event', stuckUnknown, actor),
      (e: any) => e.getStatus() === 422,
    );

    // Retry cannot bypass approval.
    await assert.rejects(
      service.retryEvent('outbox_event', pendingApprovalEvent, actor),
      (e: any) => e.getStatus() === 409,
    );

    // Completed operations have nothing to retry.
    await assert.rejects(
      service.retryEvent('outbox_event', deliveredSucceeded, actor),
      (e: any) => e.getStatus() === 409,
    );

    // A live lease is respected.
    await assert.rejects(
      service.retryEvent('outbox_event', activeLease, actor),
      (e: any) => e.getStatus() === 409,
    );

    // The one eligible case: expired lease on an approved operation requeues exactly once.
    const retried = await service.retryEvent('outbox_event', stuckApproved, actor) as any;
    assert.equal(retried.status, 'pending');
    assert.equal(retried.attempts, 1);
    await assert.rejects(
      service.retryEvent('outbox_event', stuckApproved, actor),
      (e: any) => e.getStatus() === 409,
      'second retry no longer has an expired lease',
    );

    const audits = await source.query(
      `SELECT count(*)::int AS c FROM audit_logs WHERE action = 'integration_retry_requested'`,
    );
    assert.equal(audits[0].c, 1);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

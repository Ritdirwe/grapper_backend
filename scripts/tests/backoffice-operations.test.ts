import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { AdminOperationService } from '../../src/infrastructure/operations/application/services/admin-operation.service';
import { IdempotencyService } from '../../src/infrastructure/operations/application/services/idempotency.service';
import { OutboxService } from '../../src/infrastructure/operations/application/services/outbox.service';
import { AdminOperationRequest } from '../../src/infrastructure/operations/domain/entities/admin-operation-request.entity';
import { IdempotencyRecord } from '../../src/infrastructure/operations/domain/entities/idempotency-record.entity';
import { OutboxEvent } from '../../src/infrastructure/operations/domain/entities/outbox-event.entity';
import { GatewayEvent } from '../../src/infrastructure/operations/domain/entities/gateway-event.entity';
import { AddBackofficeOperations1786400000000 } from '../../src/infrastructure/database/migrations/1786400000000-AddBackofficeOperations';
import { createTestDataSource } from './helpers/disposable-database';
import {
  canonicalPayloadHash,
  assertOperationTransition,
} from '../../src/infrastructure/operations/domain/operation-rules';

test('operation payload hash is stable across object key order, but binds reason and target version', () => {
  const first = { reason: 'Reviewed evidence', targetVersion: 2, amountMinor: '100', nested: { b: 2, a: 1 } };
  const second = { nested: { a: 1, b: 2 }, amountMinor: '100', targetVersion: 2, reason: 'Reviewed evidence' };
  assert.equal(canonicalPayloadHash(first), canonicalPayloadHash(second));
  assert.notEqual(canonicalPayloadHash(first), canonicalPayloadHash({ ...first, targetVersion: 3 }));
  assert.notEqual(canonicalPayloadHash(first), canonicalPayloadHash({ ...first, reason: 'Different evidence' }));
});

test('unknown outcomes cannot be retried, cancelled, or approved; terminal results cannot change', () => {
  assertOperationTransition('approved', 'executing');
  assertOperationTransition('executing', 'unknown');
  assertOperationTransition('unknown', 'succeeded');
  for (const next of ['executing', 'approved', 'cancelled'] as const) {
    assert.throws(() => assertOperationTransition('unknown', next), /Invalid operation transition/);
  }
  assert.throws(() => assertOperationTransition('succeeded', 'failed'), /Invalid operation transition/);
});

test('payloads reject lossy JSON rather than allowing hash/persistence disagreement', () => {
  for (const input of [{ value: undefined }, { value: NaN }, { value: Infinity }, { value: -0 }, new Date(), [,,]]) {
    assert.throws(() => canonicalPayloadHash(input));
  }
  const cyclic: any = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalPayloadHash(cyclic));
});

test('operation persistence refuses nontransactional writes before invoking adapters', async () => {
  const service = new AdminOperationService(
    { write: async () => { throw new Error('must not audit'); } },
    { authorize: async () => { throw new Error('must not authorize'); } } as any,
    new IdempotencyService(), new OutboxService(),
  );
  await assert.rejects(service.request({} as any, {} as any, { userId: randomUUID() }), /caller active transaction/);
});

test('runtime calls cannot omit expected versions or pass a nonfinal completion status', async () => {
  const service = new AdminOperationService({} as any, {} as any, new IdempotencyService(), new OutboxService());
  const transaction = { queryRunner: { isTransactionActive: true } } as any;
  await assert.rejects(service.decide(transaction, randomUUID(), undefined as any, 'approve',
    { userId: randomUUID() }), /Expected version is required/);
  await assert.rejects(service.complete(transaction, randomUUID(), 1, 'unknown' as any, {},
    { userId: null }, randomUUID()), /Invalid final operation outcome/);
});

test('durable kernel transactions, maker-checker, idempotency and leases', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async t => {
  const source = await createTestDataSource(
    [AdminOperationRequest, IdempotencyRecord, OutboxEvent, GatewayEvent],
    [AddBackofficeOperations1786400000000],
  );
  try {
    await source.runMigrations();
    // Test-only adapter simulates the audited domain write inside the exact same transaction.
    await source.query('CREATE TABLE operation_test_audit (event_key text PRIMARY KEY)');
    const audit = { write: async (manager, event) => {
      await manager.query('INSERT INTO operation_test_audit(event_key) VALUES ($1)', [event.eventKey]);
    } };
    const policy = {
      authorize: async () => {},
      revalidate: async (_manager, operation) => {
        if (operation.targetVersion !== 7) throw new Error('stale source version');
      },
      verifyOutcome: async (_manager, _operation, _outcome, evidence) => {
        if (evidence !== 'verified-by-test-adapter') throw new Error('unverified result');
      },
    };
    const service = new AdminOperationService(audit, policy, new IdempotencyService(), new OutboxService());
    const maker = { userId: randomUUID() };
    const checker = { userId: randomUUID() };
    const worker = { userId: null };
    const command = (key = randomUUID()) => ({
      kind: 'test.refund', scope: `test:${maker.userId}`, idempotencyKey: key,
      targetType: 'test-source', targetId: randomUUID(), targetVersion: 7,
      reason: 'Evidence checked', payload: { amountMinor: '100', currency: 'NGN' },
      expiresAt: new Date(Date.now() + 3600000),
    });
    const request = input => source.transaction(manager => service.request(manager, input, maker));
    await t.test('competing same-key requests return one durable operation and one audit', async () => {
      const input = command();
      const [a, b] = await Promise.all([request(input), request(input)]);
      assert.equal(a.operation.id, b.operation.id);
      assert.equal(Number(a.replay) + Number(b.replay), 1);
      const [auditCount] = await source.query(
        'SELECT count(*) FROM operation_test_audit WHERE event_key LIKE $1', [`${a.operation.id}:%`],
      );
      assert.equal(auditCount.count, '1');
      await assert.rejects(request({ ...input, reason: 'Changed reason' }), /different command/);
      await assert.rejects(request({ ...input, payload: { amountMinor: '200', currency: 'NGN' } }), /different command/);
      await assert.rejects(request({ ...input, targetId: randomUUID() }), /different command/);
      await assert.rejects(request({ ...input, targetVersion: 8 }), /different command/);
      // Scope is caller/owner supplied and authorization adapter must enforce it.
      const isolated = await request({ ...input, scope: 'other-authorized-scope' });
      assert.notEqual(isolated.operation.id, a.operation.id);
    });
    await t.test('domain rollback removes operation, idempotency and audit atomically', async () => {
      const input = command();
      let id: string;
      await assert.rejects(source.transaction(async manager => {
        const result = await service.request(manager, input, maker);
        id = result.operation.id;
        throw new Error('domain rollback');
      }), /domain rollback/);
      assert.equal(await source.getRepository(AdminOperationRequest).countBy({ id }), 0);
      const [row] = await source.query('SELECT count(*) FROM operation_test_audit WHERE event_key LIKE $1', [`${id}:%`]);
      assert.equal(row.count, '0');
      assert.equal((await request(input)).replay, false);
    });
    await t.test('self approval and stale versions fail; reservation and outbox roll back together', async () => {
      const { operation } = await request(command());
      await assert.rejects(source.transaction(m => service.decide(m, operation.id, 1, 'approve', maker)), /requester/);
      const approved = await source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker));
      assert.equal(approved.status, 'approved');
      await assert.rejects(source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker)), /version/);
      await assert.rejects(source.transaction(async m => {
        await service.reserve(m, operation.id, approved.version, worker);
        throw new Error('rollback reservation');
      }), /rollback reservation/);
      assert.equal(await source.getRepository(OutboxEvent).countBy({ operationId: operation.id }), 0);
      assert.equal((await source.getRepository(AdminOperationRequest).findOneByOrFail({ id: operation.id })).status, 'approved');
      const reserved = await source.transaction(m => service.reserve(m, operation.id, approved.version, worker));
      assert.equal(reserved.status, 'executing');
      assert.ok(reserved.externalReference);
      await assert.rejects(source.transaction(m => service.reserve(m, operation.id, reserved.version, worker)), /transition/);
      const claim = await source.transaction(m => service.claim(m, worker, 30000));
      assert.equal(claim!.operation.id, operation.id);
      await source.transaction(m => service.markUnknown(m, operation.id,
        claim!.operation.version, claim!.event.leaseToken!, worker));
    });
    await t.test('stale targets cannot dispatch after approval', async () => {
      const { operation } = await request({ ...command(), targetVersion: 6 });
      const approved = await source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker));
      await assert.rejects(source.transaction(m => service.reserve(m, operation.id, approved.version, worker)), /stale source/);
      assert.equal(await source.getRepository(OutboxEvent).countBy({ operationId: operation.id }), 0);
    });
    await t.test('two claimers get one lease; expired dispatch becomes unknown and cannot dispatch again', async () => {
      const { operation: requested } = await request(command());
      const approved = await source.transaction(m => service.decide(m, requested.id, 1, 'approve', checker));
      await source.transaction(m => service.reserve(m, requested.id, approved.version, worker));
      const claims = await Promise.all([
        source.transaction(m => service.claim(m, worker, 30000)),
        source.transaction(m => service.claim(m, worker, 30000)),
      ]);
      assert.equal(claims.filter(Boolean).length, 1);
      const claim = claims.find(Boolean)!;
      const { operation, event } = claim;
      await assert.rejects(source.transaction(m => service.complete(m, operation.id, operation.version,
        'succeeded', 'unverified', worker, event.leaseToken!)), /unverified/);
      await source.query("UPDATE outbox_events SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [event.id]);
      await assert.rejects(source.transaction(m => service.complete(m, operation.id, operation.version,
        'succeeded', 'verified-by-test-adapter', worker, event.leaseToken!)), /lease/);
      const unknown = await source.transaction(m => service.expireLease(m, operation.id, worker));
      assert.equal(unknown.status, 'unknown');
      assert.equal(await source.transaction(m => service.claim(m, worker, 30000)), null);
      await assert.rejects(source.transaction(m => service.cancel(m, unknown.id, unknown.version, 'Stop it', maker)), /transition/);
      const done = await source.transaction(m => service.reconcile(m, unknown.id, unknown.version,
        'succeeded', 'verified-by-test-adapter', worker));
      assert.equal(done.status, 'succeeded');
      assert.equal(done.externalReference, operation.externalReference);
      await assert.rejects(source.transaction(m => service.reconcile(m, done.id, done.version,
        'failed', 'verified-by-test-adapter', worker)), /transition/);
    });
    await t.test('audit failures roll back all kernel writes', async () => {
      const failing = new AdminOperationService({ write: async () => { throw new Error('audit unavailable'); } },
        policy, new IdempotencyService(), new OutboxService());
      const input = command();
      await assert.rejects(source.transaction(m => failing.request(m, input, maker)), /audit unavailable/);
      const result = await request(input);
      assert.equal(result.replay, false);
      const approved = await source.transaction(m => service.decide(m, result.operation.id, 1, 'approve', checker));
      await assert.rejects(source.transaction(m => failing.reserve(m, approved.id, approved.version, worker)), /audit unavailable/);
      const afterFailure = await source.getRepository(AdminOperationRequest).findOneByOrFail({ id: approved.id });
      assert.equal(afterFailure.status, 'approved');
      assert.equal(afterFailure.externalReference, null);
      assert.equal(await source.getRepository(OutboxEvent).countBy({ operationId: approved.id }), 0);
    });
    await t.test('rejected, cancelled and expired requests cannot reserve execution', async () => {
      const rejected = (await request(command())).operation;
      await assert.rejects(source.transaction(m => service.decide(m, rejected.id, 1, 'reject', checker)), /reason/);
      const decision = await source.transaction(m => service.decide(m, rejected.id, 1, 'reject', checker, 'Insufficient evidence'));
      assert.equal(decision.status, 'rejected');
      await assert.rejects(source.transaction(m => service.reserve(m, rejected.id, decision.version, worker)), /transition/);
      const cancelled = (await request(command())).operation;
      const cancellation = await source.transaction(m => service.cancel(m, cancelled.id, 1, 'No longer required', maker));
      assert.equal(cancellation.status, 'cancelled');
      await assert.rejects(source.transaction(m => service.reserve(m, cancelled.id, cancellation.version, worker)), /transition/);
      const expiringInput = { ...command(), expiresAt: new Date(Date.now() + 1000) };
      const expired = (await request(expiringInput)).operation;
      // Advance only the test transaction's wait; no global clock or existing production state is changed.
      await source.query('SELECT pg_sleep(1.1)');
      await assert.rejects(source.transaction(m => service.decide(m, expired.id, 1, 'approve', checker)), /expired/);
      const expiry = await source.transaction(m => service.expireApproval(m, expired.id, 1, worker));
      assert.equal(expiry.status, 'expired');
      const replay = await request(expiringInput);
      assert.equal(replay.replay, true);
      assert.equal(replay.operation.id, expired.id);
      assert.equal(replay.operation.status, 'expired');
    });
    await t.test('competing approvers cannot both approve the same version', async () => {
      const { operation } = await request(command());
      const results = await Promise.allSettled([
        source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker)),
        source.transaction(m => service.decide(m, operation.id, 1, 'approve', { userId: randomUUID() })),
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    });
    await t.test('competing reservations create exactly one external reference and execution outbox', async () => {
      const { operation } = await request(command());
      const approved = await source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker));
      const results = await Promise.allSettled([
        source.transaction(m => service.reserve(m, approved.id, approved.version, worker)),
        source.transaction(m => service.reserve(m, approved.id, approved.version, worker)),
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.filter(result => result.status === 'rejected').length, 1);
      assert.equal(await source.getRepository(OutboxEvent).countBy({ operationId: operation.id }), 1);
      const stored = await source.getRepository(AdminOperationRequest).findOneByOrFail({ id: operation.id });
      const claim = await source.transaction(m => service.claim(m, worker, 30000));
      assert.equal(claim!.operation.externalReference, stored.externalReference);
      await source.transaction(m => service.complete(m, operation.id, claim!.operation.version,
        'failed', 'verified-by-test-adapter', worker, claim!.event.leaseToken!));
    });
    await t.test('database prohibits mutating approved payload or external reference', async () => {
      const { operation } = await request(command());
      const approved = await source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker));
      await assert.rejects(source.query(
        "UPDATE admin_operation_requests SET payload='{}'::jsonb WHERE id=$1", [approved.id],
      ), /immutable/);
      const reserved = await source.transaction(m => service.reserve(m, approved.id, approved.version, worker));
      await assert.rejects(source.query(
        'UPDATE admin_operation_requests SET external_reference=$1 WHERE id=$2', [randomUUID(), reserved.id],
      ), /immutable/);
      const claim = await source.transaction(m => service.claim(m, worker, 30000));
      assert.equal(claim!.operation.id, operation.id);
      const done = await source.transaction(m => service.complete(m, operation.id, claim!.operation.version,
        'succeeded', 'verified-by-test-adapter', worker, claim!.event.leaseToken!));
      assert.equal(done.status, 'succeeded');
      await assert.rejects(source.transaction(m => service.complete(m, operation.id, done.version,
        'succeeded', 'verified-by-test-adapter', worker, claim!.event.leaseToken!)), /no longer active/);
    });
    await t.test('explicit transport timeout retains reference for reconciliation, never a new call', async () => {
      const { operation } = await request(command());
      const approved = await source.transaction(m => service.decide(m, operation.id, 1, 'approve', checker));
      const reserved = await source.transaction(m => service.reserve(m, approved.id, approved.version, worker));
      const claim = await source.transaction(m => service.claim(m, worker, 30000));
      const unknown = await source.transaction(m => service.markUnknown(m, operation.id,
        claim!.operation.version, claim!.event.leaseToken!, worker));
      assert.equal(unknown.status, 'unknown');
      assert.equal(unknown.externalReference, reserved.externalReference);
      assert.equal(await source.transaction(m => service.claim(m, worker, 30000)), null);
    });
    await t.test('current permissions are required even for a valid idempotent replay', async () => {
      const input = command();
      const { operation } = await request(input);
      const denied = new AdminOperationService(audit, {
        ...policy, authorize: async () => { throw new Error('permission revoked'); },
      }, new IdempotencyService(), new OutboxService());
      await assert.rejects(source.transaction(m => denied.request(m, input, maker)), /permission revoked/);
      await assert.rejects(source.transaction(m => denied.decide(m, operation.id, 1, 'approve', checker)), /permission revoked/);
      assert.equal((await source.getRepository(AdminOperationRequest).findOneByOrFail({ id: operation.id })).version, 1);
    });
  } finally {
    await source.destroy();
  }
});

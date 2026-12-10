import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { StaffOperationService } from '../../src/common/authz/application/services/staff-operation.service';
import { StaffOperationPolicyService, staffOperationTarget } from '../../src/common/authz/application/services/staff-operation-policy.service';
import { createTestDataSource } from './helpers/disposable-database';
import { OPERATION_ENTITIES } from '../../src/infrastructure/operations/operations.module';
import { AddBackofficeOperations1786400000000 } from '../../src/infrastructure/database/migrations/1786400000000-AddBackofficeOperations';
import { AddBoundedStaffAccess1786500000000 } from '../../src/infrastructure/database/migrations/1786500000000-AddBoundedStaffAccess';
import { AddStaffMfaRequirement1787100000000 } from '../../src/infrastructure/database/migrations/1787100000000-AddStaffMfaRequirement';
import { AdminOperationService } from '../../src/infrastructure/operations/application/services/admin-operation.service';
import { IdempotencyService } from '../../src/infrastructure/operations/application/services/idempotency.service';
import { OutboxService } from '../../src/infrastructure/operations/application/services/outbox.service';
import { StaffAccessService } from '../../src/common/authz/application/services/staff-access.service';
import { StaffOperationAuditAdapter } from '../../src/infrastructure/operations/adapters/staff-operation-audit.adapter';
import { randomUUID } from 'node:crypto';
import type { StaffOperationCommand } from '../../src/common/authz/application/services/staff-operation-policy.service';
import { AdminStaffChangeRequestsController } from '../../src/contexts/ops/admin/presentation/admin-staff-change-requests.controller';

test('protected staff adapter requires an active caller transaction and a durable operation id', async () => {
  const service = new StaffOperationService({} as any, {} as any, new StaffOperationPolicyService());
  await assert.rejects(service.assertAndConsume({} as any, {} as any), /caller active transaction/);
});

test('role-key operation target mapping is stable, UUID shaped and separate from user targets', () => {
  const command: any = { kind: 'staff.permissions.set', targetId: 'finance' };
  assert.equal(staffOperationTarget(command), staffOperationTarget({ ...command }));
  assert.match(staffOperationTarget(command), /^[a-f0-9-]{36}$/);
  assert.notEqual(staffOperationTarget(command), staffOperationTarget({ ...command, targetId: 'owner' }));
});

test('staff change controller derives actor/session only from verified request context', async () => {
  let captured: any;
  const controller = new AdminStaffChangeRequestsController({
    request: async (_command, _key, actor) => { captured = actor; },
  } as any);
  const trusted = { userId: randomUUID(), sessionId: randomUUID(), accessGeneration: 1 };
  await controller.request({
    kind: 'staff.roles.set', targetId: randomUUID(), reason: 'Reviewed',
    expectedRevision: 0, values: ['owner'], actorId: randomUUID(), sessionId: randomUUID(),
  } as any, 'key', { staff: trusted, id: randomUUID() } as any);
  assert.equal(captured.userId, trusted.userId);
  assert.equal(captured.sessionId, trusted.sessionId);
  assert.equal(captured.accessGeneration, trusted.accessGeneration);
});

test('staff approvals bind exact durable sessions and atomically consume in protected grants', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async t => {
  const source = await createTestDataSource(OPERATION_ENTITIES, [AddBackofficeOperations1786400000000]);
  const maker = { userId: randomUUID(), sessionId: randomUUID(), accessGeneration: 1 };
  const checker = { userId: randomUUID(), sessionId: randomUUID(), accessGeneration: 1 };
  try {
    await source.runMigrations();
    await source.query(`CREATE TABLE users (
      id uuid PRIMARY KEY, status varchar NOT NULL DEFAULT 'active', banned_at timestamptz,
      password_hash text NOT NULL DEFAULT 'test-password-hash-v1',
      suspended_until timestamptz, email_verified boolean NOT NULL DEFAULT true,
      must_reset_password boolean NOT NULL DEFAULT false
    )`);
    const runner = source.createQueryRunner();
    try { await new AddBoundedStaffAccess1786500000000().up(runner);
    try { await new AddStaffMfaRequirement1787100000000().up(runner); } finally { /* idempotent local schema */ } }
    finally { await runner.release(); }
    await source.query(`CREATE TABLE staff_sessions (
      id uuid PRIMARY KEY,user_id uuid NOT NULL,access_revision integer NOT NULL DEFAULT 1,
      access_generation integer NOT NULL DEFAULT 1,
      credential_fingerprint varchar(64) NOT NULL,
      session_version integer NOT NULL DEFAULT 1,expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour',
      revoked_at timestamptz,last_mfa_at timestamptz DEFAULT now()
    )`);
    await source.query('CREATE TABLE staff_operation_test_audit(event_key text PRIMARY KEY, metadata jsonb)');
    for (const actor of [maker, checker]) {
      await source.query('INSERT INTO users(id) VALUES ($1)', [actor.userId]);
      await source.query('INSERT INTO staff_security_state(user_id,mfa_enrolled) VALUES ($1,true)', [actor.userId]);
      await source.query("INSERT INTO staff_role_assignments(user_id,role_key) VALUES ($1,'owner')", [actor.userId]);
      await source.query(`INSERT INTO staff_sessions(id,user_id,credential_fingerprint)
        SELECT $1,id,encode(sha256(convert_to(password_hash,'UTF8')),'hex') FROM users WHERE id=$2`,
      [actor.sessionId, actor.userId]);
    }
    const writer = { write: async (manager, event) => {
      await manager.query('INSERT INTO staff_operation_test_audit(event_key,metadata) VALUES ($1,$2)',
        [event.eventKey, JSON.stringify(event.metadata)]);
    } };
    const policy = new StaffOperationPolicyService();
    const kernel = new AdminOperationService(new StaffOperationAuditAdapter(writer), policy,
      new IdempotencyService(), new OutboxService());
    const operations = new StaffOperationService(source, kernel, policy);
    const access = new StaffAccessService(source, writer, operations);
    const newCommand = async (): Promise<StaffOperationCommand> => {
      const targetId = randomUUID();
      await source.query('INSERT INTO users(id) VALUES ($1)', [targetId]);
      return { kind: 'staff.roles.set', targetId, expectedRevision: 0, reason: 'Reviewed owner onboarding', values: ['owner'] };
    };
    const approved = async (command: StaffOperationCommand) => {
      const created = await operations.request(command, randomUUID(), maker);
      return operations.decide(created.operation.id, created.operation.version, 'approve', checker);
    };
    const consume = (command: StaffOperationCommand, id: string) => source.transaction(manager =>
      operations.assertAndConsume(manager, {
        ...command, actorId: maker.userId, actorSessionId: maker.sessionId,
        actorAccessGeneration: maker.accessGeneration, operationId: id,
      }));

    await t.test('scoped replay returns one operation and does not expose session evidence', async () => {
      const command = await newCommand();
      const key = randomUUID();
      const [a, b] = await Promise.all([operations.request(command, key, maker), operations.request(command, key, maker)]);
      assert.equal(a.operation.id, b.operation.id);
      assert.equal(Number(a.replay) + Number(b.replay), 1);
      assert.equal('payload' in a.operation, false);
      assert.equal('sessionId' in a.operation, false);
      await assert.rejects(operations.request({ ...command, reason: 'Different' }, key, maker), /different command/);
      await assert.rejects(operations.decide(a.operation.id, 1, 'approve', maker), /requester/i);
      await assert.rejects(operations.request(command, randomUUID(), { userId: maker.userId }), /session/i);
    });
    await t.test('only the two staff kinds are accepted; no external handlers can execute them', async () => {
      const command = await newCommand();
      await assert.rejects(operations.request({ ...command, kind: 'billing.refund' } as any, randomUUID(), maker), /Unsupported/);
      const op = await approved(command);
      await assert.rejects(source.transaction(manager => kernel.reserve(manager, op.id, op.version, maker)), /external execution/);
      assert.equal((await source.query('SELECT count(*) FROM outbox_events WHERE operation_id=$1', [op.id]))[0].count, '0');
    });
    await t.test('exact actor, kind, reason, values, revision and target are bound', async () => {
      const command = await newCommand();
      const op = await approved(command);
      for (const changed of [
        { ...command, reason: 'Different' }, { ...command, values: ['finance'] },
        { ...command, expectedRevision: 1 }, { ...command, targetId: randomUUID() },
      ]) await assert.rejects(consume(changed, op.id), /exact command/);
      await assert.rejects(source.transaction(manager => operations.assertAndConsume(manager,
        { ...command, operationId: op.id, actorId: checker.userId, actorSessionId: checker.sessionId,
          actorAccessGeneration: checker.accessGeneration })), /exact command/);
      await assert.rejects(source.transaction(manager => operations.assertAndConsume(manager,
        { ...command, operationId: op.id, actorId: maker.userId })), /exact command/);
      await assert.rejects(source.transaction(manager => operations.assertAndConsume(manager,
        { ...command, operationId: op.id, actorId: maker.userId, actorSessionId: randomUUID() })), /exact command/);
      await consume(command, op.id);
      await assert.rejects(consume(command, op.id), /transition/);
    });
    await t.test('checker evidence is server-derived and append-only, and approval is version-fenced', async () => {
      const command = await newCommand();
      const created = await operations.request(command, randomUUID(), maker);
      const outcomes = await Promise.allSettled([
        operations.decide(created.operation.id, 1, 'approve', checker),
        operations.decide(created.operation.id, 1, 'approve', checker),
      ]);
      assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
      const [evidence] = await source.query('SELECT * FROM staff_operation_approvals WHERE operation_id=$1', [created.operation.id]);
      assert.equal(evidence.checker_id, checker.userId);
      assert.equal(evidence.session_id, checker.sessionId);
      assert.equal(evidence.access_generation, checker.accessGeneration);
      await assert.rejects(source.query('UPDATE staff_operation_approvals SET session_id=$1 WHERE operation_id=$2',
        [maker.sessionId, created.operation.id]), /append-only/);
    });
    await t.test('domain audit failure rolls consumption back; retry atomically applies the grant once', async () => {
      const command = await newCommand();
      const op = await approved(command);
      const failing = new StaffAccessService(source, { write: async () => { throw new Error('domain audit failed'); } }, operations);
      const change = {
        actorId: maker.userId, actorSessionId: maker.sessionId, actorAccessGeneration: maker.accessGeneration,
        actorAccessRevision: 1, actorSessionVersion: 1,
        userId: command.targetId, roles: command.values,
        reason: command.reason, expectedRevision: 0, operationId: op.id,
      };
      await assert.rejects(failing.setUserRoles(change), /domain audit failed/);
      assert.equal((await source.query('SELECT status FROM admin_operation_requests WHERE id=$1', [op.id]))[0].status, 'approved');
      assert.equal((await source.query('SELECT count(*) FROM staff_security_state WHERE user_id=$1', [command.targetId]))[0].count, '0');
      assert.equal((await source.query("SELECT count(*) FROM staff_operation_test_audit WHERE metadata->>'action'='consume' AND metadata->>'operationId'=$1",
        [op.id]))[0].count, '0');
      await access.setUserRoles(change);
      assert.equal((await source.query('SELECT status FROM admin_operation_requests WHERE id=$1', [op.id]))[0].status, 'succeeded');
      assert.equal((await source.query("SELECT state FROM staff_role_assignments WHERE user_id=$1 AND role_key='owner'", [command.targetId]))[0].state, 'active');
      await assert.rejects(access.setUserRoles(change), /revision/);
    });
    await t.test('revoked checker, stale checker revision and expired checker MFA prohibit consumption', async () => {
      const command = await newCommand();
      const op = await approved(command);
      await source.query("UPDATE staff_role_assignments SET state='revoked',revoked_at=now() WHERE user_id=$1", [checker.userId]);
      await assert.rejects(consume(command, op.id), /Current authorized owner/);
      await source.query("UPDATE staff_role_assignments SET state='active',revoked_at=NULL WHERE user_id=$1", [checker.userId]);
      await source.query('UPDATE staff_security_state SET access_revision=access_revision+1 WHERE user_id=$1', [checker.userId]);
      await assert.rejects(consume(command, op.id), /Current authorized owner/);
      await source.query('UPDATE staff_security_state SET access_revision=access_revision-1 WHERE user_id=$1', [checker.userId]);
      await source.query("UPDATE staff_sessions SET last_mfa_at=now()-interval '6 minutes' WHERE id=$1", [checker.sessionId]);
      // A different fresh session cannot refresh the approved checker's evidence.
      await source.query(`INSERT INTO staff_sessions(id,user_id,credential_fingerprint)
        SELECT $1,id,encode(sha256(convert_to(password_hash,'UTF8')),'hex') FROM users WHERE id=$2`,
      [randomUUID(), checker.userId]);
      await assert.rejects(consume(command, op.id), /Current authorized owner/);
      await source.query('UPDATE staff_sessions SET last_mfa_at=now() WHERE id=$1', [checker.sessionId]);
      await consume(command, op.id);
    });
    await t.test('stale target and revoked durable sessions cannot approve or consume', async () => {
      const command = await newCommand();
      const created = await operations.request(command, randomUUID(), maker);
      await source.query('INSERT INTO staff_security_state(user_id) VALUES ($1)', [command.targetId]);
      await assert.rejects(operations.decide(created.operation.id, 1, 'approve', checker), /Stale staff target/);
      const second = await newCommand();
      const op = await approved(second);
      await source.query('UPDATE staff_sessions SET revoked_at=now() WHERE id=$1', [checker.sessionId]);
      await assert.rejects(consume(second, op.id), /Current authorized owner/);
      await source.query('UPDATE staff_sessions SET revoked_at=NULL WHERE id=$1', [checker.sessionId]);
      await source.query('UPDATE staff_sessions SET revoked_at=now() WHERE id=$1', [maker.sessionId]);
      await assert.rejects(consume(second, op.id), /Current authorized owner/);
      await source.query('UPDATE staff_sessions SET revoked_at=NULL WHERE id=$1', [maker.sessionId]);
    });
    await t.test('recovery sessions with no TOTP proof and missing granular grants cannot approve', async () => {
      const command = await newCommand();
      const created = await operations.request(command, randomUUID(), maker);
      await source.query('UPDATE staff_sessions SET last_mfa_at=NULL WHERE id=$1', [checker.sessionId]);
      await assert.rejects(operations.decide(created.operation.id, 1, 'approve', checker), /Current authorized owner/);
      await source.query('UPDATE staff_sessions SET last_mfa_at=now() WHERE id=$1', [checker.sessionId]);
      // Removing the effective owner grant is authoritative, despite the owner role name.
      await source.query("DELETE FROM staff_role_permissions WHERE role_key='owner' AND permission_key='ops.staff.roles.assign'");
      await assert.rejects(operations.decide(created.operation.id, 1, 'approve', checker), /Current authorized owner/);
      await source.query("INSERT INTO staff_role_permissions(role_key,permission_key) VALUES ('owner','ops.staff.roles.assign')");
    });
    await t.test('role-key permissions use revision binding and the same protected consume contract', async () => {
      const command: StaffOperationCommand = {
        kind: 'staff.permissions.set', targetId: 'support', expectedRevision: 1,
        values: ['ops.support.ticket.read', 'billing.admin.refund.approve'], reason: 'Separate approval grant reviewed',
      };
      const op = await approved(command);
      await access.setRolePermissions({
        actorId: maker.userId, actorSessionId: maker.sessionId, actorAccessGeneration: maker.accessGeneration,
        actorAccessRevision: 1, actorSessionVersion: 1,
        roleKey: 'support', expectedRevision: 1,
        permissions: command.values, reason: command.reason, operationId: op.id,
      });
      assert.equal((await source.query("SELECT access_revision FROM staff_role_definitions WHERE role_key='support'"))[0].access_revision, 2);
      assert.equal((await source.query('SELECT status FROM admin_operation_requests WHERE id=$1', [op.id]))[0].status, 'succeeded');
    });
    await t.test('rejection requires a different authorized owner and records no approval evidence', async () => {
      const command = await newCommand();
      const created = await operations.request(command, randomUUID(), maker);
      const rejected = await operations.decide(created.operation.id, 1, 'reject', checker, 'Evidence insufficient');
      assert.equal(rejected.status, 'rejected');
      await assert.rejects(consume(command, rejected.id), /transition/);
      assert.equal((await source.query('SELECT count(*) FROM staff_operation_approvals WHERE operation_id=$1', [rejected.id]))[0].count, '0');
    });
    await t.test('checker and requester generation rotation invalidates old durable approval evidence', async () => {
      const first = await newCommand();
      const checked = await approved(first);
      await source.query('UPDATE staff_sessions SET access_generation=access_generation+1 WHERE id=$1', [checker.sessionId]);
      checker.accessGeneration += 1;
      await assert.rejects(consume(first, checked.id), /Current authorized owner/);

      const second = await newCommand();
      const accepted = await approved(second);
      const pendingCommand = await newCommand();
      const pending = await operations.request(pendingCommand, randomUUID(), maker);
      const oldGeneration = maker.accessGeneration;
      await source.query('UPDATE staff_sessions SET access_generation=access_generation+1 WHERE id=$1', [maker.sessionId]);
      maker.accessGeneration += 1;
      await assert.rejects(consume(second, accepted.id), /exact command/);
      // Even an internal caller presenting the old generation cannot use now-stale maker evidence.
      await assert.rejects(source.transaction(manager => operations.assertAndConsume(manager, {
        ...second, actorId: maker.userId, actorSessionId: maker.sessionId,
        actorAccessGeneration: oldGeneration, operationId: accepted.id,
      })), /Current authorized owner/);
      await assert.rejects(operations.decide(pending.operation.id, 1, 'approve', checker), /Current authorized owner/);
      await assert.rejects(operations.request(await newCommand(), randomUUID(),
        { ...maker, accessGeneration: oldGeneration }), /Current authorized owner/);
      // A newly requested operation using both current generations is valid.
      const freshCommand = await newCommand();
      const fresh = await approved(freshCommand);
      await consume(freshCommand, fresh.id);
    });
    await t.test('password changes invalidate checker approval and maker request credentials without revision changes', async () => {
      const first = await newCommand();
      const checked = await approved(first);
      await source.query("UPDATE users SET password_hash='test-password-hash-v2' WHERE id=$1", [checker.userId]);
      await assert.rejects(consume(first, checked.id), /Current authorized owner/);
      // Simulate a new authenticated session, never rewrite the credential snapshot on an old session.
      checker.sessionId = randomUUID();
      checker.accessGeneration = 1;
      await source.query(`INSERT INTO staff_sessions(id,user_id,credential_fingerprint)
        SELECT $1,id,encode(sha256(convert_to(password_hash,'UTF8')),'hex') FROM users WHERE id=$2`,
      [checker.sessionId, checker.userId]);
      await assert.rejects(consume(first, checked.id), /Current authorized owner/);
      const second = await newCommand();
      const accepted = await approved(second);
      const pending = await operations.request(await newCommand(), randomUUID(), maker);
      await source.query("UPDATE users SET password_hash='test-password-hash-v2' WHERE id=$1", [maker.userId]);
      await assert.rejects(consume(second, accepted.id), /Current authorized owner/);
      await assert.rejects(operations.decide(pending.operation.id, 1, 'approve', checker), /Current authorized owner/);
      await assert.rejects(operations.request(await newCommand(), randomUUID(), maker), /Current authorized owner/);
    });
  } finally {
    await source.query(`DROP TABLE IF EXISTS staff_operation_test_audit,staff_sessions,staff_security_state,
      staff_role_assignments,staff_role_permissions,staff_role_definitions,users CASCADE`);
    await source.destroy();
  }
});

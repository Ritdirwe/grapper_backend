import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { StaffAccessService } from '../../src/common/authz/application/services/staff-access.service';
import { createTestDataSource } from './helpers/disposable-database';
import { AddBoundedStaffAccess1786500000000 } from '../../src/infrastructure/database/migrations/1786500000000-AddBoundedStaffAccess';
import { AddStaffMfaRequirement1787100000000 } from '../../src/infrastructure/database/migrations/1787100000000-AddStaffMfaRequirement';
import { randomUUID } from 'node:crypto';
import { Reflector } from '@nestjs/core';
import { StaffAccessGuard } from '../../src/common/guards/staff-access.guard';
import { StaffPermissionsGuard } from '../../src/common/guards/staff-permissions.guard';
import { StaffPermissions } from '../../src/common/decorators/staff-permissions.decorator';
import { VERIFIED_STAFF_SESSION } from '../../src/shared/contracts/staff-session.contract';

test('staff guards reject business JWTs and require fresh verified staff capabilities', async () => {
  class Controller {}
  StaffPermissions('ops.support.ticket.read')(Controller);
  const request: any = { user: { id: 'legacy-admin', role: 'admin' } };
  const execution: any = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => function handler() {},
    getClass: () => Controller,
  };
  const staff = {
    userId: 'explicit-staff', roles: ['support'], permissions: ['ops.support.ticket.read'],
    accessRevision: 1, sessionVersion: 1, requiresMfa: false,
  };
  let current = staff;
  let reads = 0;
  const service: any = { getContext: async () => { reads++; return current; } };
  const access = new StaffAccessGuard(service);
  const permissions = new StaffPermissionsGuard(new Reflector(), service);
  await assert.rejects(access.canActivate(execution), /staff/i);
  await assert.rejects(permissions.canActivate(execution), /staff/i);
  assert.equal(reads, 0);
  request[VERIFIED_STAFF_SESSION] = true;
  request.staff = { ...staff };
  assert.equal(await access.canActivate(execution), true);
  assert.equal(await permissions.canActivate(execution), true);
  // Neither the verified marker nor a previously populated request grants a cached capability.
  current = { ...staff, permissions: [] };
  await assert.rejects(permissions.canActivate(execution), /permission/i);
  current = { ...staff, requiresMfa: true };
  await assert.rejects(access.canActivate(execution), /MFA/i);
});

test('staff membership never falls back to a legacy admin business role', async () => {
  const source = { manager: { query: async () => [] } };
  const service = new StaffAccessService(source as any);
  await assert.rejects(service.getContext('legacy-admin'), /staff/i);
});

test('PostgreSQL staff access: explicit membership, fresh revisions, escalation, last-owner concurrency and startup preservation', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([]);
  const ownerId = randomUUID();
  const providerId = randomUUID();
  const adminId = randomUUID();
  try {
    await source.query(`CREATE TABLE users (
      id uuid PRIMARY KEY, role varchar NOT NULL, status varchar NOT NULL DEFAULT 'active',
      password_hash varchar NOT NULL DEFAULT 'fixture-credential',
      banned_at timestamptz, suspended_until timestamptz,
      email_verified boolean NOT NULL DEFAULT true, must_reset_password boolean NOT NULL DEFAULT false
    )`);
    await source.query('INSERT INTO users(id, role) VALUES ($1, $2), ($3, $4), ($5, $6)',
      [ownerId, 'user', providerId, 'provider', adminId, 'admin']);
    const runner = source.createQueryRunner();
    try { await new AddBoundedStaffAccess1786500000000().up(runner); await new AddStaffMfaRequirement1787100000000().up(runner); }
    finally { await runner.release(); }
    const service = new StaffAccessService(source);
    for (const id of [ownerId, providerId, adminId]) {
      await assert.rejects(service.getContext(id), /staff/i);
    }
    // Explicit fixture provisioning is not an exposed application provisioning path.
    await source.query('INSERT INTO staff_security_state(user_id) VALUES ($1), ($2)', [ownerId, providerId]);
    await source.query(`INSERT INTO staff_role_assignments(user_id, role_key) VALUES ($1, 'owner'), ($2, 'support')`,
      [ownerId, providerId]);
    const first = await service.getContext(providerId);
    assert.deepEqual(first.roles, ['support']);
    assert.ok(first.permissions.includes('ops.support.ticket.reply'));
    assert.ok(!first.permissions.includes('ops.staff.roles.assign'));
    await source.query("UPDATE users SET status = 'suspended' WHERE id = $1", [providerId]);
    await assert.rejects(service.getContext(providerId), /staff/i);
    await source.query("UPDATE users SET status = 'active' WHERE id = $1", [providerId]);
    await source.query("UPDATE staff_role_assignments SET state = 'revoked', revoked_at = now() WHERE user_id = $1", [providerId]);
    await assert.rejects(service.getContext(providerId, {
      accessRevision: first.accessRevision, sessionVersion: first.sessionVersion,
    }), /staff/i);
    const events: any[] = [];
    const mutable = new StaffAccessService(source, {
      write: async (_manager: any, event: any) => { events.push(event); },
    });
    await source.query(`CREATE TABLE staff_sessions (
      id uuid PRIMARY KEY, user_id uuid NOT NULL, access_revision integer NOT NULL,
      session_version integer NOT NULL, access_generation integer NOT NULL DEFAULT 1, revoked_at timestamptz,
      credential_fingerprint varchar NOT NULL,
      expires_at timestamptz NOT NULL, last_mfa_at timestamptz NOT NULL
    )`);
    await source.query('UPDATE staff_security_state SET mfa_enrolled = true WHERE user_id = $1', [ownerId]);
    const ownerSessionId = randomUUID();
    await source.query(`INSERT INTO staff_sessions
      (id, user_id, access_revision, session_version, expires_at, last_mfa_at, credential_fingerprint)
      SELECT $1, id, 1, 1, now() + interval '1 hour', now(),
        encode(sha256(convert_to(password_hash, 'UTF8')), 'hex') FROM users WHERE id = $2`,
      [ownerSessionId, ownerId]);
    const actorSession = {
      actorSessionId: ownerSessionId, actorAccessRevision: 1, actorSessionVersion: 1,
      actorAccessGeneration: 1,
    };
    await assert.rejects(mutable.setUserRoles({
      ...actorSession, actorAccessRevision: 99,
      actorId: ownerId, userId: providerId, roles: ['support'],
      expectedRevision: 1, reason: 'Stale actor cannot onboard',
    }), /staff/i);
    await source.query('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [ownerSessionId]);
    await assert.rejects(mutable.setRolePermissions({
      ...actorSession, actorId: ownerId, roleKey: 'support', permissions: [],
      expectedRevision: 1, reason: 'Revoked actor cannot change matrix',
    }), /session/i);
    await assert.rejects(mutable.revokeSessions({
      ...actorSession, actorId: ownerId, userId: providerId,
      expectedRevision: 1, reason: 'Revoked actor cannot revoke another session',
    }), /session/i);
    await source.query(`UPDATE staff_sessions SET revoked_at = NULL,
      last_mfa_at = now() - interval '6 minutes' WHERE id = $1`, [ownerSessionId]);
    await assert.rejects(mutable.setUserRoles({
      ...actorSession, actorId: ownerId, userId: providerId, roles: ['support'],
      expectedRevision: 1, reason: 'Old MFA cannot authorize mutation',
    }), /session|MFA/i);
    await source.query('UPDATE staff_sessions SET last_mfa_at = now() WHERE id = $1', [ownerSessionId]);
    // Simulate a valid boundary check followed by revocation while the command
    // waits for the staff-mutation lock. Execution must not reuse that old proof.
    for (const invalidate of ['session', 'revision', 'generation', 'password']) {
      const locker = source.createQueryRunner();
      await locker.connect();
      await locker.startTransaction();
      try {
        await locker.query('SELECT pg_advisory_xact_lock(1196573008)');
        const pending = mutable.setUserRoles({
          ...actorSession, actorId: ownerId, userId: providerId, roles: ['support'],
          expectedRevision: 1, reason: 'Queued command must recheck actor',
        });
        const rejected = assert.rejects(pending, /staff|session/i);
        if (invalidate === 'session') {
          await source.query('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [ownerSessionId]);
        } else if (invalidate === 'revision') {
          await source.query('UPDATE staff_security_state SET access_revision = access_revision + 1 WHERE user_id = $1', [ownerId]);
        } else if (invalidate === 'generation') {
          await source.query('UPDATE staff_sessions SET access_generation = access_generation + 1 WHERE id = $1', [ownerSessionId]);
        } else {
          await source.query("UPDATE users SET password_hash = 'rotated-credential' WHERE id = $1", [ownerId]);
        }
        await locker.commitTransaction();
        await rejected;
      } finally {
        if (locker.isTransactionActive) await locker.rollbackTransaction();
        await locker.release();
      }
      // Explicit fixture restoration only; not an application grant/reset path.
      await source.query('UPDATE staff_sessions SET revoked_at = NULL, access_generation = 1 WHERE id = $1', [ownerSessionId]);
      await source.query('UPDATE staff_security_state SET access_revision = 1 WHERE user_id = $1', [ownerId]);
      await source.query("UPDATE users SET password_hash = 'fixture-credential' WHERE id = $1", [ownerId]);
    }
    assert.equal(events.length, 0, 'Rejected queued actor proofs must not emit mutation audit');
    await mutable.setUserRoles({
      ...actorSession,
      actorId: ownerId, userId: providerId, roles: ['support'],
      expectedRevision: 1, reason: 'Explicit support onboarding',
    });
    const granted = await service.getContext(providerId);
    assert.equal(granted.accessRevision, 2);
    assert.equal(events.length, 1);
    await assert.rejects(mutable.setUserRoles({
      actorId: providerId, userId: providerId, roles: ['owner'],
      expectedRevision: 2, reason: 'Self escalation',
    }), /owner|permission|self/i);
    await assert.rejects(mutable.setUserRoles({
      actorId: ownerId, userId: adminId, roles: ['owner'],
      expectedRevision: 0, reason: 'Protected owner grant', operationId: randomUUID(),
    }), /operation/i);
    await mutable.revokeSessions({
      actorId: ownerId, userId: providerId, expectedRevision: 2,
      reason: 'Invalidate old support sessions',
    });
    await assert.rejects(service.getContext(providerId, {
      accessRevision: granted.accessRevision, sessionVersion: granted.sessionVersion,
    }), /staff/i);
    const reauthenticated = await service.getContext(providerId);
    assert.equal(reauthenticated.sessionVersion, 2);
    await mutable.setRolePermissions({
      actorId: ownerId, roleKey: 'support', permissions: ['ops.support.ticket.read'],
      expectedRevision: 1, reason: 'Narrow support grant',
    });
    await assert.rejects(service.getContext(providerId, {
      accessRevision: reauthenticated.accessRevision, sessionVersion: reauthenticated.sessionVersion,
    }), /staff/i);
    const narrowed = await service.getContext(providerId);
    assert.deepEqual(narrowed.permissions, ['ops.support.ticket.read']);
    // Failed audit must roll the revision and membership mutation back with the caller.
    const failingAudit = new StaffAccessService(source, {
      write: async () => { throw new Error('audit unavailable'); },
    });
    await assert.rejects(failingAudit.revokeSessions({
      actorId: ownerId, userId: providerId, expectedRevision: narrowed.accessRevision,
      reason: 'Must roll back without audit',
    }), /audit unavailable/);
    assert.deepEqual(await service.getContext(providerId), narrowed);
    await mutable.setUserRoles({
      actorId: ownerId, userId: providerId, roles: [],
      expectedRevision: narrowed.accessRevision, reason: 'Revoke support responsibility',
    });
    await assert.rejects(service.getContext(providerId, {
      accessRevision: granted.accessRevision, sessionVersion: granted.sessionVersion,
    }), /staff/i);
    await assert.rejects(mutable.setRolePermissions({
      actorId: ownerId, roleKey: 'support',
      permissions: ['ops.support.ticket.read', 'billing.admin.refund.approve'],
      expectedRevision: 2, reason: 'Protected approval capability',
    }), /operation/i);
    await source.query("DELETE FROM staff_role_permissions WHERE role_key = 'owner' AND permission_key = 'billing.admin.refund.approve'");
    await assert.rejects(mutable.setRolePermissions({
      actorId: ownerId, roleKey: 'support', permissions: ['billing.admin.refund.approve'],
      expectedRevision: 2, reason: 'Owner cannot manufacture missing approval grant',
    }), /does not possess/i);
    // Add a second owner explicitly (test fixture only), then race opposing removals.
    await source.query('INSERT INTO staff_security_state(user_id) VALUES ($1)', [adminId]);
    await source.query("INSERT INTO staff_role_assignments(user_id, role_key) VALUES ($1, 'owner')", [adminId]);
    const outcomes = await Promise.allSettled([
      mutable.setUserRoles({
        actorId: ownerId, userId: adminId, roles: [], expectedRevision: 1, reason: 'Remove owner B',
      }),
      mutable.setUserRoles({
        actorId: adminId, userId: ownerId, roles: [], expectedRevision: 1, reason: 'Remove owner A',
      }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const [remaining] = await source.query("SELECT user_id FROM staff_role_assignments WHERE role_key = 'owner' AND state = 'active'");
    await assert.rejects(mutable.setUserRoles({
      actorId: remaining.user_id, userId: remaining.user_id, roles: [],
      expectedRevision: 1, reason: 'Attempt last owner removal',
    }), /last usable/i);
    // No startup assignment regrant or reviewed matrix overwrite.
    await source.query("DELETE FROM staff_role_permissions WHERE role_key = 'owner'");
    await service.onModuleInit();
    assert.deepEqual((await service.getContext(remaining.user_id)).permissions, []);
    await assert.rejects(service.getContext(providerId), /staff/i);
    assert.equal((await source.query('SELECT role FROM users WHERE id = $1', [providerId]))[0].role, 'provider');
  } finally {
    await source.query('DROP TABLE IF EXISTS staff_sessions, staff_security_state, staff_role_assignments, staff_role_permissions, staff_role_definitions, users CASCADE');
    await source.destroy();
  }
});

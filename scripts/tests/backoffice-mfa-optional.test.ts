import 'reflect-metadata';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { StaffMfaAdapter } from '../../src/contexts/identity/infrastructure/staff-mfa.adapter';
import { AdminAuthService } from '../../src/contexts/identity/application/services/admin-auth.service';
import { StaffAccessService } from '../../src/common/authz/application/services/staff-access.service';
import { StaffAuthentication1786600000000 } from '../../src/infrastructure/database/migrations/1786600000000-StaffAuthentication';
import { createTestDataSource } from './helpers/disposable-database';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';

test('private PostgreSQL: optional MFA (global switch x per-account flag), enroll-self, owner toggle', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([]);
  const schema = `mfaopt_${randomUUID().replace(/-/g, '')}`;
  const runner = source.createQueryRunner();
  const userId = randomUUID();
  const ownerId = randomUUID();
  const passwordHash = 'test-credential-v1';
  const mfa = new StaffMfaAdapter();
  try {
    await runner.connect();
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`SET search_path TO "${schema}"`);
    await runner.query(`
      CREATE TABLE users(id uuid PRIMARY KEY, password_hash text NOT NULL DEFAULT 'test-credential-v1',
        status text DEFAULT 'active', banned_at timestamptz,
        suspended_until timestamptz, must_reset_password boolean DEFAULT false, email_verified boolean DEFAULT true);
      CREATE TABLE staff_security_state(user_id uuid PRIMARY KEY REFERENCES users(id),
        access_revision integer DEFAULT 1, session_version integer DEFAULT 1,
        mfa_enrolled boolean DEFAULT false, mfa_required boolean DEFAULT false,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE staff_role_assignments(user_id uuid, role_key text, state text);
      CREATE TABLE staff_role_permissions(role_key text, permission_key text);
      CREATE TABLE auth_activities(user_id uuid, action text, metadata jsonb);
    `);
    await runner.query('INSERT INTO users(id) VALUES ($1), ($2)', [userId, ownerId]);
    await runner.query('INSERT INTO staff_security_state(user_id) VALUES ($1), ($2)', [userId, ownerId]);
    await runner.query("INSERT INTO staff_role_assignments VALUES ($1,'support','active'), ($2,'owner','active')", [userId, ownerId]);
    await runner.query("INSERT INTO staff_role_permissions VALUES ('owner','ops.staff.roles.assign')");
    await new StaffAuthentication1786600000000().up(runner);

    const scoped = {
      query: (sql: string, params?: any[]) => source.transaction(async manager => {
        await manager.query(`SET LOCAL search_path TO "${schema}"`);
        return manager.query(sql, params);
      }),
      transaction: (callback: any) => source.transaction(async manager => {
        await manager.query(`SET LOCAL search_path TO "${schema}"`);
        return callback(manager);
      }),
    } as DataSource;

    const auditEvents: any[] = [];
    const fakeAudit = { write: async (_m: any, e: any) => { auditEvents.push(e); } };
    const configOff = new ConfigService({
      STAFF_JWT_SECRET: 's'.repeat(48), STAFF_MFA_ENCRYPTION_KEY: 'ab'.repeat(32), STAFF_MFA_REQUIRED: 'false',
    });
    const configOn = new ConfigService({
      STAFF_JWT_SECRET: 's'.repeat(48), STAFF_MFA_ENCRYPTION_KEY: 'ab'.repeat(32),
    });
    const accessOff = new StaffAccessService(scoped, fakeAudit as any, undefined, configOff);
    const accessOn = new StaffAccessService(scoped, fakeAudit as any, undefined, configOn);
    const authOff = new AdminAuthService(scoped, {
      validateCredentials: async () => ({ id: userId, passwordHash }),
    } as any, accessOff, mfa, new JwtService(), configOff);
    const dto = { email: 'staff@example.test', password: 'unused' };
    const fetchContext = (svc: StaffAccessService) =>
      scoped.transaction(async (m: any) => svc.getContext(userId, {}, m));

    // Global off + per-account off + unenrolled: direct session, no challenge.
    let context = await fetchContext(accessOff);
    assert.equal(context.mfaRequired, false);
    assert.equal(context.requiresMfa, false);
    assert.equal(context.mfaEnrolled, false);
    const direct = await authOff.login(dto);
    assert.equal((direct as any).next, 'authenticated');
    assert.ok((direct as any).accessToken);
    assert.equal((await runner.query('SELECT * FROM staff_auth_challenges')).length, 0);
    const directAuth = await authOff.authenticateAccessToken((direct as any).accessToken);
    assert.equal(directAuth.userId, userId);
    assert.equal(directAuth.mfaVerifiedAt, null);
    await assert.rejects(authOff.requireFreshMfa((direct as any).accessToken));

    // Global on (secure default) still requires MFA for the same account.
    const strictContext = await fetchContext(accessOn);
    assert.equal(strictContext.mfaRequired, true);
    assert.equal(strictContext.requiresMfa, true);

    // Voluntary enrollment while optional.
    const enroll = await authOff.enrollSelf((direct as any).accessToken || `Bearer ${(direct as any).accessToken}`);
    assert.match(enroll.otpauthUri, /^otpauth:/);
    const [credential] = await runner.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    const secret = mfa.decrypt(credential.secret_ciphertext, mfa.key('ab'.repeat(32)), userId);
    await assert.rejects(authOff.confirmEnrollSelf(`Bearer ${(direct as any).accessToken}`, '000000'));
    const confirmed = await authOff.confirmEnrollSelf(`Bearer ${(direct as any).accessToken}`, mfa.code(secret));
    assert.ok(confirmed.accessToken);
    assert.equal(confirmed.recoveryCodes?.length, 10);
    context = await fetchContext(accessOff);
    assert.equal(context.mfaEnrolled, true);
    assert.equal((await authOff.authenticateAccessToken(confirmed.accessToken)).mfaVerifiedAt !== null, true);

    // Owner toggles the per-account requirement on: next login is a verify challenge.
    const before = await fetchContext(accessOff);
    await accessOff.setMfaRequirement({
      actorId: ownerId, userId, required: true,
      expectedRevision: before.accessRevision, reason: 'Policy change',
    });
    assert.ok(auditEvents.some((e) => e.targetType === 'staff.mfa_requirement.set'));
    context = await fetchContext(accessOff);
    assert.equal(context.mfaRequired, true);
    assert.equal(context.requiresMfa, false, 'enrolled accounts satisfy the requirement');
    assert.notEqual(context.accessRevision, before.accessRevision, 'revision bumped, old sessions stale');
    const challenged = await authOff.login(dto);
    assert.equal((challenged as any).next, 'mfa_verify');
    assert.equal((challenged as any).accessToken, undefined);

    // Non-owner cannot toggle.
    await assert.rejects(accessOff.setMfaRequirement({
      actorId: userId, userId: ownerId, required: false,
      expectedRevision: 1, reason: 'Self-service downgrade',
    }));

    // Toggle back off: direct login again.
    const current = await fetchContext(accessOff);
    await accessOff.setMfaRequirement({
      actorId: ownerId, userId, required: false,
      expectedRevision: current.accessRevision, reason: 'Optional again',
    });
    const direct2 = await authOff.login(dto);
    assert.equal((direct2 as any).next, 'authenticated');
  } finally {
    await runner.release().catch(() => undefined);
    await source.destroy();
  }
});

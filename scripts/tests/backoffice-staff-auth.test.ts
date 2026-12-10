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
import { AuthService } from '../../src/contexts/identity/application/services/auth.service';

test('RFC6238 SHA1 vectors use the prescribed moving factor and truncation', () => {
  const adapter = new StaffMfaAdapter();
  for (const [seconds, expected] of [
    [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
    [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
  ] as const) {
    assert.equal(adapter.code(Buffer.from('12345678901234567890'), seconds, 8), expected);
  }
});

test('MFA encryption fails closed, authenticates ciphertext and binds it to user', () => {
  const adapter = new StaffMfaAdapter();
  assert.throws(() => adapter.key(undefined));
  assert.throws(() => adapter.key('development-key'));
  const key = adapter.key('ab'.repeat(32));
  const secret = Buffer.from('12345678901234567890');
  const encrypted = adapter.encrypt(secret, key, 'user-a');
  assert.deepEqual(adapter.decrypt(encrypted, key, 'user-a'), secret);
  assert.throws(() => adapter.decrypt(encrypted, key, 'user-b'));
  assert.throws(() => adapter.decrypt(encrypted, adapter.key('cd'.repeat(32)), 'user-a'));
});

test('TOTP verification rejects malformed codes and previously consumed counters', () => {
  const adapter = new StaffMfaAdapter();
  const secret = Buffer.from('12345678901234567890');
  const code = adapter.code(secret, 1234567890);
  const counter = adapter.verify(secret, code, -1, 1234567890);
  assert.equal(counter, Math.floor(1234567890 / 30));
  assert.equal(adapter.verify(secret, code, counter!, 1234567890), null);
  assert.equal(adapter.verify(secret, '123', -1, 1234567890), null);
});

test('ordinary login keeps last-login update, success activity and response after extracting credentials', async () => {
  const user = { id: randomUUID(), email: 'ordinary@example.test', canLogin: () => true };
  const activities: any[] = [];
  const saved: any[] = [];
  const service = new AuthService(
    { findOne: async () => user, save: async value => { saved.push(value); } } as any,
    {} as any, {} as any, {} as any, { verify: async () => true } as any,
    { log: async value => { activities.push(value); } } as any,
    {} as any, {} as any, {} as any, {} as any,
  );
  const response = { accessToken: 'ordinary', refreshToken: 'ordinary-refresh', user: { id: user.id } };
  (service as any).generateAuthResponse = async value => { assert.equal(value, user); return response; };
  const dto = { email: user.email, password: 'password' };
  assert.equal(await service.validateCredentials(dto), user);
  assert.equal(saved.length, 0);
  assert.equal(activities.length, 0);
  assert.equal(await service.login(dto, { ipAddress: '127.0.0.1', userAgent: 'mobile' }), response);
  assert.equal(saved.length, 1);
  assert.ok((user as any).lastLoginAt instanceof Date);
  assert.deepEqual(activities, [{
    action: 'login_success', userId: user.id, email: user.email,
    ipAddress: '127.0.0.1', userAgent: 'mobile',
  }]);
});

test('staff auth rejects missing or shared signing keys before credential or database access', async () => {
  for (const values of [
    {},
    { STAFF_JWT_SECRET: 's'.repeat(48), jwt: { secret: 's'.repeat(48) }, STAFF_MFA_ENCRYPTION_KEY: 'ab'.repeat(32) },
    { STAFF_JWT_SECRET: 's'.repeat(48) },
  ]) {
    const service = new AdminAuthService({} as any, {
      validateCredentials: () => assert.fail('credentials must not execute without secure configuration'),
    } as any, {} as any, new StaffMfaAdapter(), new JwtService(), new ConfigService(values));
    await assert.rejects(service.login({ email: 'staff@example.test', password: 'password' }));
  }
});

test('private PostgreSQL: restricted enrollment, one-use challenges/recovery/refresh and fresh revocation', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([]);
  const schema = `staffauth_${randomUUID().replace(/-/g, '')}`;
  const runner = source.createQueryRunner();
  const userId = randomUUID();
  let totpSeconds = 1234567890;
  let validatedPasswordHash = 'test-credential-v1';
  // Inject a deterministic TOTP clock only; JWT expiration and PostgreSQL time remain real.
  const mfa = new class extends StaffMfaAdapter {
    code(secret: Buffer, seconds = totpSeconds, digits = 6) { return super.code(secret, seconds, digits); }
    verify(secret: Buffer, code: string, after = -1, seconds = totpSeconds) {
      return super.verify(secret, code, after, seconds);
    }
  }();
  try {
    await runner.connect();
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`SET search_path TO "${schema}"`);
    await runner.query(`
      CREATE TABLE users(id uuid PRIMARY KEY, password_hash text NOT NULL DEFAULT 'test-credential-v1',
        status text DEFAULT 'active', banned_at timestamptz,
        suspended_until timestamptz, must_reset_password boolean DEFAULT false, email_verified boolean DEFAULT true);
      CREATE TABLE staff_security_state(user_id uuid PRIMARY KEY REFERENCES users(id),
        access_revision integer DEFAULT 1, session_version integer DEFAULT 1, mfa_enrolled boolean DEFAULT false, mfa_required boolean DEFAULT false);
      CREATE TABLE staff_role_assignments(user_id uuid, role_key text, state text);
      CREATE TABLE staff_role_permissions(role_key text, permission_key text);
      CREATE TABLE auth_activities(user_id uuid, action text, metadata jsonb);
    `);
    await runner.query('INSERT INTO users(id) VALUES ($1)', [userId]);
    await runner.query('INSERT INTO staff_security_state(user_id) VALUES ($1)', [userId]);
    await runner.query("INSERT INTO staff_role_assignments VALUES ($1,'support','active')", [userId]);
    await new StaffAuthentication1786600000000().up(runner);
    // Every real pool transaction selects this test's schema; no application database/config is loaded.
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
    const jwt = new JwtService();
    const config = new ConfigService({ STAFF_JWT_SECRET: 's'.repeat(48), STAFF_MFA_ENCRYPTION_KEY: 'ab'.repeat(32) });
    const service = new AdminAuthService(scoped, {
      validateCredentials: async () => ({ id: userId, passwordHash: validatedPasswordHash }),
    } as any, new StaffAccessService(scoped), mfa, jwt, config);
    const dto = { email: 'staff@example.test', password: 'unused-by-test-double' };
    let login = await service.login(dto);
    assert.equal(login.next, 'mfa_enrollment');
    assert.equal((login as any).accessToken, undefined);
    assert.equal((await runner.query('SELECT * FROM staff_sessions')).length, 0);
    await runner.query("UPDATE staff_auth_challenges SET expires_at = now() - interval '1 second'");
    await assert.rejects(service.enrollment(login.challengeToken));
    login = await service.login(dto);
    await assert.rejects(service.verify(login.challengeToken, '000000'));
    const enrolled = await service.enrollment(login.challengeToken);
    assert.match(enrolled.otpauthUri, /^otpauth:/);
    const [credential] = await runner.query('SELECT * FROM staff_mfa_credentials');
    assert.ok(!credential.secret_ciphertext.includes(enrolled.secret));
    const secret = mfa.decrypt(credential.secret_ciphertext, mfa.key('ab'.repeat(32)), userId);
    const session = await service.verify(login.challengeToken, mfa.code(secret), 'enroll');
    assert.equal(session.accessGeneration, 1);
    const [snapshot] = await runner.query(`SELECT s.credential_fingerprint,
      encode(sha256(convert_to(u.password_hash, 'UTF8')), 'hex') AS sql_fingerprint
      FROM staff_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [session.sessionId]);
    assert.equal(snapshot.credential_fingerprint, mfa.hash(validatedPasswordHash));
    assert.equal(snapshot.sql_fingerprint, snapshot.credential_fingerprint);
    assert.equal((session as any).credentialFingerprint, undefined);
    assert.equal(jwt.decode(session.accessToken).sg, 1);
    assert.equal(session.recoveryCodes?.length, 10);
    assert.equal((await service.authenticateAccessToken(session.accessToken)).userId, userId);
    await assert.rejects(service.verify(login.challengeToken, mfa.code(secret), 'enroll'));
    const ordinary = await jwt.signAsync({ sub: userId }, { secret: 'ordinary-secret' });
    await assert.rejects(service.authenticateAccessToken(ordinary));
    const missingGeneration = await jwt.signAsync({
      sub: userId, sid: session.sessionId, scope: 'staff', ar: 1, sv: 1,
    }, { secret: 's'.repeat(48), audience: 'grapper-backoffice', expiresIn: 300 });
    await assert.rejects(service.authenticateAccessToken(missingGeneration));
    const rotations = await Promise.allSettled([service.refresh(session.refreshToken), service.refresh(session.refreshToken)]);
    assert.equal(rotations.filter(result => result.status === 'fulfilled').length, 1);
    const challenge = await service.login(dto);
    const recoveries = await Promise.allSettled([
      service.verify(challenge.challengeToken, session.recoveryCodes![0], 'recovery'),
      service.verify(challenge.challengeToken, session.recoveryCodes![0], 'recovery'),
    ]);
    assert.equal(recoveries.filter(result => result.status === 'fulfilled').length, 1);
    await assert.rejects(service.authenticateAccessToken(session.accessToken));
    const recovered = recoveries.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<any>;
    assert.equal((await service.authenticateAccessToken(recovered.value.accessToken)).userId, userId);
    const [recoveryState] = await runner.query('SELECT recovery_hashes FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    assert.equal(recoveryState.recovery_hashes.length, 9);
    assert.ok(!recoveryState.recovery_hashes.includes(mfa.hash(session.recoveryCodes![0])));
    assert.equal((await runner.query('SELECT id FROM staff_auth_challenges WHERE consumed_at IS NULL')).length, 0);
    const replayChallenge = await service.login(dto);
    await assert.rejects(service.verify(replayChallenge.challengeToken, session.recoveryCodes![0], 'recovery'));
    assert.equal((await service.authenticateAccessToken(recovered.value.accessToken)).mfaVerifiedAt, null);
    await assert.rejects(service.requireFreshMfa(recovered.value.accessToken));
    const nextCode = mfa.code(secret, totpSeconds + 30);
    await assert.rejects(service.stepUp(ordinary, nextCode));
    await assert.rejects(service.stepUp(recovered.value.accessToken, session.recoveryCodes![1]));
    const [beforeAuditFailure] = await runner.query('SELECT last_counter FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    const [beforeAuditSession] = await runner.query('SELECT access_generation, refresh_hash FROM staff_sessions WHERE id = $1', [recovered.value.sessionId]);
    await runner.query("ALTER TABLE auth_activities ADD CONSTRAINT reject_stepup_audit CHECK (metadata->>'method' <> 'step_up')");
    await assert.rejects(service.stepUp(recovered.value.accessToken, nextCode));
    assert.equal((await service.authenticateAccessToken(recovered.value.accessToken)).mfaVerifiedAt, null);
    const [afterAuditFailure] = await runner.query('SELECT last_counter FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    assert.deepEqual(afterAuditFailure, beforeAuditFailure);
    const [afterAuditSession] = await runner.query('SELECT access_generation, refresh_hash FROM staff_sessions WHERE id = $1', [recovered.value.sessionId]);
    assert.deepEqual(afterAuditSession, beforeAuditSession);
    await runner.query('ALTER TABLE auth_activities DROP CONSTRAINT reject_stepup_audit');
    const beforeStepUp = (await runner.query('SELECT expires_at FROM staff_sessions WHERE id = $1', [recovered.value.sessionId]))[0];
    let authenticationFinished!: () => void;
    let resumePausedRequest!: () => void;
    const authenticated = new Promise<void>(resolve => { authenticationFinished = resolve; });
    const resume = new Promise<void>(resolve => { resumePausedRequest = resolve; });
    const paused = new class extends AdminAuthService {
      async authenticateAccessToken(raw: string) {
        const staff = await super.authenticateAccessToken(raw);
        authenticationFinished();
        await resume;
        return staff;
      }
    }(scoped, {} as any, new StaffAccessService(scoped), mfa, jwt, config);
    // Hold a real request after initial authentication but before its mutating transaction.
    const pausedAttempt = Promise.allSettled([paused.stepUp(recovered.value.accessToken, nextCode)]);
    await authenticated;
    const stepUps = await Promise.allSettled([
      service.stepUp(recovered.value.accessToken, nextCode),
      service.stepUp(recovered.value.accessToken, nextCode),
    ]);
    assert.equal(stepUps.filter(result => result.status === 'fulfilled').length, 1,
      JSON.stringify(stepUps.map(result => result.status === 'rejected' ? String(result.reason) : result.status)));
    const stepped = (stepUps.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
    assert.equal(stepped.accessGeneration, recovered.value.accessGeneration + 1);
    assert.equal(jwt.decode(stepped.accessToken).sg, stepped.accessGeneration);
    resumePausedRequest();
    assert.equal((await pausedAttempt)[0].status, 'rejected');
    await assert.rejects(service.authenticateAccessToken(recovered.value.accessToken));
    await assert.rejects(service.refresh(recovered.value.refreshToken));
    await assert.rejects(service.stepUp(recovered.value.accessToken, nextCode));
    const [replayFailure] = await runner.query('SELECT failed_attempts FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    // The losing concurrent step-up is a stale-generation request, not a new authenticated OTP attempt.
    assert.equal(replayFailure.failed_attempts, 0);
    const parallelFailures = await Promise.allSettled([1, 2, 3, 4].map(() => service.stepUp(stepped.accessToken, nextCode)));
    assert.equal(parallelFailures.filter(result => result.status === 'rejected').length, 4);
    const [retainedFailures] = await runner.query('SELECT failed_attempts FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    assert.equal(retainedFailures.failed_attempts, 4);
    // Reset only this private fixture's attempt count before independently testing challenge exhaustion.
    await runner.query('UPDATE staff_mfa_credentials SET failed_attempts = 0');
    assert.equal((await service.requireFreshMfa(stepped.accessToken)).sessionId, recovered.value.sessionId);
    const afterStepUp = (await runner.query('SELECT expires_at FROM staff_sessions WHERE id = $1', [recovered.value.sessionId]))[0];
    assert.deepEqual(afterStepUp, beforeStepUp);
    await runner.query("UPDATE staff_sessions SET last_mfa_at = now() - interval '6 minutes'");
    await assert.rejects(service.requireFreshMfa(stepped.accessToken));
    const staleRotation = await service.refresh(stepped.refreshToken);
    assert.equal(staleRotation.accessGeneration, stepped.accessGeneration);
    await assert.rejects(service.requireFreshMfa(staleRotation.accessToken));
    const rateChallenge = await service.login(dto);
    for (let index = 0; index < 5; index++) {
      await assert.rejects(service.verify(rateChallenge.challengeToken, '0'.repeat(32), 'recovery'));
    }
    const [attempts] = await runner.query('SELECT attempts FROM staff_auth_challenges WHERE token_hash = $1',
      [mfa.hash(rateChallenge.challengeToken)]);
    assert.equal(attempts.attempts, 5);
    await assert.rejects(service.verify(rateChallenge.challengeToken, session.recoveryCodes![1], 'recovery'));
    const [failed] = await runner.query('SELECT failed_attempts FROM staff_mfa_credentials WHERE user_id = $1', [userId]);
    assert.ok(failed.failed_attempts >= 5);
    await assert.rejects(service.stepUp(staleRotation.accessToken, nextCode));
    await runner.query('UPDATE staff_security_state SET access_revision = access_revision + 1');
    await assert.rejects(service.authenticateAccessToken(staleRotation.accessToken));
    await assert.rejects(service.refresh(staleRotation.refreshToken));
    await assert.rejects(service.stepUp(staleRotation.accessToken, nextCode));
    await runner.query("UPDATE staff_role_assignments SET state = 'revoked'");
    await assert.rejects(service.login(dto));
    assert.equal((await runner.query('SELECT * FROM staff_sessions')).length, 2);
    // Restore only the private fixture's membership/revision/attempt state to isolate password lifecycle.
    await runner.query('UPDATE staff_security_state SET access_revision = 1');
    await runner.query("UPDATE staff_role_assignments SET state = 'active'");
    await runner.query('UPDATE staff_mfa_credentials SET failed_attempts = 0, locked_until = NULL');
    assert.equal((await service.authenticateAccessToken(staleRotation.accessToken)).userId, userId);
    const beforeResetChallenge = await service.login(dto);
    totpSeconds += 60;
    let passwordAuthFinished!: () => void;
    let resumeAfterReset!: () => void;
    const beforeResetAuthenticated = new Promise<void>(resolve => { passwordAuthFinished = resolve; });
    const afterReset = new Promise<void>(resolve => { resumeAfterReset = resolve; });
    const passwordPaused = new class extends AdminAuthService {
      async authenticateAccessToken(raw: string) {
        const staff = await super.authenticateAccessToken(raw);
        passwordAuthFinished();
        await afterReset;
        return staff;
      }
    }(scoped, {} as any, new StaffAccessService(scoped), mfa, jwt, config);
    const beforeResetCounter = (await runner.query('SELECT last_counter FROM staff_mfa_credentials WHERE user_id = $1', [userId]))[0];
    const passwordPausedAttempt = Promise.allSettled([passwordPaused.stepUp(staleRotation.accessToken, mfa.code(secret))]);
    await beforeResetAuthenticated;
    // Ordinary change/reset writes only password_hash: no signing-secret or security revision change.
    await runner.query("UPDATE users SET password_hash = 'test-credential-v2' WHERE id = $1", [userId]);
    resumeAfterReset();
    assert.equal((await passwordPausedAttempt)[0].status, 'rejected');
    assert.deepEqual((await runner.query('SELECT last_counter FROM staff_mfa_credentials WHERE user_id = $1', [userId]))[0], beforeResetCounter);
    await assert.rejects(service.authenticateAccessToken(staleRotation.accessToken));
    await assert.rejects(service.refresh(staleRotation.refreshToken));
    await assert.rejects(service.stepUp(staleRotation.accessToken, mfa.code(secret)));
    await assert.rejects(service.verify(beforeResetChallenge.challengeToken, mfa.code(secret)));
    // Also fence credentials validated immediately before rotation, before creating a challenge.
    await assert.rejects(service.login(dto));
    validatedPasswordHash = 'test-credential-v2';
    const afterResetChallenge = await service.login(dto);
    const afterResetSession = await service.verify(afterResetChallenge.challengeToken, mfa.code(secret));
    assert.equal((await service.authenticateAccessToken(afterResetSession.accessToken)).userId, userId);
    await assert.rejects(service.authenticateAccessToken(staleRotation.accessToken));
  } finally {
    await runner.query('SET search_path TO public');
    await runner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await runner.release();
    await source.destroy();
  }
});

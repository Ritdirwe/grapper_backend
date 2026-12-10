import { ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource, EntityManager } from 'typeorm';
import { randomBytes } from 'crypto';
import { StaffAccessService, StaffContext } from '@common/authz/application/services/staff-access.service';
import { AuthService, AuthRequestContext } from './auth.service';
import { StaffMfaAdapter } from '../../infrastructure/staff-mfa.adapter';
import { LoginDto } from '../dto/auth.dto';
import { AuthActivityAction } from '../../domain/value-objects/auth-activity-action.vo';
import { AUDIT_UUID } from '@shared/utils/audit-redaction';

export interface AuthenticatedStaff extends StaffContext { sessionId: string; accessGeneration: number; mfaVerifiedAt: string | null }
const AUDIENCE = 'grapper-backoffice';

@Injectable()
export class AdminAuthService {
  constructor(
    private readonly source: DataSource,
    private readonly credentials: AuthService,
    private readonly access: StaffAccessService,
    private readonly mfa: StaffMfaAdapter,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private configuration() {
    const secret = this.config.get<string>('STAFF_JWT_SECRET');
    if (!secret || Buffer.byteLength(secret) < 32 ||
      secret === this.config.get<string>('jwt.secret')) {
      throw new ServiceUnavailableException('Dedicated staff signing key is not configured');
    }
    return { secret, key: this.mfa.key(this.config.get<string>('STAFF_MFA_ENCRYPTION_KEY')) };
  }

  private reject(): never { throw new UnauthorizedException('Invalid or expired staff authentication'); }

  /** Atomic, durable fixed-window limiter; executes outside failed authentication transactions. */
  private async rate(key: string, limit: number): Promise<void> {
    const [row] = await this.source.query(`
      INSERT INTO staff_auth_rate_limits(key_hash, window_start, attempts) VALUES ($1, now(), 1)
      ON CONFLICT (key_hash) DO UPDATE SET
        attempts = CASE WHEN staff_auth_rate_limits.window_start < now() - interval '15 minutes'
          THEN 1 ELSE staff_auth_rate_limits.attempts + 1 END,
        window_start = CASE WHEN staff_auth_rate_limits.window_start < now() - interval '15 minutes'
          THEN now() ELSE staff_auth_rate_limits.window_start END
      RETURNING attempts`, [this.mfa.hash(key)]);
    if (row.attempts > limit) this.reject();
  }

  private async current(manager: EntityManager, userId: string, revisions: { accessRevision?: number; sessionVersion?: number } = {}) {
    await manager.query('SELECT user_id FROM staff_security_state WHERE user_id = $1 FOR UPDATE', [userId]);
    return this.access.getContext(userId, revisions, manager);
  }

  private async credentialFingerprint(manager: EntityManager, userId: string): Promise<string> {
    const [user] = await manager.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (typeof user?.password_hash !== 'string' || !user.password_hash.length) this.reject();
    return this.mfa.hash(user.password_hash);
  }

  async login(dto: LoginDto, context?: AuthRequestContext) {
    this.configuration();
    await this.rate(`ip:${context?.ipAddress || 'unknown'}`, 100);
    await this.rate(`login:${dto.email.trim().toLowerCase()}`, 10);
    const user = await this.credentials.validateCredentials(dto, context);
    return this.source.transaction(async manager => {
      const staff = await this.current(manager, user.id);
      const fingerprint = await this.credentialFingerprint(manager, user.id);
      // Fence password rotation between credential verification and session issuance.
      if (typeof user.passwordHash !== 'string' || this.mfa.hash(user.passwordHash) !== fingerprint) this.reject();
      if (!staff.mfaRequired) {
        // Optional-MFA accounts (global switch off and per-account flag off)
        // receive a direct session; sensitive operations still require a
        // fresh TOTP step-up on this session.
        const session = await this.issue(manager, { ...staff, requiresMfa: false }, false, fingerprint);
        await manager.query(`INSERT INTO auth_activities(user_id, action, metadata) VALUES ($1,$2,$3)`,
          [staff.userId, AuthActivityAction.LOGIN_SUCCESS,
            { channel: 'staff', method: 'password_only', sessionId: session.sessionId }]);
        return { ...session, next: 'authenticated' as const };
      }
      const token = randomBytes(32).toString('hex');
      const kind = staff.requiresMfa ? 'enroll' : 'verify';
      await manager.query(`
        INSERT INTO staff_auth_challenges(user_id, token_hash, kind, access_revision, session_version, expires_at, credential_fingerprint)
        VALUES ($1,$2,$3,$4,$5,now() + interval '5 minutes',$6)`,
      [user.id, this.mfa.hash(token), kind, staff.accessRevision, staff.sessionVersion, fingerprint]);
      return { challengeToken: token, next: kind === 'enroll' ? 'mfa_enrollment' : 'mfa_verify', expiresIn: 300 };
    });
  }

  private async challenge(manager: EntityManager, token: string, kind: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) this.reject();
    const [candidate] = await manager.query('SELECT * FROM staff_auth_challenges WHERE token_hash = $1', [this.mfa.hash(token)]);
    if (!candidate) this.reject();
    const staff = await this.current(manager, candidate.user_id, {
      accessRevision: candidate.access_revision, sessionVersion: candidate.session_version,
    });
    const [challenge] = await manager.query('SELECT * FROM staff_auth_challenges WHERE id = $1 FOR UPDATE', [candidate.id]);
    if (!challenge || challenge.kind !== kind || challenge.consumed_at ||
      new Date(challenge.expires_at).getTime() <= Date.now() || challenge.attempts >= 5) this.reject();
    if (challenge.credential_fingerprint !== await this.credentialFingerprint(manager, staff.userId)) this.reject();
    return { challenge, staff };
  }

  async enrollment(token: string) {
    const { key } = this.configuration();
    await this.rate(`challenge:${token}`, 15);
    return this.source.transaction(async manager => {
      const { staff } = await this.challenge(manager, token, 'enroll');
      if (!staff.requiresMfa) this.reject();
      const fresh = randomBytes(20);
      await manager.query(`
        INSERT INTO staff_mfa_credentials(user_id, secret_ciphertext) VALUES ($1,$2)
        ON CONFLICT (user_id) DO NOTHING`, [staff.userId, this.mfa.encrypt(fresh, key, staff.userId)]);
      const [record] = await manager.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1 FOR UPDATE', [staff.userId]);
      if (record.enrolled) this.reject();
      const secret = this.mfa.base32(this.mfa.decrypt(record.secret_ciphertext, key, staff.userId));
      return { secret, otpauthUri: `otpauth://totp/Grapper:${staff.userId}?secret=${secret}&issuer=Grapper&algorithm=SHA1&digits=6&period=30` };
    });
  }

  async verify(token: string, code: string, mode: 'verify' | 'enroll' | 'recovery' = 'verify') {
    const { key } = this.configuration();
    await this.rate(`challenge:${token}`, 15);
    // Invalid attempts must COMMIT: throwing inside the transaction would reset the limit.
    const result = await this.source.transaction(async manager => {
      const { challenge, staff } = await this.challenge(manager, token, mode === 'enroll' ? 'enroll' : 'verify');
      const [record] = await manager.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1 FOR UPDATE', [staff.userId]);
      if (!record || (mode !== 'enroll' && (!record.enrolled || staff.requiresMfa)) ||
        (mode === 'enroll' && (record.enrolled || !staff.requiresMfa))) this.reject();
      if (record.locked_until && new Date(record.locked_until).getTime() > Date.now()) this.reject();
      const recoveryHash = this.mfa.hash(code);
      const counter = mode === 'recovery' ? null : this.mfa.verify(
        this.mfa.decrypt(record.secret_ciphertext, key, staff.userId), code, Number(record.last_counter));
      const valid = mode === 'recovery' ? record.recovery_hashes.includes(recoveryHash) : counter !== null;
      if (!valid) {
        await manager.query('UPDATE staff_auth_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);
        await manager.query(`UPDATE staff_mfa_credentials SET failed_attempts = failed_attempts + 1,
          locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
          WHERE user_id = $1`, [staff.userId]);
        return null;
      }
      const recoveryCodes = mode === 'enroll' ? Array.from({ length: 10 }, () => randomBytes(16).toString('hex')) : undefined;
      await manager.query(`UPDATE staff_mfa_credentials SET enrolled = true, last_counter = COALESCE($2,last_counter),
        recovery_hashes = CASE WHEN $3::text[] IS NOT NULL THEN $3::text[]
          ELSE array_remove(recovery_hashes, $4) END, failed_attempts = 0, locked_until = NULL
        WHERE user_id = $1`, [staff.userId, counter, recoveryCodes?.map(value => this.mfa.hash(value)) ?? null,
        mode === 'recovery' ? recoveryHash : '']);
      if (mode === 'enroll') {
        await manager.query('UPDATE staff_security_state SET mfa_enrolled = true WHERE user_id = $1', [staff.userId]);
      }
      if (mode === 'recovery') {
        await manager.query('UPDATE staff_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [staff.userId]);
      }
      await manager.query('UPDATE staff_auth_challenges SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [staff.userId]);
      const session = await this.issue(manager, { ...staff, requiresMfa: false }, mode !== 'recovery', challenge.credential_fingerprint);
      await manager.query(`INSERT INTO auth_activities(user_id, action, metadata) VALUES ($1,$2,$3)`,
        [staff.userId, AuthActivityAction.LOGIN_SUCCESS,
          { channel: 'staff', method: mode, sessionId: session.sessionId }]);
      return { ...session, ...(recoveryCodes ? { recoveryCodes } : {}) };
    });
    if (!result) this.reject();
    return result;
  }

  private async issue(manager: EntityManager, staff: StaffContext, freshTotp: boolean, fingerprint: string) {
    if (fingerprint !== await this.credentialFingerprint(manager, staff.userId)) this.reject();
    const refreshToken = randomBytes(32).toString('hex');
    const [session] = await manager.query(`
      INSERT INTO staff_sessions(user_id, access_revision, session_version, refresh_hash, expires_at, last_mfa_at, credential_fingerprint)
      VALUES ($1,$2,$3,$4,now() + interval '8 hours', CASE WHEN $5 THEN now() ELSE NULL END,$6) RETURNING id, last_mfa_at, access_generation`,
    [staff.userId, staff.accessRevision, staff.sessionVersion, this.mfa.hash(refreshToken), freshTotp, fingerprint]);
    return { sessionId: session.id, accessGeneration: session.access_generation,
      accessToken: await this.sign(staff, session.id, session.access_generation), refreshToken, expiresIn: 300,
      mfaVerifiedAt: session.last_mfa_at ? new Date(session.last_mfa_at).toISOString() : null };
  }

  private sign(staff: StaffContext, sessionId: string, accessGeneration: number) {
    return this.jwt.signAsync({ sub: staff.userId, sid: sessionId, scope: 'staff',
      ar: staff.accessRevision, sv: staff.sessionVersion, sg: accessGeneration },
    { secret: this.configuration().secret, algorithm: 'HS256', audience: AUDIENCE, expiresIn: 300 });
  }

  async authenticateAccessToken(rawBearer: string): Promise<AuthenticatedStaff> {
    const { secret } = this.configuration();
    let payload: any;
    try { payload = await this.jwt.verifyAsync(rawBearer.replace(/^Bearer /i, ''), {
      secret, algorithms: ['HS256'], audience: AUDIENCE,
    }); } catch { this.reject(); }
    if (payload.scope !== 'staff' || typeof payload.sub !== 'string' || !AUDIT_UUID.test(payload.sub) ||
      !AUDIT_UUID.test(payload.sid || '') ||
      !Number.isInteger(payload.ar) || !Number.isInteger(payload.sv) ||
      !Number.isInteger(payload.sg) || payload.sg < 1) this.reject();
    return this.source.transaction(async manager => {
      const staff = await this.current(manager, payload.sub, { accessRevision: payload.ar, sessionVersion: payload.sv });
      if (staff.requiresMfa) this.reject();
      const [session] = await manager.query(`SELECT id, last_mfa_at, access_generation, credential_fingerprint FROM staff_sessions WHERE id = $1 AND user_id = $2
        AND access_revision = $3 AND session_version = $4 AND access_generation = $5
        AND revoked_at IS NULL AND expires_at > now()`,
      [payload.sid, payload.sub, payload.ar, payload.sv, payload.sg]);
      if (!session) this.reject();
      if (session.credential_fingerprint !== await this.credentialFingerprint(manager, staff.userId)) this.reject();
      return { ...staff, sessionId: session.id, accessGeneration: session.access_generation,
        mfaVerifiedAt: session.last_mfa_at ? new Date(session.last_mfa_at).toISOString() : null };
    });
  }

  /** Voluntary enrollment for authenticated staff whose account does not require MFA. */
  async enrollSelf(rawBearer: string) {
    const initial = await this.authenticateAccessToken(rawBearer);
    const { key } = this.configuration();
    await this.rate(`enrollself:${initial.userId}`, 15);
    return this.source.transaction(async manager => {
      const staff = await this.current(manager, initial.userId, initial);
      if (staff.mfaEnrolled) this.reject();
      const fresh = randomBytes(20);
      await manager.query(`
        INSERT INTO staff_mfa_credentials(user_id, secret_ciphertext) VALUES ($1,$2)
        ON CONFLICT (user_id) DO NOTHING`, [staff.userId, this.mfa.encrypt(fresh, key, staff.userId)]);
      const [record] = await manager.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1 FOR UPDATE', [staff.userId]);
      if (record.enrolled) this.reject();
      const secret = this.mfa.base32(this.mfa.decrypt(record.secret_ciphertext, key, staff.userId));
      return { secret, otpauthUri: `otpauth://totp/Grapper:${staff.userId}?secret=${secret}&issuer=Grapper&algorithm=SHA1&digits=6&period=30` };
    });
  }

  /** Confirm voluntary enrollment; rotates to a fresh MFA session with recovery codes. */
  async confirmEnrollSelf(rawBearer: string, code: string) {
    const initial = await this.authenticateAccessToken(rawBearer);
    const { key } = this.configuration();
    await this.rate(`enrollself:${initial.userId}`, 15);
    const result = await this.source.transaction(async manager => {
      const staff = await this.current(manager, initial.userId, initial);
      if (staff.mfaEnrolled) this.reject();
      const [record] = await manager.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1 FOR UPDATE', [staff.userId]);
      if (!record || record.enrolled || (record.locked_until && new Date(record.locked_until).getTime() > Date.now())) this.reject();
      const counter = this.mfa.verify(this.mfa.decrypt(record.secret_ciphertext, key, staff.userId), code, Number(record.last_counter));
      if (counter === null) {
        await manager.query(`UPDATE staff_mfa_credentials SET failed_attempts = failed_attempts + 1,
          locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
          WHERE user_id = $1`, [staff.userId]);
        return null;
      }
      const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex'));
      await manager.query(`UPDATE staff_mfa_credentials SET enrolled = true, last_counter = $2,
        recovery_hashes = $3::text[], failed_attempts = 0, locked_until = NULL WHERE user_id = $1`,
      [staff.userId, counter, recoveryCodes.map(value => this.mfa.hash(value))]);
      await manager.query('UPDATE staff_security_state SET mfa_enrolled = true WHERE user_id = $1', [staff.userId]);
      const fingerprint = await this.credentialFingerprint(manager, staff.userId);
      await manager.query('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [initial.sessionId]);
      const session = await this.issue(manager, { ...staff, requiresMfa: false, mfaEnrolled: true }, true, fingerprint);
      await manager.query('INSERT INTO auth_activities(user_id, action, metadata) VALUES ($1,$2,$3)',
        [staff.userId, AuthActivityAction.LOGIN_SUCCESS, { channel: 'staff', method: 'enroll_self', sessionId: session.sessionId }]);
      return { ...session, recoveryCodes };
    });
    if (!result) this.reject();
    return result;
  }

  async refresh(token: string) {
    this.configuration();
    if (!/^[a-f0-9]{64}$/.test(token)) this.reject();
    return this.source.transaction(async manager => {
      // Read identity first, then lock security state before the session (same ordering as recovery).
      const [candidate] = await manager.query('SELECT * FROM staff_sessions WHERE refresh_hash = $1', [this.mfa.hash(token)]);
      if (!candidate) this.reject();
      const staff = await this.current(manager, candidate.user_id, {
        accessRevision: candidate.access_revision, sessionVersion: candidate.session_version,
      });
      if (staff.requiresMfa) this.reject();
      const [session] = await manager.query(`SELECT * FROM staff_sessions WHERE id = $1
        AND refresh_hash = $2 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [candidate.id, this.mfa.hash(token)]);
      if (!session) this.reject();
      if (session.credential_fingerprint !== await this.credentialFingerprint(manager, staff.userId)) this.reject();
      const refreshToken = randomBytes(32).toString('hex');
      await manager.query('UPDATE staff_sessions SET refresh_hash = $2 WHERE id = $1', [session.id, this.mfa.hash(refreshToken)]);
      return { sessionId: session.id, accessGeneration: session.access_generation,
        accessToken: await this.sign(staff, session.id, session.access_generation), refreshToken, expiresIn: 300,
        mfaVerifiedAt: session.last_mfa_at ? new Date(session.last_mfa_at).toISOString() : null };
    });
  }

  /** Freshness is session-scoped, read from PostgreSQL, never accepted from JWT/request fields. */
  async requireFreshMfa(rawBearer: string, maxAgeSeconds = 300): Promise<AuthenticatedStaff> {
    if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > 300) {
      throw new Error('Staff MFA freshness must be between 1 and 300 seconds');
    }
    const staff = await this.authenticateAccessToken(rawBearer);
    const age = staff.mfaVerifiedAt ? Date.now() - new Date(staff.mfaVerifiedAt).getTime() : Infinity;
    if (!Number.isFinite(age) || age < 0 || age > maxAgeSeconds * 1000) throw new ForbiddenException('Fresh staff TOTP verification required');
    return staff;
  }

  /** TOTP only. Rotates both credentials without extending permissions or absolute expiry. */
  async stepUp(rawBearer: string, code: string) {
    const initial = await this.authenticateAccessToken(rawBearer);
    const { key } = this.configuration();
    await this.rate(`stepup:${initial.userId}`, 15);
    const result = await this.source.transaction(async manager => {
      const staff = await this.current(manager, initial.userId, initial);
      if (staff.requiresMfa) this.reject();
      const [session] = await manager.query(`SELECT * FROM staff_sessions
        WHERE id = $1 AND user_id = $2 AND access_revision = $3 AND session_version = $4
        AND access_generation = $5 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [initial.sessionId, staff.userId, staff.accessRevision, staff.sessionVersion, initial.accessGeneration]);
      if (!session) this.reject();
      if (session.credential_fingerprint !== await this.credentialFingerprint(manager, staff.userId)) this.reject();
      const [record] = await manager.query('SELECT * FROM staff_mfa_credentials WHERE user_id = $1 FOR UPDATE', [staff.userId]);
      if (!record?.enrolled || (record.locked_until && new Date(record.locked_until).getTime() > Date.now())) this.reject();
      const counter = this.mfa.verify(this.mfa.decrypt(record.secret_ciphertext, key, staff.userId), code, Number(record.last_counter));
      if (counter === null) {
        // Return before rejecting so concurrent failures and replay attempts remain committed.
        await manager.query(`UPDATE staff_mfa_credentials SET failed_attempts = failed_attempts + 1,
          locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
          WHERE user_id = $1`, [staff.userId]);
        return null;
      }
      await manager.query(`UPDATE staff_mfa_credentials SET last_counter = $2, failed_attempts = 0,
        locked_until = NULL WHERE user_id = $1`, [staff.userId, counter]);
      const refreshToken = randomBytes(32).toString('hex');
      await manager.query(`UPDATE staff_sessions SET last_mfa_at = now(),
        access_generation = access_generation + 1, refresh_hash = $2 WHERE id = $1`,
      [session.id, this.mfa.hash(refreshToken)]);
      const [updated] = await manager.query('SELECT last_mfa_at, access_generation FROM staff_sessions WHERE id = $1', [session.id]);
      await manager.query('INSERT INTO auth_activities(user_id, action, metadata) VALUES ($1,$2,$3)',
        [staff.userId, AuthActivityAction.LOGIN_SUCCESS, { channel: 'staff', method: 'step_up', sessionId: session.id }]);
      return { sessionId: session.id, accessGeneration: updated.access_generation,
        accessToken: await this.sign(staff, session.id, updated.access_generation), refreshToken, expiresIn: 300,
        mfaVerifiedAt: new Date(updated.last_mfa_at).toISOString() };
    });
    if (!result) this.reject();
    return result;
  }

  async logout(rawBearer: string): Promise<void> {
    const staff = await this.authenticateAccessToken(rawBearer);
    await this.source.query('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [staff.sessionId]);
  }
}

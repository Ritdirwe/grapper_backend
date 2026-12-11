import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable,
  NotFoundException, OnModuleInit, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import {
  PROTECTED_STAFF_PERMISSIONS, STAFF_PERMISSIONS, STAFF_ROLES,
} from '../../staff-permissions.catalogue';
import {
  STAFF_PROTECTED_OPERATION_KERNEL, StaffProtectedChange, StaffProtectedOperationKernel,
} from '../../staff-protected-operation.contract';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { randomUUID } from 'node:crypto';

export interface StaffSessionRevisions {
  accessRevision?: number;
  sessionVersion?: number;
}

export interface StaffContext {
  userId: string;
  roles: string[];
  permissions: string[];
  accessRevision: number;
  sessionVersion: number;
  /** Effective requirement: global STAFF_MFA_REQUIRED switch OR the per-account flag. */
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  /** True only when MFA must be completed before access (effective requirement and not enrolled). */
  requiresMfa: boolean;
}

export interface StaffMfaRequirementChange {
  actorId: string;
  actorSessionId?: string;
  actorAccessRevision?: number;
  actorSessionVersion?: number;
  actorAccessGeneration?: number;
  userId: string;
  required: boolean;
  expectedRevision: number;
  reason: string;
  requestId?: string;
}

export interface StaffRoleChange {
  actorId: string;
  actorSessionId?: string;
  actorAccessRevision?: number;
  actorSessionVersion?: number;
  actorAccessGeneration?: number;
  userId: string;
  roles: string[];
  /** Zero means no existing security-state record; it does not provision an owner. */
  expectedRevision: number;
  reason: string;
  operationId?: string;
  requestId?: string;
}

export interface StaffPermissionChange {
  actorId: string;
  actorSessionId?: string;
  actorAccessRevision?: number;
  actorSessionVersion?: number;
  actorAccessGeneration?: number;
  roleKey: string;
  permissions: string[];
  expectedRevision: number;
  reason: string;
  operationId?: string;
  requestId?: string;
}

export interface StaffSessionRevocation {
  actorId: string;
  actorSessionId?: string;
  actorAccessRevision?: number;
  actorSessionVersion?: number;
  actorAccessGeneration?: number;
  userId: string;
  expectedRevision: number;
  reason: string;
  requestId?: string;
}

@Injectable()
export class StaffAccessService implements OnModuleInit {
  constructor(
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional() @Inject(STAFF_PROTECTED_OPERATION_KERNEL)
    private readonly protectedOperations?: StaffProtectedOperationKernel,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Global MFA switch. Secure default: required unless explicitly set to false. */
  globalMfaRequired(): boolean {
    const value = this.config?.get<string | boolean>('STAFF_MFA_REQUIRED');
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      return !(normalized === 'false' || normalized === '0' || normalized === 'off');
    }
    return true;
  }

  /** Effective global MFA policy: DB override (`staff.mfa_required`) or env fallback. */
  async isGlobalMfaRequired(): Promise<boolean> {
    try {
      const [row] = await this.source.query(
        `SELECT value FROM admin_general_settings WHERE key = 'staff.mfa_required' LIMIT 1`,
      );
      if (row) {
        if (typeof row.value === 'boolean') return row.value;
        if (typeof row.value === 'string') return row.value.trim().toLowerCase() === 'true';
      }
    } catch {
      // Fallback to env switch if admin_general_settings table is not present.
    }
    return this.globalMfaRequired();
  }

  async onModuleInit(): Promise<void> {
    // Definitions only. Never recreate assignments, or regrant removed matrix entries.
    for (const role of STAFF_ROLES) {
      await this.source.query(
        `INSERT INTO staff_role_definitions(role_key, label) VALUES ($1, $2)
         ON CONFLICT (role_key) DO NOTHING`,
        [role, role[0].toUpperCase() + role.slice(1)],
      );
    }
  }

  /** One fresh database snapshot, never a process-local permission cache. */
  async getContext(
    userId: string,
    session: StaffSessionRevisions = {},
    manager: EntityManager = this.source.manager,
  ): Promise<StaffContext> {
    const [row] = await manager.query(`
      SELECT s.access_revision, s.session_version, s.mfa_enrolled, s.mfa_required,
        array_agg(DISTINCT a.role_key) AS roles,
        COALESCE(array_agg(DISTINCT p.permission_key)
          FILTER (WHERE p.permission_key IS NOT NULL), '{}') AS permissions
      FROM staff_security_state s
      JOIN users u ON u.id = s.user_id
      JOIN staff_role_assignments a ON a.user_id = u.id AND a.state = 'active'
      LEFT JOIN staff_role_permissions p ON p.role_key = a.role_key
      WHERE u.id = $1 AND u.status = 'active'
        AND a.role_key = ANY($2::varchar[])
        AND u.banned_at IS NULL
        AND (u.suspended_until IS NULL OR u.suspended_until <= CURRENT_TIMESTAMP)
        AND u.must_reset_password = false AND u.email_verified = true
      GROUP BY s.user_id, s.access_revision, s.session_version, s.mfa_enrolled, s.mfa_required
    `, [userId, [...STAFF_ROLES]]);
    if (!row ||
      (session.accessRevision !== undefined && session.accessRevision !== row.access_revision) ||
      (session.sessionVersion !== undefined && session.sessionVersion !== row.session_version)) {
      throw new ForbiddenException('Inactive or stale staff access');
    }
    const roles = row.roles.filter((role: string) => (STAFF_ROLES as readonly string[]).includes(role)).sort();
    if (!roles.length) throw new ForbiddenException('No recognized staff membership');
    const globalMfa = await this.isGlobalMfaRequired();
    const mfaRequired = globalMfa || row.mfa_required === true;
    return {
      userId,
      roles,
      permissions: row.permissions.filter((permission: string) =>
        (STAFF_PERMISSIONS as readonly string[]).includes(permission)).sort(),
      accessRevision: row.access_revision,
      sessionVersion: row.session_version,
      mfaRequired,
      mfaEnrolled: row.mfa_enrolled === true,
      requiresMfa: mfaRequired && !row.mfa_enrolled,
    };
  }

  /** No public/bootstrap variant: callers must already be explicit, active staff owners. */
  async setUserRoles(change: StaffRoleChange): Promise<void> {
    const roles = this.validateValues(change.roles, STAFF_ROLES);
    this.validateCommand(change);
    await this.source.transaction(async manager => {
      await this.lockMutations(manager);
      const actor = await this.assertCurrentActor(manager, change);
      this.assertOwner(actor, 'ops.staff.roles.assign');
      const [target] = await manager.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [change.userId]);
      if (!target) throw new NotFoundException('Staff target account not found');
      const [state] = await manager.query('SELECT access_revision FROM staff_security_state WHERE user_id = $1', [change.userId]);
      this.assertRevision(state?.access_revision ?? 0, change.expectedRevision);
      const current: { role_key: string }[] = await manager.query(
        "SELECT role_key FROM staff_role_assignments WHERE user_id = $1 AND state = 'active'", [change.userId]);
      const added = roles.filter(role => !current.some(entry => entry.role_key === role));
      if (change.actorId === change.userId && added.length) {
        throw new ForbiddenException('Self escalation is not allowed');
      }
      if (added.length) {
        const grants: { permission_key: string }[] = await manager.query(
          'SELECT DISTINCT permission_key FROM staff_role_permissions WHERE role_key = ANY($1::varchar[])', [added]);
        this.assertCanGrant(actor, grants.map(row => row.permission_key));
        if (added.includes('owner') || grants.some(row => PROTECTED_STAFF_PERMISSIONS.includes(row.permission_key))) {
          await this.requireProtectedOperation(manager, {
            kind: 'staff.roles.set', actorId: change.actorId, actorSessionId: change.actorSessionId, targetId: change.userId,
            actorAccessGeneration: change.actorAccessGeneration,
            expectedRevision: change.expectedRevision, reason: change.reason,
            values: roles, operationId: change.operationId,
          });
        }
      }
      await manager.query(
        'INSERT INTO staff_security_state(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [change.userId]);
      await manager.query(`
        UPDATE staff_role_assignments SET state = 'revoked', revoked_at = now(), updated_at = now()
        WHERE user_id = $1 AND state = 'active' AND NOT (role_key = ANY($2::varchar[]))
      `, [change.userId, roles]);
      for (const role of added) {
        await manager.query(`
          INSERT INTO staff_role_assignments(user_id, role_key, assigned_by) VALUES ($1, $2, $3)
          ON CONFLICT (user_id, role_key) DO UPDATE SET state = 'active', revoked_at = NULL,
            assigned_by = EXCLUDED.assigned_by, updated_at = now()
        `, [change.userId, role, change.actorId]);
      }
      await this.assertUsableOwner(manager);
      await manager.query(`
        UPDATE staff_security_state SET access_revision = access_revision + 1, updated_at = now()
        WHERE user_id = $1
      `, [change.userId]);
      await this.writeAudit(manager, change, 'staff.roles.set', change.userId, {
        before: current.map(row => row.role_key).sort(), after: roles,
      });
    });
  }

  async setRolePermissions(change: StaffPermissionChange): Promise<void> {
    const permissions = this.validateValues(change.permissions, STAFF_PERMISSIONS);
    this.validateCommand(change);
    if (!(STAFF_ROLES as readonly string[]).includes(change.roleKey)) {
      throw new BadRequestException('Unknown staff role');
    }
    await this.source.transaction(async manager => {
      await this.lockMutations(manager);
      const actor = await this.assertCurrentActor(manager, change);
      this.assertOwner(actor, 'ops.staff.permissions.update');
      const [role] = await manager.query(
        'SELECT access_revision FROM staff_role_definitions WHERE role_key = $1 FOR UPDATE', [change.roleKey]);
      if (!role) throw new NotFoundException('Staff role not found');
      this.assertRevision(role.access_revision, change.expectedRevision);
      const current: { permission_key: string }[] = await manager.query(
        'SELECT permission_key FROM staff_role_permissions WHERE role_key = $1', [change.roleKey]);
      const before = current.map(row => row.permission_key).sort();
      const added = permissions.filter(permission => !before.includes(permission));
      this.assertCanGrant(actor, added);
      if (actor.roles.includes(change.roleKey) && added.length) {
        throw new ForbiddenException('Self escalation through role permissions is not allowed');
      }
      const changed = [...new Set([...before, ...permissions])].filter(permission =>
        before.includes(permission) !== permissions.includes(permission));
      if (change.roleKey === 'owner' || changed.some(permission => PROTECTED_STAFF_PERMISSIONS.includes(permission))) {
        await this.requireProtectedOperation(manager, {
          kind: 'staff.permissions.set', actorId: change.actorId, actorSessionId: change.actorSessionId, targetId: change.roleKey,
          actorAccessGeneration: change.actorAccessGeneration,
          expectedRevision: change.expectedRevision, reason: change.reason,
          values: permissions, operationId: change.operationId,
        });
      }
      await manager.query('DELETE FROM staff_role_permissions WHERE role_key = $1', [change.roleKey]);
      for (const permission of permissions) {
        await manager.query('INSERT INTO staff_role_permissions(role_key, permission_key) VALUES ($1, $2)',
          [change.roleKey, permission]);
      }
      await this.assertUsableOwner(manager);
      await manager.query(`
        UPDATE staff_role_definitions SET access_revision = access_revision + 1 WHERE role_key = $1
      `, [change.roleKey]);
      await manager.query(`
        UPDATE staff_security_state SET access_revision = access_revision + 1, updated_at = now()
        WHERE user_id IN (SELECT user_id FROM staff_role_assignments WHERE role_key = $1 AND state = 'active')
      `, [change.roleKey]);
      await this.writeAudit(manager, change, 'staff.permissions.set', change.roleKey, { before, after: permissions });
    });
  }

  async revokeSessions(change: StaffSessionRevocation): Promise<void> {
    this.validateCommand(change);
    await this.source.transaction(async manager => {
      await this.lockMutations(manager);
      const actor = await this.assertCurrentActor(manager, change);
      this.assertOwner(actor, 'ops.staff.sessions.revoke');
      const [state] = await manager.query(`
        SELECT access_revision, session_version FROM staff_security_state
        WHERE user_id = $1 FOR UPDATE
      `, [change.userId]);
      if (!state) throw new NotFoundException('Staff security state not found');
      this.assertRevision(state.access_revision, change.expectedRevision);
      await manager.query(`
        UPDATE staff_security_state SET access_revision = access_revision + 1,
          session_version = session_version + 1, updated_at = now()
        WHERE user_id = $1
      `, [change.userId]);
      await this.writeAudit(manager, change, 'staff.sessions.revoke', change.userId, {
        before: { accessRevision: state.access_revision, sessionVersion: state.session_version },
        after: { accessRevision: state.access_revision + 1, sessionVersion: state.session_version + 1 },
      });
    });
  }

  /**
   * Toggle the per-account MFA requirement (owner only, audited, revision
   * bumps so existing sessions re-authenticate under the new requirement).
   * The global STAFF_MFA_REQUIRED switch still overrides per-account false.
   */
  async setMfaRequirement(change: StaffMfaRequirementChange): Promise<void> {
    this.validateCommand(change);
    await this.source.transaction(async (manager) => {
      await this.lockMutations(manager);
      const actor = await this.assertCurrentActor(manager, change);
      this.assertOwner(actor, 'ops.staff.roles.assign');
      const [state] = await manager.query(`
        SELECT access_revision, mfa_required FROM staff_security_state
        WHERE user_id = $1 FOR UPDATE
      `, [change.userId]);
      if (!state) throw new NotFoundException('Staff security state not found');
      this.assertRevision(state.access_revision, change.expectedRevision);
      await manager.query(`
        UPDATE staff_security_state
        SET mfa_required = $2, access_revision = access_revision + 1,
          session_version = session_version + 1, updated_at = now()
        WHERE user_id = $1
      `, [change.userId, change.required]);
      await this.writeAudit(manager, change, 'staff.mfa_requirement.set', change.userId, {
        before: { mfaRequired: state.mfa_required === true },
        after: { mfaRequired: change.required },
        globalMfaRequired: await this.isGlobalMfaRequired(),
      });
    });
  }

  async setGlobalMfaRequired(change: {
    actorId: string;
    required: boolean;
    reason: string;
    requestId?: string;
  }): Promise<{ globalMfaRequired: boolean }> {
    if (!change.reason?.trim()) {
      throw new BadRequestException('A reason is required');
    }
    await this.source.transaction(async (manager) => {
      await this.lockMutations(manager);
      const actor = await this.getContext(change.actorId, {}, manager);
      this.assertOwner(actor, 'ops.staff.roles.assign');
      const previous = await this.isGlobalMfaRequired();
      await manager.query(
        `INSERT INTO admin_general_settings(key, value, version, updated_by, update_reason, updated_at)
         VALUES ('staff.mfa_required', $1::jsonb, 1, $2, $3, now())
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           version = admin_general_settings.version + 1,
           updated_by = EXCLUDED.updated_by,
           update_reason = EXCLUDED.update_reason,
           updated_at = now()`,
        [JSON.stringify(change.required), change.actorId, change.reason.trim()],
      );
      await this.writeAudit(
        manager,
        { actorId: change.actorId, reason: change.reason.trim(), requestId: change.requestId },
        'staff.mfa_policy.set',
        'staff.mfa_required',
        { before: previous, after: change.required },
      );
    });
    return { globalMfaRequired: change.required };
  }

  private async assertCurrentActor(
    manager: EntityManager,
    change: {
      actorId: string;
      actorSessionId?: string;
      actorAccessRevision?: number;
      actorSessionVersion?: number;
      actorAccessGeneration?: number;
    },
  ): Promise<StaffContext> {
    // Match Identity's lock order: security state before the durable session.
    // Held through mutation/audit commit, so concurrent session/revision revocation
    // cannot slip between checking the actor and applying the command.
    await manager.query(
      'SELECT user_id FROM staff_security_state WHERE user_id = $1 FOR UPDATE', [change.actorId]);
    const actor = await this.getContext(change.actorId, {
      accessRevision: change.actorAccessRevision,
      sessionVersion: change.actorSessionVersion,
    }, manager);
    // Trusted internal seam only. Public controllers supply all three server-derived fields.
    if (change.actorSessionId === undefined) return actor;
    if (typeof change.actorSessionId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(change.actorSessionId) ||
      !Number.isSafeInteger(change.actorAccessRevision) ||
      !Number.isSafeInteger(change.actorSessionVersion) ||
      !Number.isSafeInteger(change.actorAccessGeneration) || change.actorAccessGeneration! < 1 ||
      actor.requiresMfa) {
      throw new ForbiddenException('A current MFA-authenticated staff session is required');
    }
    await manager.query(
      'SELECT id FROM staff_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [change.actorSessionId, change.actorId]);
    // Evaluate wall-clock expiry AFTER acquiring the session lock, not against the
    // transaction start time (which may predate an advisory/row lock wait).
    const [session] = await manager.query(`
      SELECT session.id FROM staff_sessions session
      JOIN users u ON u.id = session.user_id
      WHERE session.id = $1 AND session.user_id = $2
        AND session.access_revision = $3 AND session.session_version = $4
        AND session.access_generation = $5
        AND session.credential_fingerprint = encode(sha256(convert_to(u.password_hash, 'UTF8')), 'hex')
        AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()
        AND session.last_mfa_at >= clock_timestamp() - interval '5 minutes'
        AND session.last_mfa_at <= clock_timestamp()
      FOR SHARE OF u
    `, [change.actorSessionId, actor.userId, actor.accessRevision, actor.sessionVersion,
      change.actorAccessGeneration]);
    if (!session) throw new ForbiddenException('Inactive, stale or expired staff session/MFA');
    return actor;
  }

  private async lockMutations(manager: EntityManager): Promise<void> {
    if (!this.audit) throw new ServiceUnavailableException('Staff audit adapter unavailable');
    // Shared across all processes/connections. Every staff mutation takes this FIRST.
    await manager.query('SELECT pg_advisory_xact_lock(1196573008)');
  }

  private assertOwner(actor: StaffContext, permission: string): void {
    if (!actor.roles.includes('owner') || !actor.permissions.includes(permission)) {
      throw new ForbiddenException('An active authorized staff owner is required');
    }
  }

  private assertCanGrant(actor: StaffContext, permissions: string[]): void {
    if (permissions.some(permission => !actor.permissions.includes(permission))) {
      throw new ForbiddenException('Cannot grant a permission the actor does not possess');
    }
  }

  private assertRevision(actual: number, expected: number): void {
    if (actual !== expected) throw new ConflictException('Stale staff access revision');
  }

  private validateCommand(change: { reason: string; expectedRevision: number }): void {
    if (!change.reason?.trim() || change.reason.length > 1000 ||
      !Number.isSafeInteger(change.expectedRevision) || change.expectedRevision < 0) {
      throw new BadRequestException('A reason and valid expected revision are required');
    }
  }

  private validateValues(values: string[], allowlist: readonly string[]): string[] {
    if (!Array.isArray(values) || values.some(value => !allowlist.includes(value))) {
      throw new BadRequestException('Unknown staff role or permission');
    }
    return [...new Set(values)].sort();
  }

  private async requireProtectedOperation(manager: EntityManager, change: StaffProtectedChange): Promise<void> {
    if (!this.protectedOperations || !change.operationId) {
      throw new ServiceUnavailableException('Approved staff operation kernel unavailable');
    }
    await this.protectedOperations.assertAndConsume(manager, change);
  }

  private async assertUsableOwner(manager: EntityManager): Promise<void> {
    const [row] = await manager.query(`
      SELECT count(*)::int AS count FROM staff_role_assignments a
      JOIN users u ON u.id = a.user_id
      JOIN staff_security_state s ON s.user_id = a.user_id
      WHERE a.role_key = 'owner' AND a.state = 'active' AND u.status = 'active'
        AND u.banned_at IS NULL AND u.email_verified = true AND u.must_reset_password = false
        AND (u.suspended_until IS NULL OR u.suspended_until <= CURRENT_TIMESTAMP)
        AND (SELECT count(*) FROM staff_role_permissions p
          WHERE p.role_key = 'owner' AND p.permission_key IN (
            'ops.staff.roles.assign', 'ops.staff.permissions.update', 'ops.staff.sessions.revoke'
          )) = 3
    `);
    if (!row.count) throw new ConflictException('Cannot remove the last usable staff owner');
  }

  private async writeAudit(
    manager: EntityManager,
    change: { actorId: string; reason: string; operationId?: string; requestId?: string },
    kind: string,
    targetId: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit!.write(manager, {
      eventKey: `staff:${randomUUID()}`, actorId: change.actorId,
      action: AuditAction.SETTINGS_CHANGED, targetType: kind, targetId,
      requestId: change.requestId,
      metadata: { ...details, reason: change.reason, operationId: change.operationId },
    });
  }
}

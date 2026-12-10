import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import type { OperationAction, OperationActor, OperationPolicy } from '@infrastructure/operations/application/operations.contracts';
import { AdminOperationRequest } from '@infrastructure/operations/domain/entities/admin-operation-request.entity';
import { canonicalPayloadHash } from '@infrastructure/operations/domain/operation-rules';
import type { StaffProtectedChange } from '../../staff-protected-operation.contract';
import { STAFF_PERMISSIONS, STAFF_ROLES } from '../../staff-permissions.catalogue';
import { requireTransaction } from '@infrastructure/operations/application/services/transaction';

export interface StaffOperationCommand {
  kind: 'staff.roles.set' | 'staff.permissions.set';
  targetId: string;
  expectedRevision: number;
  reason: string;
  values: string[];
}

export function staffOperationTarget(command: StaffOperationCommand): string {
  if (command.kind === 'staff.roles.set') return command.targetId;
  const hex = createHash('sha256').update(`staff-role:${command.targetId}`).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function staffOperationPermission(kind: string): 'ops.staff.roles.assign' | 'ops.staff.permissions.update' {
  if (kind === 'staff.roles.set') return 'ops.staff.roles.assign';
  if (kind === 'staff.permissions.set') return 'ops.staff.permissions.update';
  throw new ForbiddenException('Unsupported staff operation kind');
}

export function normalizeStaffCommand(command: StaffOperationCommand): StaffOperationCommand {
  const permission = staffOperationPermission(command?.kind);
  const allowed: readonly string[] = permission === 'ops.staff.roles.assign' ? STAFF_ROLES : STAFF_PERMISSIONS;
  if (!Array.isArray(command.values) || command.values.some(value => !allowed.includes(value)) ||
    !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0 ||
    typeof command.reason !== 'string' || !command.reason.trim() || command.reason.length > 1000) {
    throw new BadRequestException('Invalid protected staff command');
  }
  if (command.kind === 'staff.roles.set' ?
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(command.targetId || '') :
    !(STAFF_ROLES as readonly string[]).includes(command.targetId)) {
    throw new BadRequestException('Invalid protected staff target');
  }
  return {
    kind: command.kind, targetId: command.targetId, reason: command.reason,
    expectedRevision: command.expectedRevision, values: [...new Set(command.values)].sort(),
  };
}

@Injectable()
export class StaffOperationPolicyService implements OperationPolicy {
  async beforeLock(manager: EntityManager): Promise<void> {
    requireTransaction(manager);
    await manager.query('SELECT pg_advisory_xact_lock(1196573008)');
  }

  /** Fresh live MFA from THIS authenticated session, never "some session" for this account. */
  async owner(manager: EntityManager, userId: string, sessionId: string, kind: string, accessGeneration: number) {
    requireTransaction(manager);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (typeof userId !== 'string' || typeof sessionId !== 'string' || !uuid.test(userId) || !uuid.test(sessionId) ||
      !Number.isSafeInteger(accessGeneration) || accessGeneration < 1) {
      throw new ForbiddenException('Authenticated staff session is required');
    }
    const permission = staffOperationPermission(kind);
    // Match Identity's security-state -> session order and evaluate wall-clock MFA/expiry
    // only AFTER any row-lock wait. Keep validated rows stable through audit/domain commit.
    await manager.query('SELECT user_id FROM staff_security_state WHERE user_id=$1 FOR SHARE', [userId]);
    await manager.query('SELECT id FROM staff_sessions WHERE id=$1 AND user_id=$2 FOR SHARE', [sessionId, userId]);
    await manager.query('SELECT id FROM users WHERE id=$1 FOR SHARE', [userId]);
    const [row] = await manager.query(`
      SELECT s.access_revision, s.session_version, session.access_generation
      FROM users u JOIN staff_security_state s ON s.user_id=u.id
      JOIN staff_sessions session ON session.user_id=u.id AND session.id=$2
      WHERE u.id=$1 AND u.status='active' AND u.banned_at IS NULL
        AND (u.suspended_until IS NULL OR u.suspended_until<=clock_timestamp())
        AND u.email_verified=true AND u.must_reset_password=false AND s.mfa_enrolled=true
        AND session.revoked_at IS NULL AND session.expires_at>clock_timestamp()
        AND session.access_revision=s.access_revision AND session.session_version=s.session_version
        AND session.access_generation=$4
        AND session.credential_fingerprint=encode(sha256(convert_to(u.password_hash,'UTF8')),'hex')
        AND session.last_mfa_at>=clock_timestamp()-interval '5 minutes'
        AND session.last_mfa_at<=clock_timestamp()
        AND EXISTS (SELECT 1 FROM staff_role_assignments a WHERE a.user_id=u.id
          AND a.role_key='owner' AND a.state='active')
        AND EXISTS (SELECT 1 FROM staff_role_assignments a
          JOIN staff_role_permissions p ON p.role_key=a.role_key
          WHERE a.user_id=u.id AND a.state='active' AND p.permission_key=$3)
    `, [userId, sessionId, permission, accessGeneration]);
    if (!row) throw new ForbiddenException('Current authorized owner with fresh session MFA required');
    return row as { access_revision: number; session_version: number; access_generation: number };
  }

  async authorize(manager: EntityManager, action: OperationAction, operation: AdminOperationRequest, actor: OperationActor) {
    const command = this.command(operation);
    if (!['request', 'approve', 'reject', 'cancel', 'consume'].includes(action)) {
      throw new ForbiddenException('Staff operations do not permit external execution');
    }
    const maker = await this.owner(manager, operation.requesterId, operation.payload.makerSessionId as string,
      command.kind, operation.payload.makerAccessGeneration as number);
    if (maker.access_revision !== operation.payload.makerAccessRevision ||
      maker.session_version !== operation.payload.makerSessionVersion) {
      throw new ForbiddenException('Stale requester access/session revision');
    }
    if (action === 'request' || action === 'cancel' || action === 'consume') {
      if (actor.userId !== operation.requesterId) throw new ForbiddenException('Staff change must be applied by its requester');
      if (actor.sessionId !== operation.payload.makerSessionId ||
        actor.accessGeneration !== operation.payload.makerAccessGeneration) {
        throw new ForbiddenException('Requester session mismatch');
      }
    }
    if (action === 'approve' || action === 'reject') {
      if (actor.userId === operation.requesterId) throw new ForbiddenException('Requester cannot approve or reject');
      const checker = await this.owner(manager, actor.userId!, actor.sessionId!, command.kind, actor.accessGeneration!);
      await this.canGrant(manager, actor.userId!, command);
      if (action === 'approve') {
        await this.revalidate(manager, operation);
        await manager.query(`
          INSERT INTO staff_operation_approvals(operation_id,checker_id,session_id,access_revision,session_version,access_generation,payload_hash)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
        `, [operation.id, actor.userId, actor.sessionId, checker.access_revision, checker.session_version,
          checker.access_generation, operation.payloadHash]);
      }
    }
    if (action === 'consume') {
      const [evidence] = await manager.query('SELECT * FROM staff_operation_approvals WHERE operation_id=$1', [operation.id]);
      if (!evidence || evidence.checker_id !== operation.checkerId || evidence.checker_id === operation.requesterId ||
        evidence.payload_hash !== operation.payloadHash) throw new ForbiddenException('Independent checker evidence required');
      const checker = await this.owner(manager, evidence.checker_id, evidence.session_id, command.kind, evidence.access_generation);
      if (checker.access_revision !== evidence.access_revision || checker.session_version !== evidence.session_version) {
        throw new ForbiddenException('Stale checker access/session revision');
      }
      await this.canGrant(manager, evidence.checker_id, command);
    }
    await this.canGrant(manager, operation.requesterId, command);
  }

  async revalidate(manager: EntityManager, operation: AdminOperationRequest) {
    const command = this.command(operation);
    const [target] = command.kind === 'staff.roles.set' ?
      await manager.query(`SELECT u.id, COALESCE(s.access_revision,0) AS revision FROM users u
        LEFT JOIN staff_security_state s ON s.user_id=u.id WHERE u.id=$1`, [command.targetId]) :
      await manager.query('SELECT role_key AS id,access_revision AS revision FROM staff_role_definitions WHERE role_key=$1',
        [command.targetId]);
    if (!target || target.revision !== command.expectedRevision) throw new ConflictException('Stale staff target revision');
  }

  async verifyOutcome(): Promise<void> {
    throw new ForbiddenException('Staff operations have no external outcomes');
  }

  command(operation: AdminOperationRequest): StaffOperationCommand {
    const payload = operation.payload;
    const allowedKeys = ['actorId', 'targetId', 'expectedRevision', 'reason', 'values',
      'makerSessionId', 'makerAccessRevision', 'makerSessionVersion', 'makerAccessGeneration'];
    if (!payload || Object.keys(payload).some(key => !allowedKeys.includes(key)) ||
      Object.keys(payload).length !== allowedKeys.length) throw new ForbiddenException('Invalid staff command payload');
    const command = normalizeStaffCommand({
      kind: operation.kind as StaffOperationCommand['kind'], targetId: payload.targetId as string,
      expectedRevision: payload.expectedRevision as number, reason: payload.reason as string, values: payload.values as string[],
    });
    if (operation.scope !== `staff-change:${operation.requesterId}:${operation.kind}` ||
      payload.actorId !== operation.requesterId || operation.reason !== command.reason ||
      operation.targetId !== staffOperationTarget(command) || operation.targetVersion !== command.expectedRevision + 1 ||
      operation.targetType !== (command.kind === 'staff.roles.set' ? 'staff-user' : 'staff-role') ||
      canonicalPayloadHash(payload.values) !== canonicalPayloadHash(command.values)) {
      throw new ForbiddenException('Staff operation command binding mismatch');
    }
    return command;
  }

  assertChange(operation: AdminOperationRequest, change: StaffProtectedChange) {
    const command = this.command(operation);
    const expected = normalizeStaffCommand(change);
    if (!change.actorSessionId || change.actorSessionId !== operation.payload.makerSessionId ||
      !Number.isSafeInteger(change.actorAccessGeneration) || change.actorAccessGeneration !== operation.payload.makerAccessGeneration ||
      change.actorId !== operation.requesterId || canonicalPayloadHash(command) !== canonicalPayloadHash(expected)) {
      throw new ForbiddenException('Approved staff change does not match the exact command');
    }
  }

  private async canGrant(manager: EntityManager, userId: string, command: StaffOperationCommand) {
    const required: { permission_key: string }[] = command.kind === 'staff.roles.set' ?
      await manager.query('SELECT DISTINCT permission_key FROM staff_role_permissions WHERE role_key=ANY($1::varchar[])',
        [command.values]) : command.values.map(permission_key => ({ permission_key }));
    const grants: { permission_key: string }[] = await manager.query(`
      SELECT DISTINCT p.permission_key FROM staff_role_assignments a
      JOIN staff_role_permissions p ON p.role_key=a.role_key WHERE a.user_id=$1 AND a.state='active'
    `, [userId]);
    if (required.some(entry => !grants.some(grant => grant.permission_key === entry.permission_key))) {
      throw new ForbiddenException('Owner cannot approve or request privileges they do not possess');
    }
  }
}

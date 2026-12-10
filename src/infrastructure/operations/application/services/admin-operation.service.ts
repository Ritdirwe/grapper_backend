import { randomUUID } from 'node:crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AdminOperationRequest } from '../../domain/entities/admin-operation-request.entity';
import { OutboxEvent } from '../../domain/entities/outbox-event.entity';
import { assertOperationTransition, canonicalPayloadHash, OperationStatus } from '../../domain/operation-rules';
import {
  OPERATION_AUDIT, OPERATION_POLICY, OperationAction, OperationActor, OperationAudit, OperationPolicy,
} from '../operations.contracts';
import { IdempotencyService } from './idempotency.service';
import { OutboxService } from './outbox.service';
import { requireTransaction } from './transaction';

export interface RequestOperation {
  kind: string;
  /** Adapter-enforced authorization scope, e.g. command kind + account/actor, never a raw client scope. */
  scope: string;
  idempotencyKey: string;
  targetType: string;
  targetId: string;
  targetVersion: number;
  reason: string;
  payload: Record<string, unknown>;
  expiresAt: Date;
}

@Injectable()
export class AdminOperationService {
  constructor(
    @Inject(OPERATION_AUDIT) private readonly audit: OperationAudit,
    @Inject(OPERATION_POLICY) private readonly policy: OperationPolicy,
    private readonly idempotency: IdempotencyService,
    private readonly outbox: OutboxService,
  ) {}

  async request(manager: EntityManager, input: RequestOperation, actor: OperationActor) {
    requireTransaction(manager);
    await this.policy.beforeLock?.(manager);
    this.human(actor);
    this.validateInput(input);
    const now = await this.now(manager);
    const operation = manager.getRepository(AdminOperationRequest).create({
      id: randomUUID(), kind: input.kind, scope: input.scope, requesterId: actor.userId!,
      checkerId: null, targetType: input.targetType, targetId: input.targetId,
      targetVersion: input.targetVersion, reason: input.reason,
      payload: JSON.parse(JSON.stringify(input.payload)),
      status: 'pending_approval', version: 1, externalReference: null,
      expiresAt: new Date(input.expiresAt), createdAt: now, updatedAt: now,
    });
    operation.payloadHash = this.hash(operation);
    await this.policy.authorize(manager, 'request', operation, actor);
    const reservation = await this.idempotency.reserve(manager, operation.scope,
      input.idempotencyKey, operation.payloadHash, operation.id);
    if (reservation.replay) {
      const existing = await manager.getRepository(AdminOperationRequest).findOneByOrFail({ id: reservation.operationId });
      this.integrity(existing);
      // Re-authorize the persisted operation; a replay never bypasses current scope/grants.
      await this.policy.authorize(manager, 'request', existing, actor);
      return { operation: existing, replay: true };
    }
    if (input.expiresAt <= now) throw new BadRequestException('Operation expiry must be in the future');
    await manager.getRepository(AdminOperationRequest).save(operation);
    await this.record(manager, operation, 'request', actor);
    return { operation, replay: false };
  }

  async decide(
    manager: EntityManager, id: string, expectedVersion: number,
    decision: 'approve' | 'reject', actor: OperationActor, note?: string,
  ): Promise<AdminOperationRequest> {
    requireTransaction(manager);
    this.human(actor);
    if (!['approve', 'reject'].includes(decision)) throw new BadRequestException('Invalid operation decision');
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    if (operation.requesterId === actor.userId) throw new ForbiddenException('Operation requester cannot act as checker');
    if (decision === 'reject') this.reason(note);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    assertOperationTransition(operation.status, status);
    await this.policy.authorize(manager, decision, operation, actor);
    await this.notExpired(manager, operation);
    operation.checkerId = actor.userId;
    return this.transition(manager, operation, status, decision, actor, note);
  }

  async cancel(
    manager: EntityManager, id: string, expectedVersion: number, note: string, actor: OperationActor,
  ): Promise<AdminOperationRequest> {
    requireTransaction(manager);
    this.human(actor);
    this.reason(note);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    await this.policy.authorize(manager, 'cancel', operation, actor);
    return this.transition(manager, operation, 'cancelled', 'cancel', actor, note);
  }

  async expireApproval(manager: EntityManager, id: string, expectedVersion: number, actor: OperationActor) {
    requireTransaction(manager);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    await this.policy.authorize(manager, 'expire', operation, actor);
    if (operation.expiresAt > await this.now(manager)) throw new ConflictException('Operation has not expired');
    return this.transition(manager, operation, 'expired', 'expire', actor);
  }

  /**
   * Caller must lock authoritative source rows FIRST, in stable owner-defined order.
   * No gateway I/O here. The operation reference and outbox commit before dispatch.
   */
  async reserve(manager: EntityManager, id: string, expectedVersion: number, actor: OperationActor) {
    requireTransaction(manager);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    assertOperationTransition(operation.status, 'executing');
    await this.notExpired(manager, operation);
    await this.policy.authorize(manager, 'reserve', operation, actor);
    await this.policy.revalidate(manager, operation);
    operation.externalReference = randomUUID();
    await this.outbox.enqueueExecution(manager, operation.id, operation.externalReference);
    return this.transition(manager, operation, 'executing', 'reserve', actor);
  }

  /**
   * Claim in a SHORT transaction, commit, then dispatch using the stored reference.
   * Never redispatch a leased event, even if its lease expired. Recover it as unknown.
   * Lock ordering is operation -> outbox (source locks must precede either).
   */
  async claim(manager: EntityManager, actor: OperationActor, leaseMs: number, operationId?: string) {
    requireTransaction(manager);
    await this.policy.beforeLock?.(manager);
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300000) {
      throw new BadRequestException('Execution lease must be between 1 and 300 seconds');
    }
    const [candidate] = operationId
      ? await manager.query(
          `SELECT op.id FROM admin_operation_requests op
           JOIN outbox_events event ON event.operation_id=op.id
           WHERE op.id = $1 AND op.status='executing' AND event.status='pending' AND event.topic='operation.execute'
           FOR UPDATE OF op SKIP LOCKED`,
          [operationId],
        )
      : await manager.query(
          `SELECT op.id FROM admin_operation_requests op
           JOIN outbox_events event ON event.operation_id=op.id
           WHERE op.status='executing' AND event.status='pending' AND event.topic='operation.execute'
           ORDER BY event.created_at,event.id LIMIT 1 FOR UPDATE OF op SKIP LOCKED`,
        );
    if (!candidate) return null;
    const operation = await this.lock(manager, candidate.id);
    await this.policy.authorize(manager, 'claim', operation, actor);
    const event = await this.lockEvent(manager, operation.id);
    if (event.status !== 'pending') throw new ConflictException('Execution event already claimed');
    const now = await this.now(manager);
    event.status = 'leased';
    event.leaseToken = randomUUID();
    event.leaseExpiresAt = new Date(now.getTime() + leaseMs);
    event.attempts += 1;
    event.updatedAt = now;
    await manager.getRepository(OutboxEvent).save(event);
    // A claim is a versioned state observation, though the operation remains executing.
    operation.version += 1;
    operation.updatedAt = now;
    await manager.getRepository(AdminOperationRequest).save(operation);
    await this.record(manager, operation, 'claim', actor);
    return { operation, event };
  }

  async complete(
    manager: EntityManager, id: string, expectedVersion: number,
    outcome: 'succeeded' | 'failed', evidence: unknown, actor: OperationActor, leaseToken: string,
  ) {
    requireTransaction(manager);
    this.finalOutcome(outcome);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    if (operation.status !== 'executing') throw new ConflictException('Execution no longer active');
    const event = await this.lockEvent(manager, id);
    await this.validLease(manager, event, leaseToken);
    await this.policy.authorize(manager, 'complete', operation, actor);
    await this.policy.verifyOutcome(manager, operation, outcome, evidence);
    await this.deliver(manager, event);
    return this.transition(manager, operation, outcome, 'complete', actor);
  }

  /** Explicit transport timeout: do not turn ambiguity into a known failure. */
  async markUnknown(
    manager: EntityManager, id: string, expectedVersion: number, leaseToken: string, actor: OperationActor,
  ) {
    requireTransaction(manager);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    const event = await this.lockEvent(manager, id);
    await this.validLease(manager, event, leaseToken);
    await this.policy.authorize(manager, 'complete', operation, actor);
    event.status = 'unknown';
    event.leaseToken = null;
    event.leaseExpiresAt = null;
    event.updatedAt = await this.now(manager);
    await manager.getRepository(OutboxEvent).save(event);
    return this.transition(manager, operation, 'unknown', 'complete', actor);
  }

  /** Explicit recovery, never a timer started by an HTTP replica. */
  async expireLease(manager: EntityManager, id: string, actor: OperationActor) {
    requireTransaction(manager);
    const operation = await this.lock(manager, id);
    const event = await this.lockEvent(manager, id);
    await this.policy.authorize(manager, 'expire', operation, actor);
    const now = await this.now(manager);
    if (event.status !== 'leased' || !event.leaseExpiresAt || event.leaseExpiresAt > now) {
      throw new ConflictException('Dispatch lease has not expired');
    }
    event.status = 'unknown';
    event.leaseToken = null;
    event.leaseExpiresAt = null;
    event.updatedAt = now;
    await manager.getRepository(OutboxEvent).save(event);
    return this.transition(manager, operation, 'unknown', 'expire', actor);
  }

  async reconcile(
    manager: EntityManager, id: string, expectedVersion: number,
    outcome: 'succeeded' | 'failed', evidence: unknown, actor: OperationActor,
  ) {
    requireTransaction(manager);
    this.finalOutcome(outcome);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    if (operation.status !== 'unknown') throw new ConflictException('Invalid reconciliation transition');
    await this.policy.authorize(manager, 'reconcile', operation, actor);
    await this.policy.verifyOutcome(manager, operation, outcome, evidence);
    const event = await this.lockEvent(manager, id);
    if (event.status !== 'unknown') throw new ConflictException('Invalid reconciliation event');
    await this.deliver(manager, event);
    return this.transition(manager, operation, outcome, 'reconcile', actor);
  }

  /** Local-only owning-context mutation; no external outbox or dispatch is created. */
  async consumeApproved(manager: EntityManager, id: string, expectedVersion: number, actor: OperationActor) {
    requireTransaction(manager);
    this.human(actor);
    const operation = await this.lock(manager, id, this.expectedVersion(expectedVersion));
    if (!['staff.roles.set', 'staff.permissions.set'].includes(operation.kind)) {
      throw new ForbiddenException('Only protected staff changes support local consumption');
    }
    assertOperationTransition(operation.status, 'executing');
    await this.notExpired(manager, operation);
    await this.policy.authorize(manager, 'consume', operation, actor);
    await this.policy.revalidate(manager, operation);
    operation.externalReference = randomUUID();
    await this.transition(manager, operation, 'executing', 'consume', actor);
    return this.transition(manager, operation, 'succeeded', 'consume', actor);
  }

  private hash(operation: AdminOperationRequest): string {
    return canonicalPayloadHash({
      kind: operation.kind, scope: operation.scope, requesterId: operation.requesterId,
      targetType: operation.targetType, targetId: operation.targetId,
      targetVersion: operation.targetVersion, reason: operation.reason, payload: operation.payload,
      expiresAt: operation.expiresAt.toISOString(),
    });
  }

  private integrity(operation: AdminOperationRequest): void {
    if (this.hash(operation) !== operation.payloadHash) throw new ConflictException('Operation payload integrity mismatch');
  }

  private async lock(manager: EntityManager, id: string, version?: number) {
    await this.policy.beforeLock?.(manager);
    this.uuid(id);
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
      throw new BadRequestException('Invalid expected version');
    }
    const operation = await manager.getRepository(AdminOperationRequest).findOne({
      where: { id }, lock: { mode: 'pessimistic_write' },
    });
    if (!operation) throw new NotFoundException('Operation not found');
    if (version !== undefined && operation.version !== version) throw new ConflictException('Stale operation version');
    this.integrity(operation);
    return operation;
  }

  private async lockEvent(manager: EntityManager, operationId: string) {
    const event = await manager.getRepository(OutboxEvent).findOne({
      where: { operationId, topic: 'operation.execute' }, lock: { mode: 'pessimistic_write' },
    });
    if (!event) throw new ConflictException('Durable execution event missing');
    return event;
  }

  private async validLease(manager: EntityManager, event: OutboxEvent, token: string) {
    if (!token || event.status !== 'leased' || event.leaseToken !== token ||
      !event.leaseExpiresAt || event.leaseExpiresAt <= await this.now(manager)) {
      throw new ConflictException('Invalid or expired execution lease');
    }
  }

  private async deliver(manager: EntityManager, event: OutboxEvent) {
    event.status = 'delivered';
    event.leaseToken = null;
    event.leaseExpiresAt = null;
    event.updatedAt = await this.now(manager);
    await manager.getRepository(OutboxEvent).save(event);
  }

  private async transition(
    manager: EntityManager, operation: AdminOperationRequest, status: OperationStatus,
    action: OperationAction, actor: OperationActor, note?: string,
  ) {
    assertOperationTransition(operation.status, status);
    operation.status = status;
    operation.version += 1;
    operation.updatedAt = await this.now(manager);
    await manager.getRepository(AdminOperationRequest).save(operation);
    await this.record(manager, operation, action, actor, note);
    return operation;
  }

  private record(
    manager: EntityManager, operation: AdminOperationRequest,
    action: OperationAction, actor: OperationActor, note?: string,
  ) {
    return this.audit.write(manager, {
      eventKey: `${operation.id}:${operation.version}:${action}`, actorId: actor.userId,
      requestId: actor.requestId, operationId: operation.id, action,
      status: operation.status, version: operation.version, reason: note || operation.reason,
    });
  }

  private async now(manager: EntityManager): Promise<Date> {
    const [row] = await manager.query('SELECT clock_timestamp() AS now');
    return new Date(row.now);
  }

  private async notExpired(manager: EntityManager, operation: AdminOperationRequest) {
    if (operation.expiresAt <= await this.now(manager)) throw new ConflictException('Approval/request expired');
  }

  private human(actor: OperationActor) {
    if (!actor?.userId) throw new ForbiddenException('A human staff actor is required');
    this.uuid(actor.userId);
  }

  private expectedVersion(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new BadRequestException('Expected version is required');
    return value;
  }

  private finalOutcome(value: string) {
    if (value !== 'succeeded' && value !== 'failed') throw new BadRequestException('Invalid final operation outcome');
  }

  private uuid(value: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || '')) {
      throw new BadRequestException('Invalid operation/actor/target UUID');
    }
  }

  private reason(value?: string) {
    if (typeof value !== 'string' || !value.trim() || value.length > 2000 || value.includes('\0')) {
      throw new BadRequestException('A nonblank reason of at most 2000 characters is required');
    }
  }

  private validateInput(input: RequestOperation) {
    if (!input || typeof input.scope !== 'string' || !input.scope.trim() ||
      input.scope.length > 200 || /[\u0000-\u001f\u007f]/.test(input.scope)) {
      throw new BadRequestException('Invalid operation scope');
    }
    this.reason(input.reason);
    this.uuid(input.targetId);
    for (const field of [input.kind, input.targetType]) {
      if (typeof field !== 'string' || !/^[a-z][a-z0-9_.-]{0,99}$/.test(field)) {
        throw new BadRequestException('Invalid operation kind/target type');
      }
    }
    if (!Number.isSafeInteger(input.targetVersion) || input.targetVersion < 1 ||
      !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()) ||
      !input.payload || Array.isArray(input.payload) || typeof input.payload !== 'object') {
      throw new BadRequestException('Invalid version, expiry or command payload');
    }
    canonicalPayloadHash(input.payload);
  }
}

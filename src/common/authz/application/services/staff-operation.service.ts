import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AdminOperationService } from '@infrastructure/operations/application/services/admin-operation.service';
import type { OperationActor } from '@infrastructure/operations/application/operations.contracts';
import { AdminOperationRequest } from '@infrastructure/operations/domain/entities/admin-operation-request.entity';
import { requireTransaction } from '@infrastructure/operations/application/services/transaction';
import { StaffProtectedChange, StaffProtectedOperationKernel } from '../../staff-protected-operation.contract';
import {
  normalizeStaffCommand, StaffOperationCommand, StaffOperationPolicyService, staffOperationTarget,
} from './staff-operation-policy.service';

/** Uses SQL-backed policy only; deliberately never injects StaffAccessService. */
@Injectable()
export class StaffOperationService implements StaffProtectedOperationKernel {
  constructor(
    private readonly source: DataSource,
    private readonly kernel: AdminOperationService,
    private readonly policy: StaffOperationPolicyService,
  ) {}

  async request(input: StaffOperationCommand, idempotencyKey: string, actor: OperationActor) {
    const command = normalizeStaffCommand(input);
    return this.source.transaction(async manager => {
      await this.policy.beforeLock(manager);
      const maker = await this.policy.owner(manager, actor.userId!, actor.sessionId!, command.kind, actor.accessGeneration!);
      const scope = `staff-change:${actor.userId}:${command.kind}`;
      const [replay] = await manager.query(`
        SELECT op.expires_at FROM idempotency_records i
        JOIN admin_operation_requests op ON op.id=i.operation_id WHERE i.scope=$1 AND i.key_hash=$2
      `, [scope, createHash('sha256').update(typeof idempotencyKey === 'string' ? idempotencyKey : '').digest('hex')]);
      const [clock] = await manager.query('SELECT clock_timestamp() AS now');
      const result = await this.kernel.request(manager, {
        kind: command.kind, scope, idempotencyKey, reason: command.reason,
        targetType: command.kind === 'staff.roles.set' ? 'staff-user' : 'staff-role',
        targetId: staffOperationTarget(command), targetVersion: command.expectedRevision + 1,
        // Preserve the server-issued expiry on retries. The advisory lock serializes first-request races.
        expiresAt: replay ? new Date(replay.expires_at) : new Date(new Date(clock.now).getTime() + 300000),
        payload: {
          actorId: actor.userId, targetId: command.targetId, expectedRevision: command.expectedRevision,
          reason: command.reason, values: command.values, makerSessionId: actor.sessionId,
          makerAccessRevision: maker.access_revision, makerSessionVersion: maker.session_version,
          makerAccessGeneration: maker.access_generation,
        },
      }, actor);
      return { operation: this.present(result.operation), replay: result.replay };
    });
  }

  async detail(id: string, actor: OperationActor) {
    return this.source.transaction(async manager => {
      await this.policy.beforeLock(manager);
      const operation = await this.operation(manager, id);
      const command = this.policy.command(operation);
      await this.policy.owner(manager, actor.userId!, actor.sessionId!, command.kind, actor.accessGeneration!);
      return this.present(operation);
    });
  }

  async decide(id: string, version: number, decision: 'approve' | 'reject', actor: OperationActor, reason?: string) {
    return this.source.transaction(async manager => {
      await this.policy.beforeLock(manager);
      const operation = await this.operation(manager, id);
      // Resolve kind and granular permission from persisted state, never from request body.
      const command = this.policy.command(operation);
      await this.policy.owner(manager, actor.userId!, actor.sessionId!, command.kind, actor.accessGeneration!);
      return this.present(await this.kernel.decide(manager, id, version, decision, actor, reason));
    });
  }

  async assertAndConsume(manager: EntityManager, change: StaffProtectedChange): Promise<void> {
    requireTransaction(manager);
    await this.policy.beforeLock(manager);
    const operation = await this.operation(manager, change.operationId!, true);
    this.policy.assertChange(operation, change);
    await this.kernel.consumeApproved(manager, operation.id, operation.version, {
      userId: change.actorId, sessionId: change.actorSessionId, accessGeneration: change.actorAccessGeneration,
    });
  }

  private async operation(manager: EntityManager, id: string, lock = false) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '')) {
      throw new BadRequestException('An approved staff operation UUID is required');
    }
    const operation = await manager.getRepository(AdminOperationRequest).findOne({
      where: { id }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!operation) throw new NotFoundException('Staff operation not found');
    return operation;
  }

  private present(operation: AdminOperationRequest) {
    const command = this.policy.command(operation);
    return {
      id: operation.id, kind: command.kind, requesterId: operation.requesterId, checkerId: operation.checkerId,
      targetId: command.targetId, expectedRevision: command.expectedRevision,
      reason: command.reason, values: command.values, status: operation.status, version: operation.version,
      expiresAt: operation.expiresAt.toISOString(),
    };
  }
}

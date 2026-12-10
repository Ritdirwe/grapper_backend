import {
  ConflictException, Inject, Injectable, NotFoundException, Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

export type IntegrationEventKind = 'gateway_event' | 'outbox_event';

export interface IntegrationActor {
  userId: string;
  requestId?: string;
}

/**
 * Integration delivery evidence (Task 29). Gateway events are verified
 * receipts — immutable evidence, never retryable. Outbox execution events
 * may only be requeued when their lease is stuck/expired AND the linked
 * operation is approved; unknowns reconcile, they are never re-dispatched,
 * so retries can never bypass approval or re-issue a financial transfer.
 */
@Injectable()
export class AdminIntegrationsService {
  constructor(
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private mapGateway(row: any) {
    return {
      kind: 'gateway_event' as const,
      id: row.id,
      provider: row.provider,
      eventIdHash: row.event_id_hash,
      operationId: row.operation_id,
      createdAt: row.created_at,
      canRetry: false,
      retryHint: 'Verified receipt evidence; reconcile through the linked operation instead of retrying.',
    };
  }

  private mapOutbox(row: any, operationStatus?: string) {
    const leaseExpired = !row.lease_expires_at || new Date(row.lease_expires_at).getTime() <= Date.now();
    const stuck = row.status === 'leased' && leaseExpired;
    const approved = operationStatus === 'approved';
    return {
      kind: 'outbox_event' as const,
      id: row.id,
      operationId: row.operation_id,
      topic: row.topic,
      status: row.status,
      attempts: row.attempts,
      leaseExpiresAt: row.lease_expires_at ?? undefined,
      operationStatus: operationStatus ?? undefined,
      createdAt: row.created_at,
      canRetry: Boolean(stuck && approved),
      retryHint: stuck && approved
        ? 'Lease expired and operation is approved; safe to requeue for the worker.'
        : operationStatus === 'unknown'
          ? 'Outcome unknown — reconcile the operation; never re-dispatch.'
          : 'Retry is available only for expired leases on approved operations.',
    };
  }

  async listEvents(query: { kind?: string; status?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Math.trunc(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit) || 20)));
    const wantGateway = !query.kind || query.kind === 'gateway_event';
    const wantOutbox = !query.kind || query.kind === 'outbox_event';
    const fetchLimit = page * limit + limit;

    const [gatewayRows, outboxRows, gatewayTotal, outboxTotal] = await Promise.all([
      wantGateway
        ? this.source.query(
          `SELECT id, provider, event_id_hash, operation_id, created_at
           FROM gateway_events ORDER BY created_at DESC, id DESC LIMIT $1`,
          [fetchLimit],
        )
        : Promise.resolve([]),
      wantOutbox
        ? this.source.query(
          `SELECT o.id, o.operation_id, o.topic, o.status, o.attempts, o.lease_expires_at, o.created_at,
                  op.status AS operation_status
           FROM outbox_events o
           LEFT JOIN admin_operation_requests op ON op.id = o.operation_id
           ORDER BY o.created_at DESC, o.id DESC LIMIT $1`,
          [fetchLimit],
        )
        : Promise.resolve([]),
      wantGateway
        ? this.source.query('SELECT COUNT(*)::int AS c FROM gateway_events')
        : Promise.resolve([{ c: 0 }]),
      wantOutbox
        ? this.source.query('SELECT COUNT(*)::int AS c FROM outbox_events')
        : Promise.resolve([{ c: 0 }]),
    ]);

    const merged: any[] = [
      ...gatewayRows.map((row: any) => this.mapGateway(row)),
      ...outboxRows.map((row: any) => this.mapOutbox(row, row.operation_status)),
    ]
      .filter((event) => !query.status || event.status === query.status || event.kind === 'gateway_event')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const total = Number(gatewayTotal[0]?.c ?? 0) + Number(outboxTotal[0]?.c ?? 0);
    return {
      data: merged.slice((page - 1) * limit, page * limit),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getEvent(kind: string, id: string) {
    if (kind === 'gateway_event') {
      const rows = await this.source.query(
        'SELECT id, provider, event_id_hash, operation_id, created_at FROM gateway_events WHERE id = $1',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('Gateway event not found');
      return this.mapGateway(rows[0]);
    }
    if (kind === 'outbox_event') {
      const rows = await this.source.query(
        `SELECT o.id, o.operation_id, o.topic, o.status, o.attempts, o.lease_expires_at, o.created_at,
                op.status AS operation_status
         FROM outbox_events o
         LEFT JOIN admin_operation_requests op ON op.id = o.operation_id
         WHERE o.id = $1`,
        [id],
      );
      if (!rows[0]) throw new NotFoundException('Outbox event not found');
      return this.mapOutbox(rows[0], rows[0].operation_status);
    }
    throw new NotFoundException('Unknown integration event kind');
  }

  async retryEvent(kind: string, id: string, actor: IntegrationActor) {
    if (kind === 'gateway_event') {
      throw new UnprocessableEntityException(
        'Gateway events are verified receipts and cannot be retried; reconcile through the linked operation.',
      );
    }
    if (kind !== 'outbox_event') {
      throw new NotFoundException('Unknown integration event kind');
    }
    if (!this.audit) throw new Error('Audit writer is not configured for integration retries');

    await this.source.transaction(async (manager) => {
      const rows = await manager.query(
        `SELECT o.id, o.operation_id, o.topic, o.status, o.attempts, o.lease_expires_at, o.created_at,
                op.status AS operation_status
         FROM outbox_events o
         LEFT JOIN admin_operation_requests op ON op.id = o.operation_id
         WHERE o.id = $1 FOR UPDATE OF o`,
        [id],
      );
      const row = rows[0];
      if (!row) throw new NotFoundException('Outbox event not found');

      if (row.operation_status === 'unknown') {
        throw new UnprocessableEntityException(
          'Operation outcome is unknown and must be reconciled; it will not be re-dispatched.',
        );
      }
      if (['succeeded', 'failed', 'rejected', 'cancelled'].includes(row.operation_status)) {
        throw new ConflictException(`Operation is already ${row.operation_status}; nothing to retry`);
      }
      if (row.operation_status !== 'approved') {
        throw new ConflictException('Operation is not approved; an outbox retry cannot bypass approval');
      }
      const leaseExpired = !row.lease_expires_at || new Date(row.lease_expires_at).getTime() <= Date.now();
      if (row.status !== 'leased' || !leaseExpired) {
        throw new ConflictException('Only an expired-lease outbox event on an approved operation can be requeued');
      }

      await manager.query(
        `UPDATE outbox_events
         SET status = 'pending', lease_token = NULL, lease_expires_at = NULL, attempts = attempts + 1, updated_at = now()
         WHERE id = $1`,
        [id],
      );

      await this.audit!.write(manager, {
        eventKey: `integration-retry:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.INTEGRATION_RETRY_REQUESTED,
        targetType: 'outbox_event',
        targetId: id,
        requestId: actor.requestId,
        metadata: {
          operationId: row.operation_id,
          operationStatus: row.operation_status,
          previousStatus: row.status,
          attemptsBefore: row.attempts,
        },
      });
    });
    // Read after commit so the returned view reflects the requeue.
    return this.getEvent('outbox_event', id);
  }
}

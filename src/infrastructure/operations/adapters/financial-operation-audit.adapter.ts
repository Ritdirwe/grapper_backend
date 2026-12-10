import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AuditWriterService } from '@infrastructure/audit/application/audit-writer.service';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import type { OperationAudit } from '../application/operations.contracts';

/**
 * Kernel audit adapter for finance operations: one transactional audit row
 * per kernel event, keyed by operation+action+version (exactly-once per
 * transition). Metadata never includes payloads, amounts beyond the
 * operation reference, gateway data or credentials.
 */
@Injectable()
export class FinancialOperationAuditAdapter implements OperationAudit {
  constructor(private readonly writer: AuditWriterService) {}

  async write(manager: EntityManager, event: {
    eventKey: string; actorId: string | null; requestId?: string;
    operationId: string; action: string; status: string; version: number;
    reason: string;
  }): Promise<void> {
    await this.writer.write(manager, {
      eventKey: `finance-op:${event.operationId}:${event.action}:${event.version}`,
      actorId: event.actorId,
      action: AuditAction.SYSTEM_ACTION,
      targetType: 'finance_operation',
      targetId: event.operationId,
      requestId: event.requestId,
      metadata: {
        action: event.action,
        status: event.status,
        version: event.version,
      },
    });
  }
}

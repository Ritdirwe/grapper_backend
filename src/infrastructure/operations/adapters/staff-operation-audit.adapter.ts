import { Inject, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { OperationAudit } from '../application/operations.contracts';

/** Staff-only actions use the existing migrated settings action; no new enum assumption. */
@Injectable()
export class StaffOperationAuditAdapter implements OperationAudit {
  constructor(@Inject(AUDIT_WRITE_CONTRACT) private readonly writer: AuditWriteContract) {}

  write(manager: EntityManager, event: Parameters<OperationAudit['write']>[1]): Promise<void> {
    return this.writer.write(manager, {
      eventKey: event.eventKey, actorId: event.actorId, requestId: event.requestId,
      action: AuditAction.SETTINGS_CHANGED, targetType: 'staff-operation', targetId: event.operationId,
      metadata: {
        operationId: event.operationId, action: event.action, status: event.status,
        version: event.version, reason: event.reason,
      },
    });
  }
}

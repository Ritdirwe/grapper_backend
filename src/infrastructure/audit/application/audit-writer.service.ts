import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AuditLog } from '@contexts/ops/reporting/domain/entities/audit-log.entity';
import { AuditWrite, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AUDIT_UUID, redactAuditValue } from '@shared/utils/audit-redaction';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { isIP } from 'node:net';
import { getAuditRequestContext } from '@common/middleware/request-context.middleware';

@Injectable()
export class AuditWriterService implements AuditWriteContract {
  async write(manager: EntityManager, event: AuditWrite): Promise<void> {
    if (!manager.queryRunner?.isTransactionActive || manager.queryRunner.isReleased) {
      throw new Error('Audit writes require the caller active transaction manager');
    }
    if (event.actorId !== null && (typeof event.actorId !== 'string' || !AUDIT_UUID.test(event.actorId))) {
      throw new Error('Audit actorId must be a UUID or explicit null for system actions');
    }
    if (typeof event.eventKey !== 'string' || !/^[a-z0-9:._/-]{1,200}$/i.test(event.eventKey)
      || redactAuditValue(event.eventKey) !== event.eventKey) {
      throw new Error('Audit eventKey must be a stable non-sensitive event identity');
    }
    if (!Object.values(AuditAction).includes(event.action)) throw new Error('Invalid audit action');
    if (event.requestId !== undefined && !AUDIT_UUID.test(event.requestId)) throw new Error('Invalid audit requestId');
    const context = getAuditRequestContext();
    await manager.createQueryBuilder()
      .insert()
      .into(AuditLog)
      .values({
        eventKey: event.eventKey,
        actorId: event.actorId,
        action: event.action,
        targetType: event.targetType ? redactAuditValue(event.targetType) : undefined,
        targetId: event.targetId ? redactAuditValue(event.targetId) : undefined,
        requestId: event.requestId ?? context?.requestId,
        metadata: event.metadata ? redactAuditValue(event.metadata) : undefined,
        ipAddress: event.ipAddress && isIP(event.ipAddress) ? event.ipAddress : context?.ipAddress,
        userAgent: event.userAgent ? redactAuditValue(event.userAgent) : undefined,
      })
      .onConflict('("event_key") DO NOTHING')
      .execute();
  }
}

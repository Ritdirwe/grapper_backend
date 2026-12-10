import type { EntityManager } from 'typeorm';
import type { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

export const AUDIT_WRITE_CONTRACT = 'AUDIT_WRITE_CONTRACT';

export interface AuditWrite {
  /** Stable, globally unique domain event identity, reused on replay. Never a secret. */
  eventKey: string;
  /** null explicitly identifies a system action; never use a sentinel UUID. */
  actorId: string | null;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  requestId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

export interface AuditWriteContract {
  /** Must be awaited inside the caller's transaction. Does not transact domain work. */
  write(manager: EntityManager, event: AuditWrite): Promise<void>;
}

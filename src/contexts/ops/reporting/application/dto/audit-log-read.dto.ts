import { AuditAction } from '../../domain/value-objects/reporting-enums.vo';

/** Keeps the legacy logs/total shape; never returns the actor's credentials. */
export interface AuditLogReadDto {
  id: string;
  actorId: string | null;
  actor: { id: string; email: string; role: string } | null;
  action: AuditAction;
  createdAt: Date;
  updatedAt: Date;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  eventKey?: string;
  requestId?: string;
}

import {
  ConflictException, Inject, Injectable, NotFoundException, Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { IncidentGroup } from '../../domain/entities/incident-group.entity';
import { IncidentOccurrence } from '../../domain/entities/incident-occurrence.entity';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { AUDIT_UUID } from '@shared/utils/audit-redaction';

export interface IncidentRecordInput {
  exceptionName?: string;
  message: string;
  requestId?: string;
  path?: string;
  statusCode?: number;
  severity?: 'warning' | 'error' | 'critical';
}

export interface IncidentActor {
  userId: string;
  requestId?: string;
}

function sanitizeText(value: unknown, max = 500): string {
  // Substring redaction (not whole-string) so genuine error text survives
  // while URLs, credentials and tokens can never enter telemetry.
  return String(value ?? '')
    .replace(/https?:\/\/\S+|s3:\/\/\S+|data:\S+/gi, '[REDACTED]')
    .replace(/\b(password|secret|token|api[_-]?key|authorization|cookie)\b\s*[:=]\s*\S*/gi, '$1=[REDACTED]')
    .replace(/bearer\s+\S+/gi, 'bearer [REDACTED]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]')
    .replace(/(?:^|\s)\/\S*(?:storage|uploads|documents)\/\S*/gi, ' [REDACTED]')
    .slice(0, max);
}

/** Route template without query string or concrete UUIDs, safe to store and group by. */
export function sanitizeIncidentPath(rawPath?: string): string | undefined {
  if (!rawPath) return undefined;
  const path = rawPath.split('?')[0];
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 300);
}

function fingerprintFor(title: string, exceptionName?: string): string {
  return createHash('sha256')
    .update(`${exceptionName ?? ''}\n${title}`)
    .digest('hex')
    .slice(0, 64);
}

/**
 * Genuine incident telemetry (Task 28). Recording is best-effort: callers
 * (the exception filter) swallow storage failures so telemetry can never
 * break application delivery. Messages pass through audit redaction and
 * truncation; raw payloads, headers and credentials never enter.
 */
@Injectable()
export class AdminIncidentsService {
  constructor(
    private readonly source: DataSource,
    @InjectRepository(IncidentGroup)
    private readonly groups: Repository<IncidentGroup>,
    @InjectRepository(IncidentOccurrence)
    private readonly occurrences: Repository<IncidentOccurrence>,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  async record(input: IncidentRecordInput): Promise<IncidentGroup | null> {
    const message = sanitizeText(input.message);
    if (!message || message === '[REDACTED]') return null;
    const exceptionName = sanitizeText(input.exceptionName ?? 'Error', 200);
    const path = sanitizeIncidentPath(input.path);
    const title = sanitizeText(
      path ? `${exceptionName} on ${path}` : exceptionName,
      300,
    );
    const normalizedMessage = message
      .slice(0, 120)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
      .replace(/\d+/g, '#');
    const fingerprint = fingerprintFor(`${title}\n${normalizedMessage}`, exceptionName);
    const requestId = input.requestId && AUDIT_UUID.test(input.requestId) ? input.requestId : undefined;
    const now = new Date();

    return this.source.transaction(async (manager) => {
      const groupRepo = manager.getRepository(IncidentGroup);
      const inserted = await manager.query(
        `INSERT INTO incident_groups
           (id, fingerprint, title, severity, status, occurrence_count, first_seen_at, last_seen_at, last_request_id)
         VALUES ($1, $2, $3, $4, 'open', 1, $5, $5, $6)
         ON CONFLICT (fingerprint) DO UPDATE SET
           occurrence_count = incident_groups.occurrence_count + 1,
           last_seen_at = EXCLUDED.last_seen_at,
           last_request_id = EXCLUDED.last_request_id,
           severity = EXCLUDED.severity,
           status = CASE WHEN incident_groups.status = 'resolved' THEN 'open' ELSE incident_groups.status END,
           resolved_by = CASE WHEN incident_groups.status = 'resolved' THEN NULL ELSE incident_groups.resolved_by END
         RETURNING id`,
        [randomUUID(), fingerprint, title, input.severity ?? 'error', now, requestId ?? null],
      );
      const groupId = (Array.isArray(inserted?.[0]) ? inserted[0][0]?.id : inserted?.[0]?.id) ?? inserted?.id;
      if (!groupId) throw new Error('Incident group upsert returned no id');

      await manager.getRepository(IncidentOccurrence).save(
        manager.getRepository(IncidentOccurrence).create({
          id: randomUUID(),
          groupId,
          exceptionName,
          message,
          requestId,
          path,
          statusCode: input.statusCode,
        }),
      );
      return groupRepo.findOne({ where: { id: groupId } });
    });
  }

  private mapGroup(group: IncidentGroup) {
    return {
      id: group.id,
      title: group.title,
      severity: group.severity,
      status: group.status,
      occurrenceCount: group.occurrenceCount,
      firstSeenAt: group.firstSeenAt,
      lastSeenAt: group.lastSeenAt,
      lastRequestId: group.lastRequestId ?? undefined,
      acknowledgedBy: group.acknowledgedBy ?? undefined,
      resolvedBy: group.resolvedBy ?? undefined,
      resolutionNote: group.resolutionNote ?? undefined,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    };
  }

  async listIncidents(query: {
    status?: string; severity?: string; page?: number; limit?: number;
  }) {
    const page = Math.max(1, Math.trunc(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit) || 20)));
    const qb = this.groups.createQueryBuilder('g');
    if (query.status) qb.andWhere('g.status = :status', { status: query.status });
    if (query.severity) qb.andWhere('g.severity = :severity', { severity: query.severity });
    qb.orderBy('g.lastSeenAt', 'DESC').addOrderBy('g.id', 'DESC')
      .skip((page - 1) * limit).take(limit);
    const [rows, total] = await qb.getManyAndCount();
    return {
      data: rows.map((row) => this.mapGroup(row)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getIncident(id: string) {
    const group = await this.groups.findOne({ where: { id } });
    if (!group) throw new NotFoundException('Incident not found');
    const recent = await this.occurrences.find({
      where: { groupId: id },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 20,
    });
    return {
      ...this.mapGroup(group),
      occurrences: recent.map((o) => ({
        id: o.id,
        exceptionName: o.exceptionName ?? undefined,
        message: o.message,
        requestId: o.requestId ?? undefined,
        path: o.path ?? undefined,
        statusCode: o.statusCode ?? undefined,
        createdAt: o.createdAt,
      })),
    };
  }

  async transition(
    id: string,
    action: 'acknowledge' | 'resolve',
    note: string | undefined,
    actor: IncidentActor,
  ) {
    if (action === 'resolve' && (!note || note.trim().length < 3)) {
      throw new UnprocessableEntityException('A note of at least 3 characters is required to resolve an incident');
    }
    if (!this.audit) throw new Error('Audit writer is not configured for incident updates');

    await this.source.transaction(async (manager) => {
      const repository = manager.getRepository(IncidentGroup);
      const group = await repository.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!group) throw new NotFoundException('Incident not found');

      const before = { status: group.status, occurrenceCount: group.occurrenceCount };
      if (action === 'acknowledge') {
        if (group.status !== 'open') {
          throw new ConflictException(`Cannot acknowledge an incident in status ${group.status}`);
        }
        group.status = 'acknowledged';
        group.acknowledgedBy = actor.userId;
        if (note) group.resolutionNote = note.trim().slice(0, 1000);
      } else {
        if (group.status === 'resolved') {
          throw new ConflictException('Incident is already resolved');
        }
        group.status = 'resolved';
        group.resolvedBy = actor.userId;
        group.resolutionNote = note!.trim().slice(0, 1000);
      }
      await repository.save(group);

      await this.audit!.write(manager, {
        eventKey: `incident-${action}:${randomUUID()}`,
        actorId: actor.userId,
        action: action === 'acknowledge' ? AuditAction.INCIDENT_ACKNOWLEDGED : AuditAction.INCIDENT_RESOLVED,
        targetType: 'incident_group',
        targetId: id,
        requestId: actor.requestId,
        metadata: {
          action,
          note: note ? sanitizeText(note, 500) : null,
          before,
          after: { status: group.status, occurrenceCount: group.occurrenceCount },
        },
      });
    });
    return this.getIncident(id);
  }
}

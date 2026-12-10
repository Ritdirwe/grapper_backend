import {
  BadRequestException, ForbiddenException, GoneException, Inject, Injectable,
  NotFoundException, Optional, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AdminExportJob } from '../../domain/entities/admin-export-job.entity';
import { toCsv } from '@common/serialization/csv';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

export const EXPORT_MAX_ROWS = 5000;
export const EXPORT_TTL_MS = 15 * 60 * 1000;

export type ExportEntity = 'transactions' | 'audit_logs' | 'support_tickets';

interface ExportDefinition {
  entity: ExportEntity;
  permission: string;
  headers: string[];
  buildQuery(filters: Record<string, unknown>): { sql: string; params: unknown[] };
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function dateRange(filters: Record<string, unknown>) {
  const parts: string[] = [];
  const params: unknown[] = [];
  const from = typeof filters.from === 'string' ? new Date(filters.from) : undefined;
  const to = typeof filters.to === 'string' ? new Date(filters.to) : undefined;
  if (from && Number.isNaN(from.getTime())) throw new BadRequestException('Invalid from date filter');
  if (to && Number.isNaN(to.getTime())) throw new BadRequestException('Invalid to date filter');
  return { from, to, parts, params };
}

/**
 * Bounded, audited, expiring exports (Task 27). Only allowlisted entities
 * and safe projections leave the server; the full filtered set is exported
 * up to an explicit row cap and truncation is disclosed on the job, never
 * silently reduced to the current page.
 */
export const EXPORT_DEFINITIONS: Record<ExportEntity, ExportDefinition> = {
  transactions: {
    entity: 'transactions',
    permission: 'billing.admin.transaction.read',
    headers: ['reference', 'type', 'amount', 'currency', 'status', 'gateway', 'order_id', 'booking_id', 'created_at'],
    buildQuery(filters) {
      const { from, to, parts, params } = dateRange(filters);
      void parts;
      const clauses: string[] = [];
      if (filters.status) { params.push(String(filters.status)); clauses.push(`status = $${params.length}`); }
      if (filters.reference) {
        params.push(`%${escapeLike(String(filters.reference))}%`);
        clauses.push(`reference ILIKE $${params.length} ESCAPE '\\'`);
      }
      if (from) { params.push(from); clauses.push(`created_at >= $${params.length}`); }
      if (to) { params.push(to); clauses.push(`created_at < $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return {
        sql: `SELECT reference, type, amount::text AS amount, currency, status, gateway,
                     order_id::text AS order_id, booking_id::text AS booking_id, created_at
              FROM transactions ${where}
              ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`,
        params,
      };
    },
  },
  audit_logs: {
    entity: 'audit_logs',
    permission: 'ops.reporting.audit-log.read',
    headers: ['created_at', 'actor_id', 'action', 'target_type', 'target_id', 'request_id', 'event_key'],
    buildQuery(filters) {
      const { from, to } = dateRange(filters);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filters.actorId) { params.push(String(filters.actorId)); clauses.push(`actor_id = $${params.length}`); }
      if (filters.action) { params.push(String(filters.action)); clauses.push(`action = $${params.length}`); }
      if (filters.targetType) { params.push(String(filters.targetType)); clauses.push(`target_type = $${params.length}`); }
      if (filters.requestId) { params.push(String(filters.requestId)); clauses.push(`request_id = $${params.length}`); }
      if (from) { params.push(from); clauses.push(`created_at >= $${params.length}`); }
      if (to) { params.push(to); clauses.push(`created_at < $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return {
        sql: `SELECT created_at, actor_id::text AS actor_id, action, target_type, target_id, request_id::text AS request_id, event_key
              FROM audit_logs ${where}
              ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`,
        params,
      };
    },
  },
  support_tickets: {
    entity: 'support_tickets',
    permission: 'ops.support.ticket.read',
    headers: ['id', 'status', 'priority', 'assignee_id', 'first_response_at', 'last_public_reply_at', 'created_at'],
    buildQuery(filters) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filters.status) { params.push(String(filters.status)); clauses.push(`status = $${params.length}`); }
      if (filters.priority) { params.push(String(filters.priority)); clauses.push(`priority = $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return {
        sql: `SELECT id::text AS id, status, priority, assigned_to::text AS assignee_id,
                     first_response_at, last_public_reply_at, created_at
              FROM support_tickets ${where}
              ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`,
        params,
      };
    },
  },
};

export interface ExportActor {
  userId: string;
  requestId?: string;
  permissions: string[];
}

@Injectable()
export class AdminExportService {
  constructor(
    private readonly source: DataSource,
    @InjectRepository(AdminExportJob)
    private readonly jobs: Repository<AdminExportJob>,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private definitionFor(entity: string): ExportDefinition {
    const definition = EXPORT_DEFINITIONS[entity as ExportEntity];
    if (!definition) {
      throw new BadRequestException(
        `Unsupported export entity: ${entity}. Allowed: ${Object.keys(EXPORT_DEFINITIONS).join(', ')}`,
      );
    }
    return definition;
  }

  private mapJob(job: AdminExportJob) {
    return {
      id: job.id,
      entity: job.entity,
      format: job.format,
      filters: job.filters,
      status: job.status,
      rowCount: job.rowCount,
      truncated: job.truncated,
      error: job.error ?? undefined,
      expiresAt: job.expiresAt,
      downloadedAt: job.downloadedAt ?? undefined,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  async createExport(entity: string, filters: Record<string, unknown>, actor: ExportActor) {
    const definition = this.definitionFor(entity);
    if (!actor.permissions.includes(definition.permission)) {
      throw new ForbiddenException(`Missing permission ${definition.permission} for ${entity} exports`);
    }
    if (!this.audit) throw new Error('Audit writer is not configured for exports');

    const job = await this.jobs.save(this.jobs.create({
      requestedBy: actor.userId,
      entity: definition.entity,
      format: 'csv',
      filters: filters ?? {},
      status: 'pending',
      rowCount: 0,
      truncated: false,
      expiresAt: new Date(Date.now() + EXPORT_TTL_MS),
    }));

    try {
      const { sql, params } = definition.buildQuery(filters ?? {});
      const rows = await this.source.query(sql, [...params, EXPORT_MAX_ROWS + 1]);
      const truncated = rows.length > EXPORT_MAX_ROWS;
      const bounded = truncated ? rows.slice(0, EXPORT_MAX_ROWS) : rows;
      job.content = toCsv(definition.headers, bounded);
      job.rowCount = bounded.length;
      job.truncated = truncated;
      job.status = 'ready';
    } catch (error) {
      job.status = 'failed';
      job.error = error instanceof Error ? error.message.slice(0, 300) : 'Export failed';
    }
    await this.jobs.save(job);

    await this.source.transaction(async (manager) => {
      await this.audit!.write(manager, {
        eventKey: `export-create:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.EXPORT_CREATED,
        targetType: 'admin_export_job',
        targetId: job.id,
        requestId: actor.requestId,
        metadata: {
          entity: definition.entity,
          filters: filters ?? {},
          status: job.status,
          rowCount: job.rowCount,
          truncated: job.truncated,
        },
      });
    });

    return this.mapJob(job);
  }

  private async loadOwnJob(id: string, actor: ExportActor): Promise<AdminExportJob> {
    const job = await this.jobs.findOne({ where: { id } });
    // Owner-scoped: another staff member's job is indistinguishable from missing.
    if (!job || job.requestedBy !== actor.userId) {
      throw new NotFoundException('Export not found');
    }
    return job;
  }

  private async expireIfNeeded(job: AdminExportJob): Promise<AdminExportJob> {
    if (job.status === 'ready' && new Date(job.expiresAt).getTime() <= Date.now()) {
      job.status = 'expired';
      job.content = undefined;
      await this.jobs.save(job);
    }
    return job;
  }

  async getExport(id: string, actor: ExportActor) {
    const job = await this.expireIfNeeded(await this.loadOwnJob(id, actor));
    return this.mapJob(job);
  }

  async listMyExports(actor: ExportActor) {
    const jobs = await this.jobs.find({
      where: { requestedBy: actor.userId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 50,
    });
    const mapped = [];
    for (const job of jobs) mapped.push(this.mapJob(await this.expireIfNeeded(job)));
    return mapped;
  }

  async downloadExport(id: string, actor: ExportActor): Promise<{ content: string; filename: string; job: AdminExportJob }> {
    const job = await this.expireIfNeeded(await this.loadOwnJob(id, actor));
    if (job.status === 'expired') {
      throw new GoneException('This export has expired. Create a new export.');
    }
    if (job.status !== 'ready' || !job.content) {
      throw new UnprocessableEntityException(`Export is not downloadable (status ${job.status})`);
    }
    const definition = this.definitionFor(job.entity);
    if (!actor.permissions.includes(definition.permission)) {
      throw new ForbiddenException(`Missing permission ${definition.permission} for ${job.entity} exports`);
    }
    if (!this.audit) throw new Error('Audit writer is not configured for exports');

    job.downloadedAt = new Date();
    await this.source.transaction(async (manager) => {
      await manager.getRepository(AdminExportJob).save(job);
      await this.audit!.write(manager, {
        eventKey: `export-download:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.EXPORT_DOWNLOADED,
        targetType: 'admin_export_job',
        targetId: job.id,
        requestId: actor.requestId,
        metadata: { entity: job.entity, rowCount: job.rowCount, truncated: job.truncated },
      });
    });

    return {
      content: job.content,
      filename: `grapper-${job.entity}-export.csv`,
      job,
    };
  }
}

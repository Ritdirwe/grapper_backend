import { Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AdminSettingsService } from './admin-settings.service';

export interface WorkloadQueue {
  key: string;
  title: string;
  href: string;
  available: boolean;
  count: number | null;
  oldestAt: string | null;
  details?: Record<string, number>;
  error?: string;
}

interface QueueDefinition {
  key: string;
  title: string;
  href: string;
  permission: string;
  countSql: string;
  oldestSql: string;
  detailsSql?: Array<{ name: string; sql: string }>;
}

const QUEUES: QueueDefinition[] = [
  {
    key: 'verifications',
    title: 'Verifications awaiting review',
    href: '/admin/verifications',
    permission: 'ops.user-verification-queue.read',
    countSql: `SELECT COUNT(*)::int AS c FROM verification_requests WHERE status = 'pending'`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM verification_requests WHERE status = 'pending'`,
  },
  {
    key: 'reports',
    title: 'Reports awaiting triage',
    href: '/admin/moderation/reports',
    permission: 'ops.moderation.report.read',
    countSql: `SELECT COUNT(*)::int AS c FROM moderation_reports WHERE status = 'pending'`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM moderation_reports WHERE status = 'pending'`,
  },
  {
    key: 'disputes',
    title: 'Open disputes',
    href: '/admin/disputes',
    permission: 'ops.admin.dispute-list.read',
    countSql: `SELECT COUNT(*)::int AS c FROM disputes WHERE status IN ('open', 'under_review')`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM disputes WHERE status IN ('open', 'under_review')`,
  },
  {
    key: 'support',
    title: 'Support tickets needing a reply',
    href: '/admin/support-tickets',
    permission: 'ops.support.ticket.read',
    countSql: `SELECT COUNT(*)::int AS c FROM support_tickets WHERE status IN ('open', 'under_review', 'awaiting_user')`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM support_tickets WHERE status IN ('open', 'under_review', 'awaiting_user') AND first_response_at IS NULL`,
    detailsSql: [
      {
        name: 'awaiting_first_response_over_sla',
        sql: `SELECT COUNT(*)::int AS c FROM support_tickets
              WHERE status IN ('open', 'under_review', 'awaiting_user')
                AND first_response_at IS NULL
                AND created_at < now() - ($1::int * interval '1 hour')`,
      },
    ],
  },
  {
    key: 'finance_exceptions',
    title: 'Financial exceptions',
    href: '/admin/approvals',
    permission: 'billing.admin.transaction.read',
    countSql: `SELECT
       (SELECT COUNT(*) FROM refunds WHERE status = 'unknown')::int
       + (SELECT COUNT(*) FROM admin_operation_requests WHERE status = 'unknown')::int
       + (SELECT COUNT(*) FROM payouts WHERE status = 'processing' AND updated_at < now() - interval '1 hour')::int
       + (SELECT COUNT(*) FROM admin_operation_requests WHERE status = 'pending_approval' AND kind LIKE 'finance.%')::int AS c`,
    oldestSql: `SELECT MIN(oldest) AS oldest FROM (
       SELECT MIN(created_at) AS oldest FROM refunds WHERE status = 'unknown'
       UNION ALL SELECT MIN(created_at) FROM admin_operation_requests WHERE status = 'unknown'
       UNION ALL SELECT MIN(updated_at) FROM payouts WHERE status = 'processing' AND updated_at < now() - interval '1 hour'
       UNION ALL SELECT MIN(created_at) FROM admin_operation_requests WHERE status = 'pending_approval' AND kind LIKE 'finance.%'
     ) attempts`,
    detailsSql: [
      { name: 'unknown_refunds', sql: `SELECT COUNT(*)::int AS c FROM refunds WHERE status = 'unknown'` },
      { name: 'unknown_operations', sql: `SELECT COUNT(*)::int AS c FROM admin_operation_requests WHERE status = 'unknown'` },
      { name: 'stuck_processing_payouts', sql: `SELECT COUNT(*)::int AS c FROM payouts WHERE status = 'processing' AND updated_at < now() - interval '1 hour'` },
      { name: 'pending_approvals', sql: `SELECT COUNT(*)::int AS c FROM admin_operation_requests WHERE status = 'pending_approval' AND kind LIKE 'finance.%'` },
    ],
  },
  {
    key: 'ads_review',
    title: 'Advertisements awaiting review',
    href: '/admin/ads?status=pending_review',
    permission: 'ops.admin.ads.read',
    countSql: `SELECT COUNT(*)::int AS c FROM advertisements WHERE status = 'pending_review'`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM advertisements WHERE status = 'pending_review'`,
  },
  {
    key: 'flagged_accounts',
    title: 'Open account risk flags',
    href: '/admin/flagged',
    permission: 'ops.admin.flag.read',
    countSql: `SELECT COUNT(*)::int AS c FROM account_risk_flags WHERE status = 'open'`,
    oldestSql: `SELECT MIN(created_at) AS oldest FROM account_risk_flags WHERE status = 'open'`,
  },
];

/**
 * Operations-first workload (Task 26). Each queue is included only when the
 * viewer holds that queue's capability, so counts can never be inferred
 * across permission boundaries. A permitted queue whose source is
 * unavailable is reported as unavailable, never as zero.
 */
@Injectable()
export class AdminWorkloadService {
  constructor(
    private readonly source: DataSource,
    @Optional() private readonly settings?: AdminSettingsService,
  ) {}

  private async slaHours(): Promise<number> {
    const value = await this.settings?.getValue('support.first_response_sla_hours').catch(() => undefined);
    const hours = Number(value ?? 48);
    return Number.isInteger(hours) && hours >= 1 && hours <= 336 ? hours : 48;
  }

  async getWorkload(viewerPermissions: string[]): Promise<{ generatedAt: string; slaHours: number; queues: WorkloadQueue[] }> {
    const slaHours = await this.slaHours().catch(() => 48);
    const queues: WorkloadQueue[] = [];

    for (const definition of QUEUES) {
      if (!viewerPermissions.includes(definition.permission)) continue;
      try {
        const [countRows, oldestRows] = await Promise.all([
          this.source.query(definition.countSql),
          this.source.query(definition.oldestSql),
        ]);
        const details: Record<string, number> = {};
        for (const detail of definition.detailsSql ?? []) {
          const rows = await this.source.query(detail.sql, detail.sql.includes('$1') ? [slaHours] : []);
          details[detail.name] = Number(rows[0]?.c ?? 0);
        }
        queues.push({
          key: definition.key,
          title: definition.title,
          href: definition.href,
          available: true,
          count: Number(countRows[0]?.c ?? 0),
          oldestAt: oldestRows[0]?.oldest ? new Date(oldestRows[0].oldest).toISOString() : null,
          ...(Object.keys(details).length ? { details } : {}),
        });
      } catch {
        queues.push({
          key: definition.key,
          title: definition.title,
          href: definition.href,
          available: false,
          count: null,
          oldestAt: null,
          error: 'unavailable',
        });
      }
    }

    return { generatedAt: new Date().toISOString(), slaHours, queues };
  }
}

import 'reflect-metadata';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DataSource } from 'typeorm';

/**
 * Read-only back-office preflight (Task 34).
 *
 * Reports migration state, gross/net release discrepancies, duplicate
 * milestone releases, unresolved gateway outcomes, orphaned release
 * sources, canonical review-schema presence, owner coverage and the
 * financial execution gate. It never writes: any --write argument is
 * refused outright. Remediation is documented, never automatic, because
 * mutating financial history requires reviewed operational action.
 *
 * Usage (against a disposable or explicitly intended local database):
 *   node -r ts-node/register -r ./tsconfig-paths-bootstrap.js scripts/backoffice-preflight.ts [--json]
 */

export interface PreflightCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  count?: number;
  detail: string;
}

export interface PreflightReport {
  generatedAt: string;
  database: string;
  financialExecutionEnabled: boolean;
  checks: PreflightCheck[];
}

function safeCount(value: unknown): number {
  return Number(value ?? 0);
}

export async function runReleaseDiscrepancyQuery(source: DataSource) {
  return source.query(`
    SELECT 'order' AS source_type, o.id::text AS source_id, o.currency,
           COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) AS released_gross,
           o.provider_earnings AS max_releasable
    FROM orders o
    JOIN payout_releases pr ON pr.source_type = 'order' AND pr.source_id::text = o.id::text
    GROUP BY o.id, o.currency, o.provider_earnings
    HAVING COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) > o.provider_earnings
    UNION ALL
    SELECT 'booking', b.id::text, b.currency,
           COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0),
           GREATEST(b.amount - COALESCE(b.platform_fee, 0), 0)
    FROM bookings b
    JOIN payout_releases pr ON pr.source_type = 'booking' AND pr.source_id::text = b.id::text
    GROUP BY b.id, b.currency, b.amount, b.platform_fee
    HAVING COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) > GREATEST(b.amount - COALESCE(b.platform_fee, 0), 0)`);
}

export async function runPreflight(source: DataSource): Promise<PreflightReport> {
  const checks: PreflightCheck[] = [];
  const check = async (
    name: string,
    fn: () => Promise<PreflightCheck>,
  ) => {
    try {
      checks.push(await fn());
    } catch (error) {
      checks.push({
        name,
        status: 'fail',
        detail: `check unavailable: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown error'}`,
      });
    }
  };

  await check('migrations', async () => {
    const appliedRows = await source.query(
      'SELECT name FROM migrations ORDER BY timestamp ASC',
    );
    const applied = new Set<string>(appliedRows.map((r: any) => r.name));
    const dir = resolve(__dirname, '..', 'src', 'infrastructure', 'database', 'migrations');
    const files = existsSync(dir)
      ? readdirSync(dir).filter((f) => f.endsWith('.ts') && /^\d+-/.test(f))
      : [];
    // Applied migration names are class names ending with the same timestamp
    // prefix used by the migration filename (e.g. 1787900000000-AddBatchG....ts
    // is recorded as AddBatchGExportsIncidents1787900000000).
    const pending = files.filter((f) => {
      const timestamp = (f.match(/^(\d+)-/) ?? [])[1];
      if (!timestamp) return true;
      return ![...applied].some((name) => name.endsWith(timestamp));
    });
    const latestApplied = appliedRows.length
      ? appliedRows[appliedRows.length - 1].name
      : 'none';
    return {
      name: 'migrations',
      status: pending.length ? 'warn' : 'ok',
      count: applied.size,
      detail: pending.length
        ? `${applied.size} applied (latest ${latestApplied}); ${pending.length} pending: ${pending.slice(0, 5).join(', ')}`
        : `${applied.size} applied (latest ${latestApplied}); none pending`,
    };
  });

  await check('release_discrepancies', async () => {
    const rows = await runReleaseDiscrepancyQuery(source);
    return {
      name: 'release_discrepancies',
      status: rows.length ? 'fail' : 'ok',
      count: rows.length,
      detail: rows.length
        ? `${rows.length} source(s) released above gross entitlement; quarantine before enabling financial writes`
        : 'no gross/net release discrepancies',
    };
  });

  await check('duplicate_milestone_releases', async () => {
    const rows = await source.query(`
      SELECT source_type, source_id::text AS source_id, milestone_id::text AS milestone_id, COUNT(*)::int AS c
      FROM payout_releases
      WHERE milestone_id IS NOT NULL
      GROUP BY source_type, source_id, milestone_id
      HAVING COUNT(*) > 1`);
    return {
      name: 'duplicate_milestone_releases',
      status: rows.length ? 'fail' : 'ok',
      count: rows.length,
      detail: rows.length
        ? `${rows.length} milestone(s) with duplicate releases (unique index should prevent new ones)`
        : 'no duplicate milestone releases',
    };
  });

  await check('unresolved_gateway_outcomes', async () => {
    const [refunds, operations, payouts] = await Promise.all([
      source.query(`SELECT COUNT(*)::int AS c FROM refunds WHERE status = 'unknown'`).catch(() => [{ c: 0 }]),
      source.query(`SELECT COUNT(*)::int AS c FROM admin_operation_requests WHERE status = 'unknown'`).catch(() => [{ c: 0 }]),
      source.query(
        `SELECT COUNT(*)::int AS c FROM payouts WHERE status = 'processing' AND updated_at < now() - interval '1 hour'`,
      ).catch(() => [{ c: 0 }]),
    ]);
    const total = safeCount(refunds[0]?.c) + safeCount(operations[0]?.c) + safeCount(payouts[0]?.c);
    return {
      name: 'unresolved_gateway_outcomes',
      status: total ? 'warn' : 'ok',
      count: total,
      detail: `unknown refunds=${safeCount(refunds[0]?.c)}, unknown operations=${safeCount(operations[0]?.c)}, stuck processing payouts=${safeCount(payouts[0]?.c)}`,
    };
  });

  await check('orphaned_release_sources', async () => {
    const rows = await source.query(`
      SELECT COUNT(*)::int AS c FROM payout_releases pr
      WHERE (pr.source_type = 'order' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id::text = pr.source_id::text))
         OR (pr.source_type = 'booking' AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id::text = pr.source_id::text))`);
    const count = safeCount(rows[0]?.c);
    return {
      name: 'orphaned_release_sources',
      status: count ? 'warn' : 'ok',
      count,
      detail: count
        ? `${count} payout release(s) reference missing sources; review before reconciliation`
        : 'all payout release sources resolve',
    };
  });

  await check('review_schema', async () => {
    const rows = await source.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'reviews'
        AND column_name IN ('user_id', 'review_type', 'moderation_status', 'version')`);
    const present = new Set(rows.map((r: any) => r.column_name));
    const missing = ['user_id', 'review_type', 'moderation_status', 'version'].filter((c) => !present.has(c));
    return {
      name: 'review_schema',
      status: missing.length ? 'fail' : 'ok',
      count: missing.length,
      detail: missing.length
        ? `canonical reviews columns missing: ${missing.join(', ')} (expected marketplace/reviews entity shape)`
        : 'canonical review columns present (user_id, review_type, moderation_status, version)',
    };
  });

  await check('staff_owner_coverage', async () => {
    const rows = await source.query(
      `SELECT COUNT(DISTINCT user_id)::int AS c FROM staff_role_assignments WHERE role_key = 'owner'`,
    );
    const count = safeCount(rows[0]?.c);
    return {
      name: 'staff_owner_coverage',
      status: count ? 'ok' : 'fail',
      count,
      detail: count
        ? `${count} staff owner(s) assigned`
        : 'no staff owner assigned — provision owners before any production rollout',
    };
  });

  await check('ads_pending_review_backlog', async () => {
    const rows = await source.query(
      `SELECT COUNT(*)::int AS c FROM advertisements WHERE status = 'pending_review'`,
    ).catch(() => [{ c: 0 }]);
    const count = safeCount(rows[0]?.c);
    return {
      name: 'ads_pending_review_backlog',
      status: 'ok',
      count,
      detail: `${count} advertisement(s) awaiting review`,
    };
  });

  const enabled = process.env.FINANCIAL_EXECUTION_ENABLED === 'true';
  checks.push({
    name: 'financial_execution_gate',
    status: enabled ? 'warn' : 'ok',
    detail: enabled
      ? 'FINANCIAL_EXECUTION_ENABLED is ON — only acceptable in a verified sandbox'
      : 'FINANCIAL_EXECUTION_ENABLED is off (default) — money execution gated',
  });

  return {
    generatedAt: new Date().toISOString(),
    database: process.env.DATABASE_NAME || 'grapper_marketplace',
    financialExecutionEnabled: enabled,
    checks,
  };
}

export function formatPreflightReport(report: PreflightReport): string {
  const lines = [
    `Back-office preflight — ${report.generatedAt}`,
    `Database: ${report.database} · FINANCIAL_EXECUTION_ENABLED=${report.financialExecutionEnabled ? 'ON' : 'off'}`,
    '',
  ];
  for (const check of report.checks) {
    lines.push(`[${check.status.toUpperCase()}] ${check.name}${check.count !== undefined ? ` (${check.count})` : ''} — ${check.detail}`);
  }
  lines.push('', 'Read-only report. No data was mutated; remediation requires reviewed operational action.');
  return lines.join('\n');
}

async function main() {
  if (process.argv.includes('--write')) {
    console.error('Refusing --write: preflight is read-only by design. Remediation is manual and reviewed.');
    process.exitCode = 2;
    return;
  }
  const { dataSourceOptions } = await import('../src/infrastructure/database/data-source');
  const { DataSource } = await import('typeorm');
  const dataSource = new DataSource({ ...dataSourceOptions, logging: false });
  await dataSource.initialize();
  try {
    const report = await runPreflight(dataSource);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatPreflightReport(report));
    }
    if (report.checks.some((c) => c.status === 'fail')) process.exitCode = 1;
  } finally {
    await dataSource.destroy().catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('preflight failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

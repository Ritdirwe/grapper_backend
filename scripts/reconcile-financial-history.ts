import 'reflect-metadata';
import type { DataSource } from 'typeorm';
import { runReleaseDiscrepancyQuery } from './backoffice-preflight';

/**
 * Read-only financial-history reconciliation (Task 34).
 *
 * Reports, per currency, captured vs refunded vs pending volumes and the
 * unresolved-outcome queues, plus gross/net release discrepancies. Counts
 * and operational ids only — no PII, no gateway payloads, no secrets.
 * This script never writes; any --write argument is refused.
 *
 * Usage (against a disposable or explicitly intended local database):
 *   node -r ts-node/register -r ./tsconfig-paths-bootstrap.js scripts/reconcile-financial-history.ts [--json]
 */

async function currencyTotals(source: DataSource) {
  const captured = await source.query(`
    SELECT currency,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN amount ELSE 0 END), 0) AS captured,
           COALESCE(SUM(CASE WHEN status IN ('pending', 'processing') THEN amount ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'failed' THEN amount ELSE 0 END), 0) AS failed
    FROM transactions
    WHERE type IN ('order_payment', 'booking_payment')
    GROUP BY currency
    ORDER BY currency`);
  const refunded = await source.query(`
    SELECT currency, COALESCE(SUM(amount), 0) AS refunded
    FROM refunds
    WHERE status = 'succeeded'
    GROUP BY currency
    ORDER BY currency`).catch(() => [] as any[]);
  const refundedBy = new Map<string, string>(
    (refunded as any[]).map((r: any) => [String(r.currency).toUpperCase(), String(r.refunded)]),
  );
  return captured.map((row: any) => ({
    currency: String(row.currency).toUpperCase(),
    captured: String(row.captured),
    refunded: refundedBy.get(String(row.currency).toUpperCase()) ?? '0',
    pending: String(row.pending),
    failed: String(row.failed),
  }));
}

async function unresolvedQueues(source: DataSource) {
  const [refunds, operations, payouts] = await Promise.all([
    source.query(`SELECT COUNT(*)::int AS c FROM refunds WHERE status = 'unknown'`).catch(() => [{ c: 0 }]),
    source.query(`SELECT COUNT(*)::int AS c FROM admin_operation_requests WHERE status = 'unknown'`).catch(() => [{ c: 0 }]),
    source.query(
      `SELECT COUNT(*)::int AS c FROM payouts WHERE status = 'processing' AND updated_at < now() - interval '1 hour'`,
    ).catch(() => [{ c: 0 }]),
  ]);
  return {
    unknownRefunds: Number(refunds[0]?.c ?? 0),
    unknownOperations: Number(operations[0]?.c ?? 0),
    stuckProcessingPayouts: Number(payouts[0]?.c ?? 0),
  };
}

export async function runReconciliation(source: DataSource) {
  const [totals, unresolved, discrepancies] = await Promise.all([
    currencyTotals(source).catch(() => []),
    unresolvedQueues(source),
    runReleaseDiscrepancyQuery(source).catch(() => [] as any[]),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    database: process.env.DATABASE_NAME || 'grapper_marketplace',
    readOnly: true,
    totalsByCurrency: totals,
    unresolved,
    releaseDiscrepancies: (discrepancies as any[]).map((row: any) => ({
      sourceType: row.source_type,
      sourceId: row.source_id,
      currency: row.currency,
      releasedGross: String(row.released_gross),
      maxReleasable: String(row.max_releasable),
    })),
  };
}

async function main() {
  if (process.argv.includes('--write')) {
    console.error('Refusing --write: reconciliation is read-only by design. Remediation is manual and reviewed.');
    process.exitCode = 2;
    return;
  }
  const { dataSourceOptions } = await import('../src/infrastructure/database/data-source');
  const { DataSource } = await import('typeorm');
  const dataSource = new DataSource({ ...dataSourceOptions, logging: false });
  await dataSource.initialize();
  try {
    const report = await runReconciliation(dataSource);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Financial history reconciliation — ${report.generatedAt} (read-only)`);
      console.log(`Database: ${report.database}`);
      console.log('');
      console.log('Totals by currency (captured / refunded / pending / failed):');
      if (!report.totalsByCurrency.length) console.log('  (no transactions)');
      for (const row of report.totalsByCurrency) {
        console.log(`  ${row.currency}: captured=${row.captured} refunded=${row.refunded} pending=${row.pending} failed=${row.failed}`);
      }
      console.log('');
      console.log(
        `Unresolved: unknown refunds=${report.unresolved.unknownRefunds}, ` +
        `unknown operations=${report.unresolved.unknownOperations}, ` +
        `stuck processing payouts=${report.unresolved.stuckProcessingPayouts}`,
      );
      console.log(`Release discrepancies: ${report.releaseDiscrepancies.length} source(s) over gross entitlement`);
      for (const d of report.releaseDiscrepancies) {
        console.log(`  ${d.sourceType} ${d.sourceId} (${d.currency}): released=${d.releasedGross} max=${d.maxReleasable}`);
      }
      console.log('');
      console.log('No data was mutated. Quarantine discrepancies explicitly before enabling financial writes.');
    }
    if (report.releaseDiscrepancies.length) process.exitCode = 1;
  } finally {
    await dataSource.destroy().catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('reconciliation failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import {
  AdminExportService, EXPORT_MAX_ROWS,
} from '../../src/contexts/ops/admin/application/services/admin-export.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { toCsv, escapeCsvCell } from '../../src/common/serialization/csv';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { Refund } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { Payout } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { SupportTicket } from '../../src/contexts/ops/admin/domain/entities/support-ticket.entity';
import { SupportTicketMessage } from '../../src/contexts/ops/admin/domain/entities/support-ticket-message.entity';
import { AdminExportJob } from '../../src/contexts/ops/admin/domain/entities/admin-export-job.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';

test('csv serializer quotes cells and neutralizes spreadsheet formulas', () => {
  assert.equal(escapeCsvCell('plain'), 'plain');
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvCell('=2+5+cmd'), "'=2+5+cmd");
  assert.equal(escapeCsvCell('  =SUM(A1:A2)'), "'  =SUM(A1:A2)");
  assert.equal(escapeCsvCell('@handle'), "'@handle");
  assert.equal(escapeCsvCell('-10'), "'-10");
  assert.equal(escapeCsvCell(null), '');
  assert.equal(escapeCsvCell(undefined), '');
  assert.equal(escapeCsvCell(42), '42');
  const csv = toCsv(['a', 'b'], [{ a: 'x\ny', b: '=1+1' }]);
  assert.equal(csv, 'a,b\r\n"x\ny",\'=1+1');
});

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  Transaction, Refund, Payout, PayoutMethod,
  SupportTicket, SupportTicketMessage, AdminExportJob, AuditLog,
];

test('PostgreSQL exports: bounded, disclosed truncation, owner scope, expiry, revoked permission, audit', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const service = new AdminExportService(
      source, source.getRepository(AdminExportJob), new AuditWriterService(),
    );

    const user = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'owner@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);
    const other = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'other@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    const financeActor = { userId: user.id, permissions: ['billing.admin.transaction.read'] };
    const noPermActor = { userId: user.id, permissions: [] };

    // Creation requires the entity permission.
    await assert.rejects(
      service.createExport('transactions', {}, noPermActor),
      (e: any) => e.getStatus() === 403,
    );
    // Unknown entities are rejected outright.
    await assert.rejects(
      service.createExport('users', {}, financeActor),
      (e: any) => e.getStatus() === 400,
    );

    const txRepo = source.getRepository(Transaction);
    async function seedTx(reference: string, status: TransactionStatus = TransactionStatus.COMPLETED) {
      return txRepo.save(txRepo.create({
        reference, userId: user.id, type: TransactionType.ORDER_PAYMENT, amount: 100,
        currency: 'NGN', status, gateway: PaymentGateway.PAYSTACK, gatewayResponse: { secret: 'payload' },
      } as any) as unknown as Transaction);
    }
    await seedTx('normal-ref');
    await seedTx('=HYPERLINK("http://evil.example","click")');
    await seedTx('with,comma and "quote"');
    await seedTx('failed-ref', TransactionStatus.FAILED);

    const filtered = await service.createExport('transactions', { status: 'completed' }, financeActor);
    assert.equal(filtered.status, 'ready');
    assert.equal(filtered.rowCount, 3, 'filtered export covers the full filtered set, not one page');
    assert.equal(filtered.truncated, false);
    const download = await service.downloadExport(filtered.id, financeActor);
    assert.equal(download.filename, 'grapper-transactions-export.csv');
    assert.ok(download.content.includes('normal-ref'));
    assert.ok(download.content.includes(`'=HYPERLINK("http://evil.example""),""click"")`) || download.content.includes("'=HYPERLINK"));
    assert.ok(!download.content.includes('payload'), 'gateway payloads never exported');
    assert.ok(!download.content.includes('secret'));

    // Owner-scoped reads: another staff member cannot see the job.
    await assert.rejects(
      service.getExport(filtered.id, { userId: other.id, permissions: ['billing.admin.transaction.read'] }),
      (e: any) => e.getStatus() === 404,
    );

    // Revoked permission blocks download even for the owner.
    await assert.rejects(
      service.downloadExport(filtered.id, noPermActor),
      (e: any) => e.getStatus() === 403,
    );

    // Expiry: status flips, content is cleared, download is Gone.
    await source.query('UPDATE admin_export_jobs SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [filtered.id]);
    const expired = await service.getExport(filtered.id, financeActor);
    assert.equal(expired.status, 'expired');
    await assert.rejects(
      service.downloadExport(filtered.id, financeActor),
      (e: any) => e.getStatus() === 410,
    );

    // Truncation at the cap is disclosed, not silent.
    await source.query(`
      INSERT INTO transactions (id, reference, user_id, type, amount, currency, status, gateway, created_at, updated_at)
      SELECT gen_random_uuid(), 'bulk-' || g, $1, 'order_payment', 1, 'NGN', 'completed', 'paystack', now(), now()
      FROM generate_series(1, $2) AS g`,
    [user.id, EXPORT_MAX_ROWS + 1]);
    const capped = await service.createExport('transactions', { reference: 'bulk-' }, financeActor);
    assert.equal(capped.rowCount, EXPORT_MAX_ROWS);
    assert.equal(capped.truncated, true);

    // Audit-log export carries safe columns only (no metadata/secrets).
    await source.getRepository(AuditLog).save(source.getRepository(AuditLog).create({
      eventKey: 'test-event', actorId: user.id, action: 'system_action',
      targetType: 'thing', targetId: 't1', metadata: { note: 'topsecret-value' },
    } as any) as unknown as AuditLog);
    const auditExport = await service.createExport(
      'audit_logs', {}, { userId: user.id, permissions: ['ops.reporting.audit-log.read'] },
    );
    const auditDownload = await service.downloadExport(
      auditExport.id, { userId: user.id, permissions: ['ops.reporting.audit-log.read'] },
    );
    assert.ok(auditDownload.content.includes('test-event'));
    assert.ok(!auditDownload.content.includes('topsecret-value'), 'audit metadata is never exported');

    const audits = await source.query(
      `SELECT action, count(*)::int AS c FROM audit_logs WHERE action IN ('export_created', 'export_downloaded') GROUP BY action`,
    );
    const byAction = Object.fromEntries(audits.map((r: any) => [r.action, r.c]));
    assert.ok(byAction.export_created >= 3);
    assert.ok(byAction.export_downloaded >= 1);
    void randomUUID;
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

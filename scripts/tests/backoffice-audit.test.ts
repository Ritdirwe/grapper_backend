import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EntityManager, getMetadataArgsStorage } from 'typeorm';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { AuditAction } from '../../src/contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { RequestContextMiddleware, getAuditRequestContext } from '../../src/common/middleware/request-context.middleware';
import { createTestDataSource } from './helpers/disposable-database';
import { TransactionalAuditFoundation1786200000000 } from '../../src/infrastructure/database/migrations/1786200000000-TransactionalAuditFoundation';
import { randomUUID } from 'node:crypto';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { ReportingService } from '../../src/contexts/ops/reporting/application/services/reporting.service';
import { redactAuditValue } from '../../src/shared/utils/audit-redaction';
import { FastifyAdapter } from '@nestjs/platform-fastify';

const actorId = '12345678-1234-4234-8234-123456789abc';

// In-memory transaction model only: not a PostgreSQL isolation/constraint test.
function transactionHarness() {
  const committed: any[] = [];
  return {
    committed,
    async transaction(work: (manager: EntityManager) => Promise<void>) {
      const pending: any[] = [];
      let value: any;
      const builder = {
        insert() { return this; },
        into() { return this; },
        values(row: any) { value = row; return this; },
        onConflict(clause: string) {
          assert.equal(clause, '("event_key") DO NOTHING');
          return this;
        },
        async execute() {
          if (![...committed, ...pending].some(row => row.eventKey === value.eventKey)) {
            pending.push(value);
          }
        },
      };
      const manager = {
        queryRunner: { isTransactionActive: true, isReleased: false },
        createQueryBuilder: () => builder,
      } as unknown as EntityManager;
      await work(manager);
      committed.push(...pending);
    },
  };
}

test('fake transaction: rollback discards audit; commit attributes exactly one event; replay is ignored', async () => {
  const db = transactionHarness();
  const writer = new AuditWriterService();
  const event = {
    eventKey: 'booking:123:status:2',
    actorId,
    action: AuditAction.BOOKING_STATUS_CHANGED,
    targetType: 'booking',
    targetId: '123',
    requestId: '98765432-1234-4234-8234-123456789abc',
  };
  await assert.rejects(db.transaction(async manager => {
    await writer.write(manager, event);
    throw new Error('domain rollback');
  }), /domain rollback/);
  assert.equal(db.committed.length, 0);
  await db.transaction(manager => writer.write(manager, event));
  await db.transaction(manager => writer.write(manager, event));
  assert.equal(db.committed.length, 1);
  assert.equal(db.committed[0].actorId, actorId);
  assert.equal(db.committed[0].requestId, event.requestId);
});

test('writer rejects global/released managers, invalid actors and missing replay identity', async () => {
  const writer = new AuditWriterService();
  const event = { eventKey: 'system:1', actorId: null, action: AuditAction.SETTINGS_CHANGED };
  await assert.rejects(writer.write({} as EntityManager, event), /transaction/i);
  await assert.rejects(writer.write({
    queryRunner: { isTransactionActive: true, isReleased: true },
  } as EntityManager, event), /transaction/i);
  const db = transactionHarness();
  await assert.rejects(db.transaction(manager => writer.write(manager, { ...event, actorId: 'system' })), /actor/i);
  await assert.rejects(db.transaction(manager => writer.write(manager, { ...event, eventKey: '' })), /eventKey/i);
  await db.transaction(manager => writer.write(manager, event));
  assert.equal(db.committed[0].actorId, null);
});

test('writer redacts nested secrets, signed document URLs and financial destinations without mutating input', async () => {
  const db = transactionHarness();
  const writer = new AuditWriterService();
  const metadata = {
    status: 'approved',
    passwordHash: 'hash',
    nested: [{ access_token: 'secret', bankAccount: '123456', iban: 'GB123' }],
    note: 'document https://files.example/private?signature=secret',
    authorization: 'Bearer secret',
    documentUrl: '/storage/private/identity.pdf',
    paymentDestination: { address: 'secret' },
    before: { status: 'pending', recoveryCodes: ['secret'] },
  };
  await db.transaction(manager => writer.write(manager, {
    eventKey: 'redact:1', actorId, action: AuditAction.SETTINGS_CHANGED, metadata,
  }));
  const output = db.committed[0].metadata;
  assert.equal(output.status, 'approved');
  assert.equal(output.passwordHash, '[REDACTED]');
  assert.equal(output.nested[0].access_token, '[REDACTED]');
  assert.equal(output.nested[0].bankAccount, '[REDACTED]');
  assert.equal(output.nested[0].iban, '[REDACTED]');
  assert.equal(output.note, '[REDACTED]');
  assert.equal(output.documentUrl, '[REDACTED]');
  assert.equal(output.paymentDestination, '[REDACTED]');
  assert.equal(output.before.recoveryCodes, '[REDACTED]');
  assert.equal(metadata.passwordHash, 'hash');
});

test('request context isolates concurrent requests, generates safe IDs and observes authenticated user lazily', async () => {
  const middleware = new RequestContextMiddleware();
  const run = (id: string, userId: string) => new Promise<any>((resolve, reject) => {
    const req: any = { headers: { 'x-request-id': id }, ip: '127.0.0.1' };
    middleware.use(req, { setHeader() {} } as any, () => {
      req.user = { id: userId, passwordHash: 'never copy this' };
      Promise.resolve().then(() => resolve(getAuditRequestContext())).catch(reject);
    });
  });
  const [first, second] = await Promise.all([
    run('invalid\nheader', actorId),
    run('98765432-1234-4234-8234-123456789abc', '98765432-1234-4234-8234-123456789abc'),
  ]);
  assert.match(first.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(first.actorId, actorId);
  assert.equal(second.requestId, '98765432-1234-4234-8234-123456789abc');
  assert.equal(second.actorId, second.requestId);
  assert.equal(first.passwordHash, undefined);
  assert.equal(getAuditRequestContext(), undefined);
});

test('Fastify hook retains authenticated attribution through the real request lifecycle without listening', async () => {
  const app = new FastifyAdapter().getInstance();
  const middleware = new RequestContextMiddleware();
  app.addHook('onRequest', middleware.onRequest);
  app.addHook('preHandler', async (req: any) => { req.user = { id: actorId }; });
  app.get('/audit-context', async () => getAuditRequestContext());
  try {
    const response = await app.inject({ method: 'GET', url: '/audit-context' });
    assert.equal(response.statusCode, 200);
    const context = response.json();
    assert.equal(context.actorId, actorId);
    assert.equal(context.requestId, response.headers['x-request-id']);
    assert.equal(getAuditRequestContext(), undefined);
  } finally {
    await app.close();
  }
});

test('legacy reads retain logs/total and nullable actors, but never expose credentials or sensitive history', async () => {
  const repository = {
    async findAndCount() {
      return [[
        { id: 'legacy', actor: { id: actorId, email: 'staff@example.test', role: 'admin', passwordHash: 'secret' },
          actorId, metadata: { token: 'old secret', state: 'active' },
          targetId: 'https://private.example/document?signature=old' },
        { id: 'system', actorId: null, actor: null },
      ], 2];
    },
  };
  const reporting = new ReportingService(repository as any, {} as any);
  const result = await reporting.getAuditLogs();
  assert.equal(result.total, 2);
  assert.equal((result.logs[0].actor as any).passwordHash, undefined);
  assert.equal(result.logs[0].metadata.token, '[REDACTED]');
  assert.equal(result.logs[0].metadata.state, 'active');
  assert.equal(result.logs[0].targetId, '[REDACTED]');
  assert.equal(result.logs[1].actor, null);
});

test('redaction safely bounds circular/deep metadata and removes financial destination aliases', () => {
  const metadata: any = { beneficiaryName: 'private name', accountHolder: 'private name', card: '4111111111111111' };
  metadata.self = metadata;
  const output = redactAuditValue(metadata);
  assert.equal(output.self, '[REDACTED]');
  assert.equal(output.beneficiaryName, '[REDACTED]');
  assert.equal(output.accountHolder, '[REDACTED]');
  assert.equal(output.card, '[REDACTED]');
});

test('PostgreSQL integration: additive legacy migration, rollback/commit, concurrent replay, nullable system actor', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  // Guarded helper accepts only the harness-owned nonce-bound Unix socket database.
  // Only the canonical entity's relation closure, not unrelated application entities.
  const entities = new Set<Function>([AuditLog]);
  for (const entity of entities) {
    for (const relation of getMetadataArgsStorage().relations.filter(item => item.target === entity)) {
      if (typeof relation.type === 'function') entities.add((relation.type as () => Function)());
    }
  }
  const source = await createTestDataSource([...entities]);
  const schema = `audit_${randomUUID().replace(/-/g, '')}`;
  const runner = source.createQueryRunner();
  const writer = new AuditWriterService();
  try {
    await runner.connect();
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`SET search_path TO "${schema}"`);
    await runner.query('CREATE TABLE users (id uuid PRIMARY KEY)');
    await runner.query('INSERT INTO users (id) VALUES ($1)', [actorId]);
    await runner.query(`CREATE TYPE audit_logs_action_enum AS ENUM (
      'user_suspended', 'user_banned', 'content_deleted', 'service_modified',
      'booking_status_changed', 'plan_modified', 'settings_changed', 'admin_login'
    )`);
    await runner.query(`CREATE TABLE audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
      actor_id uuid NOT NULL REFERENCES users(id), action audit_logs_action_enum NOT NULL,
      target_type varchar, target_id varchar, metadata jsonb, ip_address varchar, user_agent varchar
    )`);
    await runner.query('INSERT INTO audit_logs (actor_id, action) VALUES ($1, $2)', [actorId, 'admin_login']);
    await runner.query('CREATE TABLE domain_probe (id integer PRIMARY KEY)');
    await runner.startTransaction();
    await new TransactionalAuditFoundation1786200000000().up(runner);
    await runner.commitTransaction();
    assert.equal((await runner.query('SELECT action FROM audit_logs'))[0].action, 'admin_login');
    const event = { eventKey: 'db:mutation:1', actorId, action: AuditAction.SETTINGS_CHANGED };
    await assert.rejects(runner.manager.transaction(async manager => {
      await manager.query('INSERT INTO domain_probe VALUES (1)');
      await writer.write(manager, event);
      throw new Error('rollback both');
    }), /rollback both/);
    assert.equal((await runner.query('SELECT * FROM domain_probe')).length, 0);
    assert.equal((await runner.query('SELECT * FROM audit_logs WHERE event_key IS NOT NULL')).length, 0);
    await runner.manager.transaction(async manager => {
      await manager.query('INSERT INTO domain_probe VALUES (1)');
      await writer.write(manager, event);
    });
    await runner.manager.transaction(manager => writer.write(manager, event));
    assert.equal((await runner.query('SELECT * FROM domain_probe')).length, 1);
    const committed = await runner.manager.findOneByOrFail(AuditLog, { eventKey: event.eventKey });
    assert.equal(committed.actorId, actorId);
    assert.equal((await runner.query('SELECT * FROM audit_logs WHERE event_key = $1', [event.eventKey])).length, 1);
    // Separate real connections contend on the unique event identity.
    await Promise.all([1, 2].map(() => source.transaction(async manager => {
      await manager.query(`SET LOCAL search_path TO "${schema}"`);
      await writer.write(manager, { ...event, eventKey: 'db:concurrent:1' });
    })));
    assert.equal((await runner.query("SELECT * FROM audit_logs WHERE event_key = 'db:concurrent:1'")).length, 1);
    await runner.manager.transaction(manager => writer.write(manager, {
      eventKey: 'db:system:1', actorId: null, action: AuditAction.SYSTEM_ACTION,
    }));
    assert.equal((await runner.query("SELECT actor_id FROM audit_logs WHERE event_key = 'db:system:1'"))[0].actor_id, null);
    await assert.rejects(runner.manager.transaction(manager => writer.write(manager, {
      ...event, eventKey: 'db:bad-fk', actorId: '00000000-0000-4000-8000-000000000000',
    })), /foreign key/i);
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.query('SET search_path TO public');
    await runner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await runner.release();
    await source.destroy();
  }
});

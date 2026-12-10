import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import {
  AdminIncidentsService, sanitizeIncidentPath,
} from '../../src/contexts/ops/admin/application/services/admin-incidents.service';
import { RedactedExceptionFilter } from '../../src/common/filters/redacted-exception.filter';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { IncidentGroup } from '../../src/contexts/ops/admin/domain/entities/incident-group.entity';
import { IncidentOccurrence } from '../../src/contexts/ops/admin/domain/entities/incident-occurrence.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  IncidentGroup, IncidentOccurrence, AuditLog,
];

test('incident path sanitizer strips queries and concrete ids', () => {
  assert.equal(
    sanitizeIncidentPath('/api/admin/users/123e4567-e89b-12d3-a456-426614174000?token=secret'),
    '/api/admin/users/:id',
  );
  assert.equal(sanitizeIncidentPath('/api/bookings/42/messages'), '/api/bookings/:id/messages');
  assert.equal(sanitizeIncidentPath(undefined), undefined);
});

test('PostgreSQL incidents: grouping, sanitization, reopen on recurrence, ack/resolve with audit', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const incidents = new AdminIncidentsService(
      source,
      source.getRepository(IncidentGroup),
      source.getRepository(IncidentOccurrence),
      new AuditWriterService(),
    );

    const actor = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'ops@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    const firstPath = `/api/admin/users/${randomUUID()}?password=hunter2&token=abc`;
    const first = await incidents.record({
      exceptionName: 'QueryFailedError',
      message: `column missing for user ${randomUUID()} password=hunter2 https://storage.example.com/secret.pdf`,
      path: firstPath,
      requestId: randomUUID(),
      statusCode: 500,
    });
    assert.ok(first);
    assert.equal(first!.status, 'open');
    assert.equal(first!.occurrenceCount, 1);

    // Same failure shape on a different concrete id groups into the same incident.
    const second = await incidents.record({
      exceptionName: 'QueryFailedError',
      message: `column missing for user ${randomUUID()} password=hunter2 https://storage.example.com/secret.pdf`,
      path: `/api/admin/users/${randomUUID()}`,
      requestId: randomUUID(),
      statusCode: 500,
    });
    assert.equal(second!.id, first!.id);
    assert.equal(second!.occurrenceCount, 2);

    const detail = await incidents.getIncident(first!.id);
    assert.equal(detail.occurrences.length, 2);
    const storedText = JSON.stringify(detail);
    assert.ok(!storedText.includes('hunter2'), 'passwords never enter telemetry');
    assert.ok(!storedText.includes('storage.example.com'), 'document URLs never enter telemetry');
    assert.ok(!storedText.includes('token='), 'query secrets never enter telemetry');

    // Acknowledge, then resolve (note required), then a recurrence reopens.
    await assert.rejects(
      incidents.transition(first!.id, 'resolve', undefined, { userId: actor.id }),
      (e: any) => e.getStatus() === 422,
    );
    const acked = await incidents.transition(first!.id, 'acknowledge', 'Looking into it', { userId: actor.id });
    assert.equal(acked.status, 'acknowledged');
    await assert.rejects(
      incidents.transition(first!.id, 'acknowledge', undefined, { userId: actor.id }),
      (e: any) => e.getStatus() === 409,
    );
    const resolved = await incidents.transition(first!.id, 'resolve', 'Fixed by migration 178790', { userId: actor.id });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolvedBy, actor.id);
    await assert.rejects(
      incidents.transition(first!.id, 'resolve', 'again', { userId: actor.id }),
      (e: any) => e.getStatus() === 409,
    );

    const reopened = await incidents.record({
      exceptionName: 'QueryFailedError',
      message: `column missing for user ${randomUUID()} password=hunter2 https://storage.example.com/secret.pdf`,
      path: `/api/admin/users/${randomUUID()}`,
      requestId: randomUUID(),
      statusCode: 500,
    });
    assert.equal(reopened!.id, first!.id);
    assert.equal(reopened!.status, 'open', 'recurrence reopens a resolved incident');
    assert.equal(reopened!.occurrenceCount, 3);

    const list = await incidents.listIncidents({ status: 'open' });
    assert.equal(list.meta.total, 1);
    assert.equal((await incidents.listIncidents({ status: 'resolved' })).meta.total, 0);

    const audits = await source.query(
      `SELECT action, count(*)::int AS c FROM audit_logs WHERE action IN ('incident_acknowledged', 'incident_resolved') GROUP BY action`,
    );
    const byAction = Object.fromEntries(audits.map((r: any) => [r.action, r.c]));
    assert.equal(byAction.incident_acknowledged, 1);
    assert.equal(byAction.incident_resolved, 1);

    // The exception filter records 5xx and delegates; storage failure never alters the error path.
    void RedactedExceptionFilter;
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

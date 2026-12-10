import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  AdminStaffQueryDto, AdminStaffRolesDto,
} from '../../src/contexts/ops/admin/application/dto/admin-staff.dto';
import { StaffManagementReadService } from '../../src/contexts/ops/admin/application/services/staff-management-read.service';
import { AddBoundedStaffAccess1786500000000 } from '../../src/infrastructure/database/migrations/1786500000000-AddBoundedStaffAccess';
import { AddStaffMfaRequirement1787100000000 } from '../../src/infrastructure/database/migrations/1787100000000-AddStaffMfaRequirement';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminSupportTicketsController } from '../../src/contexts/ops/admin/presentation/admin-support-tickets.controller';

test('staff list pagination is bounded and staff roles never use business admin assignment', () => {
  assert.equal(validateSync(plainToInstance(AdminStaffQueryDto, { page: '2', limit: '100' })).length, 0);
  for (const input of [
    { page: '0' }, { page: '1.5' }, { limit: '101' }, { limit: '0' }, { limit: 'not-a-number' },
  ]) assert.ok(validateSync(plainToInstance(AdminStaffQueryDto, input)).length);
  assert.ok(validateSync(plainToInstance(AdminStaffRolesDto, {
    reason: 'Provision reviewed staff', expectedRevision: 0, roles: ['admin'],
  })).length);
});

test('staff reply capability does not implicitly permit internal support notes', async () => {
  let writes = 0;
  const controller = new AdminSupportTicketsController({
    addMessageAsAdmin: async () => { writes++; return {}; },
  } as any);
  const request: any = { staff: { permissions: ['ops.support.ticket.reply'] } };
  await assert.rejects(controller.addMessage({ id: randomUUID() } as any, randomUUID(), {
    message: 'Private staff note', isInternalNote: true,
  }, request), /internal-note permission/);
  assert.equal(writes, 0);
  request.staff.permissions.push('ops.support.ticket.note');
  await controller.addMessage({ id: randomUUID() } as any, randomUUID(), {
    message: 'Private staff note', isInternalNote: true,
  }, request);
  assert.equal(writes, 1);
});

test('PostgreSQL staff read contracts paginate current assignments without leaking authentication records', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([]);
  try {
    await source.query('CREATE TABLE users(id uuid PRIMARY KEY, email varchar NOT NULL, status varchar NOT NULL)');
    const runner = source.createQueryRunner();
    try { await new AddBoundedStaffAccess1786500000000().up(runner);
    try { await new AddStaffMfaRequirement1787100000000().up(runner); } finally { /* idempotent local schema */ } }
    finally { await runner.release(); }
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < ids.length; i++) {
      await source.query('INSERT INTO users VALUES ($1,$2,$3)', [ids[i], `staff${i}@example.test`, 'active']);
      await source.query('INSERT INTO staff_security_state(user_id) VALUES ($1)', [ids[i]]);
      await source.query("INSERT INTO staff_role_assignments(user_id,role_key) VALUES ($1,'support')", [ids[i]]);
    }
    await source.query("UPDATE staff_role_assignments SET state='revoked', revoked_at=now() WHERE user_id=$1", [ids[2]]);
    const service = new StaffManagementReadService(source);
    const page = await service.list({ page: 2, limit: 2 });
    assert.deepEqual(page.meta, { page: 2, limit: 2, total: 3, totalPages: 2 });
    assert.equal(page.data.length, 1);
    assert.deepEqual(page.data[0].roles, []);
    assert.equal(page.data[0].email, 'staff2@example.test');
    assert.deepEqual(Object.keys(page.data[0]).sort(), [
      'userId', 'email', 'status', 'accessRevision', 'sessionVersion', 'mfaEnrolled', 'mfaRequired', 'roles',
    ].sort());
    const catalogue = await service.permissions();
    assert.equal(catalogue.roles.length, 7);
    assert.ok(catalogue.permissions.includes('ops.support.ticket.status.update'));
    assert.ok(catalogue.roles.every((role: any) => Number.isInteger(role.accessRevision)));
  } finally {
    await source.query('DROP TABLE IF EXISTS staff_role_assignments,staff_role_permissions,staff_role_definitions,staff_security_state,users CASCADE');
    await source.destroy();
  }
});

import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { LegacyPrivilegedUserWriteGuard } from '../../src/common/guards/legacy-privileged-user-write.guard';
import { AdminUserController } from '../../src/contexts/identity/user-management/presentation/admin-user.controller';
import {
  AdminUpdateUserDto,
  AdminUpdateProfileDto,
} from '../../src/contexts/identity/user-management/application/dto/admin-user.dto';

const prototype = AdminUserController.prototype as unknown as Record<string, unknown>;

test('legacy blanket guard still fails closed when applied directly', () => {
  assert.throws(() => new LegacyPrivilegedUserWriteGuard().canActivate(), (error: any) =>
    error.getStatus() === 503);
});

test('Task 06 handlers are no longer blanket-gated; safety moved into DTO split + audited transitions', () => {
  for (const handler of [
    'updateUser', 'updateProfile', 'suspendUser', 'banUser', 'activateUser',
    'addStrike', 'removeStrike', 'resetStrikes', 'verifyProfile', 'rejectVerification',
  ]) {
    const guards = Reflect.getMetadata(GUARDS_METADATA, prototype[handler]) || [];
    assert.ok(!guards.includes(LegacyPrivilegedUserWriteGuard), `${handler} must use its dedicated transition`);
  }
});

test('generic update DTOs cannot carry privileged fields', () => {
  const userDto = new AdminUpdateUserDto();
  assert.ok(!('role' in userDto));
  assert.ok(!('status' in userDto));
  const profileDto = new AdminUpdateProfileDto();
  assert.ok(!('verificationStatus' in profileDto));
  assert.ok(!('strikeCount' in profileDto));
  assert.ok(!('isFeatured' in profileDto));
});

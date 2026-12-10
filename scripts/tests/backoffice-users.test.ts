import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminUserService } from '../../src/contexts/identity/user-management/application/services/admin-user.service';
import { AdminUserContextService } from '../../src/contexts/ops/admin/application/services/admin-user-context.service';
import {
  AdminUserStatusTransitionDto,
  AdminUserStrikeTransitionDto,
} from '../../src/contexts/identity/user-management/application/dto/admin-user.dto';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { StrikeEvent } from '../../src/contexts/identity/user-management/domain/entities/strike-event.entity';
import { AuthActivity } from '../../src/contexts/identity/domain/entities/auth-activity.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { VerificationStatus } from '../../src/contexts/identity/user-management/domain/value-objects/user-enums.vo';

test('people transition DTOs require reasons and an expected status', () => {
  assert.ok(validateSync(plainToInstance(AdminUserStatusTransitionDto, {})).length > 0);
  assert.ok(validateSync(plainToInstance(AdminUserStatusTransitionDto, {
    expectedStatus: 'active',
  })).length > 0);
  assert.equal(validateSync(plainToInstance(AdminUserStatusTransitionDto, {
    expectedStatus: 'active', reason: 'Fraud review',
  })).length, 0);
  assert.ok(validateSync(plainToInstance(AdminUserStrikeTransitionDto, {})).length > 0);
});

test('PostgreSQL people hardening: search/order, DTO split, audited transitions, context reads', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest, AuthActivity, AuditLog, StrikeEvent,
  ]);
  try {
    await source.synchronize(true);
    await source.query(`CREATE TABLE support_tickets (
      id uuid PRIMARY KEY, creator_id uuid NOT NULL, status text NOT NULL,
      subject text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
    await source.query(`CREATE TABLE bookings (
      id uuid PRIMARY KEY, customer_id uuid, provider_id uuid, status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now())`);

    const userRepo = source.getRepository(User);
    const profileRepo = source.getRepository(Profile);
    const service = new AdminUserService(
      userRepo,
      profileRepo,
      source.getRepository(VerificationRequest),
      { getUserRoleAssignments: async () => [] } as any,
      source,
      new AuditWriterService(),
    );
    const actorId = randomUUID();
    await userRepo.save(userRepo.create({
      id: actorId, email: 'owner@example.com', passwordHash: 'x',
      role: UserRole.ADMIN, status: UserStatus.ACTIVE, emailVerified: true,
    }));

    async function seedUser(email: string, phoneNumber: string, fullName: string) {
      const user = await userRepo.save(userRepo.create({
        email, passwordHash: 'secret-hash', phoneNumber,
        role: UserRole.USER, status: UserStatus.ACTIVE, emailVerified: true,
      }));
      const profile = await profileRepo.save(profileRepo.create({ userId: user.id, fullName }));
      return { user, profile };
    }
    const a = await seedUser('Alice@Example.com', '+2348011111111', 'Alice Doe');
    const b = await seedUser('bob@example.com', '+2348022222222', 'Bob Doe');
    // Identical timestamps: ordering must fall back to the id tie-breaker.
    const sameTime = new Date('2026-12-01T00:00:00Z');
    await source.query('UPDATE users SET created_at = $1 WHERE id IN ($2, $3)', [sameTime, a.user.id, b.user.id]);

    // --- List hardening -------------------------------------------------
    const list = await service.getAllUsers({ page: 1, limit: 2 });
    // Owner + 2 seeded = 3 total? actor excluded from limit by ordering:
    // actor created later (now) sorts first, so page 1 contains actor + winner.
    assert.equal(list.meta.total, 3);
    const page1Ids = list.data.map((u) => u.id);
    const winner = a.user.id > b.user.id ? a.user.id : b.user.id;
    const loser = winner === a.user.id ? b.user.id : a.user.id;
    assert.ok(page1Ids.includes(winner));
    assert.ok(!page1Ids.includes(loser));
    const page2 = await service.getAllUsers({ page: 2, limit: 2 });
    assert.ok(page2.data.map((u) => u.id).includes(loser), 'tie-break keeps pages disjoint and stable');
    assert.ok(!JSON.stringify(list.data).includes('secret-hash'), 'no password hash in list payloads');
    assert.ok(!JSON.stringify(list.data).includes('refreshToken'), 'no refresh token relation in list payloads');

    const byPhone = await service.getAllUsers({ search: '8011111', page: 1, limit: 20 });
    assert.deepEqual(byPhone.data.map((u) => u.id), [a.user.id]);
    const byEmailCase = await service.getAllUsers({ search: 'BOB@EXAMPLE', page: 1, limit: 20 });
    assert.deepEqual(byEmailCase.data.map((u) => u.id), [b.user.id]);
    const byId = await service.getAllUsers({ search: b.user.id, page: 1, limit: 20 });
    assert.deepEqual(byId.data.map((u) => u.id), [b.user.id]);

    // --- Generic DTO split ----------------------------------------------
    const generic = await service.updateProfile(a.user.id, {
      fullName: 'Alice Renamed',
      verificationStatus: VerificationStatus.VERIFIED,
      strikeCount: 99,
      isFeatured: true,
    } as any);
    assert.equal(generic.profile?.fullName, 'Alice Renamed');
    assert.notEqual(generic.profile?.verificationStatus, VerificationStatus.VERIFIED);
    assert.equal(generic.profile?.strikeCount, 0);
    assert.equal(generic.profile?.isFeatured, false);

    const coreUpdate = await service.updateUser(a.user.id, { role: UserRole.ADMIN, status: UserStatus.BANNED } as any);
    assert.equal(coreUpdate.role, UserRole.USER);
    assert.equal(coreUpdate.status, UserStatus.ACTIVE);

    const auditCount = async () => (await source.query('SELECT count(*)::int AS c FROM audit_logs'))[0].c;
    const before0 = await auditCount();

    // --- Status transitions ----------------------------------------------
    await assert.rejects(
      service.suspendUser(a.user.id, { expectedStatus: UserStatus.SUSPENDED, reason: 'Wrong expectation' }, actorId),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(await auditCount(), before0, 'conflict writes no audit');

    const sessionBefore = (await userRepo.findOne({ where: { id: a.user.id } }))!.sessionVersion;
    const suspended = await service.suspendUser(
      a.user.id, { expectedStatus: UserStatus.ACTIVE, reason: 'Fraud review' }, actorId, randomUUID(),
    );
    assert.equal(suspended.status, UserStatus.SUSPENDED);
    const afterSuspend = await userRepo.findOne({ where: { id: a.user.id } });
    assert.equal(afterSuspend!.sessionVersion, sessionBefore + 1, 'restriction fences existing sessions');
    assert.equal(await auditCount(), before0 + 1);

    await assert.rejects(
      service.suspendUser(a.user.id, { expectedStatus: UserStatus.ACTIVE, reason: 'Replay' }, actorId),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(await auditCount(), before0 + 1, 'replay writes no duplicate audit');

    const banned = await service.banUser(
      a.user.id, { expectedStatus: UserStatus.SUSPENDED, reason: 'Confirmed fraud' }, actorId,
    );
    assert.equal(banned.status, UserStatus.BANNED);
    const activated = await service.activateUser(
      a.user.id, { expectedStatus: UserStatus.BANNED, reason: 'Appeal accepted' }, actorId,
    );
    assert.equal(activated.status, UserStatus.ACTIVE);

    // --- Strikes ------------------------------------------------------------
    const auditBeforeStrikes = await auditCount();
    const struck = await service.addStrike(b.user.id, { reason: 'Prohibited content' }, actorId);
    assert.equal(struck.profile?.strikeCount, 1);
    const unstruck = await service.removeStrike(b.user.id, { reason: 'Context added' }, actorId);
    assert.equal(unstruck.profile?.strikeCount, 0);
    await assert.rejects(
      service.removeStrike(b.user.id, { reason: 'No strikes left' }, actorId),
      (error: any) => error.getStatus() === 409,
    );
    await service.addStrike(b.user.id, { reason: 'Again' }, actorId);
    const reset = await service.resetStrikes(b.user.id, { reason: 'Case closed' }, actorId);
    assert.equal(reset.profile?.strikeCount, 0);
    assert.equal(await auditCount(), auditBeforeStrikes + 4, 'each strike transition audited once; conflict none');

    // --- Verification transitions ------------------------------------------
    await assert.rejects(
      service.rejectVerification(b.user.id, {}, actorId),
      (error: any) => error.getStatus() === 400,
    );
    const verified = await service.verifyProfile(b.user.id, {}, actorId);
    assert.equal(verified.profile?.verificationStatus, VerificationStatus.VERIFIED);
    const rejected = await service.rejectVerification(b.user.id, { reason: 'Blurry document' }, actorId);
    assert.equal(rejected.profile?.verificationStatus, VerificationStatus.REJECTED);

    await assert.rejects(
      service.suspendUser(randomUUID(), { expectedStatus: UserStatus.ACTIVE, reason: 'Ghost' }, actorId),
      (error: any) => error.getStatus() === 404,
    );

    // --- Context reads -------------------------------------------------------
    await source.query(
      `INSERT INTO auth_activities(user_id, action, created_at) VALUES ($1, 'login_success', now())`, [a.user.id]);
    await source.query(
      `INSERT INTO support_tickets(id, creator_id, status, subject) VALUES ($1, $2, 'open', 'Help needed')`,
      [randomUUID(), a.user.id]);
    await source.query(
      `INSERT INTO bookings(id, customer_id, provider_id, status) VALUES ($1, $2, $3, 'confirmed')`,
      [randomUUID(), a.user.id, b.user.id]);

    const context = new AdminUserContextService(source);
    const activity = await context.activity(a.user.id, { page: 1, limit: 20 });
    assert.ok(activity.data.some((row: any) => row.kind === 'auth'));
    assert.ok(activity.data.some((row: any) => row.kind === 'audit' && row.action === 'user_suspended'));
    assert.ok(activity.meta.total >= 2);
    const cases = await context.cases(a.user.id, { page: 1, limit: 20 });
    assert.deepEqual(cases.data.map((row: any) => row.kind).sort(), ['booking', 'support_ticket']);
    assert.equal(cases.meta.total, 2);
    await assert.rejects(context.activity(randomUUID()), (error: any) => error.getStatus() === 404);
    // B is provider on the booking, so the same case appears in B's context too.
    const bCases = await context.cases(b.user.id, { page: 1, limit: 20 });
    assert.ok(bCases.data.some((row: any) => row.kind === 'booking'));
  } finally {
    await source.destroy();
  }
});

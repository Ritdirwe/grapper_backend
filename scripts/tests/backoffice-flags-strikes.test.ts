import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AccountRiskFlagsService } from '../../src/contexts/ops/admin/application/services/account-risk-flags.service';
import { AccountRiskFlag, AccountRiskFlagType } from '../../src/contexts/ops/admin/domain/entities/account-risk-flag.entity';
import { AdminUserService } from '../../src/contexts/identity/user-management/application/services/admin-user.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { AddAccountRiskFlagsAndStrikeEvents1787400000000 } from '../../src/infrastructure/database/migrations/1787400000000-AddAccountRiskFlagsAndStrikeEvents';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { StrikeEvent } from '../../src/contexts/identity/user-management/domain/entities/strike-event.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { VerificationStatus } from '../../src/contexts/identity/user-management/domain/value-objects/user-enums.vo';

test('three-strike eligibility rule is characterized exactly as before', () => {
  const profile = new Profile();
  profile.verificationStatus = VerificationStatus.VERIFIED;
  profile.strikeCount = 2;
  assert.equal(profile.canProvideServices(), true);
  profile.strikeCount = 3;
  assert.equal(profile.canProvideServices(), false);
  profile.strikeCount = 0;
  profile.verificationStatus = VerificationStatus.PENDING;
  assert.equal(profile.canProvideServices(), false);
});

test('PostgreSQL flags + strike events: baseline import, transitions, resolve isolation', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    AccountRiskFlag, StrikeEvent, AuditLog,
  ]);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const profileRepo = source.getRepository(Profile);
    const audit = new AuditWriterService();
    const adminUsers = new AdminUserService(
      userRepo, profileRepo, source.getRepository(VerificationRequest),
      { getUserRoleAssignments: async () => [] } as any,
      source, audit,
    );
    const flags = new AccountRiskFlagsService(
      source.getRepository(AccountRiskFlag), userRepo, source, audit,
    );

    async function seed(email: string, strikeCount: number, verified = true) {
      const user = await userRepo.save(userRepo.create({
        email, passwordHash: 'x', role: UserRole.USER,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
      const profile = await profileRepo.save(profileRepo.create({
        userId: user.id, fullName: email.split('@')[0], strikeCount,
        verificationStatus: verified ? VerificationStatus.VERIFIED : VerificationStatus.PENDING,
      } as any) as unknown as Profile);
      return { user, profile };
    }
    const actor = await seed('moderator@example.com', 0);
    const subject = await seed('subject@example.com', 2);
    const clean = await seed('clean@example.com', 0);

    // Re-run the real migration against synchronized tables dropped first:
    // baseline import must land exactly one row for the struck profile.
    await source.query('DROP TABLE strike_events, account_risk_flags');
    const runner = source.createQueryRunner();
    try {
      await new AddAccountRiskFlagsAndStrikeEvents1787400000000().up(runner);
    } finally {
      await runner.release();
    }
    const baseline = await source.query(
      `SELECT change_type, delta, resulting_count, actor_id FROM strike_events WHERE user_id = $1`,
      [subject.user.id],
    );
    assert.deepEqual(baseline, [{
      change_type: 'legacy_baseline', delta: 2, resulting_count: 2, actor_id: null,
    }]);
    assert.equal((await source.query('SELECT count(*)::int AS c FROM strike_events WHERE user_id = $1', [clean.user.id]))[0].c, 0);

    // Strike transitions append events in the same transaction as the count change.
    const requestId = randomUUID();
    await adminUsers.addStrike(subject.user.id, { reason: 'Policy breach' }, actor.user.id, requestId);
    await adminUsers.removeStrike(subject.user.id, { reason: 'Context added' }, actor.user.id);
    await adminUsers.removeStrike(subject.user.id, { reason: 'Appeal accepted' }, actor.user.id);
    const reset = await adminUsers.resetStrikes(subject.user.id, { reason: 'Case closed' }, actor.user.id);
    assert.equal(reset.profile?.strikeCount, 0);
    await assert.rejects(
      adminUsers.removeStrike(subject.user.id, { reason: 'None left' }, actor.user.id),
      (error: any) => error.getStatus() === 409,
    );
    const events = await source.query(
      `SELECT change_type, delta, resulting_count, actor_id, request_id
       FROM strike_events WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [subject.user.id],
    );
    assert.deepEqual(events.map((e: any) => [e.change_type, e.delta, e.resulting_count]), [
      ['legacy_baseline', 2, 2],
      ['added', 1, 3],
      ['removed', -1, 2],
      ['removed', -1, 1],
      ['reset', -1, 0],
    ]);
    assert.equal(events[1].actor_id, actor.user.id);
    assert.equal(events[1].request_id, requestId);

    // Flags: create/list/resolve with masking and CAS.
    const flag = await flags.createFlag({
      userId: subject.user.id, flagType: AccountRiskFlagType.FRAUD_WATCH, reason: 'Chargeback pattern',
    }, { userId: actor.user.id, requestId: randomUUID() });
    assert.equal(flag.status, 'open');
    assert.equal(flag.version, 1);
    await assert.rejects(
      flags.createFlag({ userId: randomUUID(), flagType: AccountRiskFlagType.OTHER, reason: 'ghost' }, { userId: actor.user.id }),
      (error: any) => error.getStatus() === 404,
    );

    const masked = await flags.listFlags({ page: 1, limit: 20 }, []);
    assert.equal(masked.flags[0].subjectEmail, null);
    const identified = await flags.listFlags({ page: 1, limit: 20 }, ['ops.user-management.read']);
    assert.equal(identified.flags[0].subjectEmail, 'subject@example.com');
    const filtered = await flags.listFlags({ page: 1, limit: 20, userId: subject.user.id, status: 'open' as any }, []);
    assert.equal(filtered.total, 1);

    await assert.rejects(
      flags.resolveFlag(flag.id, { resolutionNotes: 'stale', expectedVersion: 99 }, { userId: actor.user.id }),
      (error: any) => error.getStatus() === 409,
    );

    const strikesBefore = (await profileRepo.findOne({ where: { userId: subject.user.id } }))!.strikeCount;
    const resolved = await flags.resolveFlag(flag.id, {
      resolutionNotes: 'Reviewed; strikes stand', expectedVersion: 1,
    }, { userId: actor.user.id, requestId: randomUUID() });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.version, 2);
    const strikesAfter = (await profileRepo.findOne({ where: { userId: subject.user.id } }))!.strikeCount;
    assert.equal(strikesAfter, strikesBefore, 'resolving a flag never alters strikes');
    assert.equal((await source.query('SELECT count(*)::int AS c FROM strike_events WHERE user_id = $1', [subject.user.id]))[0].c, 5);

    await assert.rejects(
      flags.resolveFlag(flag.id, { resolutionNotes: 'again', expectedVersion: 2 }, { userId: actor.user.id }),
      (error: any) => error.getStatus() === 409,
    );
    const flagAudits = await source.query(
      `SELECT action FROM audit_logs WHERE target_type = 'account_risk_flag' ORDER BY created_at ASC`,
    );
    assert.deepEqual(flagAudits.map((a: any) => a.action), ['account_flag_created', 'account_flag_resolved']);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

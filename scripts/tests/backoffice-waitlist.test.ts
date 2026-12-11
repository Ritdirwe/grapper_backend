import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminWaitlistService } from '../../src/contexts/waitlist/application/services/admin-waitlist.service';
import { WaitlistPromotionService } from '../../src/contexts/waitlist/application/services/waitlist-promotion.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { WaitlistEntry } from '../../src/contexts/waitlist/domain/entities/waitlist-entry.entity';
import { WaitlistRole } from '../../src/contexts/waitlist/application/dto/waitlist.dto';
import { WaitlistService } from '../../src/contexts/waitlist/application/services/waitlist.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  WaitlistEntry, AuditLog,
];

test('PostgreSQL waitlist admin: filtered reads without secrets, idempotent conversion, link-only for existing accounts', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);

    let resetCalls = 0;
    const waitlistDb = {
      getRepository: async () => source.getRepository(WaitlistEntry),
    } as any;
    const promotion = new WaitlistPromotionService(
      waitlistDb,
      source.getRepository(User),
      source.getRepository(Profile),
      source.getRepository(ProviderProfile),
      { requestPasswordReset: async () => { resetCalls += 1; return {}; } } as any,
    );
    const admin = new AdminWaitlistService(
      waitlistDb,
      promotion,
      source.getRepository(User),
      source,
      new AuditWriterService(),
      new WaitlistService(waitlistDb, source.getRepository(User)),
    );

    const staff = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'ops@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);

    const entryRepo = source.getRepository(WaitlistEntry);
    async function seedEntry(partial: Record<string, unknown>) {
      return entryRepo.save(entryRepo.create({
        email: `wait-${randomUUID()}@example.com`,
        phoneNumber: `+234-${randomUUID().slice(0, 8)}`,
        role: WaitlistRole.USER,
        passwordHash: 'argon2$stored-hash-value',
        fullName: 'Waitlisted Person',
        ...partial,
      } as any) as unknown as WaitlistEntry);
    }

    const providerEntry = await seedEntry({
      email: 'future.provider@example.com',
      role: WaitlistRole.PROVIDER,
      fullName: 'Future Provider',
      businessName: 'Provider Co',
      skills: ['tutoring'],
      hourlyRate: 2500,
      currency: 'NGN',
    });
    const userEntry = await seedEntry({ email: 'future.user@example.com', fullName: 'Future User' });
    const existingEntry = await seedEntry({
      email: 'already.member@example.com',
      role: WaitlistRole.PROVIDER,
      fullName: 'Already Member',
    });
    const existingUser = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'already.member@example.com',
      passwordHash: 'existing-hash',
      role: UserRole.USER,
      status: UserStatus.ACTIVE,
      emailVerified: true,
    } as any) as unknown as User);

    // --- Filtered reads: password material never projected ---
    const all = await admin.listEntries({ page: 1, limit: 20 });
    assert.equal(all.meta.total, 3);
    assert.ok(!JSON.stringify(all).includes('argon2$stored-hash-value'));
    assert.ok(!JSON.stringify(all).includes('passwordHash'));

    const providersOnly = await admin.listEntries({ role: 'provider' });
    assert.equal(providersOnly.meta.total, 2);
    assert.ok(providersOnly.data.every((e) => e.role === 'provider'));

    const searched = await admin.listEntries({ search: 'future.user' });
    assert.equal(searched.meta.total, 1);
    assert.equal(searched.data[0].email, 'future.user@example.com');

    const pending = await admin.listEntries({ status: 'pending' });
    assert.equal(pending.meta.total, 3);

    const detail = await admin.getEntryDetail(providerEntry.id);
    assert.equal(detail.businessName, 'Provider Co');
    assert.deepEqual(detail.skills, ['tutoring']);
    assert.equal(detail.isPromoted, false);
    await assert.rejects(admin.getEntryDetail(randomUUID()), (e: any) => e.getStatus() === 404);

    // --- Convert a provider entry: creates PROVIDER account + profiles ---
    const convertedProvider = await admin.convertEntry(providerEntry.id, { userId: staff.id });
    assert.equal(convertedProvider.outcome, 'created');
    assert.equal(convertedProvider.role, 'provider');
    const providerUser = await source.getRepository(User).findOne({ where: { id: convertedProvider.userId } });
    assert.equal(providerUser!.role, UserRole.PROVIDER);
    assert.equal(providerUser!.status, UserStatus.ACTIVE);
    assert.equal(providerUser!.mustResetPassword, true);
    assert.equal(providerUser!.passwordHash, 'argon2$stored-hash-value');

    const providerProfile = await source.getRepository(ProviderProfile).findOne({
      where: { userId: convertedProvider.userId },
    });
    assert.equal(providerProfile!.businessName, 'Provider Co');
    assert.deepEqual(providerProfile!.skills, ['tutoring']);
    const profile = await source.getRepository(Profile).findOne({
      where: { userId: convertedProvider.userId },
    });
    assert.equal(profile!.fullName, 'Future Provider');

    const afterProvider = await entryRepo.findOne({ where: { id: providerEntry.id } });
    assert.equal(afterProvider!.isPromoted, true);
    assert.equal(afterProvider!.promotedUserId, convertedProvider.userId);
    assert.equal(resetCalls, 1, 'password-reset invitation issued once');

    // --- Re-convert: idempotent, no duplicate account, no second reset email ---
    const again = await admin.convertEntry(providerEntry.id, { userId: staff.id });
    assert.equal(again.outcome, 'already_promoted');
    assert.equal(again.userId, convertedProvider.userId);
    assert.equal(
      await source.getRepository(User).count({ where: { email: 'future.provider@example.com' } }),
      1,
    );
    assert.equal(resetCalls, 1);

    // --- Convert a user entry ---
    const convertedUser = await admin.convertEntry(userEntry.id, { userId: staff.id });
    assert.equal(convertedUser.outcome, 'created');
    const plainUser = await source.getRepository(User).findOne({ where: { id: convertedUser.userId } });
    assert.equal(plainUser!.role, UserRole.USER);
    assert.equal(
      await source.getRepository(ProviderProfile).count({ where: { userId: convertedUser.userId } }),
      0,
      'plain users get no provider profile',
    );

    // --- Existing account: link only, never overwrite role/password/state ---
    const linked = await admin.convertEntry(existingEntry.id, { userId: staff.id });
    assert.equal(linked.outcome, 'linked');
    assert.equal(linked.userId, existingUser.id);
    const untouched = await source.getRepository(User).findOne({ where: { id: existingUser.id } });
    assert.equal(untouched!.role, UserRole.USER, 'existing role unchanged despite provider waitlist role');
    assert.equal(untouched!.passwordHash, 'existing-hash');
    assert.equal(untouched!.mustResetPassword, false);
    assert.equal(
      await source.getRepository(User).count({ where: { email: 'already.member@example.com' } }),
      1,
    );

    // --- Lists now reflect promoted state ---
    const promotedList = await admin.listEntries({ status: 'promoted' });
    assert.equal(promotedList.meta.total, 3);
    assert.equal((await admin.listEntries({ status: 'pending' })).meta.total, 0);

    // --- Unknown entry ---
    await assert.rejects(
      admin.convertEntry(randomUUID(), { userId: staff.id }),
      (e: any) => e.getStatus() === 404,
    );

    // --- Admin-created entries: shared uniqueness rules, then convertible ---
    const adminCreated = await admin.createEntry({
      email: 'walkin.provider@example.com',
      phoneNumber: '+234-18005550',
      role: 'provider',
      fullName: 'Walk-in Provider',
      businessName: 'Walkin Co',
      skills: ['design'],
      reason: 'Met at campus outreach',
    } as any, { userId: staff.id });
    assert.equal(adminCreated.email, 'walkin.provider@example.com');
    assert.equal(adminCreated.role, 'provider');
    assert.equal(adminCreated.isPromoted, false);

    await assert.rejects(
      admin.createEntry({
        email: 'walkin.provider@example.com', role: 'user', reason: 'duplicate email',
      } as any, { userId: staff.id }),
      (e: any) => e.getStatus() === 409,
      'duplicate waitlist email conflicts',
    );
    await assert.rejects(
      admin.createEntry({
        email: 'already.member@example.com', role: 'user', reason: 'duplicate of live account',
      } as any, { userId: staff.id }),
      (e: any) => e.getStatus() === 409,
      'duplicate of a live user email conflicts',
    );
    await assert.rejects(
      admin.createEntry({
        email: 'someone.else@example.com', phoneNumber: '+234-18005550', role: 'user', reason: 'duplicate phone',
      } as any, { userId: staff.id }),
      (e: any) => e.getStatus() === 409,
      'duplicate waitlist phone conflicts',
    );

    const convertedWalkin = await admin.convertEntry(adminCreated.id, { userId: staff.id });
    assert.equal(convertedWalkin.outcome, 'created');
    const walkinUser = await source.getRepository(User).findOne({
      where: { id: convertedWalkin.userId },
    });
    assert.equal(walkinUser!.role, UserRole.PROVIDER);

    // --- Audited creations and conversions (idempotent replays are not re-audited) ---
    const audits = await source.query(
      `SELECT metadata->>'outcome' AS outcome, count(*)::int AS c
       FROM audit_logs WHERE target_type = 'waitlist_entry' AND action = 'system_action'
       GROUP BY metadata->>'outcome'`,
    );
    const byOutcome = Object.fromEntries(audits.map((r: any) => [r.outcome, r.c]));
    assert.equal(byOutcome.created + byOutcome.linked, 4, 'conversion audits');
    assert.equal(byOutcome.entry_created, 1, 'creation audit');
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

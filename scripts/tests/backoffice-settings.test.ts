import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminSettingsService } from '../../src/contexts/ops/admin/application/services/admin-settings.service';
import { AdminPenaltySettingsService } from '../../src/contexts/ops/admin/application/services/admin-penalty-settings.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { AdminGeneralSetting } from '../../src/contexts/ops/admin/domain/entities/admin-general-setting.entity';
import { AdminPenaltySetting } from '../../src/contexts/ops/admin/domain/entities/admin-penalty-setting.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  AdminGeneralSetting, AdminPenaltySetting, AuditLog,
];

test('PostgreSQL settings: allowlist, per-key versions, hardened penalty saves, audit', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const audit = new AuditWriterService();
    const settings = new AdminSettingsService(
      source, source.getRepository(AdminGeneralSetting), audit,
    );
    const penalty = new AdminPenaltySettingsService(
      source.getRepository(AdminPenaltySetting), source, audit,
    );

    const actor = await source.getRepository(User).save(source.getRepository(User).create({
      email: 'owner@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    } as any) as unknown as User);
    void randomUUID;

    // Defaults are effective immediately with version 0 (unset).
    const initial = await settings.getEffective();
    assert.equal(initial.length, 3);
    const byKey = (rows: any[], key: string) => rows.find((r) => r.key === key)!;
    assert.equal(byKey(initial, 'ads.review_required').value, true);
    assert.equal(byKey(initial, 'ads.review_required').version, 0);
    assert.equal(byKey(initial, 'support.first_response_sla_hours').value, 48);
    assert.equal(byKey(initial, 'platform.default_currency').value, 'NGN');

    // Committed update persists and reloads with provenance.
    const updated = await settings.update(
      { 'ads.review_required': false, 'platform.default_currency': 'usd' },
      { 'ads.review_required': 0, 'platform.default_currency': 0 },
      'Launch policy change',
      { userId: actor.id },
    );
    assert.equal(byKey(updated, 'ads.review_required').value, false);
    assert.equal(byKey(updated, 'ads.review_required').version, 1);
    assert.equal(byKey(updated, 'ads.review_required').updatedBy, actor.id);
    assert.equal(byKey(updated, 'platform.default_currency').value, 'USD');
    const reloaded = await settings.getEffective();
    assert.equal(byKey(reloaded, 'ads.review_required').value, false);
    assert.equal(await settings.isAdReviewRequired(), false);
    assert.equal(await settings.getDefaultCurrency(), 'USD');

    // Stale save conflicts and changes nothing.
    await assert.rejects(
      settings.update(
        { 'ads.review_required': true },
        { 'ads.review_required': 0 },
        'Stale write attempt',
        { userId: actor.id },
      ),
      (e: any) => e.getStatus() === 409,
    );
    assert.equal(await settings.isAdReviewRequired(), false);

    // Unknown keys and secrets are not storable here.
    for (const badKey of ['stripe.secret_key', 'arbitrary.env.value', 'platform.fee_percent']) {
      await assert.rejects(
        settings.update({ [badKey]: 'x' }, { [badKey]: 0 }, 'Try to smuggle a key', { userId: actor.id }),
        (e: any) => e.getStatus() === 400,
        `key ${badKey} must be rejected`,
      );
    }

    // Invalid values rejected per-key.
    await assert.rejects(
      settings.update({ 'support.first_response_sla_hours': 0 }, { 'support.first_response_sla_hours': 0 }, 'Bad sla', { userId: actor.id }),
      (e: any) => e.getStatus() === 422,
    );
    await assert.rejects(
      settings.update({ 'support.first_response_sla_hours': 9999 }, { 'support.first_response_sla_hours': 0 }, 'Bad sla', { userId: actor.id }),
      (e: any) => e.getStatus() === 422,
    );
    await assert.rejects(
      settings.update({ 'platform.default_currency': 'XXX' }, { 'platform.default_currency': 1 }, 'Bad currency', { userId: actor.id }),
      (e: any) => e.getStatus() === 422,
    );
    await assert.rejects(
      settings.update({ 'ads.review_required': 'yes' }, { 'ads.review_required': 1 }, 'Bad bool', { userId: actor.id }),
      (e: any) => e.getStatus() === 422,
    );

    // Penalty policy: defaults materialize at version 1; saves are version-checked, reasoned, audited.
    const penaltyInitial = await penalty.getSettings();
    assert.equal(penaltyInitial.version, 1);
    assert.equal(penaltyInitial.customerCorrectionFreeLimit, 3);

    await assert.rejects(
      penalty.updateSettings(
        { customerCorrectionFreeLimit: 5, expectedVersion: 99, reason: 'Stale penalty save' } as any,
        { userId: actor.id },
      ),
      (e: any) => e.getStatus() === 409,
    );

    const penaltyUpdated = await penalty.updateSettings(
      { customerCorrectionFreeLimit: 5, customerCorrectionFlatPenalty: 250, expectedVersion: 1, reason: 'Align with support policy' } as any,
      { userId: actor.id },
    );
    assert.equal(penaltyUpdated.version, 2);
    assert.equal(penaltyUpdated.customerCorrectionFreeLimit, 5);
    assert.equal(penaltyUpdated.updatedBy, actor.id);
    assert.equal(penaltyUpdated.updateReason, 'Align with support policy');
    assert.equal((await penalty.getSettings()).version, 2, 'committed penalty values reload');

    // Both stores audit every committed change exactly once per save.
    const audits = await source.query(
      `SELECT target_type, count(*)::int AS c FROM audit_logs WHERE action = 'settings_changed' GROUP BY target_type`,
    );
    const byTarget = Object.fromEntries(audits.map((r: any) => [r.target_type, r.c]));
    assert.equal(byTarget.admin_general_settings, 1);
    assert.equal(byTarget.admin_penalty_settings, 1);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

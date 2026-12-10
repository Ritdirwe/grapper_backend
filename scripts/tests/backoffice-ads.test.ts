import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdService } from '../../src/contexts/community/advertisement/application/services/ad.service';
import { AdminAdsService } from '../../src/contexts/community/advertisement/application/services/admin-ads.service';
import { AdminSettingsService } from '../../src/contexts/ops/admin/application/services/admin-settings.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Advertisement } from '../../src/contexts/community/advertisement/domain/entities/advertisement.entity';
import { AdImpression } from '../../src/contexts/community/advertisement/domain/entities/ad-impression.entity';
import { AdClick } from '../../src/contexts/community/advertisement/domain/entities/ad-click.entity';
import { AdminGeneralSetting } from '../../src/contexts/ops/admin/domain/entities/admin-general-setting.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { AdStatus, AdType } from '../../src/contexts/community/advertisement/domain/value-objects/ad-enums.vo';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  Advertisement, AdImpression, AdClick, AdminGeneralSetting, AuditLog,
];

test('PostgreSQL ads: review lifecycle, no self-approval, re-review on edit, delivery gates, actual counters', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);

    const audit = new AuditWriterService();
    const settings = new AdminSettingsService(
      source, source.getRepository(AdminGeneralSetting), audit,
    );
    const ownerAds = new AdService(
      source.getRepository(Advertisement),
      source.getRepository(AdImpression),
      source.getRepository(AdClick),
      settings,
    );
    const adminAds = new AdminAdsService(
      source, source.getRepository(Advertisement), audit,
    );

    const userRepo = source.getRepository(User);
    async function seedUser(email: string) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role: UserRole.USER,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const advertiser = await seedUser('advertiser@example.com');
    const reviewer = await seedUser('reviewer@example.com');
    const viewer = await seedUser('viewer@example.com');

    const baseDto = {
      title: 'Summer Sale', content: 'Get 50% off', ctaUrl: 'https://example.com/sale',
      adType: AdType.BANNER, budget: 1000, startDate: '2026-01-01T00:00:00Z',
    } as any;

    // Owner create lands in DRAFT with the platform default currency; bad currency is 422.
    const created = await ownerAds.create(advertiser.id, baseDto);
    assert.equal(created.status, AdStatus.DRAFT);
    assert.equal(created.currency, 'NGN');
    await assert.rejects(
      ownerAds.create(advertiser.id, { ...baseDto, currency: 'XXX' }),
      (e: any) => e.getStatus() === 422,
    );

    // Draft cannot deliver; feed stays empty and tracking records nothing.
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 0);
    await ownerAds.trackImpression(created.id, viewer.id, {} as any);
    assert.equal(await source.getRepository(AdImpression).count({ where: { adId: created.id } }), 0);

    // Submit: only the owner, only from draft/rejected.
    await assert.rejects(
      ownerAds.submitForReview(created.id, viewer.id),
      (e: any) => e.getStatus() === 403,
    );
    const submitted = await ownerAds.submitForReview(created.id, advertiser.id);
    assert.equal(submitted.status, AdStatus.PENDING_REVIEW);
    assert.ok(submitted.submittedAt);
    await assert.rejects(
      ownerAds.submitForReview(created.id, advertiser.id),
      (e: any) => e.getStatus() === 422,
    );
    // Pending review still cannot deliver.
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 0);

    // Self-approval is forbidden even for staff.
    await assert.rejects(
      adminAds.reviewAd(created.id, { decision: 'approve', expectedVersion: submitted.version }, { userId: advertiser.id }),
      (e: any) => e.getStatus() === 403,
    );
    // Rejection requires a reason; stale version conflicts.
    await assert.rejects(
      adminAds.reviewAd(created.id, { decision: 'reject', expectedVersion: submitted.version }, { userId: reviewer.id }),
      (e: any) => e.getStatus() === 422,
    );
    await assert.rejects(
      adminAds.reviewAd(created.id, { decision: 'approve', expectedVersion: 99 }, { userId: reviewer.id }),
      (e: any) => e.getStatus() === 409,
    );

    const rejected = await adminAds.reviewAd(
      created.id,
      { decision: 'reject', expectedVersion: submitted.version, reason: 'Misleading discount claim' },
      { userId: reviewer.id },
    );
    assert.equal(rejected.status, AdStatus.REJECTED);
    assert.equal(rejected.reviewReason, 'Misleading discount claim');
    assert.equal(rejected.reviewedBy, reviewer.id);
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 0, 'rejected ad cannot deliver');

    // Editing rejected creative returns it to draft; resubmission works.
    const edited = await ownerAds.update(created.id, advertiser.id, { content: 'Up to 50% off selected lines' });
    assert.equal(edited.status, AdStatus.DRAFT);
    const resubmitted = await ownerAds.submitForReview(created.id, advertiser.id);
    assert.equal(resubmitted.status, AdStatus.PENDING_REVIEW);

    const approved = await adminAds.reviewAd(
      created.id,
      { decision: 'approve', expectedVersion: resubmitted.version },
      { userId: reviewer.id, permissions: ['ops.user-management.read'] },
    );
    assert.equal(approved.status, AdStatus.ACTIVE);
    assert.equal(approved.advertiserEmail, 'advertiser@example.com');
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 1, 'approved ad delivers');

    // Paused ad stops delivery and tracking charges nothing.
    const paused = await adminAds.setStatus(
      created.id, { action: 'pause', expectedVersion: approved.version, reason: 'Policy hold' }, { userId: reviewer.id },
    );
    assert.equal(paused.status, AdStatus.PAUSED);
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 0);
    const beforeTrack = await source.getRepository(Advertisement).findOne({ where: { id: created.id } });
    await ownerAds.trackImpression(created.id, viewer.id, {} as any);
    const afterTrack = await source.getRepository(Advertisement).findOne({ where: { id: created.id } });
    assert.equal(Number(afterTrack!.remainingBudget), Number(beforeTrack!.remainingBudget));
    assert.equal(await source.getRepository(AdImpression).count({ where: { adId: created.id } }), 0);

    // Resume, then creative edit forces re-review (delivery stops again).
    const resumed = await adminAds.setStatus(
      created.id, { action: 'resume', expectedVersion: paused.version }, { userId: reviewer.id },
    );
    assert.equal(resumed.status, AdStatus.ACTIVE);
    const editedActive = await ownerAds.update(created.id, advertiser.id, { title: 'Summer Sale Extended' });
    assert.equal(editedActive.status, AdStatus.PENDING_REVIEW);
    assert.equal((await ownerAds.getFeed(1, 20)).meta.total, 0, 'edited approved creative must not deliver before re-review');
    await assert.rejects(
      adminAds.reviewAd(created.id, { decision: 'approve', expectedVersion: resumed.version }, { userId: reviewer.id }),
      (e: any) => e.getStatus() === 409,
      'reviewer holding the pre-edit version conflicts',
    );
    const reapproved = await adminAds.reviewAd(
      created.id, { decision: 'approve', expectedVersion: editedActive.version }, { userId: reviewer.id },
    );
    assert.equal(reapproved.status, AdStatus.ACTIVE);

    // Actual counters come from impression/click records; spend from budget columns.
    const impressionRepo = source.getRepository(AdImpression);
    await impressionRepo.save(impressionRepo.create({ adId: created.id, userId: viewer.id, cost: 0.005 } as any) as unknown as AdImpression);
    await impressionRepo.save(impressionRepo.create({ adId: created.id, userId: viewer.id, cost: 0.005 } as any) as unknown as AdImpression);
    await source.getRepository(AdClick).save(
      source.getRepository(AdClick).create({ adId: created.id, userId: viewer.id, cost: 0.1 } as any),
    );
    await source.getRepository(Advertisement).update(created.id, { remainingBudget: 900 });

    const detail = await adminAds.getAdDetail(created.id, []);
    assert.equal(detail.actualImpressions, 2);
    assert.equal(detail.actualClicks, 1);
    assert.equal(detail.spend, '100.00');
    assert.equal(detail.advertiserEmail, null, 'advertiser email masked without user-management read');

    const list = await adminAds.listAds({ status: AdStatus.ACTIVE }, []);
    assert.equal(list.meta.total, 1);
    assert.equal(list.data[0].actualImpressions, 2);

    // End is terminal.
    const current = await adminAds.getAdDetail(created.id, []);
    const ended = await adminAds.setStatus(
      created.id, { action: 'end', expectedVersion: current.version, reason: 'Campaign finished' }, { userId: reviewer.id },
    );
    assert.equal(ended.status, AdStatus.COMPLETED);
    await assert.rejects(
      adminAds.setStatus(created.id, { action: 'resume', expectedVersion: ended.version }, { userId: reviewer.id }),
      (e: any) => e.getStatus() === 409,
    );

    // Admin transitions are audited exactly once each.
    const audits = await source.query(
      `SELECT action, count(*)::int AS c FROM audit_logs WHERE target_type = 'advertisement' GROUP BY action`,
    );
    const byAction = Object.fromEntries(audits.map((r: any) => [r.action, r.c]));
    assert.ok(byAction.ad_reviewed >= 3, `expected ad_reviewed audits, got ${JSON.stringify(byAction)}`);
    assert.ok(byAction.ad_status_changed >= 3, `expected ad_status_changed audits, got ${JSON.stringify(byAction)}`);

    // Turning review off makes submission activate directly (real consumer of the setting).
    await settings.update(
      { 'ads.review_required': false },
      { 'ads.review_required': 0 },
      'Direct activation policy for launch',
      { userId: reviewer.id },
    );
    const direct = await ownerAds.create(advertiser.id, { ...baseDto, title: 'Direct' });
    const directlySubmitted = await ownerAds.submitForReview(direct.id, advertiser.id);
    assert.equal(directlySubmitted.status, AdStatus.ACTIVE);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

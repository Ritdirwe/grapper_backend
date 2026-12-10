import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { PayoutService } from '../../src/contexts/billing/payment/application/services/payout.service';
import { PayoutEligibilityService } from '../../src/contexts/billing/payment/application/services/payout-eligibility.service';
import { AdminAdsService } from '../../src/contexts/community/advertisement/application/services/admin-ads.service';
import { AdminSettingsService } from '../../src/contexts/ops/admin/application/services/admin-settings.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { Payout } from '../../src/contexts/billing/payment/domain/entities/payout.entity';
import { PayoutRelease, PayoutReleaseMode, PayoutReleaseSourceType } from '../../src/contexts/billing/payment/domain/entities/payout-release.entity';
import { PayoutMethod } from '../../src/contexts/identity/user-management/domain/entities/payout-method.entity';
import { Advertisement } from '../../src/contexts/community/advertisement/domain/entities/advertisement.entity';
import { AdImpression } from '../../src/contexts/community/advertisement/domain/entities/ad-impression.entity';
import { AdClick } from '../../src/contexts/community/advertisement/domain/entities/ad-click.entity';
import { AdminGeneralSetting } from '../../src/contexts/ops/admin/domain/entities/admin-general-setting.entity';
import { Transaction } from '../../src/contexts/billing/payment/domain/entities/transaction.entity';
import { Refund } from '../../src/contexts/billing/payment/domain/entities/refund.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { PayoutProvider } from '../../src/contexts/identity/user-management/domain/value-objects/user-enums.vo';
import { UserRole as BizRole } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

class CountingPaystack {
  initiateCalls = 0;
  async createTransferRecipient() { return { recipientCode: 'RCP_1', recipientId: 42 }; }
  async initiateTransfer(params: any) {
    this.initiateCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { success: true, transferCode: 'TRF_1', transferId: 7, reference: params.reference };
  }
  async verifyTransfer(_reference: string) {
    return { success: true, status: 'success', amount: 0, recipientCode: 'RCP_1' };
  }
  async refundPayment() { return { success: true, refundReference: 'REF' }; }
}

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
  Payout, PayoutMethod, PayoutRelease, Transaction, Refund,
  Advertisement, AdImpression, AdClick, AdminGeneralSetting, AuditLog,
];

test('PostgreSQL concurrency: payout claim, ad review, and settings races have exactly one winner', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const audit = new AuditWriterService();
    const eligibility = new PayoutEligibilityService(source);
    const paystack = new CountingPaystack();
    const payouts = new PayoutService(
      source.getRepository(Payout),
      source.getRepository(PayoutMethod),
      paystack as any,
      { initiateTransfer: async () => { throw new Error('unused'); }, verifyTransfer: async () => ({ success: true, status: 'success' }) } as any,
      {} as any,
      source,
      eligibility,
    );
    const adminAds = new AdminAdsService(source, source.getRepository(Advertisement), audit);
    const settings = new AdminSettingsService(
      source, source.getRepository(AdminGeneralSetting), audit,
    );

    const userRepo = source.getRepository(User);
    async function seedUser(email: string, role: BizRole) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role, status: 'active' as any, emailVerified: true,
      } as any) as unknown as User);
    }
    const provider = await seedUser('provider@example.com', BizRole.PROVIDER);
    const advertiser = await seedUser('advertiser@example.com', BizRole.USER);
    const reviewerA = await seedUser('reviewer-a@example.com', BizRole.ADMIN);
    const reviewerB = await seedUser('reviewer-b@example.com', BizRole.ADMIN);

    // --- Payout processing race: two processors, one gateway initiation ---------------
    await source.getRepository(PayoutRelease).save(source.getRepository(PayoutRelease).create({
      providerId: provider.id, sourceType: PayoutReleaseSourceType.ORDER, sourceId: randomUUID(),
      releaseMode: PayoutReleaseMode.MANUAL, amount: 1000, grossAmount: 1000, currency: 'NGN',
      reason: 'seed', releasedBy: provider.id,
    } as any) as unknown as PayoutRelease);
    const method = await source.getRepository(PayoutMethod).save(source.getRepository(PayoutMethod).create({
      userId: provider.id, provider: PayoutProvider.PAYSTACK, accountName: 'Provider One',
      accountNumber: '0123456789', bankCode: '058', isDefault: true, isVerified: true,
    } as any) as unknown as PayoutMethod);
    void method;
    const created = await payouts.createPayout(provider.id, { amount: 10000 } as any);
    assert.equal(created.status, 'pending');

    const race = await Promise.allSettled([
      payouts.processPayout(created.id),
      payouts.processPayout(created.id),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one processor wins');
    assert.equal(race.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(paystack.initiateCalls, 1, 'gateway initiated exactly once');
    const stored = await source.getRepository(Payout).findOne({ where: { id: created.id } });
    assert.equal(stored!.status, 'completed');

    // --- Ad review race: two reviewers, stale version loses -----------------------------
    const ad = await source.getRepository(Advertisement).save(source.getRepository(Advertisement).create({
      userId: advertiser.id, title: 'Race Ad', content: 'c', ctaUrl: 'https://example.com',
      adType: 'banner', status: 'pending_review', budget: 100, remainingBudget: 100,
      currency: 'NGN', version: 3, startDate: new Date(),
    } as any) as unknown as Advertisement);

    const reviewRace = await Promise.allSettled([
      adminAds.reviewAd(ad.id, { decision: 'approve', expectedVersion: 3 }, { userId: reviewerA.id }),
      adminAds.reviewAd(ad.id, { decision: 'approve', expectedVersion: 3 }, { userId: reviewerB.id }),
    ]);
    assert.equal(reviewRace.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one review wins');
    assert.equal(reviewRace.filter((r) => r.status === 'rejected').length, 1);
    const rejectedRace = reviewRace.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.equal((rejectedRace.reason as any).getStatus(), 409);
    const storedAd = await source.getRepository(Advertisement).findOne({ where: { id: ad.id } });
    assert.equal(storedAd!.status, 'active');
    assert.equal(storedAd!.version, 4, 'version advanced exactly once');

    // --- Settings race: two writers from version 0, exactly one commit ------------------
    const settingsRace = await Promise.allSettled([
      settings.update({ 'support.first_response_sla_hours': 24 }, { 'support.first_response_sla_hours': 0 }, 'Race A', { userId: reviewerA.id }),
      settings.update({ 'support.first_response_sla_hours': 36 }, { 'support.first_response_sla_hours': 0 }, 'Race B', { userId: reviewerB.id }),
    ]);
    assert.equal(settingsRace.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one settings write wins');
    const rejectedSettings = settingsRace.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.equal((rejectedSettings.reason as any).getStatus(), 409);
    const effective = await settings.getEffective();
    const sla = effective.find((e) => e.key === 'support.first_response_sla_hours')!;
    assert.equal(sla.version, 1);
    assert.ok([24, 36].includes(Number(sla.value)));
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});

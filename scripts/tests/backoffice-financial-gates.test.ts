import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { LegacyFinancialWriteGuard } from '../../src/common/guards/legacy-financial-write.guard';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AdminController } from '../../src/contexts/ops/admin/presentation/admin.controller';
import { PayoutController } from '../../src/contexts/billing/payment/presentation/payout.controller';
import { BookingMilestoneController } from '../../src/contexts/marketplace/booking/presentation/booking-milestone.controller';

test('legacy financial writes fail closed even when an environment flag is set', () => {
  const guard = new LegacyFinancialWriteGuard();
  const previous = process.env.ADMIN_FINANCIAL_WRITES_ENABLED;
  process.env.ADMIN_FINANCIAL_WRITES_ENABLED = 'true';
  try {
    assert.throws(() => guard.canActivate(), (error: any) => {
      assert.equal(error.getStatus(), 503);
      assert.match(error.message, /disabled/i);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env.ADMIN_FINANCIAL_WRITES_ENABLED;
    else process.env.ADMIN_FINANCIAL_WRITES_ENABLED = previous;
  }
});

test('unsafe financial entry points are gated while provider reads and webhooks are untouched', () => {
  for (const handler of [
    AdminController.prototype.forceRefundBooking,
    AdminController.prototype.resolveDispute,
    PayoutController.prototype.createRelease,
    PayoutController.prototype.createPayout,
    PayoutController.prototype.processPayout,
    BookingMilestoneController.prototype.approve,
  ]) {
    assert.ok(Reflect.getMetadata(GUARDS_METADATA, handler).includes(LegacyFinancialWriteGuard));
  }
  for (const handler of [
    PayoutController.prototype.getBalance,
    PayoutController.prototype.flutterwavePayoutWebhook,
  ]) {
    assert.ok(!(Reflect.getMetadata(GUARDS_METADATA, handler) || []).includes(LegacyFinancialWriteGuard));
  }
});

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PaymentWebhookLogService } from '../../src/contexts/billing/payment/application/services/payment-webhook-log.service';
import { PaymentService } from '../../src/contexts/billing/payment/application/services/payment.service';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../src/contexts/billing/payment/domain/value-objects/payment-enums.vo';

test('gateway verification returns mismatch evidence without saving or returning gateway payloads', async () => {
  const transaction = {
    reference: 'tx-local', gatewayReference: 'gw-reference', gateway: PaymentGateway.FLUTTERWAVE,
    status: TransactionStatus.PENDING, type: TransactionType.BOOKING_PAYMENT, amount: 100, currency: 'NGN',
  };
  let checkedReference: string | undefined;
  const service = new PaymentService(
    { findOneBy: async () => transaction } as never,
    {} as never,
    { verifyPayment: async (reference: string) => {
      checkedReference = reference;
      return { success: true, amount: 99, currency: 'NGN', gatewayResponse: { secret: 'never return' } };
    } } as never,
    {} as never, {} as never, {} as never, {} as never, {} as never,
  );

  const result = await service.checkGatewayPayment('transaction-id');
  assert.equal(checkedReference, 'gw-reference');
  assert.equal(result.confirmed, true);
  assert.equal(result.matchesExpected, false);
  assert.equal(result.localStatus, TransactionStatus.PENDING);
  assert.equal('gatewayResponse' in result, false);
});

test('webhook history stores masked metadata and omits rejected public requests', async () => {
  const writes: unknown[][] = [];
  const logger = new PaymentWebhookLogService({
    query: async (_sql: string, params: unknown[]) => { writes.push(params); },
  } as unknown as DataSource);
  const payload = {
    event: 'charge.success',
    data: { reference: 'transaction-abcd1234', authorization: { account: 'secret' } },
  };

  await logger.capture('paystack', 'payment', payload, async () => {});
  await assert.rejects(logger.capture('paystack', 'payment', payload, async () => {
    throw new UnauthorizedException('Invalid signature');
  }), UnauthorizedException);

  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 5), ['paystack', 'payment', 'charge.success', 'abcd1234', 'returned']);
});

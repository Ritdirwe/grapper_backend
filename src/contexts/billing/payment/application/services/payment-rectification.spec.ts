import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { PaymentService } from './payment.service';
import { PaymentWebhookLogService } from './payment-webhook-log.service';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../domain/value-objects/payment-enums.vo';

describe('PaymentService.rectifyTransaction', () => {
  function createHarness(overrides: Record<string, any> = {}) {
    const tx: any = {
      id: '11111111-1111-1111-1111-111111111111',
      reference: 'GRP-PAY-12345678',
      userId: '22222222-2222-2222-2222-222222222222',
      type: TransactionType.BOOKING_PAYMENT,
      status: TransactionStatus.PENDING,
      gateway: PaymentGateway.PAYSTACK,
      amount: '150.00',
      currency: 'NGN',
      bookingId: '33333333-3333-3333-3333-333333333333',
      orderId: null,
      markAsCompleted: jest.fn(function (this: any, gwRef: string) {
        this.status = TransactionStatus.COMPLETED;
        this.gatewayReference = gwRef;
      }),
      markAsFailed: jest.fn(function (this: any, reason: string) {
        this.status = TransactionStatus.FAILED;
        this.failureReason = reason;
      }),
      ...overrides,
    };

    const managerQuery = jest.fn().mockResolvedValue([]);
    const repo: any = {
      findOneBy: jest.fn().mockResolvedValue(tx),
      save: jest.fn().mockImplementation(async (entity: any) => entity),
      manager: { query: managerQuery },
    };

    const paystackService: any = {
      verifyPayment: jest.fn().mockResolvedValue({
        success: true,
        amount: 150,
        currency: 'NGN',
        gatewayReference: 'psk_ref_9999',
        gatewayResponse: { status: 'success' },
      }),
    };

    const service = new PaymentService(
      repo,
      {} as any,
      { get: jest.fn() } as any,
      paystackService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const handleBookingSpy = jest
      .spyOn(service as any, 'handleBookingPaymentByType')
      .mockResolvedValue(undefined);

    return { service, tx, repo, paystackService, managerQuery, handleBookingSpy };
  }

  it('completes an unsettled transaction when gateway confirms matching amount & currency', async () => {
    const { service, tx, repo, handleBookingSpy, managerQuery } = createHarness();
    const result = await service.rectifyTransaction(
      tx.id,
      { reason: 'Webhook timed out', action: 'complete_from_gateway' },
      { userId: 'admin-1' },
    );

    expect(result.status).toBe(TransactionStatus.COMPLETED);
    expect(result.gatewayConfirmed).toBe(true);
    expect(result.matchesExpected).toBe(true);
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(handleBookingSpy).toHaveBeenCalledWith(tx.bookingId, tx.type, tx.reference);
    expect(managerQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO audit_logs'),
      expect.arrayContaining(['PAYMENT_RECTIFIED', 'admin-1', 'transaction', tx.id]),
    );
  });

  it('refuses completion when gateway does not confirm payment', async () => {
    const { service, tx, paystackService } = createHarness();
    paystackService.verifyPayment.mockResolvedValue({
      success: false,
      amount: 150,
      currency: 'NGN',
      gatewayReference: 'psk_ref_9999',
    });

    await expect(
      service.rectifyTransaction(tx.id, { reason: 'Check failed tx' }, { userId: 'admin-1' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('refuses completion when gateway amount mismatches', async () => {
    const { service, tx, paystackService } = createHarness();
    paystackService.verifyPayment.mockResolvedValue({
      success: true,
      amount: 100,
      currency: 'NGN',
      gatewayReference: 'psk_ref_9999',
    });

    await expect(
      service.rectifyTransaction(tx.id, { reason: 'Check mismatch' }, { userId: 'admin-1' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects already completed transactions with ConflictException', async () => {
    const { service, tx } = createHarness({ status: TransactionStatus.COMPLETED });
    await expect(
      service.rectifyTransaction(tx.id, { reason: 'Already done' }, { userId: 'admin-1' }),
    ).rejects.toThrow(ConflictException);
  });

  it('allows mark_failed only when pending/processing and unconfirmed at gateway', async () => {
    const { service, tx, paystackService, repo } = createHarness();
    paystackService.verifyPayment.mockResolvedValue({
      success: false,
      amount: 0,
      currency: 'NGN',
    });

    const result = await service.rectifyTransaction(
      tx.id,
      { reason: 'Abandoned checkout', action: 'mark_failed' },
      { userId: 'admin-1' },
    );

    expect(result.status).toBe(TransactionStatus.FAILED);
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('refuses mark_failed if gateway confirmed the payment', async () => {
    const { service, tx } = createHarness();
    await expect(
      service.rectifyTransaction(
        tx.id,
        { reason: 'Wrong action', action: 'mark_failed' },
        { userId: 'admin-1' },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('PaymentWebhookLogService', () => {
  it('captures error_message on handler error and excludes rejected 401 requests', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new PaymentWebhookLogService({ query } as any);

    await expect(
      service.capture('paystack', 'payment', { event: 'charge.success', data: { reference: 'ref_123456789' } }, async () => {
        throw new Error('Gateway timeout');
      }),
    ).rejects.toThrow('Gateway timeout');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('error_message'),
      expect.arrayContaining(['paystack', 'payment', 'charge.success', '23456789', 'error', 'Gateway timeout']),
    );

    query.mockClear();
    await expect(
      service.capture('paystack', 'payment', { event: 'charge.success' }, async () => {
        throw new HttpException('Invalid signature', 401);
      }),
    ).rejects.toThrow('Invalid signature');
    expect(query).not.toHaveBeenCalled();
  });

  it('marks a delivery as reviewed and throws NotFoundException when missing', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ id: '42', reviewedAt: '2026-12-10T18:00:00Z', reviewNote: 'Checked' }])
      .mockResolvedValueOnce([]);
    const service = new PaymentWebhookLogService({ query } as any);

    const updated = await service.markReviewed('42', 'admin-1', 'Checked');
    expect(updated.id).toBe('42');

    await expect(service.markReviewed('999', 'admin-1')).rejects.toThrow(NotFoundException);
  });
});

import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  BadGatewayException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Transaction } from '../../domain/entities/transaction.entity';
import { PaystackService } from '../../infrastructure/gateways/paystack.service';
import { FlutterwaveService } from '../../infrastructure/gateways/flutterwave.service';
import { StripeMobileGatewayService } from '../../infrastructure/gateways/stripe-mobile-gateway.service';
import { SavedPaymentMethodService } from './saved-payment-method.service';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import {
  TransactionType,
  TransactionStatus,
  PaymentGateway,
} from '../../domain/value-objects/payment-enums.vo';
import {
  InitializePaymentDto,
  PayableEntityType,
  VerifyPaymentDto,
  TransactionResponseDto,
  PaymentInitializationResponseDto,
} from '../dto/payment.dto';

type InternalPaymentInput = {
  amount: number;
  currency: string;
  type: TransactionType;
  email: string;
  description: string;
  bookingId?: string;
  orderId?: string;
  gatewayData?: Record<string, any>;
};

type ExpectedPayment = {
  entityType: PayableEntityType;
  entityId: string;
  userId: string;
  amount: number;
  currency: 'NGN';
  transactionType: TransactionType;
};

@Injectable()
export class PaymentService {
  constructor(
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    private paystackService: PaystackService,
    private flutterwaveService: FlutterwaveService,
    private stripeMobileGatewayService: StripeMobileGatewayService,
    private savedPaymentMethodService: SavedPaymentMethodService,
    private configService: ConfigService,
    private dataSource: DataSource,
    private notificationOrchestratorService: NotificationOrchestratorService,
  ) {}

  async initializePayment(
    userId: string,
    dto: InitializePaymentDto,
    options?: { reference?: string; callbackUrl?: string },
  ): Promise<PaymentInitializationResponseDto> {
    const input = await this.resolvePaymentInput(userId, dto);
    return this.initializeInternalPayment(userId, input, options);
  }

  async initializeInternalPayment(
    userId: string,
    dto: InternalPaymentInput,
    options?: { reference?: string; callbackUrl?: string },
  ): Promise<PaymentInitializationResponseDto> {
    const reference = options?.reference || this.generateReference();
    let transaction = await this.transactionRepository.findOne({ where: { reference } });
    const expectedMetadata = {
      expectedEntityType: dto.orderId ? PayableEntityType.ORDER : PayableEntityType.BOOKING,
      expectedEntityId: dto.orderId ?? dto.bookingId ?? '',
      expectedAmount: dto.amount,
      expectedCurrency: dto.currency,
      email: dto.email,
    };
    if (!transaction) {
      const activeGateway = this.getActiveGateway();
      transaction = this.transactionRepository.create({
        reference,
        userId,
        type: dto.type,
        amount: dto.amount,
        currency: dto.currency,
        gateway: activeGateway,
        orderId: dto.orderId,
        bookingId: dto.bookingId,
        description: dto.description,
        metadata: expectedMetadata,
      });
    } else {
      if (
        transaction.userId !== userId ||
        transaction.status === TransactionStatus.COMPLETED ||
        !this.expectedMetadataMatches(transaction, expectedMetadata)
      ) {
        throw new BadRequestException('Payment reference is not available');
      }
    }

    await this.transactionRepository.save(transaction);
    const gateway = this.getGateway(transaction.gateway);
    const initResult = await gateway.initializePayment({
      amount: dto.amount,
      email: dto.email,
      reference,
      currency: dto.currency,
      metadata: { userId, orderId: dto.orderId, bookingId: dto.bookingId, type: dto.type },
      callbackUrl: options?.callbackUrl || this.configService.get('payment.callbackUrl'),
    });

    if (initResult.gatewayReference) {
      transaction.gatewayReference = initResult.gatewayReference;
    }
    transaction.markAsProcessing();
    await this.transactionRepository.save(transaction);

    return {
      reference: initResult.reference,
      authorizationUrl: initResult.authorizationUrl,
      clientSecret: initResult.clientSecret,
      accessCode: initResult.accessCode,
      processor: transaction.gateway,
      mode: initResult.clientSecret ? 'sdk' : 'redirect',
      publicKey: this.getGatewayPublicKey(transaction.gateway),
    };
  }

  private expectedMetadataMatches(
    transaction: Transaction,
    expected: Record<string, unknown>,
  ): boolean {
    return (
      transaction.metadata?.expectedEntityType === expected.expectedEntityType &&
      transaction.metadata?.expectedEntityId === expected.expectedEntityId &&
      Number(transaction.metadata?.expectedAmount) === Number(expected.expectedAmount) &&
      String(transaction.metadata?.expectedCurrency || '').toUpperCase() ===
        String(expected.expectedCurrency || '').toUpperCase()
    );
  }

  private async resolveExpectedPayment(
    userId: string,
    dto: InitializePaymentDto,
  ): Promise<ExpectedPayment> {
    if (dto.entityType === PayableEntityType.ORDER) {
      const [order] = await this.dataSource.query(
        'SELECT id, customer_id, amount, currency, status FROM orders WHERE id = $1 LIMIT 1',
        [dto.entityId],
      );
      if (!order) throw new NotFoundException('Order not found');
      if (order.customer_id !== userId) throw new ForbiddenException('Not authorized to pay for this order');
      if (order.status !== 'pending_payment') throw new BadRequestException('Order is not payable');
      return {
        entityType: PayableEntityType.ORDER,
        entityId: order.id,
        userId,
        amount: Number(order.amount),
        currency: 'NGN',
        transactionType: TransactionType.ORDER_PAYMENT,
      };
    }
    const [booking] = await this.dataSource.query(
      'SELECT id, customer_id, amount, currency, status FROM bookings WHERE id = $1 LIMIT 1',
      [dto.entityId],
    );
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.customer_id !== userId) throw new ForbiddenException('Not authorized to pay for this booking');
    if (['cancelled', 'completed', 'disputed'].includes(booking.status)) throw new BadRequestException('Booking is not payable');
    return {
      entityType: PayableEntityType.BOOKING,
      entityId: booking.id,
      userId,
      amount: Number(booking.amount),
      currency: 'NGN',
      transactionType: TransactionType.BOOKING_PAYMENT,
    };
  }

  private async resolvePaymentInput(userId: string, dto: InitializePaymentDto): Promise<InternalPaymentInput> {
    const [user] = await this.dataSource.query('SELECT email FROM users WHERE id = $1 LIMIT 1', [userId]);
    if (!user?.email) throw new NotFoundException('User not found');
    const expected = await this.resolveExpectedPayment(userId, dto);
    return {
      amount: expected.amount,
      currency: expected.currency,
      type: expected.transactionType,
      email: user.email,
      description: `Payment for ${expected.entityType} ${expected.entityId}`,
      ...(expected.entityType === PayableEntityType.ORDER
        ? { orderId: expected.entityId }
        : { bookingId: expected.entityId }),
    };
  }

  async verifyPayment(userId: string, dto: VerifyPaymentDto): Promise<TransactionResponseDto> {
    const transaction = await this.transactionRepository.findOne({
      where: { reference: dto.reference },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    if (transaction.userId !== userId) {
      throw new ForbiddenException('You cannot verify this transaction');
    }

    const verifyResult = await this.verifyAtGateway(transaction);

    if (verifyResult.success && this.gatewayValuesMatchExpected(transaction, verifyResult)) {
      transaction.markAsCompleted(
        verifyResult.gatewayReference,
        verifyResult.gatewayResponse,
      );
      await this.transactionRepository.save(transaction);

      await this.persistSavedPaymentMethodIfRequested(transaction, verifyResult.gatewayResponse);

      if (transaction.orderId) {
        await this.markOrderAsPaid(transaction.orderId, dto.reference);
        await this.notifyOrderPaid(transaction.orderId, transaction.userId, dto.reference);
      }
    } else {
      transaction.markAsFailed('Payment verification failed or mismatched amount/currency');
      await this.transactionRepository.save(transaction);

      await this.notificationOrchestratorService.notifyPayment(
        transaction.userId,
        'Payment verification failed',
        'We could not verify your payment. Please try again or contact support.',
        { reference: transaction.reference, transactionId: transaction.id },
      );
    }

    return this.mapToResponseDto(transaction);
  }

  private verifyAtGateway(transaction: Transaction) {
    const reference = transaction.gateway === PaymentGateway.STRIPE || transaction.gateway === PaymentGateway.FLUTTERWAVE
      ? transaction.gatewayReference || transaction.reference
      : transaction.reference;
    return this.getGateway(transaction.gateway).verifyPayment(reference);
  }

  async checkGatewayPayment(id: string) {
    const transaction = await this.transactionRepository.findOneBy({ id });
    if (!transaction) throw new NotFoundException('Transaction not found');
    if (transaction.type !== TransactionType.BOOKING_PAYMENT && transaction.type !== TransactionType.ORDER_PAYMENT) {
      throw new BadRequestException('Gateway payment verification is only available for booking and order payments');
    }

    try {
      const result = await this.verifyAtGateway(transaction);
      const rawRef = result.gatewayReference ? String(result.gatewayReference) : '';
      const gatewayReferenceMasked = rawRef
        ? rawRef.length <= 4
          ? '••••'
          : `••••${rawRef.slice(-4)}`
        : null;
      return {
        gateway: transaction.gateway,
        localStatus: transaction.status,
        confirmed: result.success,
        matchesExpected: this.gatewayValuesMatchExpected(transaction, result),
        amount: Number.isFinite(result.amount) ? result.amount : null,
        currency: /^[A-Z]{3}$/i.test(result.currency) ? result.currency.toUpperCase() : null,
        gatewayReferenceMasked,
        checkedAt: new Date().toISOString(),
      };
    } catch {
      throw new BadGatewayException('Unable to confirm the payment with its gateway');
    }
  }

  async rectifyTransaction(
    id: string,
    dto: { reason: string; action?: 'complete_from_gateway' | 'mark_failed' },
    actor: { userId: string },
  ) {
    const transaction = await this.transactionRepository.findOneBy({ id });
    if (!transaction) throw new NotFoundException('Transaction not found');
    if (transaction.type !== TransactionType.BOOKING_PAYMENT && transaction.type !== TransactionType.ORDER_PAYMENT) {
      throw new BadRequestException('Payment rectification is only available for booking and order payments');
    }
    if (transaction.status === TransactionStatus.COMPLETED || transaction.status === TransactionStatus.REFUNDED) {
      throw new ConflictException('Transaction is already settled and cannot be rectified');
    }

    let verifyResult: Awaited<ReturnType<PaymentService['verifyAtGateway']>>;
    try {
      verifyResult = await this.verifyAtGateway(transaction);
    } catch {
      throw new BadGatewayException('Unable to confirm the payment with its gateway');
    }

    const previousStatus = transaction.status;
    const action = dto.action ?? 'complete_from_gateway';
    const matchesExpected = this.gatewayValuesMatchExpected(transaction, verifyResult);

    if (action === 'complete_from_gateway') {
      if (!verifyResult.success || !matchesExpected) {
        throw new BadRequestException(
          !verifyResult.success
            ? 'Gateway did not confirm this payment; cannot complete transaction'
            : 'Gateway amount or currency does not match expected transaction; cannot complete transaction',
        );
      }

      transaction.markAsCompleted(verifyResult.gatewayReference, verifyResult.gatewayResponse);
      await this.transactionRepository.save(transaction);

      if (transaction.orderId) {
        await this.markOrderAsPaid(transaction.orderId, transaction.reference);
        await this.notifyOrderPaid(transaction.orderId, transaction.userId, transaction.reference);
      }

      if (transaction.bookingId) {
        await this.handleBookingPaymentByType(transaction.bookingId, transaction.type, transaction.reference);
      }
    } else if (action === 'mark_failed') {
      if (previousStatus !== TransactionStatus.PENDING && previousStatus !== TransactionStatus.PROCESSING) {
        throw new BadRequestException('Only pending or processing transactions can be marked failed');
      }
      if (verifyResult.success) {
        throw new BadRequestException('Gateway confirmed this payment; rectify from gateway instead of marking failed');
      }
      transaction.markAsFailed(`Admin rectification: ${dto.reason.trim()}`);
      await this.transactionRepository.save(transaction);
    }

    try {
      await this.transactionRepository.manager.query(
        `INSERT INTO audit_logs (action, actor_id, target_type, target_id, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          'PAYMENT_RECTIFIED',
          actor.userId,
          'transaction',
          transaction.id,
          JSON.stringify({
            previousStatus,
            newStatus: transaction.status,
            rectificationAction: action,
            reason: dto.reason.trim(),
            gateway: transaction.gateway,
            gatewayConfirmed: verifyResult.success,
            matchesExpected,
          }),
        ],
      );
    } catch {
      // Best-effort audit log insert; do not fail a committed rectification.
    }

    return {
      transactionId: transaction.id,
      reference: transaction.reference,
      previousStatus,
      status: transaction.status,
      action,
      gatewayConfirmed: verifyResult.success,
      matchesExpected,
      rectifiedAt: new Date().toISOString(),
    };
  }

  async handleWebhook(
    payload: any,
    gateway: PaymentGateway,
    signature?: string,
    rawBody?: string | Buffer,
  ): Promise<void> {
    if (gateway === PaymentGateway.PAYSTACK) {
      this.paystackService.verifyWebhookSignature(rawBody || JSON.stringify(payload || {}), signature);

      if (!payload || typeof payload !== 'object') {
        return;
      }

      const event = payload.event;
      const data = payload.data;

      if (!event || !data) {
        return;
      }

      if (event === 'charge.success') {
        const transaction = await this.transactionRepository.findOne({
          where: { reference: data.reference },
        });

        if (transaction && transaction.status !== TransactionStatus.COMPLETED) {
          const verifyResult = await this.paystackService.verifyPayment(data.reference);
          if (!verifyResult.success || !this.gatewayValuesMatchExpected(transaction, verifyResult)) {
            transaction.markAsFailed('Paystack verification failed or mismatched amount/currency');
            await this.transactionRepository.save(transaction);
            return;
          }

          transaction.markAsCompleted(verifyResult.gatewayReference, verifyResult.gatewayResponse);
          await this.transactionRepository.save(transaction);

          if (transaction.orderId) {
            await this.markOrderAsPaid(transaction.orderId, transaction.reference);
            await this.notifyOrderPaid(transaction.orderId, transaction.userId, transaction.reference);
          }

          if (transaction.bookingId) {
            await this.handleBookingPaymentByType(transaction.bookingId, transaction.type, transaction.reference);
          }
        }
      }
      return;
    }

    if (gateway === PaymentGateway.FLUTTERWAVE) {
      this.flutterwaveService.verifyWebhookSignature(rawBody || JSON.stringify(payload || {}), signature);

      if (!payload || typeof payload !== 'object') {
        return;
      }

      const eventType = String(payload.type || '').toLowerCase();
      const chargeData = payload.data || {};
      const txRef = chargeData.tx_ref || chargeData.reference;

      if (eventType !== 'charge.completed' || !txRef) {
        return;
      }

      const transaction = await this.transactionRepository.findOne({
        where: { reference: txRef },
      });

      if (!transaction || transaction.status === TransactionStatus.COMPLETED) {
        return;
      }

      try {
        const verifyResult = await this.flutterwaveService.verifyPayment(txRef);
        if (verifyResult.success && this.gatewayValuesMatchExpected(transaction, verifyResult)) {
          transaction.markAsCompleted(
            verifyResult.gatewayReference,
            verifyResult.gatewayResponse,
          );
          await this.transactionRepository.save(transaction);

          await this.persistSavedPaymentMethodIfRequested(transaction, verifyResult.gatewayResponse);

          if (transaction.orderId) {
            await this.markOrderAsPaid(transaction.orderId, txRef);
            await this.notifyOrderPaid(transaction.orderId, transaction.userId, txRef);
          }

          if (transaction.bookingId) {
            await this.handleBookingPaymentByType(transaction.bookingId, transaction.type, txRef);
          }
          return;
        }

        transaction.markAsFailed('Flutterwave verification failed or mismatched amount/currency');
        await this.transactionRepository.save(transaction);

        await this.notificationOrchestratorService.notifyPayment(
          transaction.userId,
          'Payment verification failed',
          'We could not verify your payment. Please try again or contact support.',
          { reference: transaction.reference, transactionId: transaction.id },
        );
      } catch {
        transaction.markAsFailed('Flutterwave verification failed');
        await this.transactionRepository.save(transaction);

        await this.notificationOrchestratorService.notifyPayment(
          transaction.userId,
          'Payment verification failed',
          'We could not verify your payment. Please try again or contact support.',
          { reference: transaction.reference, transactionId: transaction.id },
        );
      }
    }
  }

  private gatewayValuesMatchExpected(
    transaction: Transaction,
    result: { amount: number; currency: string },
  ): boolean {
    const expectedAmount = Number(transaction.metadata?.expectedAmount ?? transaction.amount);
    const expectedCurrency = String(
      transaction.metadata?.expectedCurrency ?? transaction.currency,
    ).toUpperCase();
    return (
      Number(result.amount) === expectedAmount &&
      String(result.currency || '').toUpperCase() === expectedCurrency
    );
  }

  private async handleBookingPaymentByType(
    bookingId: string,
    type: TransactionType,
    reference: string,
  ): Promise<void> {
    if (type === TransactionType.BOOKING_PAYMENT) {
      if (reference.endsWith('-completion') || reference.includes('-correction-')) {
        await this.handleBookingPaymentByReference(reference);
        return;
      }

      await this.markBookingDepositAsPaid(bookingId, reference);
    }
  }

  private async handleBookingPaymentByReference(reference: string): Promise<void> {
    if (reference.endsWith('-completion')) {
      const baseReference = reference.replace(/-completion$/, '');
      await this.markBookingCompletionAsPaid(baseReference, reference);
      return;
    }

    if (reference.includes('-correction-')) {
      const baseReference = reference.replace(/-correction-\d+$/, '');
      await this.markCorrectionAsPaid(baseReference, reference);
      return;
    }

    await this.markBookingDepositAsPaidByReference(reference);
  }

  private async markBookingDepositAsPaid(bookingId: string, paymentReference: string): Promise<void> {
    const booking = await this.getBookingContextById(bookingId);
    await this.dataSource.query(
      `UPDATE bookings
       SET deposit_paid = true,
           final_payment_paid = true,
            status = 'confirmed',
            paystack_reference = $2,
            updated_at = NOW()
       WHERE id = $1`,
      [bookingId, paymentReference],
    );

    await this.notifyBookingDepositPaid(booking, paymentReference);
  }

  private async markBookingDepositAsPaidByReference(paymentReference: string): Promise<void> {
    const booking = await this.getBookingContextByReference(paymentReference);
    await this.dataSource.query(
      `UPDATE bookings
       SET deposit_paid = true,
           final_payment_paid = true,
            status = 'confirmed',
            paystack_reference = $2,
            updated_at = NOW()
       WHERE reference_code = $1`,
      [paymentReference, paymentReference],
    );

    await this.notifyBookingDepositPaid(booking, paymentReference);
  }

  private async markBookingCompletionAsPaid(
    bookingReference: string,
    paymentReference: string,
  ): Promise<void> {
    const booking = await this.getBookingContextByReference(bookingReference);
    await this.dataSource.query(
      `UPDATE bookings
       SET final_payment_paid = true,
           status = 'completed',
           completed_at = NOW(),
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('reviewPromptPending', true, 'reviewPromptAt', NOW()),
           paystack_reference = $2,
           updated_at = NOW()
       WHERE reference_code = $1`,
      [bookingReference, paymentReference],
    );

    if (booking) {
      await this.notificationOrchestratorService.notifyPayment(
        booking.customerId,
        'Final payment completed',
        `Final payment for ${booking.serviceTitle || 'your booking'} has been completed.`,
        { bookingId: booking.id, reference: paymentReference },
      );

      await this.notificationOrchestratorService.notifyPayment(
        booking.providerId,
        'Final payment received',
        `Final payment for ${booking.serviceTitle || 'a booking'} has been received.`,
        { bookingId: booking.id, reference: paymentReference },
      );
    }
  }

  private async markCorrectionAsPaid(
    bookingReference: string,
    paymentReference: string,
  ): Promise<void> {
    const booking = await this.getBookingContextByReference(bookingReference);
    await this.dataSource.query(
      `UPDATE booking_corrections
       SET is_paid = true,
           status = 'pending',
           payment_reference = $2,
           updated_at = NOW()
       WHERE booking_id = (SELECT id FROM bookings WHERE reference_code = $1)
         AND payment_reference = $2`,
      [bookingReference, paymentReference],
    );

    await this.dataSource.query(
      `UPDATE bookings
       SET status = 'revision_requested',
           updated_at = NOW()
       WHERE reference_code = $1`,
      [bookingReference],
    );

    if (booking) {
      await this.notificationOrchestratorService.notifyPayment(
        booking.providerId,
        'Correction payment received',
        `A correction payment for ${booking.serviceTitle || 'a booking'} was received.`,
        { bookingId: booking.id, reference: paymentReference },
      );
    }
  }

  private async markOrderAsPaid(orderId: string, paymentReference: string): Promise<void> {
    const result = await this.dataSource
      .createQueryBuilder()
      .update('orders')
      .set({
        status: 'paid',
        payment_status: 'completed',
        payment_reference: paymentReference,
        paid_at: () => 'NOW()',
      })
      .where('id = :orderId', { orderId })
      .execute();

    if (!result.affected) {
      throw new NotFoundException('Order not found');
    }
  }

  private async notifyOrderPaid(orderId: string, payerId: string, reference: string): Promise<void> {
    const order = await this.getOrderContext(orderId);
    if (!order) {
      return;
    }

    if (order.customerId === payerId) {
      await this.notificationOrchestratorService.notifyPayment(
        order.customerId,
        'Payment successful',
        `Your payment for ${order.serviceTitle || 'your order'} was successful.`,
        { orderId: order.id, reference },
      );
    }

    await this.notificationOrchestratorService.notifyPayment(
      order.providerId,
      'New order payment received',
      `A payment for ${order.serviceTitle || 'an order'} was received.`,
      { orderId: order.id, reference },
    );
  }

  private async notifyBookingDepositPaid(
    booking: { id: string; customerId: string; providerId: string; serviceTitle?: string } | null,
    reference: string,
  ): Promise<void> {
    if (!booking) {
      return;
    }

    await this.notificationOrchestratorService.notifyPayment(
      booking.customerId,
      'Booking payment successful',
      `Your payment for ${booking.serviceTitle || 'your booking'} was successful.`,
      { bookingId: booking.id, reference },
    );

    await this.notificationOrchestratorService.notifyBookingConfirmed(
      booking.providerId,
      'Booking paid',
      `${booking.serviceTitle || 'A booking'} has been paid and is ready for fulfillment.`,
      { bookingId: booking.id, reference },
    );
  }

  private async persistSavedPaymentMethodIfRequested(
    transaction: Transaction,
    gatewayResponse: Record<string, any>,
  ): Promise<void> {
    const shouldSave = Boolean(transaction.metadata?.saveAuthorization);

    if (!shouldSave || transaction.gateway !== PaymentGateway.FLUTTERWAVE) {
      return;
    }

    const savedMethod = this.extractFlutterwaveSavedPaymentMethod(gatewayResponse);
    if (!savedMethod) {
      return;
    }

    const saved = await this.savedPaymentMethodService.saveFromGateway(transaction.userId, {
      gateway: PaymentGateway.FLUTTERWAVE,
      providerAuthorizationId: savedMethod.providerAuthorizationId,
      authorizationCode: savedMethod.authorizationCode,
      cardBrand: savedMethod.cardBrand,
      last4: savedMethod.last4,
      expiryMonth: savedMethod.expiryMonth,
      expiryYear: savedMethod.expiryYear,
      metadata: {
        ...savedMethod.metadata,
        transactionReference: transaction.reference,
        transactionId: transaction.id,
      },
      isDefault: !transaction.metadata?.savedPaymentMethodId,
    });

    transaction.metadata = {
      ...(transaction.metadata || {}),
      savedPaymentMethodId: saved.id,
    };
    await this.transactionRepository.save(transaction);
  }

  private extractFlutterwaveSavedPaymentMethod(gatewayResponse: Record<string, any>): {
    providerAuthorizationId: string;
    authorizationCode?: string;
    cardBrand?: string;
    last4?: string;
    expiryMonth?: string;
    expiryYear?: string;
    metadata?: Record<string, any>;
  } | null {
    const response = gatewayResponse || {};
    const card = response.card || response.payment_card || response.data?.card;
    const authorization = response.authorization || response.data?.authorization;
    const providerAuthorizationId = String(
      card?.token || authorization?.token || authorization?.authorization_code || '',
    ).trim();

    if (!providerAuthorizationId) {
      return null;
    }

    return {
      providerAuthorizationId,
      authorizationCode: authorization?.authorization_code || authorization?.token,
      cardBrand: card?.type || card?.brand,
      last4: card?.last_4 || card?.last4,
      expiryMonth: card?.exp_month || card?.expiry_month,
      expiryYear: card?.exp_year || card?.expiry_year,
      metadata: {
        gatewayReference: response.id || response.reference || response.tx_ref,
        status: response.status,
        chargedAmount: response.amount,
        currency: response.currency,
      },
    };
  }

  private async getOrderContext(orderId: string): Promise<{ id: string; customerId: string; providerId: string; serviceTitle?: string } | null> {
    const [order] = await this.dataSource.query(
      `SELECT o.id, o.customer_id AS "customerId", o.provider_id AS "providerId", s.title AS "serviceTitle"
       FROM orders o
       LEFT JOIN services s ON s.id = o.service_id
       WHERE o.id = $1
       LIMIT 1`,
      [orderId],
    );

    return order || null;
  }

  private async getBookingContextById(bookingId: string): Promise<{ id: string; customerId: string; providerId: string; serviceTitle?: string } | null> {
    const [booking] = await this.dataSource.query(
      `SELECT b.id, b.customer_id AS "customerId", b.provider_id AS "providerId", s.title AS "serviceTitle"
       FROM bookings b
       LEFT JOIN services s ON s.id = b.service_id
       WHERE b.id = $1
       LIMIT 1`,
      [bookingId],
    );

    return booking || null;
  }

  private async getBookingContextByReference(reference: string): Promise<{ id: string; customerId: string; providerId: string; serviceTitle?: string } | null> {
    const [booking] = await this.dataSource.query(
      `SELECT b.id, b.customer_id AS "customerId", b.provider_id AS "providerId", s.title AS "serviceTitle"
       FROM bookings b
       LEFT JOIN services s ON s.id = b.service_id
       WHERE b.reference_code = $1
       LIMIT 1`,
      [reference],
    );

    return booking || null;
  }

  async getTransaction(reference: string, userId: string): Promise<TransactionResponseDto> {
    const transaction = await this.transactionRepository.findOne({
      where: { reference },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    if (transaction.userId !== userId) {
      throw new BadRequestException('Unauthorized');
    }

    return this.mapToResponseDto(transaction);
  }

  async getUserTransactions(userId: string): Promise<TransactionResponseDto[]> {
    const transactions = await this.transactionRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });

    return transactions.map((t) => this.mapToResponseDto(t));
  }

  private getGateway(gateway: PaymentGateway) {
    switch (gateway) {
      case PaymentGateway.PAYSTACK:
        return this.paystackService;
      case PaymentGateway.FLUTTERWAVE:
        return this.flutterwaveService;
      case PaymentGateway.STRIPE:
        return this.stripeMobileGatewayService;
      default:
        throw new BadRequestException('Unsupported payment gateway');
    }
  }

  private getActiveGateway(): PaymentGateway {
    const configured = String(
      this.configService.get('payment.defaultGateway') || 'flutterwave',
    ).toLowerCase();

    switch (configured) {
      case PaymentGateway.FLUTTERWAVE:
        return PaymentGateway.FLUTTERWAVE;
      case PaymentGateway.PAYSTACK:
        return PaymentGateway.PAYSTACK;
      case PaymentGateway.STRIPE:
        return PaymentGateway.STRIPE;
      default:
        return PaymentGateway.FLUTTERWAVE;
    }
  }

  private getGatewayPublicKey(gateway: PaymentGateway): string | undefined {
    switch (gateway) {
      case PaymentGateway.PAYSTACK:
        return this.configService.get<string>('payment.paystack.publicKey');
      case PaymentGateway.FLUTTERWAVE:
        return this.configService.get<string>('payment.flutterwave.publicKey');
      case PaymentGateway.STRIPE:
        return this.configService.get<string>('payment.stripe.publishableKey');
      default:
        return undefined;
    }
  }

  private generateReference(): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `TXN-${timestamp}-${random}`;
  }

  private mapToResponseDto(transaction: Transaction): TransactionResponseDto {
    return {
      id: transaction.id,
      reference: transaction.reference,
      userId: transaction.userId,
      type: transaction.type,
      amount: transaction.amount,
      currency: transaction.currency,
      status: transaction.status,
      gateway: transaction.gateway,
      gatewayReference: transaction.gatewayReference,
      orderId: transaction.orderId,
      bookingId: transaction.bookingId,
      description: transaction.description,
      paidAt: transaction.paidAt,
      failedAt: transaction.failedAt,
      failureReason: transaction.failureReason,
      createdAt: transaction.createdAt,
      updatedAt: transaction.updatedAt,
    };
  }
}

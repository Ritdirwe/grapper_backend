import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
  Optional, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AdminOperationService } from '@infrastructure/operations/application/services/admin-operation.service';
import { AdminOperationRequest } from '@infrastructure/operations/domain/entities/admin-operation-request.entity';
import {
  FINANCE_PAYOUT_RELEASE_KIND, FINANCE_PAYOUT_TRANSFER_KIND, FINANCE_REFUND_KIND,
} from '@infrastructure/operations/adapters/financial-operation-policy.service';
import { Refund, RefundStatus } from '../../domain/entities/refund.entity';
import { Transaction } from '../../domain/entities/transaction.entity';
import { Payout, PayoutStatus } from '../../domain/entities/payout.entity';
import { PayoutReleaseSourceType } from '../../domain/entities/payout-release.entity';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../domain/value-objects/payment-enums.vo';
import { PayoutReleaseService } from './payout-release.service';
import { PayoutEligibilityService } from './payout-eligibility.service';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';
import { PayoutService } from './payout.service';
import { PaystackService } from '../../infrastructure/gateways/paystack.service';
import { fromMinorUnits, toMinorUnits } from '../../domain/services/money.service';
import { CreatePayoutReleaseDto } from '../dto/payout.dto';

export interface FinanceActor {
  userId: string;
  sessionId?: string;
  accessGeneration?: number;
  accessRevision?: number;
  sessionVersion?: number;
  requestId?: string;
}

const SYSTEM_ACTOR = { userId: null, system: true } as const;
const LEASE_MS = 120000;
const OPERATION_TTL_DAYS = 7;

function expiry(): Date {
  return new Date(Date.now() + OPERATION_TTL_DAYS * 24 * 60 * 60 * 1000);
}

function makerPayload(actor: FinanceActor, extra: Record<string, unknown>) {
  return {
    ...extra,
    makerSessionId: actor.sessionId,
    makerAccessGeneration: actor.accessGeneration,
    makerAccessRevision: actor.accessRevision,
    makerSessionVersion: actor.sessionVersion,
  };
}

/**
 * Money-operation facade over the durable operation kernel (Task 16 binding).
 * Human actions (request/decide) require maker-checker with fresh MFA via
 * FinancialOperationPolicy. Execution moves money only when
 * FINANCIAL_EXECUTION_ENABLED=true; otherwise every execute entry point
 * fails closed with 503 and no gateway call is made.
 */
@Injectable()
export class FinancialOperationsService {
  constructor(
    private readonly source: DataSource,
    private readonly operations: AdminOperationService,
    @InjectRepository(Refund)
    private readonly refunds: Repository<Refund>,
    @InjectRepository(Payout)
    private readonly payouts: Repository<Payout>,
    private readonly eligibility: PayoutEligibilityService,
    private readonly payoutReleases: PayoutReleaseService,
    private readonly payoutService: PayoutService,
    private readonly paystackService: PaystackService,
    private readonly config: ConfigService,
    @Optional() private readonly notifier?: NotificationOrchestratorService,
  ) {}

  private async notifyRefundOutcome(
    userId: string | undefined,
    refundId: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    amountMinor: string | undefined,
    currency: string | undefined,
  ): Promise<void> {
    if (!this.notifier || !userId) return;
    try {
      const amount = amountMinor && currency
        ? `${currency} ${fromMinorUnits(BigInt(amountMinor), currency)}`
        : 'the refund amount';
      const copy = {
        succeeded: {
          title: 'Refund processed',
          body: `Your refund of ${amount} was confirmed by the payment provider.`,
        },
        failed: {
          title: 'Refund could not be completed',
          body: `We could not complete your refund of ${amount}. Our team will follow up if anything else is needed.`,
        },
        unknown: {
          title: 'Refund verification pending',
          body: `Your refund of ${amount} is being verified with the payment provider. We will confirm once the provider responds — no action is needed.`,
        },
      }[outcome];
      await this.notifier.notifyUser(userId, {
        category: NotificationCategory.PAYMENT,
        title: copy.title,
        body: copy.body,
        data: { entityType: 'refund', entityId: refundId },
      } as any);
    } catch {
      // Notification failures never break financial execution outcomes.
    }
  }

  executionEnabled(): boolean {
    const value = this.config.get<string | boolean>('FINANCIAL_EXECUTION_ENABLED');
    return value === true || value === 'true';
  }

  private assertExecutionEnabled(): void {
    if (!this.executionEnabled()) {
      throw new ServiceUnavailableException(
        'Financial execution is disabled (FINANCIAL_EXECUTION_ENABLED is not true)',
      );
    }
  }

  private async loadOperation(manager: any, operationId: string): Promise<AdminOperationRequest> {
    const operation = await manager.getRepository(AdminOperationRequest).findOne({ where: { id: operationId } });
    if (!operation) throw new NotFoundException('Operation not found');
    return operation;
  }

  // --- Refunds ---------------------------------------------------------------------

  async requestRefund(
    input: {
      transactionId: string;
      amount: string | number;
      currency?: string;
      reason: string;
      disputeId?: string;
    },
    actor: FinanceActor,
    idempotencyKey: string,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    return this.source.transaction(async (manager) => {
      // Replay safety: a retry with the same client key under the transaction
      // lock returns the original refund + operation, never a second row.
      const existing = await manager.getRepository(Refund).findOne({
        where: { clientRequestId: idempotencyKey },
      });
      if (existing) {
        if (existing.requestedBy !== actor.userId) {
          throw new ForbiddenException('Idempotency key belongs to another requester');
        }
        const operation = existing.operationId
          ? await this.loadOperation(manager, existing.operationId)
          : null;
        return { refund: existing, operation };
      }

      const txRows = await manager.query(
        'SELECT id, status, type, amount, currency, gateway, booking_id, order_id FROM transactions WHERE id = $1 FOR UPDATE',
        [input.transactionId],
      );
      const tx = txRows[0];
      if (!tx) throw new NotFoundException('Transaction not found');
      if (tx.status !== TransactionStatus.COMPLETED ||
        ![TransactionType.ORDER_PAYMENT, TransactionType.BOOKING_PAYMENT].includes(tx.type)) {
        throw new UnprocessableEntityException('Only completed captured payments can be refunded');
      }
      if (tx.gateway !== PaymentGateway.PAYSTACK) {
        throw new UnprocessableEntityException(`Refunds are not supported for gateway ${tx.gateway}`);
      }
      const currency = String(input.currency ?? tx.currency).toUpperCase();
      if (currency !== String(tx.currency).toUpperCase()) {
        throw new UnprocessableEntityException('Refund currency must match the transaction currency');
      }
      if (input.disputeId) {
        const [dispute] = await manager.query('SELECT id FROM disputes WHERE id = $1', [input.disputeId]);
        if (!dispute) throw new NotFoundException('Dispute not found');
      }
      const amountMinor = BigInt(toMinorUnits(input.amount, currency));
      if (amountMinor <= 0n) {
        throw new UnprocessableEntityException('Refund amount must be greater than zero');
      }
      const committedRows = await manager.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM refunds
         WHERE transaction_id = $1 AND status IN ('pending_approval','approved','executing','unknown','succeeded')`,
        [tx.id],
      );
      const committedMinor = BigInt(toMinorUnits(String(committedRows[0]?.total ?? '0'), currency));
      const txMinor = BigInt(toMinorUnits(String(tx.amount), currency));
      if (committedMinor + amountMinor > txMinor) {
        throw new UnprocessableEntityException('Refund exceeds the remaining refundable amount');
      }

      const refund = manager.getRepository(Refund).create({
        transactionId: tx.id,
        bookingId: tx.booking_id ?? undefined,
        orderId: tx.order_id ?? undefined,
        disputeId: input.disputeId,
        amount: Number(fromMinorUnits(amountMinor, currency)),
        currency,
        status: RefundStatus.PENDING_APPROVAL,
        gateway: tx.gateway,
        requestedBy: actor.userId,
        reason: input.reason,
        clientRequestId: idempotencyKey,
        version: 1,
      });
      await manager.getRepository(Refund).save(refund);

      const { operation } = await this.operations.request(manager, {
        kind: FINANCE_REFUND_KIND,
        scope: `refund:${refund.id}`,
        idempotencyKey,
        targetType: 'transaction',
        targetId: tx.id,
        targetVersion: 1,
        reason: input.reason,
        payload: makerPayload(actor, {
          refundId: refund.id,
          transactionId: tx.id,
          amountMinor: amountMinor.toString(),
          currency,
          reason: input.reason,
        }),
        expiresAt: expiry(),
      }, {
        userId: actor.userId,
        sessionId: actor.sessionId,
        accessGeneration: actor.accessGeneration,
        requestId: actor.requestId,
      });
      refund.operationId = operation.id;
      await manager.getRepository(Refund).save(refund);
      return { refund, operation };
    });
  }

  async decideOperation(
    operationId: string,
    decision: 'approve' | 'reject',
    expectedVersion: number,
    checker: FinanceActor,
    reason?: string,
  ) {
    return this.source.transaction(async (manager) => {
      const operation = await this.loadOperation(manager, operationId);
      let refund: Refund | null = null;
      if (operation.kind === FINANCE_REFUND_KIND) {
        refund = await manager.getRepository(Refund).findOne({
          where: { id: (operation.payload as any).refundId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!refund) throw new NotFoundException('Refund not found');
      }
      const decided = await this.operations.decide(
        manager, operationId, expectedVersion, decision,
        {
          userId: checker.userId,
          sessionId: checker.sessionId,
          accessGeneration: checker.accessGeneration,
          requestId: checker.requestId,
        },
        reason,
      );
      if (refund) {
        refund.status = decision === 'approve' ? RefundStatus.APPROVED : RefundStatus.REJECTED;
        if (decision === 'approve') refund.approvedBy = checker.userId;
        await manager.getRepository(Refund).save(refund);
      }
      return decided;
    });
  }

  private async reserveRefund(operationId: string) {
    return this.source.transaction(async (manager) => {
      const operation = await this.loadOperation(manager, operationId);
      const refund = await manager.getRepository(Refund).findOne({
        where: { id: (operation.payload as any).refundId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!refund) throw new NotFoundException('Refund not found');
      const [tx] = await manager.query(
        'SELECT id FROM transactions WHERE id = $1 FOR UPDATE',
        [refund.transactionId],
      );
      if (!tx) throw new NotFoundException('Transaction not found');
      const reserved = await this.operations.reserve(manager, operationId, operation.version, SYSTEM_ACTOR as any);
      refund.status = RefundStatus.EXECUTING;
      await manager.getRepository(Refund).save(refund);
      return { refund, operation: reserved };
    });
  }

  /** Worker/manual execution of one claimed refund operation. */
  async executeRefundOperation(operationId: string) {
    this.assertExecutionEnabled();
    await this.reserveRefund(operationId);

    const claim = await this.source.transaction(async (manager) =>
      this.operations.claim(manager, SYSTEM_ACTOR as any, LEASE_MS, operationId),
    );
    if (!claim) {
      throw new ConflictException('Refund operation could not be claimed');
    }

    const refundRow = await this.refunds.findOne({ where: { id: (claim.operation.payload as any).refundId } });
    if (!refundRow) throw new NotFoundException('Refund not found');
    const [tx] = await this.source.query(
      'SELECT id, reference, currency, user_id FROM transactions WHERE id = $1',
      [refundRow.transactionId],
    );
    if (!tx) throw new NotFoundException('Transaction not found');

    const payload = claim.operation.payload as any;
    const amountMajor = Number(fromMinorUnits(BigInt(String(payload.amountMinor)), String(payload.currency)));
    let outcome: 'succeeded' | 'failed' | 'unknown';
    let gatewayReference: string | undefined;
    let failureReason: string | undefined;
    try {
      const result = await this.paystackService.refundPayment(tx.reference, amountMajor);
      if (result.success) {
        outcome = 'succeeded';
        gatewayReference = result.refundReference;
      } else {
        outcome = 'failed';
        failureReason = 'Gateway refund was not accepted';
      }
    } catch (error: any) {
      if (error?.response) {
        outcome = 'failed';
        failureReason = error.response.data?.message || error.message || 'Gateway refund failed';
      } else {
        outcome = 'unknown';
        failureReason = 'Refund outcome unknown; reconciliation required';
      }
    }

    await this.source.transaction(async (manager) => {
      const refund = await manager.getRepository(Refund).findOne({
        where: { id: refundRow.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!refund) throw new NotFoundException('Refund not found');
      const [txRow] = await manager.query(
        'SELECT id, amount, currency, status FROM transactions WHERE id = $1 FOR UPDATE',
        [refund.transactionId],
      );

      if (outcome === 'unknown') {
        await this.operations.markUnknown(
          manager, operationId, claim.operation.version, claim.event.leaseToken, SYSTEM_ACTOR as any,
        );
        refund.status = RefundStatus.UNKNOWN;
        refund.failureReason = failureReason;
      } else {
        await this.operations.complete(
          manager, operationId, claim.operation.version, outcome,
          { outcome: outcome === 'succeeded' ? 'gateway_success' : 'gateway_failed', reference: claim.operation.externalReference },
          SYSTEM_ACTOR as any, claim.event.leaseToken,
        );
        refund.status = outcome === 'succeeded' ? RefundStatus.SUCCEEDED : RefundStatus.FAILED;
        refund.gatewayReference = gatewayReference;
        refund.failureReason = outcome === 'failed' ? failureReason : null;
        if (outcome === 'succeeded') {
          const committedRows = await manager.query(
            `SELECT COALESCE(SUM(amount),0) AS total FROM refunds
             WHERE transaction_id = $1 AND status = 'succeeded'`,
            [refund.transactionId],
          );
          // This refund's new status is only saved below, so the DB sum excludes
          // it; add the current amount (still in minor units) before comparing.
          const committedMinor = BigInt(toMinorUnits(String(committedRows[0]?.total ?? '0'), String(payload.currency)))
            + BigInt(String(payload.amountMinor));
          const txMinor = BigInt(toMinorUnits(String(txRow.amount), String(payload.currency)));
          if (committedMinor >= txMinor) {
            await manager.query(`UPDATE transactions SET status = $2 WHERE id = $1`, [txRow.id, TransactionStatus.REFUNDED]);
          }
        }
      }
      await manager.getRepository(Refund).save(refund);
    });

    await this.notifyRefundOutcome(
      tx.user_id ? String(tx.user_id) : undefined,
      refundRow.id,
      outcome,
      String(payload.amountMinor),
      String(payload.currency || tx.currency || 'NGN'),
    );
  }

  async listRefunds(query: { page?: number; limit?: number; status?: string; transactionId?: string } = {}) {
    const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 20) || 20));
    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.transactionId) where.transactionId = query.transactionId;
    const [rows, total] = await this.refunds.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const data = await Promise.all(rows.map(async (refund) => ({
      ...this.mapRefund(refund),
      operationVersion: refund.operationId ? await this.operationVersion(refund.operationId) : undefined,
    })));
    return { data, meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  }

  async getRefund(refundId: string) {
    const refund = await this.refunds.findOne({ where: { id: refundId } });
    if (!refund) throw new NotFoundException('Refund not found');
    return {
      ...this.mapRefund(refund),
      operationVersion: refund.operationId ? await this.operationVersion(refund.operationId) : undefined,
    };
  }

  private async operationVersion(operationId: string): Promise<number | undefined> {
    const [row] = await this.source.query(
      'SELECT version FROM admin_operation_requests WHERE id = $1',
      [operationId],
    );
    return row?.version;
  }

  private mapRefund(refund: Refund) {
    return {
      id: refund.id,
      transactionId: refund.transactionId,
      bookingId: refund.bookingId,
      orderId: refund.orderId,
      disputeId: refund.disputeId,
      amount: Number(refund.amount),
      currency: refund.currency,
      status: refund.status,
      gateway: refund.gateway,
      gatewayReference: refund.gatewayReference,
      operationId: refund.operationId,
      requestedBy: refund.requestedBy,
      approvedBy: refund.approvedBy,
      reason: refund.reason,
      failureReason: refund.failureReason,
      version: refund.version,
      createdAt: refund.createdAt,
      updatedAt: refund.updatedAt,
    };
  }

  // --- Payout releases ----------------------------------------------------------------

  async requestPayoutRelease(
    input: {
      providerId: string;
      sourceType: PayoutReleaseSourceType;
      sourceId: string;
      milestoneId?: string;
      grossAmount: string | number;
      penaltyAmount?: string | number;
      penaltyReason?: string;
      reason?: string;
      progressPercent?: number;
    },
    actor: FinanceActor,
    idempotencyKey: string,
  ) {
    return this.source.transaction(async (manager) => {
      const context = await this.eligibility.getSourceContext(input.sourceType, input.sourceId, manager, true);
      if (!context) throw new NotFoundException('Release source not found');
      if (context.providerId !== input.providerId) {
        throw new BadRequestException('Provider does not match source owner');
      }
      const grossMinor = BigInt(toMinorUnits(input.grossAmount, context.currency));
      const penaltyMinor = BigInt(toMinorUnits(String(input.penaltyAmount ?? 0), context.currency));
      if (grossMinor <= 0n || penaltyMinor > grossMinor) {
        throw new UnprocessableEntityException('Invalid gross/penalty amounts');
      }
      const releasedGross = await this.eligibility.getReleasedGrossMinor(
        input.sourceType, input.sourceId, context.currency, manager,
      );
      if (grossMinor > context.maxReleasableMinor - releasedGross) {
        throw new UnprocessableEntityException('Release exceeds remaining gross entitlement');
      }
      if (context.milestones.length > 0) {
        if (!input.milestoneId) {
          throw new BadRequestException('milestoneId is required for milestone releases');
        }
        const milestone = context.milestones.find((m) => m.id === input.milestoneId);
        if (!milestone) throw new BadRequestException('Milestone does not belong to source');
        if (milestone.status !== 'approved') {
          throw new BadRequestException('Only approved milestones can be released');
        }
        const expectedMinor = milestone.percent != null
          ? (context.maxReleasableMinor * BigInt(Math.round(milestone.percent * 10000))) / 1000000n
          : (milestone.amountMinor ?? 0n);
        if (grossMinor !== expectedMinor) {
          throw new BadRequestException('Milestone release amount must match milestone allocation');
        }
      } else if (!input.reason?.trim()) {
        throw new BadRequestException('Manual release requires a reason');
      }

      const { operation } = await this.operations.request(manager, {
        kind: FINANCE_PAYOUT_RELEASE_KIND,
        scope: `release:${input.sourceType}:${input.sourceId}:${input.milestoneId ?? 'manual'}:${input.providerId}`,
        idempotencyKey,
        targetType: input.sourceType,
        targetId: input.sourceId,
        targetVersion: 1,
        reason: input.reason || 'Milestone release',
        payload: makerPayload(actor, {
          providerId: input.providerId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          milestoneId: input.milestoneId ?? null,
          grossAmountMinor: grossMinor.toString(),
          penaltyMinor: penaltyMinor.toString(),
          penaltyReason: input.penaltyReason ?? null,
          currency: context.currency,
          reason: input.reason ?? null,
          progressPercent: input.progressPercent ?? null,
        }),
        expiresAt: expiry(),
      }, {
        userId: actor.userId,
        sessionId: actor.sessionId,
        accessGeneration: actor.accessGeneration,
        requestId: actor.requestId,
      });
      return { operation };
    });
  }

  /** Local execution: reserve, create release, complete — all in one transaction. */
  async executePayoutReleaseOperation(operationId: string) {
    this.assertExecutionEnabled();
    let created: Awaited<ReturnType<PayoutReleaseService['createReleaseInTransaction']>>;
    await this.source.transaction(async (manager) => {
      const operation = await this.loadOperation(manager, operationId);
      const payload = operation.payload as any;
      // Source lock FIRST (kernel lock ordering: source -> operation -> outbox).
      await this.eligibility.getSourceContext(
        payload.sourceType, payload.sourceId, manager, true,
      );
      await this.operations.reserve(manager, operationId, operation.version, SYSTEM_ACTOR as any);
      const claim = await this.operations.claim(manager, SYSTEM_ACTOR as any, LEASE_MS, operationId);
      if (!claim) throw new ConflictException('Release operation could not be claimed');

      created = await this.payoutReleases.createReleaseInTransaction({
        providerId: payload.providerId,
        sourceType: payload.sourceType,
        sourceId: payload.sourceId,
        releaseMode: payload.milestoneId ? 'milestone' : 'manual',
        milestoneId: payload.milestoneId ?? undefined,
        grossAmount: Number(fromMinorUnits(BigInt(String(payload.grossAmountMinor)), String(payload.currency))),
        penaltyAmount: Number(fromMinorUnits(BigInt(String(payload.penaltyMinor)), String(payload.currency))),
        penaltyReason: payload.penaltyReason ?? undefined,
        progressPercent: payload.progressPercent ?? undefined,
        reason: payload.reason ?? undefined,
      } as CreatePayoutReleaseDto, operation.requesterId, manager);

      await this.operations.complete(
        manager, operationId, claim.operation.version, 'succeeded',
        { outcome: 'local_success', reference: claim.operation.externalReference },
        SYSTEM_ACTOR as any, claim.event.leaseToken,
      );
    });
    await this.payoutReleases.notifyRelease(created!).catch(() => undefined);
    return created!;
  }

  // --- Payout transfers ---------------------------------------------------------------

  async requestPayoutTransfer(payoutId: string, actor: FinanceActor, idempotencyKey: string) {
    return this.source.transaction(async (manager) => {
      const payout = await manager.getRepository(Payout).findOne({
        where: { id: payoutId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!payout) throw new NotFoundException('Payout not found');
      if (payout.operationId) {
        const existing = await this.loadOperation(manager, payout.operationId);
        if (['pending_approval', 'approved', 'executing'].includes(existing.status)) {
          return { operation: existing, payout };
        }
        throw new ConflictException(`Payout already has a ${existing.status} transfer operation`);
      }
      if (payout.status !== PayoutStatus.PENDING) {
        throw new ConflictException('Payout is no longer pending');
      }
      const availableMinor = await this.eligibility.getAvailableMinor(
        payout.providerId, payout.currency || 'NGN', manager,
      );
      const amountMinor = BigInt(Math.trunc(Number(payout.amount)));
      // This payout is itself pending, so getAvailableMinor already subtracted
      // it; add it back so the check is against other payouts' consumption.
      if (amountMinor > availableMinor + amountMinor) {
        throw new UnprocessableEntityException('Insufficient available balance for this payout');
      }

      const { operation } = await this.operations.request(manager, {
        kind: FINANCE_PAYOUT_TRANSFER_KIND,
        scope: `payout-transfer:${payoutId}`,
        idempotencyKey,
        targetType: 'payout',
        targetId: payoutId,
        targetVersion: payout.version ?? 1,
        reason: 'Admin payout processing',
        payload: makerPayload(actor, {
          payoutId,
          providerId: payout.providerId,
          amountMinor: amountMinor.toString(),
          currency: payout.currency || 'NGN',
        }),
        expiresAt: expiry(),
      }, {
        userId: actor.userId,
        sessionId: actor.sessionId,
        accessGeneration: actor.accessGeneration,
        requestId: actor.requestId,
      });
      payout.operationId = operation.id;
      await manager.getRepository(Payout).save(payout);
      return { operation, payout };
    });
  }

  async executePayoutTransferOperation(operationId: string) {
    this.assertExecutionEnabled();

    // Reserve phase: lock payout first, kernel reserve, CAS pending->processing.
    await this.source.transaction(async (manager) => {
      const operation = await this.loadOperation(manager, operationId);
      const payoutId = (operation.payload as any).payoutId as string;
      const payout = await manager.getRepository(Payout).findOne({
        where: { id: payoutId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!payout) throw new NotFoundException('Payout not found');
      await this.operations.reserve(manager, operationId, operation.version, SYSTEM_ACTOR as any);
      const claimed = await manager.query(
        `UPDATE payouts SET status = $2, version = version + 1
         WHERE id = $1 AND status = $3 AND version = $4 RETURNING id`,
        [payoutId, PayoutStatus.PROCESSING, PayoutStatus.PENDING, payout.version ?? 1],
      );
      // TypeORM's PG runner returns [rows, rowCount] for UPDATE/DELETE; normalize.
      const claimedRows = Array.isArray(claimed?.[0]) ? claimed[0] : claimed;
      if (!claimedRows?.length) {
        throw new ConflictException('Payout claim lost; it is no longer pending at this version');
      }
      payout.status = PayoutStatus.PROCESSING;
      payout.version = (payout.version ?? 1) + 1;
      await manager.getRepository(Payout).save(payout);
    });

    const claim = await this.source.transaction(async (manager) =>
      this.operations.claim(manager, SYSTEM_ACTOR as any, LEASE_MS, operationId),
    );
    if (!claim) throw new ConflictException('Payout operation could not be claimed');

    const payout = await this.payouts.findOne({
      where: { id: (claim.operation.payload as any).payoutId },
      relations: ['payoutMethod'],
    });
    if (!payout?.payoutMethod) {
      throw new NotFoundException('Payout method not found');
    }
    const result = await this.payoutService.initiateAndVerify(payout as any);

    await this.source.transaction(async (manager) => {
      const locked = await manager.getRepository(Payout).findOne({
        where: { id: payout.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('Payout not found');
      if (result.outcome === 'unknown') {
        await this.operations.markUnknown(
          manager, operationId, claim.operation.version, claim.event.leaseToken, SYSTEM_ACTOR as any,
        );
        locked.failureReason = result.failureReason || 'Awaiting gateway confirmation';
        if (result.gatewayReference) locked.gatewayReference = result.gatewayReference;
        locked.version = (locked.version ?? 1) + 1;
        await manager.getRepository(Payout).save(locked);
        return;
      }
      await this.operations.complete(
        manager, operationId, claim.operation.version, result.outcome,
        {
          outcome: result.outcome === 'succeeded' ? 'gateway_success' : 'gateway_failed',
          reference: claim.operation.externalReference,
        },
        SYSTEM_ACTOR as any, claim.event.leaseToken,
      );
      await this.payoutService.finalizePayout(payout.id, result, manager);
    });
  }

  async decideRefund(
    refundId: string,
    decision: 'approve' | 'reject',
    expectedVersion: number,
    checker: FinanceActor,
    reason?: string,
  ) {
    const refund = await this.refunds.findOne({ where: { id: refundId } });
    if (!refund) throw new NotFoundException('Refund not found');
    if (!refund.operationId) throw new NotFoundException('Refund operation not found');
    return this.decideOperation(refund.operationId, decision, expectedVersion, checker, reason);
  }

  async executeOperation(operationId: string) {
    const operation = await this.source.getRepository(AdminOperationRequest).findOne({
      where: { id: operationId },
    });
    if (!operation) throw new NotFoundException('Operation not found');
    if (operation.kind === FINANCE_REFUND_KIND) return this.executeRefundOperation(operationId);
    if (operation.kind === FINANCE_PAYOUT_RELEASE_KIND) return this.executePayoutReleaseOperation(operationId);
    if (operation.kind === FINANCE_PAYOUT_TRANSFER_KIND) return this.executePayoutTransferOperation(operationId);
    throw new BadRequestException(`Unsupported finance operation kind: ${operation.kind}`);
  }

  // --- Worker ---------------------------------------------------------------------------

  /** Reserve+claim+execute the oldest approved finance operation. Returns false when idle. */
  async executeNext(): Promise<boolean> {
    this.assertExecutionEnabled();
    const [candidate] = await this.source.query(
      `SELECT id, kind FROM admin_operation_requests
       WHERE kind IN ($1,$2,$3) AND status = 'approved'
       ORDER BY created_at ASC, id ASC LIMIT 1`,
      [FINANCE_REFUND_KIND, FINANCE_PAYOUT_RELEASE_KIND, FINANCE_PAYOUT_TRANSFER_KIND],
    );
    if (!candidate) return false;
    if (candidate.kind === FINANCE_REFUND_KIND) {
      await this.executeRefundOperation(candidate.id);
    } else if (candidate.kind === FINANCE_PAYOUT_RELEASE_KIND) {
      await this.executePayoutReleaseOperation(candidate.id);
    } else {
      await this.executePayoutTransferOperation(candidate.id);
    }
    return true;
  }
}

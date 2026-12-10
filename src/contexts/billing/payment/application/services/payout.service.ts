import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Payout, PayoutStatus } from '../../domain/entities/payout.entity';
import { PayoutMethod } from '@contexts/identity/user-management/domain/entities/payout-method.entity';
import { PaystackService } from '../../infrastructure/gateways/paystack.service';
import { FlutterwaveService } from '../../infrastructure/gateways/flutterwave.service';
import {
  CreatePayoutDto,
  PayoutResponseDto,
  ProviderBalanceDto,
} from '../dto/payout.dto';
import { PayoutProvider } from '@contexts/identity/user-management/domain/value-objects/user-enums.vo';
import { PayoutReleaseService } from './payout-release.service';
import { PayoutEligibilityService } from './payout-eligibility.service';
import { fromMinorUnits } from '../../domain/services/money.service';

export type TransferOutcome = 'succeeded' | 'failed' | 'unknown';

export interface TransferInitiationResult {
  outcome: TransferOutcome;
  gatewayReference?: string;
  transferId?: string | number;
  recipientCode?: string;
  failureReason?: string;
}

@Injectable()
export class PayoutService {
  constructor(
    @InjectRepository(Payout)
    private payoutRepository: Repository<Payout>,
    @InjectRepository(PayoutMethod)
    private payoutMethodRepository: Repository<PayoutMethod>,
    private paystackService: PaystackService,
    private flutterwaveService: FlutterwaveService,
    private payoutReleaseService: PayoutReleaseService,
    private dataSource: DataSource,
    private eligibility: PayoutEligibilityService,
  ) {}

  /**
   * Currency-scoped balance read. Legacy scalar fields report the requested
   * currency (default NGN); balancesByCurrency always partitions by currency
   * so mixed-currency earnings are never silently summed.
   */
  async getProviderBalance(providerId: string, currency = 'NGN'): Promise<ProviderBalanceDto> {
    const normalized = currency.toUpperCase();
    const [releasedMinor, totals] = await Promise.all([
      this.eligibility.getReleasedNetMinor(providerId, normalized),
      this.eligibility.getPayoutTotalsMinor(providerId, normalized),
    ]);
    const availableMinor = releasedMinor - totals.completedMinor - totals.pendingMinor;

    const currencyRows = await this.dataSource.query(
      `SELECT DISTINCT currency FROM (
         SELECT currency FROM payout_releases WHERE provider_id = $1
         UNION SELECT currency FROM payouts WHERE provider_id = $1
       ) currencies`,
      [providerId],
    );
    const balancesByCurrency: Record<string, { availableBalance: number; pendingPayouts: number; completedPayouts: number; releasedAmount: number }> = {};
    for (const row of currencyRows) {
      const code = String(row.currency).toUpperCase();
      if (code === normalized) {
        balancesByCurrency[code] = {
          availableBalance: Number(fromMinorUnits(availableMinor, code)),
          pendingPayouts: Number(fromMinorUnits(totals.pendingMinor, code)),
          completedPayouts: Number(fromMinorUnits(totals.completedMinor, code)),
          releasedAmount: Number(fromMinorUnits(releasedMinor, code)),
        };
      } else {
        const [rel, tot] = await Promise.all([
          this.eligibility.getReleasedNetMinor(providerId, code),
          this.eligibility.getPayoutTotalsMinor(providerId, code),
        ]);
        balancesByCurrency[code] = {
          availableBalance: Number(fromMinorUnits(rel - tot.completedMinor - tot.pendingMinor, code)),
          pendingPayouts: Number(fromMinorUnits(tot.pendingMinor, code)),
          completedPayouts: Number(fromMinorUnits(tot.completedMinor, code)),
          releasedAmount: Number(fromMinorUnits(rel, code)),
        };
      }
    }
    if (!balancesByCurrency[normalized]) {
      balancesByCurrency[normalized] = {
        availableBalance: Number(fromMinorUnits(availableMinor, normalized)),
        pendingPayouts: Number(fromMinorUnits(totals.pendingMinor, normalized)),
        completedPayouts: Number(fromMinorUnits(totals.completedMinor, normalized)),
        releasedAmount: Number(fromMinorUnits(releasedMinor, normalized)),
      };
    }

    return {
      totalEarnings: Number(fromMinorUnits(releasedMinor, normalized)),
      availableBalance: Number(fromMinorUnits(availableMinor, normalized)),
      pendingPayouts: Number(fromMinorUnits(totals.pendingMinor, normalized)),
      completedPayouts: Number(fromMinorUnits(totals.completedMinor, normalized)),
      releasedAmount: Number(fromMinorUnits(releasedMinor, normalized)),
      currency: normalized,
      balancesByCurrency,
    };
  }

  /**
   * Provider payout request. Balance check and reservation happen under a
   * per-provider advisory lock in one transaction; creation NEVER initiates
   * a transfer (admins process through the operation kernel, Task 22).
   * dto.amount is minor units (existing contract).
   */
  async createPayout(providerId: string, dto: CreatePayoutDto): Promise<PayoutResponseDto> {
    const currency = 'NGN';
    const amountMinor = BigInt(Math.trunc(dto.amount));
    const payout = await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payout:${providerId}`]);
      const availableMinor = await this.eligibility.getAvailableMinor(providerId, currency, manager);
      if (amountMinor > availableMinor) {
        throw new BadRequestException(
          `Insufficient balance. Available minor units: ${availableMinor.toString()}`,
        );
      }

      let payoutMethod: PayoutMethod;
      if (dto.payoutMethodId) {
        const found = await manager.getRepository(PayoutMethod).findOne({
          where: { id: dto.payoutMethodId, userId: providerId },
        });
        if (!found) throw new NotFoundException('Payout method not found');
        payoutMethod = found;
      } else {
        const found = await manager.getRepository(PayoutMethod).findOne({
          where: { userId: providerId, isDefault: true },
        });
        if (!found) throw new BadRequestException('No default payout method found');
        payoutMethod = found;
      }

      const created = manager.getRepository(Payout).create({
        reference: this.generateReference(),
        providerId,
        payoutMethodId: payoutMethod.id,
        amount: Number(amountMinor),
        currency,
        status: PayoutStatus.PENDING,
        version: 1,
        metadata: {
          payoutProvider: payoutMethod.provider,
          accountName: payoutMethod.accountName,
        },
      });
      const saved = await manager.getRepository(Payout).save(created);
      return { saved, payoutMethod };
    });

    return this.mapToResponseDto(payout.saved, payout.payoutMethod);
  }

  async getProviderPayouts(providerId: string): Promise<PayoutResponseDto[]> {
    const payouts = await this.payoutRepository.find({
      where: { providerId },
      relations: ['payoutMethod'],
      order: { createdAt: 'DESC' },
    });

    return payouts.map((p) => this.mapToResponseDto(p, p.payoutMethod));
  }

  async getPayout(id: string, providerId: string): Promise<PayoutResponseDto> {
    const payout = await this.payoutRepository.findOne({
      where: { id },
      relations: ['payoutMethod'],
    });

    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    if (payout.providerId !== providerId) {
      throw new BadRequestException('Unauthorized');
    }

    return this.mapToResponseDto(payout, payout.payoutMethod);
  }

  /**
   * Legacy manual processing entry (controller route remains gated):
   * CAS-claims the payout, initiates, verifies, then finalizes —
   * initiated-but-unverified transfers stay PROCESSING, never completed
   * on acceptance alone and never silently retried as new.
   */
  async processPayout(id: string): Promise<PayoutResponseDto> {
    const payout = await this.claimForProcessing(id);
    const result = await this.initiateAndVerify(payout);
    await this.dataSource.transaction(async (manager) =>
      this.finalizePayout(payout.id, result, manager),
    );
    const reloaded = await this.payoutRepository.findOne({
      where: { id },
      relations: ['payoutMethod'],
    });
    return this.mapToResponseDto(reloaded ?? payout, reloaded?.payoutMethod ?? payout.payoutMethod);
  }

  /** Atomic pending -> processing claim. Returns the claimed row or throws 409. */
  async claimForProcessing(payoutId: string, manager?: EntityManager): Promise<Payout & { payoutMethod: PayoutMethod }> {
    const db = manager ?? this.dataSource.manager;
    const payout = await db.getRepository(Payout).findOne({
      where: { id: payoutId },
      relations: ['payoutMethod'],
    });
    if (!payout) throw new NotFoundException('Payout not found');
    if (!payout.payoutMethod) {
      throw new BadRequestException('Payout method not found');
    }
    const claimed = await db.query(
      `UPDATE payouts SET status = $2, version = version + 1
       WHERE id = $1 AND status = $3 AND version = $4
       RETURNING id`,
      [payoutId, PayoutStatus.PROCESSING, PayoutStatus.PENDING, payout.version ?? 1],
    );
    // TypeORM's PG runner returns [rows, rowCount] for UPDATE/DELETE; normalize.
    const claimedRows = Array.isArray(claimed?.[0]) ? claimed[0] : claimed;
    if (!claimedRows?.length) {
      throw new ConflictException('Payout is no longer pending; it may already be processing');
    }
    payout.status = PayoutStatus.PROCESSING;
    payout.version = (payout.version ?? 1) + 1;
    return payout as Payout & { payoutMethod: PayoutMethod };
  }

  /**
   * Initiate the gateway transfer and verify its outcome.
   * - definitive success verification -> succeeded
   * - definitive gateway failure -> failed
   * - timeouts/ambiguous/pending verification -> unknown (stays processing)
   */
  async initiateAndVerify(payout: Payout & { payoutMethod: PayoutMethod }): Promise<TransferInitiationResult> {
    let transfer: { transferCode: string; transferId?: number | string; recipientCode?: string };
    try {
      transfer = await this.initiateGatewayTransfer(payout);
    } catch (error: any) {
      if (error?.response) {
        return {
          outcome: 'failed',
          failureReason: error.response.data?.message || error.message || 'Transfer initiation failed',
        };
      }
      return {
        outcome: 'unknown',
        failureReason: 'Transfer initiation outcome unknown; reconciliation required',
      };
    }

    try {
      const verify = await this.verifyTransferByReference(payout, transfer.transferCode);
      if (verify.success) {
        return {
          outcome: 'succeeded',
          gatewayReference: transfer.transferCode,
          transferId: transfer.transferId,
          recipientCode: transfer.recipientCode,
        };
      }
      const status = String(verify.status || '').toLowerCase();
      if (['failed', 'error', 'reversed', 'cancelled', 'rejected'].includes(status)) {
        return {
          outcome: 'failed',
          gatewayReference: transfer.transferCode,
          transferId: transfer.transferId,
          recipientCode: transfer.recipientCode,
          failureReason: `Gateway transfer ${status}`,
        };
      }
      return {
        outcome: 'unknown',
        gatewayReference: transfer.transferCode,
        transferId: transfer.transferId,
        recipientCode: transfer.recipientCode,
        failureReason: 'Awaiting gateway confirmation',
      };
    } catch (error: any) {
      if (error?.response) {
        return {
          outcome: 'unknown',
          gatewayReference: transfer.transferCode,
          transferId: transfer.transferId,
          recipientCode: transfer.recipientCode,
          failureReason: 'Transfer verification outcome unknown; reconciliation required',
        };
      }
      return {
        outcome: 'unknown',
        gatewayReference: transfer.transferCode,
        transferId: transfer.transferId,
        recipientCode: transfer.recipientCode,
        failureReason: 'Transfer verification outcome unknown; reconciliation required',
      };
    }
  }

  private async verifyTransferByReference(
    payout: Payout & { payoutMethod: PayoutMethod },
    transferCode: string,
  ): Promise<{ success: boolean; status: string }> {
    if (payout.payoutMethod.provider === PayoutProvider.PAYSTACK) {
      // Paystack verify works by transfer_code or reference; our stored
      // gateway reference at initiation is the transfer code. Fall back to
      // the payout reference when a code is unavailable.
      const reference = transferCode || payout.reference;
      const verify = await this.paystackService.verifyTransfer(reference);
      return { success: verify.success, status: verify.status };
    }
    const verify = await this.flutterwaveService.verifyTransfer(payout.reference);
    return { success: verify.success, status: verify.status };
  }

  /** Apply a verified transfer outcome inside the caller's transaction. */
  async finalizePayout(
    payoutId: string,
    result: TransferInitiationResult,
    manager: EntityManager,
  ): Promise<Payout> {
    const payout = await manager.getRepository(Payout).findOne({
      where: { id: payoutId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payout) throw new NotFoundException('Payout not found');
    if (result.outcome === 'succeeded') {
      payout.markAsCompleted(result.gatewayReference ?? payout.reference, {
        transferId: result.transferId,
        recipientCode: result.recipientCode,
      });
      payout.failureReason = null;
    } else if (result.outcome === 'failed') {
      payout.markAsFailed(result.failureReason || 'Transfer failed');
      if (result.gatewayReference) payout.gatewayReference = result.gatewayReference;
    } else {
      payout.failureReason = result.failureReason || 'Awaiting gateway confirmation';
      if (result.gatewayReference) payout.gatewayReference = result.gatewayReference;
    }
    payout.version = (payout.version ?? 1) + 1;
    return manager.getRepository(Payout).save(payout);
  }

  private async initiateGatewayTransfer(payout: Payout & { payoutMethod: PayoutMethod }): Promise<{
    transferCode: string;
    transferId?: number | string;
    recipientCode?: string;
  }> {
    // Stored amounts are minor units; gateways expect major units here.
    const amountMajor = Number(fromMinorUnits(BigInt(Math.trunc(Number(payout.amount))), payout.currency || 'NGN'));

    if (payout.payoutMethod.provider === PayoutProvider.PAYSTACK) {
      if (!payout.payoutMethod.accountNumber || !payout.payoutMethod.bankCode) {
        throw new BadRequestException('Paystack payout method is missing bank account details');
      }

      if (!payout.payoutMethod.paystackRecipientCode) {
        const recipient = await this.paystackService.createTransferRecipient({
          type: 'nuban',
          name: payout.payoutMethod.accountName,
          accountNumber: payout.payoutMethod.accountNumber,
          bankCode: payout.payoutMethod.bankCode,
          metadata: {
            userId: payout.providerId,
            payoutMethodId: payout.payoutMethodId,
          },
        });

        payout.payoutMethod.setPaystackRecipient(recipient.recipientCode);
        await this.payoutMethodRepository.save(payout.payoutMethod);
      }

      const transfer = await this.paystackService.initiateTransfer({
        amount: amountMajor,
        recipientCode: payout.payoutMethod.paystackRecipientCode,
        reference: payout.reference,
        reason: `Payout for provider ${payout.providerId}`,
      });

      return {
        transferCode: transfer.transferCode,
        transferId: transfer.transferId,
        recipientCode: payout.payoutMethod.paystackRecipientCode,
      };
    }

    if (payout.payoutMethod.provider === PayoutProvider.FLUTTERWAVE) {
      if (!payout.payoutMethod.accountNumber || !payout.payoutMethod.bankCode) {
        throw new BadRequestException('Flutterwave payout method is missing bank account details');
      }

      const transfer = await this.flutterwaveService.initiateTransfer({
        amount: amountMajor,
        accountNumber: payout.payoutMethod.accountNumber,
        bankCode: payout.payoutMethod.bankCode,
        accountName: payout.payoutMethod.accountName,
        reference: payout.reference,
        currency: payout.currency,
        reason: `Payout for provider ${payout.providerId}`,
      });

      return {
        transferCode: transfer.transferCode,
        transferId: transfer.transferId,
        recipientCode: transfer.recipientCode,
      };
    }

    throw new BadRequestException(
      `Unsupported payout provider: ${payout.payoutMethod.provider}`,
    );
  }

  async cancelPayout(id: string, providerId: string): Promise<PayoutResponseDto> {
    const payout = await this.payoutRepository.findOne({
      where: { id },
      relations: ['payoutMethod'],
    });

    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    if (payout.providerId !== providerId) {
      throw new BadRequestException('Unauthorized');
    }

    if (payout.status !== PayoutStatus.PENDING) {
      throw new BadRequestException('Can only cancel pending payouts');
    }

    payout.cancel();
    payout.version = (payout.version ?? 1) + 1;
    await this.payoutRepository.save(payout);

    return this.mapToResponseDto(payout, payout.payoutMethod);
  }

  async handleFlutterwavePayoutWebhook(payload: any, signature?: string, rawBody?: Buffer | string): Promise<void> {
    this.flutterwaveService.verifyWebhookSignature(rawBody ?? payload, signature);

    if (!payload || typeof payload !== 'object') {
      return;
    }

    const eventType = String(payload.type || '').toLowerCase();
    const data = payload.data || {};

    const reference =
      data.reference ||
      data.tx_ref ||
      data.transfer_reference ||
      data.id;

    if (!reference) {
      return;
    }

    const payout = await this.payoutRepository.findOne({
      where: { reference },
      relations: ['payoutMethod'],
    });

    if (!payout || [PayoutStatus.COMPLETED, PayoutStatus.CANCELLED].includes(payout.status)) {
      return;
    }

    if (eventType && !eventType.includes('transfer') && !eventType.includes('payout')) {
      return;
    }

    let verify: { success: boolean; status: string; gatewayResponse?: Record<string, any> };
    try {
      verify = await this.flutterwaveService.verifyTransfer(reference);
    } catch {
      // Ambiguous verification never settles or fails a payout.
      return;
    }

    if (verify.success) {
      payout.markAsCompleted(reference, verify.gatewayResponse);
      payout.version = (payout.version ?? 1) + 1;
      payout.failureReason = null;
      await this.payoutRepository.save(payout);
      return;
    }

    const status = String(verify.status || '').toLowerCase();
    if (['failed', 'error', 'reversed', 'cancelled', 'rejected'].includes(status)) {
      payout.markAsFailed(`Flutterwave transfer ${status}`);
      payout.version = (payout.version ?? 1) + 1;
      await this.payoutRepository.save(payout);
    }
    // Pending/ambiguous verification leaves the payout processing for
    // reconciliation — never a blind failure or a new transfer.
  }

  private generateReference(): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `PAYOUT-${timestamp}-${random}`;
  }

  private mapToResponseDto(payout: Payout, payoutMethod?: PayoutMethod): PayoutResponseDto {
    return {
      id: payout.id,
      reference: payout.reference,
      providerId: payout.providerId,
      payoutMethodId: payout.payoutMethodId,
      amount: payout.amount,
      currency: payout.currency,
      status: payout.status,
      gatewayReference: payout.gatewayReference,
      processedAt: payout.processedAt,
      failedAt: payout.failedAt,
      failureReason: payout.failureReason,
      payoutMethod: payoutMethod
        ? {
            id: payoutMethod.id,
            provider: payoutMethod.provider,
            accountName: payoutMethod.accountName,
            accountNumber: payoutMethod.accountNumber,
          }
        : undefined,
      createdAt: payout.createdAt,
      updatedAt: payout.updatedAt,
    };
  }
}

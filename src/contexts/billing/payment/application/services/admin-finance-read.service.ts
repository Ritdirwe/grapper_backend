import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Transaction } from '../../domain/entities/transaction.entity';
import { Payout } from '../../domain/entities/payout.entity';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../domain/value-objects/payment-enums.vo';
import { PayoutStatus } from '../../domain/entities/payout.entity';
import { fromMinorUnits, toMinorUnits } from '../../domain/services/money.service';
import {
  AdminFinanceSummaryQueryDto,
  AdminPayoutsQueryDto,
  AdminTransactionsQueryDto,
} from '../dto/admin-finance.dto';

function pageParams(page?: number, limit?: number) {
  const safePage = Math.max(1, Math.trunc(page ?? 1) || 1);
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit ?? 20) || 20));
  return { page: safePage, limit: safeLimit, offset: (safePage - 1) * safeLimit };
}

function parseRange(from?: string, to?: string): { fromDate?: Date; toDate?: Date } {
  const parse = (value?: string) => {
    if (!value) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new BadRequestException(`Invalid date filter: ${value}`);
    return date;
  };
  const fromDate = parse(from);
  const toDate = parse(to);
  if (fromDate && toDate && toDate <= fromDate) {
    throw new BadRequestException('Date range [from, to) is empty');
  }
  return { fromDate, toDate };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

function maskReference(reference?: string | null): string | undefined {
  if (!reference) return undefined;
  return reference.length <= 4 ? '••••' : `••••${reference.slice(-4)}`;
}

/**
 * Financial read models (Task 17). Vocabulary is deliberate:
 * captured = completed capture payments, refunded = succeeded refunds,
 * pending = payments not yet settled. Pending is never revenue, and every
 * figure is partitioned by currency (minor-unit exact via MoneyService).
 */
@Injectable()
export class AdminFinanceReadService {
  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(Payout)
    private readonly payoutRepository: Repository<Payout>,
    private readonly source: DataSource,
  ) {}

  private mapTransaction(row: any) {
    const currency = String(row.currency || 'NGN').toUpperCase();
    let amountMinor: string | undefined;
    try {
      amountMinor = toMinorUnits(String(row.amount), currency);
    } catch {
      amountMinor = undefined;
    }
    return {
      id: row.id,
      reference: row.reference,
      userId: row.userId,
      type: row.type,
      amount: row.amount !== null && row.amount !== undefined ? String(row.amount) : undefined,
      amountMinor,
      currency,
      status: row.status,
      gateway: row.gateway,
      gatewayReferenceMasked: maskReference(row.gatewayReference),
      orderId: row.orderId ?? undefined,
      bookingId: row.bookingId ?? undefined,
      description: row.description ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      paidAt: row.paidAt ?? undefined,
    };
  }

  async listTransactions(query: AdminTransactionsQueryDto) {
    const { page, limit, offset } = pageParams(query.page, query.limit);
    const { fromDate, toDate } = parseRange(query.from, query.to);
    const qb = this.transactionRepository.createQueryBuilder('tx');

    if (query.status) qb.andWhere('tx.status = :status', { status: query.status });
    if (query.type) qb.andWhere('tx.type = :type', { type: query.type });
    if (query.gateway) qb.andWhere('tx.gateway = :gateway', { gateway: query.gateway });
    if (query.reference?.trim()) {
      qb.andWhere("tx.reference ILIKE :reference ESCAPE '\\'", {
        reference: `%${escapeLike(query.reference.trim())}%`,
      });
    }
    if (query.userId) qb.andWhere('tx.userId = :userId', { userId: query.userId });
    if (query.bookingId) qb.andWhere('tx.bookingId = :bookingId', { bookingId: query.bookingId });
    if (query.orderId) qb.andWhere('tx.orderId = :orderId', { orderId: query.orderId });
    if (fromDate) qb.andWhere('tx.createdAt >= :from', { from: fromDate });
    if (toDate) qb.andWhere('tx.createdAt < :to', { to: toDate });

    qb.orderBy('tx.createdAt', 'DESC').addOrderBy('tx.id', 'DESC').skip(offset).take(limit);
    const [rows, total] = await qb.getManyAndCount();
    return {
      data: rows.map((row) => this.mapTransaction(row)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getTransactionDetail(id: string, viewerPermissions: string[] = []) {
    const rows = await this.source.query(
      `SELECT t.id, t.reference, t.user_id, t.type, t.amount, t.currency, t.status,
              t.gateway, t.gateway_reference, t.order_id, t.booking_id, t.description,
              t.created_at, t.updated_at, t.paid_at, t.failed_at, t.failure_reason,
              u.email AS customer_email,
              s.title AS service_title
       FROM transactions t
       LEFT JOIN users u ON u.id::text = t.user_id::text
       LEFT JOIN bookings b ON b.id::text = t.booking_id::text
       LEFT JOIN services s ON s.id::text = b.service_id::text
       WHERE t.id = $1
       LIMIT 1`,
      [id],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Transaction not found');
    const base = this.mapTransaction({
      id: row.id, reference: row.reference, userId: row.user_id, type: row.type,
      amount: row.amount, currency: row.currency, status: row.status, gateway: row.gateway,
      gatewayReference: row.gateway_reference, orderId: row.order_id, bookingId: row.booking_id,
      description: row.description, createdAt: row.created_at, updatedAt: row.updated_at, paidAt: row.paid_at,
    });
    return {
      ...base,
      customerEmail: viewerPermissions.includes('ops.user-management.read') ? (row.customer_email ?? null) : null,
      serviceTitle: row.service_title ?? undefined,
      failedAt: row.failed_at ?? undefined,
      failureReason: row.failure_reason ?? undefined,
    };
  }

  /**
   * Per-currency summary: captured (completed capture payments), refunded
   * (succeeded refunds), pending (unsettled capture payments) and failed.
   * Currencies are never summed together.
   */
  async getSummary(query: AdminFinanceSummaryQueryDto = {}) {
    const { fromDate, toDate } = parseRange(query.from, query.to);
    const capturedParams: unknown[] = [TransactionType.ORDER_PAYMENT, TransactionType.BOOKING_PAYMENT];
    let capturedClause = '';
    if (fromDate) {
      capturedParams.push(fromDate);
      capturedClause += ` AND created_at >= $${capturedParams.length}`;
    }
    if (toDate) {
      capturedParams.push(toDate);
      capturedClause += ` AND created_at < $${capturedParams.length}`;
    }
    const refundParams: unknown[] = [];
    let refundClause = '';
    if (fromDate) {
      refundParams.push(fromDate);
      refundClause += ` AND created_at >= $${refundParams.length}`;
    }
    if (toDate) {
      refundParams.push(toDate);
      refundClause += ` AND created_at < $${refundParams.length}`;
    }

    const capturedRows = await this.source.query(
      `SELECT currency,
              COALESCE(SUM(CASE WHEN status = 'completed' THEN amount ELSE 0 END), 0) AS captured,
              COALESCE(SUM(CASE WHEN status IN ('pending','processing') THEN amount ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN status = 'failed' THEN amount ELSE 0 END), 0) AS failed
       FROM transactions
       WHERE type IN ($1, $2)${capturedClause}
       GROUP BY currency`,
      capturedParams,
    );
    const refundRows = await this.source.query(
      `SELECT currency, COALESCE(SUM(amount), 0) AS refunded
       FROM refunds
       WHERE status = 'succeeded'${refundClause}
       GROUP BY currency`,
      refundParams,
    );

    const byCurrency = new Map<string, { captured: bigint; pending: bigint; failed: bigint; refunded: bigint }>();
    const bucket = (currency: string) => {
      const key = currency.toUpperCase();
      if (!byCurrency.has(key)) byCurrency.set(key, { captured: 0n, pending: 0n, failed: 0n, refunded: 0n });
      return byCurrency.get(key)!;
    };
    for (const row of capturedRows) {
      const b = bucket(String(row.currency || 'NGN'));
      const cur = String(row.currency || 'NGN').toUpperCase();
      b.captured += BigInt(toMinorUnits(String(row.captured ?? '0'), cur));
      b.pending += BigInt(toMinorUnits(String(row.pending ?? '0'), cur));
      b.failed += BigInt(toMinorUnits(String(row.failed ?? '0'), cur));
    }
    for (const row of refundRows) {
      const cur = String(row.currency || 'NGN').toUpperCase();
      bucket(cur).refunded += BigInt(toMinorUnits(String(row.refunded ?? '0'), cur));
    }

    return [...byCurrency.entries()].map(([currency, totals]) => ({
      currency,
      captured: fromMinorUnits(totals.captured, currency),
      refunded: fromMinorUnits(totals.refunded, currency),
      pending: fromMinorUnits(totals.pending, currency),
      failed: fromMinorUnits(totals.failed, currency),
    }));
  }

  private mapPayout(row: any) {
    const accountNumber = row.accountNumber as string | undefined;
    return {
      id: row.id,
      reference: row.reference,
      providerId: row.providerId,
      amount: row.amount !== null && row.amount !== undefined ? String(row.amount) : undefined,
      amountMinor: row.amount !== null && row.amount !== undefined
        ? BigInt(String(row.amount).split('.')[0] || '0').toString() : undefined,
      currency: row.currency,
      status: row.status,
      gatewayReferenceMasked: maskReference(row.gatewayReference),
      processedAt: row.processedAt ?? undefined,
      failedAt: row.failedAt ?? undefined,
      failureReason: row.failureReason ?? undefined,
      payoutMethod: row.payoutMethodId ? {
        id: row.payoutMethodId,
        provider: row.payoutProvider ?? undefined,
        accountName: row.accountName ?? undefined,
        accountNumberMasked: accountNumber ? `••••${accountNumber.slice(-4)}` : undefined,
      } : undefined,
      operationId: row.operationId ?? undefined,
      version: row.version ?? 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listPayouts(query: AdminPayoutsQueryDto) {
    const { page, limit, offset } = pageParams(query.page, query.limit);
    const qb = this.payoutRepository.createQueryBuilder('payout')
      .leftJoin('payout_methods', 'method', 'method.id = payout.payout_method_id')
      .select([
        'payout.id AS "id"',
        'payout.reference AS "reference"',
        'payout."provider_id" AS "providerId"',
        'payout."payout_method_id" AS "payoutMethodId"',
        'payout.amount AS "amount"',
        'payout.currency AS "currency"',
        'payout.status AS "status"',
        'payout."gateway_reference" AS "gatewayReference"',
        'payout."processed_at" AS "processedAt"',
        'payout."failed_at" AS "failedAt"',
        'payout."failure_reason" AS "failureReason"',
        'payout."operation_id" AS "operationId"',
        'payout.version AS "version"',
        'payout."created_at" AS "createdAt"',
        'payout."updated_at" AS "updatedAt"',
        'method.provider AS "payoutProvider"',
        'method."account_name" AS "accountName"',
        'method."account_number" AS "accountNumber"',
      ]);

    if (query.providerId) qb.andWhere('payout."provider_id" = :providerId', { providerId: query.providerId });
    if (query.status) qb.andWhere('payout.status = :status', { status: query.status });

    qb.orderBy('payout."created_at"', 'DESC').addOrderBy('payout.id', 'DESC').skip(offset).take(limit);
    const total = await qb.getCount();
    const rows = await qb.getRawMany();
    return {
      data: rows.map((row) => this.mapPayout(row)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getPayoutDetail(id: string) {
    const rows = await this.source.query(
      `SELECT p.id, p.reference, p.provider_id, p.payout_method_id, p.amount, p.currency,
              p.status, p.gateway_reference, p.processed_at, p.failed_at, p.failure_reason,
              p.operation_id, p.version, p.created_at, p.updated_at,
              m.provider AS payout_provider, m.account_name, m.account_number
       FROM payouts p
       LEFT JOIN payout_methods m ON m.id = p.payout_method_id
       WHERE p.id = $1
       LIMIT 1`,
      [id],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Payout not found');
    return this.mapPayout({
      ...row,
      providerId: row.provider_id,
      payoutMethodId: row.payout_method_id,
      gatewayReference: row.gateway_reference,
      processedAt: row.processed_at,
      failedAt: row.failed_at,
      failureReason: row.failure_reason,
      operationId: row.operation_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      payoutProvider: row.payout_provider,
      accountName: row.account_name,
      accountNumber: row.account_number,
    });
  }
}

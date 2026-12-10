import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { PayoutReleaseSourceType } from '../../domain/entities/payout-release.entity';
import { PayoutStatus } from '../../domain/entities/payout.entity';
import { fromMinorUnits, toMinorUnits } from '../../domain/services/money.service';

export interface ReleaseSourceContext {
  providerId: string;
  currency: string;
  maxReleasableMinor: bigint;
  status: string;
  milestones: Array<{ id: string; amountMinor?: bigint; percent?: number; status: string }>;
}

/**
 * Single source of truth for payout entitlement math (Task 21). All amounts
 * are bigint minor units in the source currency; gross released amounts
 * (not net of penalties) consume entitlement.
 */
@Injectable()
export class PayoutEligibilityService {
  constructor(private readonly dataSource: DataSource) {}

  private managerOf(manager?: EntityManager): EntityManager {
    return manager ?? this.dataSource.manager;
  }

  /**
   * Load release source context. With lockSource, the orders/bookings row is
   * locked FOR UPDATE first — callers performing kernel reserve/execution
   * must do this before any operation/outbox lock (kernel lock ordering).
   */
  async getSourceContext(
    sourceType: PayoutReleaseSourceType,
    sourceId: string,
    manager?: EntityManager,
    lockSource = false,
  ): Promise<ReleaseSourceContext | null> {
    const db = this.managerOf(manager);
    const lockSql = lockSource ? 'FOR UPDATE' : '';

    if (sourceType === PayoutReleaseSourceType.ORDER) {
      const rows = await db.query(
        `SELECT id, provider_id, currency, provider_earnings, status, payment_status
         FROM orders WHERE id = $1 LIMIT 1 ${lockSql}`,
        [sourceId],
      );
      const order = rows[0];
      if (!order) return null;
      if (['cancelled', 'refunded', 'disputed'].includes(order.status)) {
        throw new BadRequestException('Order is not eligible for payout release');
      }
      if (String(order.payment_status || '').toLowerCase() !== 'completed') {
        throw new BadRequestException('Order payment must be completed before release');
      }
      const currency = String(order.currency || 'NGN').toUpperCase();
      const milestones = await db.query(
        `SELECT id, amount, status FROM milestones WHERE order_id = $1`,
        [sourceId],
      );
      return {
        providerId: order.provider_id,
        currency,
        maxReleasableMinor: BigInt(toMinorUnits(String(order.provider_earnings ?? '0'), currency)),
        status: order.status,
        milestones: milestones.map((m: any) => ({
          id: m.id,
          amountMinor: BigInt(toMinorUnits(String(m.amount ?? '0'), currency)),
          status: String(m.status || '').toLowerCase(),
        })),
      };
    }

    if (sourceType === PayoutReleaseSourceType.BOOKING) {
      const rows = await db.query(
        `SELECT id, provider_id, currency, amount, platform_fee, status, deposit_paid
         FROM bookings WHERE id = $1 LIMIT 1 ${lockSql}`,
        [sourceId],
      );
      const booking = rows[0];
      if (!booking) return null;
      if (['cancelled', 'disputed'].includes(booking.status)) {
        throw new BadRequestException('Booking is not eligible for payout release');
      }
      if (!Boolean(booking.deposit_paid)) {
        throw new BadRequestException('Booking payment must be completed before release');
      }
      const currency = String(booking.currency || 'NGN').toUpperCase();
      const grossMinor = BigInt(toMinorUnits(String(booking.amount ?? '0'), currency));
      const feeMinor = BigInt(toMinorUnits(String(booking.platform_fee ?? '0'), currency));
      const milestones = await db.query(
        `SELECT id, percent, status FROM booking_milestones WHERE booking_id = $1`,
        [sourceId],
      );
      return {
        providerId: booking.provider_id,
        currency,
        maxReleasableMinor: grossMinor > feeMinor ? grossMinor - feeMinor : 0n,
        status: booking.status,
        milestones: milestones.map((m: any) => ({
          id: m.id,
          percent: m.percent != null ? Number(m.percent) : undefined,
          status: String(m.status || '').toLowerCase(),
        })),
      };
    }

    throw new BadRequestException('Unsupported source type for release');
  }

  /** Gross already-released minor units for a source (penalties do not restore entitlement). */
  async getReleasedGrossMinor(
    sourceType: PayoutReleaseSourceType,
    sourceId: string,
    currency: string,
    manager?: EntityManager,
  ): Promise<bigint> {
    const db = this.managerOf(manager);
    const rows = await db.query(
      `SELECT COALESCE(SUM(COALESCE(gross_amount, amount)), 0) AS total
       FROM payout_releases
       WHERE source_type = $1 AND source_id = $2 AND currency = $3`,
      [sourceType, sourceId, currency],
    );
    return BigInt(toMinorUnits(String(rows[0]?.total ?? '0'), currency));
  }

  /** Net credited minor units for a provider in one currency. */
  async getReleasedNetMinor(providerId: string, currency: string, manager?: EntityManager): Promise<bigint> {
    const db = this.managerOf(manager);
    const rows = await db.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM payout_releases
       WHERE provider_id = $1 AND currency = $2`,
      [providerId, currency],
    );
    return BigInt(toMinorUnits(String(rows[0]?.total ?? '0'), currency));
  }

  async getPayoutTotalsMinor(
    providerId: string,
    currency: string,
    manager?: EntityManager,
  ): Promise<{ completedMinor: bigint; pendingMinor: bigint }> {
    const db = this.managerOf(manager);
    const [completed, pending] = await Promise.all([
      db.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM payouts
         WHERE provider_id = $1 AND currency = $2 AND status = $3`,
        [providerId, currency, PayoutStatus.COMPLETED],
      ),
      db.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM payouts
         WHERE provider_id = $1 AND currency = $2 AND status IN ($3, $4)`,
        [providerId, currency, PayoutStatus.PENDING, PayoutStatus.PROCESSING],
      ),
    ]);
    // Payout amounts are stored in minor units (legacy contract), unlike
    // releases which store major decimals converted via toMinorUnits.
    const storedMinor = (value: unknown): bigint => {
      const text = String(value ?? '0').split('.')[0];
      return BigInt(text || '0');
    };
    return {
      completedMinor: storedMinor(completed[0]?.total),
      pendingMinor: storedMinor(pending[0]?.total),
    };
  }

  async getAvailableMinor(providerId: string, currency: string, manager?: EntityManager): Promise<bigint> {
    const released = await this.getReleasedNetMinor(providerId, currency, manager);
    const payouts = await this.getPayoutTotalsMinor(providerId, currency, manager);
    return released - payouts.completedMinor - payouts.pendingMinor;
  }

  /**
   * Read-only historical discrepancy scan: sources whose gross released
   * total exceeds entitlement (e.g. releases created before gross locking).
   */
  async discrepancyReport() {
    const rows = await this.dataSource.query(
      `SELECT 'order' AS source_type, o.id AS source_id, o.provider_id, o.currency,
              o.provider_earnings AS max_releasable,
              COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) AS released_gross
       FROM orders o
       JOIN payout_releases pr ON pr.source_type = 'order' AND pr.source_id::text = o.id::text
       GROUP BY o.id, o.provider_id, o.currency, o.provider_earnings
       HAVING COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) > o.provider_earnings
       UNION ALL
       SELECT 'booking' AS source_type, b.id AS source_id, b.provider_id, b.currency,
              GREATEST(b.amount - COALESCE(b.platform_fee, 0), 0) AS max_releasable,
              COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) AS released_gross
       FROM bookings b
       JOIN payout_releases pr ON pr.source_type = 'booking' AND pr.source_id::text = b.id::text
       GROUP BY b.id, b.provider_id, b.currency, b.amount, b.platform_fee
       HAVING COALESCE(SUM(COALESCE(pr.gross_amount, pr.amount)), 0) > GREATEST(b.amount - COALESCE(b.platform_fee, 0), 0)`,
    );
    return rows.map((row: any) => ({
      sourceType: row.source_type,
      sourceId: row.source_id,
      providerId: row.provider_id,
      currency: row.currency,
      maxReleasable: String(row.max_releasable),
      releasedGross: String(row.released_gross),
    }));
  }

  static minorToDecimal(minor: bigint, currency: string): string {
    return fromMinorUnits(minor, currency);
  }
}


import {
  ConflictException, Inject, Injectable, NotFoundException, Optional,
  ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Booking } from '../../domain/entities/booking.entity';
import { BookingStatus } from '../../domain/value-objects/booking-enums.vo';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import {
  AdminBookingActor, AdminBookingDetail, AdminBookingOperationsContract,
  AdminBookingStatusTransition, BookingEvidenceEntry, BookingPage, BookingTimelineEntry,
} from '@shared/contracts/booking-operations.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

const TERMINAL_STATUSES: readonly BookingStatus[] = [
  BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.DISPUTED,
];

const ALLOWED_TARGETS: Record<string, readonly BookingStatus[]> = {
  [BookingStatus.CANCELLED]: [
    BookingStatus.PENDING, BookingStatus.PENDING_DEPOSIT, BookingStatus.CONFIRMED,
  ],
  [BookingStatus.DISPUTED]: [
    BookingStatus.CONFIRMED, BookingStatus.IN_PROGRESS, BookingStatus.DELIVERED,
    BookingStatus.REVISION_REQUESTED, BookingStatus.PENDING_COMPLETION_PAYMENT,
  ],
};

function pageParams(page?: number, limit?: number) {
  const safePage = Math.max(1, Math.trunc(page ?? 1) || 1);
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit ?? 20) || 20));
  return { page: safePage, limit: safeLimit, offset: (safePage - 1) * safeLimit };
}

function toPage<T>(data: T[], page: number, limit: number, total: number): BookingPage<T> {
  return { data, meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

/**
 * Owner-context staff booking operations (Task 09).
 *
 * Status interventions are limited to cancel/dispute with optimistic
 * versioning, a mandatory reason and same-transaction audit. Completion and
 * payment states can never be set from here, cancellation never touches
 * transactions (no fabricated refunds), and settled payments block cancel
 * with 422 so the money path stays in the finance domain.
 */
@Injectable()
export class AdminBookingOperationsService implements AdminBookingOperationsContract {
  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited booking operations are unavailable');
    }
    return this.audit;
  }

  async getDetail(bookingId: string): Promise<AdminBookingDetail> {
    const rows = await this.source.query(
      `SELECT
          b.id, b.reference_code, b.status, b.version, b.amount, b.currency,
          b.customer_id, b.provider_id, b.service_id,
          b.created_at, b.updated_at, b.confirmed_at, b.started_at,
          b.completed_at, b.cancelled_at, b.cancellation_reason, b.cancelled_by,
          b.deposit_paid, b.final_payment_paid,
          s.title AS service_title,
          COALESCE(cp.display_name, cp.full_name, 'Unknown') AS customer_name,
          cu.email AS customer_email,
          COALESCE(pp.display_name, pp.full_name, 'Unknown') AS provider_name,
          pu.email AS provider_email
       FROM bookings b
       LEFT JOIN services s ON s.id = b.service_id
       LEFT JOIN users cu ON cu.id = b.customer_id
       LEFT JOIN users pu ON pu.id = b.provider_id
       LEFT JOIN profiles cp ON cp.user_id = b.customer_id
       LEFT JOIN profiles pp ON pp.user_id = b.provider_id
       WHERE b.id = $1
       LIMIT 1`,
      [bookingId],
    );
    const booking = rows[0];
    if (!booking) throw new NotFoundException('Booking not found');

    const transactions = (await this.source.query(
      `SELECT id, reference, type, amount, currency, status, gateway,
              order_id, booking_id, created_at, paid_at
       FROM transactions
       WHERE booking_id = $1
       ORDER BY created_at DESC, id DESC`,
      [bookingId],
    )) as Array<Record<string, any>>;

    const orderIds: string[] = [...new Set(
      transactions
        .map((tx) => tx.order_id as string | null | undefined)
        .filter((value): value is string => Boolean(value)),
    )];

    const settledPaymentPresent = Boolean(booking.deposit_paid || booking.final_payment_paid) ||
      transactions.some((tx) => tx.status === 'completed' && (tx.type === 'order_payment' || tx.type === 'booking_payment'));
    const allowedActions: Array<BookingStatus.CANCELLED | BookingStatus.DISPUTED> = (
      Object.entries(ALLOWED_TARGETS) as Array<[BookingStatus, readonly BookingStatus[]]>
    )
      .filter(([, fromStates]) => fromStates.includes(booking.status))
      .map(([target]) => target)
      .filter((target) => !(target === BookingStatus.CANCELLED && settledPaymentPresent)) as Array<
      BookingStatus.CANCELLED | BookingStatus.DISPUTED
    >;

    return {
      id: booking.id,
      bookingId: booking.id,
      referenceCode: booking.reference_code ?? undefined,
      status: booking.status,
      version: booking.version ?? 1,
      amount: booking.amount !== null && booking.amount !== undefined ? String(booking.amount) : undefined,
      currency: booking.currency ?? undefined,
      createdAt: booking.created_at,
      updatedAt: booking.updated_at,
      customerId: booking.customer_id,
      providerId: booking.provider_id,
      serviceId: booking.service_id,
      serviceTitle: booking.service_title ?? undefined,
      customerName: booking.customer_name,
      customerEmail: booking.customer_email,
      providerName: booking.provider_name,
      providerEmail: booking.provider_email,
      cancelledAt: booking.cancelled_at ?? null,
      cancellationReason: booking.cancellation_reason ?? null,
      cancelledBy: booking.cancelled_by ?? null,
      completedAt: booking.completed_at ?? null,
      orderIds,
      transactions: transactions.map((tx) => ({
        id: String(tx.id),
        reference: String(tx.reference),
        type: String(tx.type),
        amount: String(tx.amount),
        currency: String(tx.currency),
        status: String(tx.status),
        gateway: String(tx.gateway),
        orderId: (tx.order_id as string | null) ?? null,
        bookingId: (tx.booking_id as string | null) ?? null,
        createdAt: String(tx.created_at),
        paidAt: (tx.paid_at as string | null) ?? null,
      })),
      allowedActions,
    };
  }

  async getTimeline(
    bookingId: string,
    page = 1,
    limit = 20,
  ): Promise<BookingPage<BookingTimelineEntry>> {
    const { page: safePage, limit: safeLimit, offset } = pageParams(page, limit);
    return this.source.transaction('REPEATABLE READ', async (manager) => {
      const [booking] = await manager.query('SELECT id FROM bookings WHERE id = $1', [bookingId]);
      if (!booking) throw new NotFoundException('Booking not found');
      const [{ total }] = await manager.query(
        `SELECT (
           (SELECT count(*) FROM booking_milestones WHERE booking_id::text = $1::text) +
           (SELECT count(*) FROM disputes d
             WHERE d.order_id::text IN (SELECT DISTINCT order_id::text FROM transactions WHERE booking_id::text = $1::text AND order_id IS NOT NULL))
         )::int AS total`,
        [bookingId],
      );
      const data = await manager.query(
        `SELECT kind, id, status, summary, "createdAt" FROM (
           SELECT 'milestone' AS kind, id::text AS id, status::text AS status,
                  title AS summary, created_at AS "createdAt"
             FROM booking_milestones WHERE booking_id::text = $1::text
           UNION ALL
           SELECT 'dispute' AS kind, d.id::text AS id, d.status::text AS status,
                  ('Dispute ' || left(d.id::text, 8)) AS summary, d.created_at AS "createdAt"
             FROM disputes d
             WHERE d.order_id::text IN (SELECT DISTINCT order_id::text FROM transactions WHERE booking_id::text = $1::text AND order_id IS NOT NULL)
         ) combined
         ORDER BY "createdAt" DESC, kind ASC, id ASC
         LIMIT $2 OFFSET $3`,
        [bookingId, safeLimit, offset],
      );
      return toPage(data, safePage, safeLimit, total);
    });
  }

  async listEvidence(
    bookingId: string,
    page = 1,
    limit = 20,
  ): Promise<BookingPage<BookingEvidenceEntry>> {
    const { page: safePage, limit: safeLimit, offset } = pageParams(page, limit);
    return this.source.transaction('REPEATABLE READ', async (manager) => {
      const [booking] = await manager.query('SELECT id FROM bookings WHERE id = $1', [bookingId]);
      if (!booking) throw new NotFoundException('Booking not found');
      const [{ total }] = await manager.query(
        `SELECT (
           (SELECT count(*) FROM booking_files WHERE booking_id::text = $1::text) +
           (SELECT count(*) FROM booking_milestone_evidences WHERE booking_id::text = $1::text)
         )::int AS total`,
        [bookingId],
      );
      // Metadata only: storage paths and external URLs are never serialized.
      const data = await manager.query(
        `SELECT kind, id, "milestoneId", "uploadedBy", "originalName", "mimeType", "createdAt" FROM (
           SELECT 'booking_file' AS kind, id::text AS id, NULL::text AS "milestoneId",
                  uploaded_by::text AS "uploadedBy", original_name AS "originalName",
                  mime_type AS "mimeType", created_at AS "createdAt"
             FROM booking_files WHERE booking_id::text = $1::text
           UNION ALL
           SELECT 'milestone_evidence' AS kind, id::text AS id, milestone_id::text AS "milestoneId",
                  uploaded_by::text AS "uploadedBy", original_name AS "originalName",
                  mime_type AS "mimeType", created_at AS "createdAt"
             FROM booking_milestone_evidences WHERE booking_id::text = $1::text
         ) combined
         ORDER BY "createdAt" DESC, kind ASC, id ASC
         LIMIT $2 OFFSET $3`,
        [bookingId, safeLimit, offset],
      );
      return toPage(data, safePage, safeLimit, total);
    });
  }

  async transitionStatus(
    bookingId: string,
    transition: AdminBookingStatusTransition,
    actor: AdminBookingActor,
  ): Promise<{ id: string; status: string; version: number }> {
    const audit = this.requireAudit();
    if (transition.status !== BookingStatus.CANCELLED && transition.status !== BookingStatus.DISPUTED) {
      throw new UnprocessableEntityException(
        'Staff booking operations accept only cancel or dispute; completion and payment states are set by the owning booking/payment flows',
      );
    }
    if (!transition.reason?.trim()) {
      throw new UnprocessableEntityException('A reason is required for booking interventions');
    }
    return this.source.transaction(async (manager) => {
      const booking = await manager.getRepository(Booking).findOne({
        where: { id: bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if ((booking.version ?? 1) !== transition.expectedVersion) {
        throw new ConflictException('Booking changed since it was loaded; reload before retrying');
      }
      if (TERMINAL_STATUSES.includes(booking.status)) {
        throw new ConflictException(`Cannot intervene on a ${booking.status} booking`);
      }
      if (!ALLOWED_TARGETS[transition.status].includes(booking.status)) {
        throw new UnprocessableEntityException(
          `Cannot move a ${booking.status} booking to ${transition.status} from the staff console`,
        );
      }

      let settledPaymentPresent = Boolean(booking.depositPaid || booking.finalPaymentPaid);
      if (transition.status === BookingStatus.CANCELLED) {
        const [{ settled }] = await manager.query(
          `SELECT count(*)::int AS settled FROM transactions
           WHERE booking_id = $1 AND status = 'completed'
             AND type IN ('order_payment', 'booking_payment')`,
          [bookingId],
        );
        settledPaymentPresent = settledPaymentPresent || settled > 0;
        if (settledPaymentPresent) {
          throw new UnprocessableEntityException(
            'Booking has settled payments; cancellation cannot fabricate a refund. Use the dispute/finance flow.',
          );
        }
      }

      const before = booking.status;
      booking.status = transition.status;
      booking.version = (booking.version ?? 1) + 1;
      if (transition.status === BookingStatus.CANCELLED) {
        booking.cancelledAt = new Date();
        booking.cancelledBy = actor.userId;
        booking.cancellationReason = transition.reason;
      }
      await manager.getRepository(Booking).save(booking);

      await audit.write(manager, {
        eventKey: `booking-transition:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.BOOKING_STATUS_CHANGED,
        targetType: 'booking',
        targetId: bookingId,
        requestId: actor.requestId,
        metadata: {
          before,
          after: transition.status,
          reason: transition.reason,
          version: booking.version,
          settledPaymentPresent,
        },
      });

      return { id: booking.id, status: booking.status, version: booking.version };
    });
  }
}

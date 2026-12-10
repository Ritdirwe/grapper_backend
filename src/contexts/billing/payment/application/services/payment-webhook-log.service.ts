import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AdminWebhookDeliveriesQueryDto } from '../dto/admin-finance.dto';

function sanitizeErrorMessage(error: unknown): string | null {
  if (!error) return null;
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 240) : null;
}

@Injectable()
export class PaymentWebhookLogService {
  private readonly logger = new Logger(PaymentWebhookLogService.name);

  constructor(private readonly dataSource: DataSource) {}

  async capture(
    gateway: string,
    subject: 'payment' | 'payout',
    payload: Record<string, unknown> | null,
    handle: () => Promise<unknown>,
  ): Promise<void> {
    const receivedAt = new Date();
    let outcome = 'returned';
    let errorMessage: string | null = null;
    try {
      await handle();
    } catch (error) {
      outcome = error instanceof HttpException && [400, 401, 403].includes(error.getStatus())
        ? 'rejected'
        : 'error';
      if (outcome === 'error') {
        errorMessage = sanitizeErrorMessage(error);
      }
      throw error;
    } finally {
      // Rejected public requests are intentionally excluded from durable history.
      if (outcome !== 'rejected') {
        const event = payload?.type ?? payload?.event;
        const data = payload?.data as Record<string, unknown> | undefined;
        const reference = data?.tx_ref ?? data?.reference ?? data?.transfer_reference;
        const eventValue = typeof event === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(event) ? event : null;
        const suffixValue = typeof reference === 'string' && /^[a-z0-9_-]{9,160}$/i.test(reference) ? reference.slice(-8) : null;
        try {
          await this.dataSource.query(
            `INSERT INTO payment_webhook_deliveries
             (gateway, subject, event_type, reference_suffix, outcome, error_message, received_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [gateway, subject, eventValue, suffixValue, outcome, errorMessage, receivedAt],
          );
        } catch {
          try {
            await this.dataSource.query(
              `INSERT INTO payment_webhook_deliveries
               (gateway, subject, event_type, reference_suffix, outcome, received_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [gateway, subject, eventValue, suffixValue, outcome, receivedAt],
            );
          } catch {
            this.logger.error('Could not record a payment gateway webhook delivery');
          }
        }
      }
    }
  }

  recent(query: AdminWebhookDeliveriesQueryDto = new AdminWebhookDeliveriesQueryDto()) {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.gateway?.trim()) {
      params.push(query.gateway.trim().toLowerCase());
      conditions.push(`LOWER(gateway) = $${params.length}`);
    }
    if (query.subject) {
      params.push(query.subject);
      conditions.push(`subject = $${params.length}`);
    }
    if (query.outcome) {
      params.push(query.outcome);
      conditions.push(`outcome = $${params.length}`);
    }
    if (query.referenceSuffix?.trim()) {
      params.push(`%${query.referenceSuffix.trim()}%`);
      conditions.push(`reference_suffix ILIKE $${params.length}`);
    }
    if (query.reviewed === 'true') {
      conditions.push(`reviewed_at IS NOT NULL`);
    } else if (query.reviewed === 'false') {
      conditions.push(`reviewed_at IS NULL`);
    }

    const limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 100) || 100));
    params.push(limit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.dataSource.query(
      `SELECT id, gateway, subject, event_type AS "eventType", reference_suffix AS "referenceSuffix",
              outcome, error_message AS "errorMessage", received_at AS "receivedAt",
              reviewed_at AS "reviewedAt", reviewed_by AS "reviewedBy", review_note AS "reviewNote"
       FROM payment_webhook_deliveries
       ${whereClause}
       ORDER BY id DESC
       LIMIT $${params.length}`,
      params,
    );
  }

  async markReviewed(id: string, reviewerId: string, note?: string) {
    const trimmedNote = note?.trim() ? note.trim().slice(0, 500) : null;
    const rows = await this.dataSource.query(
      `UPDATE payment_webhook_deliveries
       SET reviewed_at = NOW(), reviewed_by = $2, review_note = $3
       WHERE id = $1
       RETURNING id, gateway, subject, event_type AS "eventType", reference_suffix AS "referenceSuffix",
                 outcome, error_message AS "errorMessage", received_at AS "receivedAt",
                 reviewed_at AS "reviewedAt", reviewed_by AS "reviewedBy", review_note AS "reviewNote"`,
      [id, reviewerId, trimmedNote],
    );
    if (!rows?.length) {
      throw new NotFoundException('Webhook delivery not found');
    }
    return rows[0];
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface UserContextPageQuery {
  page?: number;
  limit?: number;
}

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

function pageParams(query: UserContextPageQuery) {
  const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 20) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

function meta(page: number, limit: number, total: number): PageMeta {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

/**
 * Source-linked context reads for one account: authentication/audit activity
 * and open case references (support tickets, bookings). Explicit projections
 * only — no credentials, tokens, document URLs or unrestricted payloads.
 */
@Injectable()
export class AdminUserContextService {
  constructor(private readonly source: DataSource) {}

  private async assertUserExists(manager: { query: Function }, userId: string): Promise<void> {
    const [row] = await manager.query('SELECT id FROM users WHERE id = $1', [userId]);
    if (!row) throw new NotFoundException('User not found');
  }

  async activity(userId: string, query: UserContextPageQuery = {}) {
    const { page, limit, offset } = pageParams(query);
    // Repeatable read keeps count and rows on the same snapshot.
    return this.source.transaction('REPEATABLE READ', async (manager) => {
      await this.assertUserExists(manager, userId);
      const [{ total }] = await manager.query(
        `SELECT (
           (SELECT count(*) FROM auth_activities WHERE user_id = $1::uuid) +
           (SELECT count(*) FROM audit_logs WHERE target_id = $1::text)
         )::int AS total`,
        [userId],
      );
      const data = await manager.query(
        `SELECT kind, action, "createdAt", metadata FROM (
           SELECT 'auth' AS kind, action::text AS action, created_at AS "createdAt", metadata
             FROM auth_activities WHERE user_id = $1::uuid
           UNION ALL
           SELECT 'audit' AS kind, action::text AS action, created_at AS "createdAt", metadata
             FROM audit_logs WHERE target_id = $1::text
         ) combined
         ORDER BY "createdAt" DESC, kind ASC, action ASC
         LIMIT $2 OFFSET $3`,
        [userId, limit, offset],
      );
      return { data, meta: meta(page, limit, total) };
    });
  }

  async cases(userId: string, query: UserContextPageQuery = {}) {
    const { page, limit, offset } = pageParams(query);
    return this.source.transaction('REPEATABLE READ', async (manager) => {
      await this.assertUserExists(manager, userId);
      const [{ total }] = await manager.query(
        `SELECT (
           (SELECT count(*) FROM support_tickets WHERE creator_id = $1) +
           (SELECT count(*) FROM bookings WHERE customer_id = $1 OR provider_id = $1)
         )::int AS total`,
        [userId],
      );
      const data = await manager.query(
        `SELECT kind, id, status, title, "createdAt" FROM (
           SELECT 'support_ticket' AS kind, id::text AS id, status::text AS status,
                  subject AS title, created_at AS "createdAt"
             FROM support_tickets WHERE creator_id = $1
           UNION ALL
           SELECT 'booking' AS kind, id::text AS id, status::text AS status,
                  ('Booking ' || left(id::text, 8)) AS title, created_at AS "createdAt"
             FROM bookings WHERE customer_id = $1 OR provider_id = $1
         ) combined
         ORDER BY "createdAt" DESC, kind ASC, id ASC
         LIMIT $2 OFFSET $3`,
        [userId, limit, offset],
      );
      return { data, meta: meta(page, limit, total) };
    });
  }
}

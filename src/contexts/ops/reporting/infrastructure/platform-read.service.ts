import { Injectable, Optional } from '@nestjs/common';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';
import { DataSource } from 'typeorm';
import {
  AdminBookingListResult,
  AdminDisputeListResult,
  AdminOverviewResult,
  AdminPaymentListResult,
  MobileDashboardActivityItem,
  MobileDashboardCard,
  MobileDashboardResult,
  MobileDashboardRole,
  RecountPostCommentsResult,
  DashboardSnapshot,
  ExportEntity,
  PlatformReadContract,
  UsersWithProfilesResult,
} from '@shared/contracts/platform-read.contract';

@Injectable()
export class PlatformReadService implements PlatformReadContract {
  constructor(
    private dataSource: DataSource,
    @Optional() private readonly notifier?: NotificationOrchestratorService,
  ) {}

  async getDashboardSnapshot(
    todayStart: Date,
    monthStart: Date,
    activeUserStatus: string,
  ): Promise<DashboardSnapshot> {
    const [
      [{ count: totalUsers }],
      [{ count: activeUsers }],
      [{ count: newUsersToday }],
      [{ count: totalServices }],
      [{ count: activeServices }],
      [{ count: totalPosts }],
      [{ count: totalBookings }],
      [{ count: pendingBookings }],
      [{ count: inProgressBookings }],
      [{ count: completedBookings }],
      [{ count: disputedBookings }],
      [{ count: totalTransactions }],
      [{ total: totalTransactionVolume }],
      [{ total: pendingPayouts }],
      [{ total: completedPayouts }],
      revenueStats,
    ] = await Promise.all([
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM users'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM users WHERE status = $1', [
        activeUserStatus,
      ]),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM users WHERE created_at >= $1', [
        todayStart,
      ]),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM services'),
      this.dataSource.query("SELECT COUNT(*)::int AS count FROM services WHERE status = 'active'"),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM posts'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM bookings'),
      this.dataSource.query("SELECT COUNT(*)::int AS count FROM bookings WHERE status = 'pending'"),
      this.dataSource.query(
        "SELECT COUNT(*)::int AS count FROM bookings WHERE status IN ('in_progress', 'revision_requested', 'delivered', 'pending_completion_payment')",
      ),
      this.dataSource.query("SELECT COUNT(*)::int AS count FROM bookings WHERE status = 'completed'"),
      this.dataSource.query("SELECT COUNT(*)::int AS count FROM bookings WHERE status = 'disputed'"),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM transactions'),
      this.dataSource.query('SELECT COALESCE(SUM(amount), 0) AS total FROM transactions'),
      this.dataSource.query(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM payouts WHERE status IN ('pending', 'processing')",
      ),
      this.dataSource.query(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM payouts WHERE status = 'completed'",
      ),
      this.dataSource
        .query(
          `SELECT
            COALESCE(SUM(amount), 0) AS total,
            COALESCE(SUM(CASE WHEN created_at >= $1 THEN amount ELSE 0 END), 0) AS today,
            COALESCE(SUM(CASE WHEN created_at >= $2 THEN amount ELSE 0 END), 0) AS month
          FROM bookings`,
          [todayStart, monthStart],
        )
        .then((rows) => rows[0] || { total: 0, today: 0, month: 0 }),
    ]);

    return {
      totalUsers: Number(totalUsers || 0),
      activeUsers: Number(activeUsers || 0),
      newUsersToday: Number(newUsersToday || 0),
      totalServices: Number(totalServices || 0),
      activeServices: Number(activeServices || 0),
      totalPosts: Number(totalPosts || 0),
      totalBookings: Number(totalBookings || 0),
      pendingBookings: Number(pendingBookings || 0),
      inProgressBookings: Number(inProgressBookings || 0),
      completedBookings: Number(completedBookings || 0),
      disputedBookings: Number(disputedBookings || 0),
      totalTransactions: Number(totalTransactions || 0),
      totalTransactionVolume: Number(totalTransactionVolume || 0),
      pendingPayouts: Number(pendingPayouts || 0),
      completedPayouts: Number(completedPayouts || 0),
      revenueTotal: Number(revenueStats?.total || 0),
      revenueToday: Number(revenueStats?.today || 0),
      revenueMonth: Number(revenueStats?.month || 0),
    };
  }

  async getUsersWithProfiles(page: number, limit: number): Promise<UsersWithProfilesResult> {
    const offset = (page - 1) * limit;
    const users = await this.dataSource.query(
      `SELECT
        u.*,
        p.id AS profile_id,
        p.full_name AS profile_full_name,
        p.display_name AS profile_display_name,
        p.avatar_url AS profile_avatar_url
      FROM users u
      LEFT JOIN profiles p ON p.user_id = u.id
      ORDER BY u.created_at DESC
      LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    const [{ count: total }] = await this.dataSource.query('SELECT COUNT(*)::int AS count FROM users');

    return { users, total: Number(total || 0) };
  }

  async updateUserStatus(
    userId: string,
    status: string,
  ): Promise<Record<string, unknown> | undefined> {
    const updateResult = await this.dataSource
      .createQueryBuilder()
      .update('users')
      .set({ status })
      .where('id = :userId', { userId })
      .execute();

    if (!updateResult.affected) {
      return undefined;
    }

    const [user] = await this.dataSource.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [userId]);
    return user;
  }

  async deleteContent(targetType: 'post' | 'comment' | 'ad', targetId: string): Promise<void> {
    if (targetType === 'post') {
      await this.dataSource.query('DELETE FROM posts WHERE id = $1', [targetId]);
      return;
    }
    if (targetType === 'comment') {
      await this.dataSource.query('DELETE FROM comments WHERE id = $1', [targetId]);
      return;
    }
    await this.dataSource.query('DELETE FROM advertisements WHERE id = $1', [targetId]);
  }

  async serviceExists(serviceId: string): Promise<boolean> {
    const [service] = await this.dataSource.query('SELECT id FROM services WHERE id = $1 LIMIT 1', [
      serviceId,
    ]);
    return Boolean(service);
  }

  async updateServiceStatus(serviceId: string, status: string): Promise<void> {
    await this.dataSource.query('UPDATE services SET status = $1 WHERE id = $2', [status, serviceId]);
  }

  async deleteService(serviceId: string): Promise<void> {
    await this.dataSource.query('DELETE FROM services WHERE id = $1', [serviceId]);
  }

  async getUserGrowth(periodBucket: string): Promise<Record<string, unknown>[]> {
    return this.dataSource
      .createQueryBuilder()
      .from('users', 'user')
      .select("DATE_TRUNC('" + periodBucket + "', user.created_at)", 'date')
      .addSelect('COUNT(user.id)', 'count')
      .groupBy('date')
      .orderBy('date', 'ASC')
      .getRawMany();
  }

  async getRevenueAnalytics(periodBucket: string): Promise<Record<string, unknown>[]> {
    return this.dataSource
      .createQueryBuilder()
      .from('bookings', 'booking')
      .select("DATE_TRUNC('" + periodBucket + "', booking.created_at)", 'date')
      .addSelect('SUM(booking.amount)', 'revenue')
      .groupBy('date')
      .orderBy('date', 'ASC')
      .getRawMany();
  }

  async getServicePerformance(limit: number): Promise<Record<string, unknown>[]> {
    return this.dataSource
      .createQueryBuilder()
      .from('services', 'service')
      .select('service.title', 'title')
      .addSelect('service.total_orders', 'orders')
      .addSelect('service.average_rating', 'rating')
      .addSelect('service.view_count', 'views')
      .orderBy('service.total_orders', 'DESC')
      .limit(limit)
      .getRawMany();
  }

  async exportData(entity: ExportEntity): Promise<Record<string, unknown>[]> {
    if (entity === 'users') {
      return this.dataSource.query('SELECT * FROM users');
    }
    if (entity === 'bookings') {
      return this.dataSource.query('SELECT * FROM bookings');
    }
    return this.dataSource.query('SELECT * FROM services');
  }

  async getProviderCompletedJobsCount(userId: string, completedStatus: string): Promise<number> {
    const [{ count }] = await this.dataSource.query(
      'SELECT COUNT(*)::int AS count FROM bookings WHERE provider_id = $1 AND status = $2',
      [userId, completedStatus],
    );
    return Number(count || 0);
  }

  async getProviderTotalEarnings(userId: string, completedStatus: string): Promise<number> {
    const total = await this.dataSource
      .createQueryBuilder()
      .from('bookings', 'booking')
      .where('booking.provider_id = :userId', { userId })
      .andWhere('booking.status = :status', { status: completedStatus })
      .select('SUM(booking.amount)', 'total')
      .getRawOne();
    return Number(total?.total || 0);
  }

  async getClientTotalSpent(userId: string, completedStatus: string): Promise<number> {
    const total = await this.dataSource
      .createQueryBuilder()
      .from('bookings', 'booking')
      .where('booking.customer_id = :userId', { userId })
      .andWhere('booking.status = :status', { status: completedStatus })
      .select('SUM(booking.amount)', 'total')
      .getRawOne();
    return Number(total?.total || 0);
  }

  async getClientActiveContracts(userId: string, statuses: string[]): Promise<number> {
    const [{ count }] = await this.dataSource.query(
      'SELECT COUNT(*)::int AS count FROM bookings WHERE customer_id = $1 AND status IN ($2, $3)',
      [userId, statuses[0], statuses[1]],
    );
    return Number(count || 0);
  }

  async getClientMonthlySpending(
    userId: string,
    completedStatus: string,
  ): Promise<Record<string, unknown>[]> {
    return this.dataSource
      .createQueryBuilder()
      .from('bookings', 'booking')
      .where('booking.customer_id = :userId', { userId })
      .andWhere('booking.status = :status', { status: completedStatus })
      .select("TO_CHAR(booking.created_at, 'Mon')", 'month')
      .addSelect('SUM(booking.amount)', 'spending')
      .groupBy('month')
      .getRawMany();
  }

  async getProviderPendingClearance(userId: string, completedStatus: string): Promise<number> {
    const total = await this.dataSource
      .createQueryBuilder()
      .from('bookings', 'booking')
      .where('booking.provider_id = :userId', { userId })
      .andWhere('booking.status = :status', { status: completedStatus })
      .andWhere('booking.final_payment_paid = false')
      .select('SUM(booking.amount)', 'total')
      .getRawOne();
    return Number(total?.total || 0);
  }

  async getMobileDashboard(userId: string, role: MobileDashboardRole): Promise<MobileDashboardResult> {
    if (role === 'provider') {
      return this.getProviderMobileDashboard(userId);
    }

    return this.getClientMobileDashboard(userId);
  }

  private async getProviderMobileDashboard(userId: string): Promise<MobileDashboardResult> {
    const [pendingRows, activeRows, completedRows, viewRows, activityRows] = await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM orders
         WHERE provider_id = $1
           AND status IN ('paid', 'in_progress', 'delivered')`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS count
         FROM orders
         WHERE provider_id = $1
           AND status IN ('paid', 'in_progress', 'delivered')`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS count
         FROM orders
         WHERE provider_id = $1
           AND status = 'completed'`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(view_count), 0) AS total
         FROM services
         WHERE provider_id = $1`,
        [userId],
      ),
      this.dataSource.query(
        `WITH dashboard_activity AS (
           SELECT
             x.*,
             ROW_NUMBER() OVER (PARTITION BY x.type ORDER BY x.event_at DESC) AS rn
           FROM (
             SELECT
               o.id,
               'order_received' AS type,
               'New order received' AS title,
               COALESCE(s.title, 'Service order') || ' from ' || COALESCE(cp.display_name, cp.full_name, cu.email, 'Client') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.created_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users cu ON cu.id = o.customer_id
             LEFT JOIN profiles cp ON cp.user_id = o.customer_id
             WHERE o.provider_id = $1

             UNION ALL

             SELECT
               o.id,
               'payment_received' AS type,
               'Payment received' AS title,
               COALESCE(s.title, 'Order payment') || ' from ' || COALESCE(cp.display_name, cp.full_name, cu.email, 'Client') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.paid_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users cu ON cu.id = o.customer_id
             LEFT JOIN profiles cp ON cp.user_id = o.customer_id
             WHERE o.provider_id = $1
               AND o.paid_at IS NOT NULL

             UNION ALL

             SELECT
               o.id,
               'order_completed' AS type,
               'Order completed' AS title,
               COALESCE(s.title, 'Completed order') || ' from ' || COALESCE(cp.display_name, cp.full_name, cu.email, 'Client') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.completed_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users cu ON cu.id = o.customer_id
             LEFT JOIN profiles cp ON cp.user_id = o.customer_id
             WHERE o.provider_id = $1
               AND o.completed_at IS NOT NULL

             UNION ALL

             SELECT
               r.id,
               'review_received' AS type,
               CASE WHEN r.rating >= 5 THEN 'New 5-star review' ELSE 'New review received' END AS title,
               COALESCE(s.title, 'Service review') || ' from ' || COALESCE(up.display_name, up.full_name, u.email, 'Client') AS subtitle,
               NULL::numeric AS amount,
               NULL::text AS status,
               r.created_at AS event_at
             FROM reviews r
             INNER JOIN services s ON s.id = r.service_id
             LEFT JOIN users u ON u.id = r.user_id
             LEFT JOIN profiles up ON up.user_id = r.user_id
             WHERE s.provider_id = $1
           ) x
         )
         SELECT id, type, title, subtitle, amount, status, event_at
         FROM dashboard_activity
         WHERE rn = 1
         ORDER BY event_at DESC
         LIMIT 4`,
        [userId],
      ),
    ]);

    const pendingAmount = Number(pendingRows?.[0]?.total || 0);
    const activeOrders = Number(activeRows?.[0]?.count || 0);
    const completedOrders = Number(completedRows?.[0]?.count || 0);
    const profileViews = Number(viewRows?.[0]?.total || 0);

    return {
      role: 'provider',
      cards: [
        this.createCurrencyCard('pending', 'Pending', pendingAmount),
        this.createCountCard('activeOrders', 'Active Orders', activeOrders),
        this.createCountCard('completed', 'Completed', completedOrders),
        this.createCountCard('profileViews', 'Profile Views', profileViews),
      ],
      recentActivity: activityRows.map((item: any) => this.mapMobileDashboardActivity(item)),
    };
  }

  private async getClientMobileDashboard(userId: string): Promise<MobileDashboardResult> {
    const [pendingRows, activeRows, completedRows, spentRows, activityRows] = await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM orders
         WHERE customer_id = $1
           AND status = 'pending_payment'`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS count
         FROM orders
         WHERE customer_id = $1
           AND status IN ('paid', 'in_progress', 'delivered')`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS count
         FROM orders
         WHERE customer_id = $1
           AND status = 'completed'`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM orders
         WHERE customer_id = $1
           AND status = 'completed'`,
        [userId],
      ),
      this.dataSource.query(
        `WITH dashboard_activity AS (
           SELECT
             x.*,
             ROW_NUMBER() OVER (PARTITION BY x.type ORDER BY x.event_at DESC) AS rn
           FROM (
             SELECT
               o.id,
               'order_created' AS type,
               'Order placed' AS title,
               COALESCE(s.title, 'Service order') || ' with ' || COALESCE(pp.display_name, pp.full_name, pu.email, 'Provider') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.created_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users pu ON pu.id = o.provider_id
             LEFT JOIN profiles pp ON pp.user_id = o.provider_id
             WHERE o.customer_id = $1

             UNION ALL

             SELECT
               o.id,
               'payment_made' AS type,
               'Payment made' AS title,
               COALESCE(s.title, 'Order payment') || ' with ' || COALESCE(pp.display_name, pp.full_name, pu.email, 'Provider') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.paid_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users pu ON pu.id = o.provider_id
             LEFT JOIN profiles pp ON pp.user_id = o.provider_id
             WHERE o.customer_id = $1
               AND o.paid_at IS NOT NULL

             UNION ALL

             SELECT
               o.id,
               'order_delivered' AS type,
               'Order delivered' AS title,
               COALESCE(s.title, 'Delivered order') || ' with ' || COALESCE(pp.display_name, pp.full_name, pu.email, 'Provider') AS subtitle,
               o.amount,
               o.status::text AS status,
               o.delivered_at AS event_at
             FROM orders o
             LEFT JOIN services s ON s.id = o.service_id
             LEFT JOIN users pu ON pu.id = o.provider_id
             LEFT JOIN profiles pp ON pp.user_id = o.provider_id
             WHERE o.customer_id = $1
               AND o.delivered_at IS NOT NULL

             UNION ALL

             SELECT
               r.id,
               'review_submitted' AS type,
               'Review submitted' AS title,
               COALESCE(s.title, 'Service review') || ' with ' || COALESCE(sp.display_name, sp.full_name, u.email, 'Provider') AS subtitle,
               NULL::numeric AS amount,
               NULL::text AS status,
               r.created_at AS event_at
             FROM reviews r
             INNER JOIN services s ON s.id = r.service_id
             LEFT JOIN users u ON u.id = r.user_id
             LEFT JOIN profiles sp ON sp.user_id = r.user_id
             WHERE r.user_id = $1
           ) x
         )
         SELECT id, type, title, subtitle, amount, status, event_at
         FROM dashboard_activity
         WHERE rn = 1
         ORDER BY event_at DESC
         LIMIT 4`,
        [userId],
      ),
    ]);

    const pendingAmount = Number(pendingRows?.[0]?.total || 0);
    const activeOrders = Number(activeRows?.[0]?.count || 0);
    const completedOrders = Number(completedRows?.[0]?.count || 0);
    const spentAmount = Number(spentRows?.[0]?.total || 0);

    return {
      role: 'client',
      cards: [
        this.createCurrencyCard('pending', 'Pending', pendingAmount),
        this.createCountCard('activeOrders', 'Active Orders', activeOrders),
        this.createCountCard('completed', 'Completed', completedOrders),
        this.createCurrencyCard('spent', 'Spent', spentAmount),
      ],
      recentActivity: activityRows.map((item: any) => this.mapMobileDashboardActivity(item)),
    };
  }

  private createCurrencyCard(key: string, label: string, value: number): MobileDashboardCard {
    return {
      key,
      label,
      value,
      kind: 'currency',
      currency: 'NGN',
      formattedValue: `N${new Intl.NumberFormat('en-NG', { maximumFractionDigits: 0 }).format(value)}`,
    };
  }

  private createCountCard(key: string, label: string, value: number): MobileDashboardCard {
    return {
      key,
      label,
      value,
      kind: 'count',
      formattedValue: new Intl.NumberFormat('en-NG', { maximumFractionDigits: 0 }).format(value),
    };
  }

  private mapMobileDashboardActivity(item: any): MobileDashboardActivityItem {
    const createdAt = item.event_at ? new Date(item.event_at) : new Date();

    return {
      id: String(item.id),
      type: String(item.type),
      title: String(item.title),
      subtitle: String(item.subtitle || ''),
      amount: item.amount !== null && item.amount !== undefined ? Number(item.amount) : undefined,
      status: item.status ? String(item.status) : undefined,
      createdAt,
      timeLabel: this.formatTimeLabel(createdAt),
    };
  }

  private formatTimeLabel(date: Date): string {
    const diffMs = Math.max(0, Date.now() - date.getTime());
    const minutes = Math.floor(diffMs / 60000);

    if (minutes < 1) {
      return 'Just now';
    }

    if (minutes < 60) {
      return `${minutes}m ago`;
    }

    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return `${hours}h ago`;
    }

    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  async getAdminBookings(
    page: number,
    limit: number,
    status?: string,
    search?: string,
  ): Promise<AdminBookingListResult> {
    const offset = (page - 1) * limit;

    const values: any[] = [limit, offset];
    const whereParts: string[] = [];

    if (status) {
      values.push(status);
      whereParts.push(`b.status = $${values.length}`);
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      values.push(q);
      const idx = values.length;
      whereParts.push(
        `(
          b.reference_code ILIKE $${idx}
          OR s.title ILIKE $${idx}
          OR cu.email ILIKE $${idx}
          OR pu.email ILIKE $${idx}
          OR cp.display_name ILIKE $${idx}
          OR pp.display_name ILIKE $${idx}
        )`,
      );
    }

    const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

    const bookings = await this.dataSource.query(
      `SELECT
          b.id,
          b.reference_code,
          b.status,
          b.version,
          b.amount,
          b.currency,
          b.customer_id,
          b.provider_id,
          b.service_id,
          b.created_at,
          b.updated_at,
          s.title AS service_title,
          COALESCE(cp.display_name, cp.full_name, 'Unknown') AS customer_name,
          cu.email AS customer_email,
          cu.phone_number AS customer_phone,
          COALESCE(pp.display_name, pp.full_name, 'Unknown') AS provider_name,
          pu.email AS provider_email,
          pu.phone_number AS provider_phone
       FROM bookings b
       LEFT JOIN services s ON s.id = b.service_id
       LEFT JOIN users cu ON cu.id = b.customer_id
       LEFT JOIN users pu ON pu.id = b.provider_id
       LEFT JOIN profiles cp ON cp.user_id = b.customer_id
       LEFT JOIN profiles pp ON pp.user_id = b.provider_id
       ${whereClause}
       ORDER BY b.created_at DESC
       LIMIT $1 OFFSET $2`,
      values,
    );

    const countParams = whereParts.length ? values : [];
    const count = await this.dataSource
      .query(
        `SELECT COUNT(*)::int AS count
         FROM bookings b
         LEFT JOIN services s ON s.id = b.service_id
         LEFT JOIN users cu ON cu.id = b.customer_id
         LEFT JOIN users pu ON pu.id = b.provider_id
         LEFT JOIN profiles cp ON cp.user_id = b.customer_id
         LEFT JOIN profiles pp ON pp.user_id = b.provider_id
         ${whereClause}`,
        countParams,
      )
      .then((rows) => rows?.[0]?.count);

    return {
      bookings,
      total: Number(count || 0),
    };
  }

  async getAdminBookingDetail(bookingId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await this.dataSource.query(
      `SELECT
          b.*, 
          s.title AS service_title,
          COALESCE(cp.display_name, cp.full_name, 'Unknown') AS customer_name,
          cu.email AS customer_email,
          cu.phone_number AS customer_phone,
          COALESCE(pp.display_name, pp.full_name, 'Unknown') AS provider_name,
          pu.email AS provider_email,
          pu.phone_number AS provider_phone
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
    if (!booking) {
      return undefined;
    }

    const transactions = await this.dataSource.query(
      `SELECT *
       FROM transactions
       WHERE booking_id = $1
       ORDER BY created_at DESC`,
      [bookingId],
    );

    return {
      ...booking,
      transactions,
    };
  }


  async getAdminPayments(page: number, limit: number): Promise<AdminPaymentListResult> {
    const offset = (page - 1) * limit;
    const transactions = await this.dataSource.query(
      `SELECT *
       FROM transactions
       ORDER BY created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );

    const [{ count }] = await this.dataSource.query('SELECT COUNT(*)::int AS count FROM transactions');
    return {
      transactions,
      total: Number(count || 0),
    };
  }

  async getAdminPaymentSummary(period: 'day' | 'week' | 'month'): Promise<Record<string, unknown>> {
    const [totals] = await this.dataSource.query(
      `SELECT
          COUNT(*)::int AS total_transactions,
          COALESCE(SUM(amount), 0) AS total_volume,
          COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_transactions,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_transactions
       FROM transactions`,
    );

    const trend = await this.dataSource.query(
      `SELECT DATE_TRUNC($1, created_at) AS bucket, COALESCE(SUM(amount), 0) AS volume
       FROM transactions
       GROUP BY bucket
       ORDER BY bucket DESC
       LIMIT 12`,
      [period],
    );

    return {
      period,
      totals,
      trend,
    };
  }

  async getAdminDisputes(
    page: number,
    limit: number,
    status?: string,
  ): Promise<AdminDisputeListResult> {
    const offset = (page - 1) * limit;
    const values: any[] = [limit, offset];
    let whereClause = '';
    if (status) {
      whereClause = 'WHERE d.status = $3';
      values.push(status);
    }

    const disputes = await this.dataSource.query(
      `SELECT d.*, o.order_number
       FROM disputes d
       LEFT JOIN orders o ON o.id = d.order_id
       ${whereClause}
       ORDER BY d.created_at DESC
       LIMIT $1 OFFSET $2`,
      values,
    );

    const countQuery = status
      ? `SELECT COUNT(*)::int AS count FROM disputes WHERE status = $1`
      : `SELECT COUNT(*)::int AS count FROM disputes`;
    const countValues = status ? [status] : [];
    const [{ count }] = await this.dataSource.query(countQuery, countValues);

    return {
      disputes,
      total: Number(count || 0),
    };
  }

  async getAdminDisputeDetail(disputeId: string): Promise<Record<string, unknown> | null> {
    const [dispute] = await this.dataSource.query(
      `SELECT d.*, o.order_number, o.amount as order_amount, o.status as order_status,
              s.title as service_title
       FROM disputes d
       LEFT JOIN orders o ON o.id = d.order_id
       LEFT JOIN services s ON s.id = o.service_id
       WHERE d.id = $1`,
      [disputeId],
    );

    if (!dispute) {
      return null;
    }

    const booking = dispute.order_id ? {
      id: dispute.order_id,
      service_title: dispute.service_title,
      amount: dispute.order_amount,
      status: dispute.order_status,
    } : null;

    const timeline = [
      { key: 'created', label: 'Dispute Created', at: dispute.created_at },
      dispute.resolved_at ? { key: 'resolved', label: 'Dispute Resolved', at: dispute.resolved_at, by: dispute.resolved_by } : null,
    ].filter(Boolean);

    return {
      dispute,
      booking,
      timeline,
      auditEvents: [],
    };
  }

  async resolveAdminDispute(
    disputeId: string,
    resolution: string,
    resolvedBy: string,
    adminNotes?: string,
    refundAmount?: number,
  ): Promise<boolean> {
    const disputeRows = await this.dataSource.query(
      'SELECT raised_by, order_id FROM disputes WHERE id = $1 LIMIT 1',
      [disputeId],
    ).catch(() => [] as any[]);
    const updateResult = await this.dataSource.query(
      `UPDATE disputes
       SET status = 'resolved',
           resolution = $2,
           resolved_by = $3,
           admin_notes = $4,
           refund_amount = $5,
           resolved_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [disputeId, resolution, resolvedBy, adminNotes || null, refundAmount ?? null],
    );

    // TypeORM's PG runner returns [rows, rowCount] for UPDATE; normalize.
    const updatedRows = Array.isArray(updateResult?.[0]) ? updateResult[0] : updateResult;
    const updated = updatedRows.length > 0;
    if (updated && this.notifier && disputeRows[0]?.raised_by) {
      try {
        await this.notifier.notifyUser(String(disputeRows[0].raised_by), {
          category: NotificationCategory.SYSTEM,
          title: 'Dispute resolved',
          body: `Your dispute was resolved.${resolution ? ` Outcome: ${resolution}.` : ''} Refund decisions, where applicable, are confirmed separately after gateway verification.`,
          data: { entityType: 'dispute', entityId: disputeId },
        } as any);
      } catch {
        // Notification failures never break dispute resolution.
      }
    }
    return updated;
  }


  async getAdminOverview(): Promise<AdminOverviewResult> {
    const daysBack = 13;

    const [
      [{ count: users }],
      [{ count: profiles }],
      [{ count: posts }],
      [{ count: comments }],
      [{ count: services }],
      [{ count: ads }],
      [{ count: bookings }],
      [{ count: activeSessions }],
      postsByDay,
      commentsByDay,
      spendByDay,
      topUniversities,
    ] = await Promise.all([
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM users'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM profiles'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM posts'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM comments'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM services'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM advertisements'),
      this.dataSource.query('SELECT COUNT(*)::int AS count FROM bookings'),
      this.dataSource.query(
        `SELECT COUNT(DISTINCT user_id)::int AS count
         FROM auth_activities
         WHERE user_id IS NOT NULL
           AND action IN ('login_success', 'refresh_success')
           AND created_at >= NOW() - INTERVAL '24 hours'`,
      ),
      this.dataSource.query(
        `SELECT TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
                COALESCE(p.count, 0)::int AS count
         FROM generate_series(
           CURRENT_DATE - INTERVAL '${daysBack} days',
           CURRENT_DATE,
           INTERVAL '1 day'
         ) AS d(day)
         LEFT JOIN (
           SELECT DATE_TRUNC('day', created_at)::date AS day,
                  COUNT(*)::int AS count
           FROM posts
           WHERE created_at >= CURRENT_DATE - INTERVAL '${daysBack} days'
           GROUP BY 1
         ) p ON p.day = d.day::date
         ORDER BY d.day ASC`,
      ),
      this.dataSource.query(
        `SELECT TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
                COALESCE(c.count, 0)::int AS count
         FROM generate_series(
           CURRENT_DATE - INTERVAL '${daysBack} days',
           CURRENT_DATE,
           INTERVAL '1 day'
         ) AS d(day)
         LEFT JOIN (
           SELECT DATE_TRUNC('day', created_at)::date AS day,
                  COUNT(*)::int AS count
           FROM comments
           WHERE created_at >= CURRENT_DATE - INTERVAL '${daysBack} days'
           GROUP BY 1
         ) c ON c.day = d.day::date
         ORDER BY d.day ASC`,
      ),
      this.dataSource.query(
        `SELECT TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
                COALESCE(s.spend, 0) AS spend
         FROM generate_series(
           CURRENT_DATE - INTERVAL '${daysBack} days',
           CURRENT_DATE,
           INTERVAL '1 day'
         ) AS d(day)
         LEFT JOIN (
           SELECT DATE_TRUNC('day', created_at)::date AS day,
                  COALESCE(SUM(cost), 0) AS spend
           FROM (
             SELECT created_at, cost FROM ad_clicks
             UNION ALL
             SELECT created_at, cost FROM ad_impressions
           ) t
           WHERE created_at >= CURRENT_DATE - INTERVAL '${daysBack} days'
           GROUP BY 1
         ) s ON s.day = d.day::date
         ORDER BY d.day ASC`,
      ),
      this.dataSource.query(
        `SELECT university,
                COUNT(*)::int AS count
         FROM profiles
         WHERE university IS NOT NULL
           AND BTRIM(university) <> ''
         GROUP BY university
         ORDER BY count DESC
         LIMIT 8`,
      ),
    ]);

    return {
      totals: {
        users: Number(users || 0),
        profiles: Number(profiles || 0),
        posts: Number(posts || 0),
        comments: Number(comments || 0),
        services: Number(services || 0),
        ads: Number(ads || 0),
        bookings: Number(bookings || 0),
        activeSessions: Number(activeSessions || 0),
      },
      postsByDay: (postsByDay || []).map((r: any) => ({
        day: String(r.day),
        count: Number(r.count || 0),
      })),
      commentsByDay: (commentsByDay || []).map((r: any) => ({
        day: String(r.day),
        count: Number(r.count || 0),
      })),
      spendByDay: (spendByDay || []).map((r: any) => ({
        day: String(r.day),
        spend: Number(r.spend || 0),
      })),
      topUniversities: (topUniversities || []).map((r: any) => ({
        university: String(r.university),
        count: Number(r.count || 0),
      })),
    };
  }

  async recountPostComments(): Promise<RecountPostCommentsResult> {
    const updatedWithComments = await this.dataSource.query(
      `WITH counts AS (
         SELECT post_id, COUNT(*)::int AS cnt
         FROM comments
         GROUP BY post_id
       )
       UPDATE posts p
       SET comments_count = counts.cnt,
           updated_at = NOW()
       FROM counts
       WHERE p.id = counts.post_id
         AND p.comments_count <> counts.cnt
       RETURNING p.id`,
    );

    const updatedToZero = await this.dataSource.query(
      `UPDATE posts p
       SET comments_count = 0,
           updated_at = NOW()
       WHERE p.comments_count <> 0
         AND NOT EXISTS (
           SELECT 1
           FROM comments c
           WHERE c.post_id = p.id
         )
       RETURNING p.id`,
    );

    // TypeORM's PG runner returns [rows, rowCount] for UPDATE; normalize.
    const rowsOf = (result: any) => (Array.isArray(result?.[0]) ? result[0] : result)?.length || 0;
    return {
      updatedPosts: rowsOf(updatedWithComments) + rowsOf(updatedToZero),
    };
  }
}

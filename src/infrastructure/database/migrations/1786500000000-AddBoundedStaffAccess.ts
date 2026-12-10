import { MigrationInterface, QueryRunner } from 'typeorm';

// Historical snapshot. Adding future capabilities must not change this migration's grants.
const INITIAL_GRANTS: Record<string, readonly string[]> = {
  owner: [
    'ops.staff.read', 'ops.staff.roles.assign', 'ops.staff.permissions.update',
    'ops.staff.sessions.revoke', 'ops.admin.overview.read', 'ops.admin.dashboard-stats.read',
    'ops.user-management.read', 'ops.user-management.update', 'ops.user-status.manage',
    'ops.user-verification-queue.read', 'ops.user-verification.review',
    'ops.user-strike.manage', 'ops.user-featured.manage',
    'ops.admin.booking-list.read', 'ops.admin.booking-detail.read', 'ops.admin.booking-status.update',
    'ops.support.ticket.read', 'ops.support.ticket.reply', 'ops.support.ticket.note',
    'ops.support.ticket.assign', 'ops.support.ticket.escalate', 'ops.support.ticket.status.update',
    'ops.admin.service-list.read', 'ops.admin.post-list.read', 'ops.admin.flag.read',
    'ops.verification.document.read', 'ops.moderation.report.read', 'ops.moderation.report.resolve',
    'ops.moderation.review.read', 'ops.moderation.review.moderate',
    'ops.admin.service.moderate', 'ops.admin.content.delete',
    'ops.admin.payment-list.read', 'ops.admin.payment-summary.read',
    'ops.admin.dispute-list.read', 'ops.admin.dispute-detail.read', 'ops.admin.dispute.resolve',
    'billing.admin.transaction.read', 'billing.admin.transaction.reconcile',
    'billing.admin.refund.request', 'billing.admin.refund.approve',
    'billing.admin.payout.request', 'billing.admin.payout.approve',
    'billing.payout.release.read.admin', 'ops.admin.operation.read',
    'ops.admin.ads.read', 'ops.admin.ads.review', 'ops.admin.ads.status.update',
    'ops.admin.settings.read', 'ops.admin.settings.update',
    'ops.admin.penalty-settings.read', 'ops.admin.penalty-settings.update',
    'ops.reporting.audit-log.read', 'ops.reporting.user-growth.read',
    'ops.reporting.revenue.read', 'ops.reporting.service-performance.read',
    'ops.reporting.export.request', 'ops.reporting.export.download',
    'ops.incident.read', 'ops.incident.acknowledge',
    'ops.integration.event.read', 'ops.integration.event.retry',
  ],
  operations: ['ops.admin.overview.read', 'ops.user-management.read',
    'ops.admin.booking-list.read', 'ops.admin.booking-detail.read', 'ops.admin.service-list.read'],
  support: ['ops.user-management.read', 'ops.support.ticket.read', 'ops.support.ticket.reply',
    'ops.support.ticket.note', 'ops.support.ticket.assign', 'ops.support.ticket.escalate',
    'ops.support.ticket.status.update'],
  moderator: ['ops.user-management.read', 'ops.moderation.report.read',
    'ops.moderation.report.resolve', 'ops.moderation.review.read',
    'ops.moderation.review.moderate', 'ops.admin.service.moderate'],
  verification: ['ops.user-management.read', 'ops.user-verification-queue.read',
    'ops.user-verification.review', 'ops.verification.document.read'],
  finance: ['billing.admin.transaction.read', 'billing.admin.refund.request',
    'billing.admin.payout.request', 'ops.admin.operation.read', 'billing.payout.release.read.admin'],
  auditor: ['ops.reporting.audit-log.read', 'ops.admin.operation.read',
    'billing.admin.transaction.read'],
};

/** No business-role backfill, no staff assignments and no account/session changes. */
export class AddBoundedStaffAccess1786500000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE staff_role_definitions (
        role_key varchar(40) PRIMARY KEY, label varchar(100) NOT NULL,
        access_revision integer NOT NULL DEFAULT 1 CHECK (access_revision > 0)
      );
      CREATE TABLE staff_role_permissions (
        role_key varchar(40) NOT NULL REFERENCES staff_role_definitions(role_key),
        permission_key varchar(120) NOT NULL,
        PRIMARY KEY (role_key, permission_key)
      );
      CREATE TABLE staff_role_assignments (
        user_id uuid NOT NULL REFERENCES users(id),
        role_key varchar(40) NOT NULL REFERENCES staff_role_definitions(role_key),
        state varchar(10) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
        assigned_by uuid REFERENCES users(id),
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, role_key),
        CHECK ((state = 'active' AND revoked_at IS NULL)
          OR (state = 'revoked' AND revoked_at IS NOT NULL))
      );
      CREATE INDEX idx_staff_active_roles ON staff_role_assignments(role_key, user_id)
        WHERE state = 'active';
      CREATE TABLE staff_security_state (
        user_id uuid PRIMARY KEY REFERENCES users(id),
        access_revision integer NOT NULL DEFAULT 1 CHECK (access_revision > 0),
        session_version integer NOT NULL DEFAULT 1 CHECK (session_version > 0),
        mfa_enrolled boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const role of Object.keys(INITIAL_GRANTS)) {
      await queryRunner.query(
        'INSERT INTO staff_role_definitions(role_key, label) VALUES ($1, $2)',
        [role, role[0].toUpperCase() + role.slice(1)],
      );
      for (const permission of INITIAL_GRANTS[role]) {
        await queryRunner.query(
          'INSERT INTO staff_role_permissions(role_key, permission_key) VALUES ($1, $2)',
          [role, permission],
        );
      }
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE staff_security_state;
      DROP TABLE staff_role_assignments;
      DROP TABLE staff_role_permissions;
      DROP TABLE staff_role_definitions
    `);
  }
}

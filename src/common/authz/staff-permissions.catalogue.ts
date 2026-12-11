/** Separate allowlist: business roles and public/self permissions are never staff grants. */
export const STAFF_ROLES = [
  'owner', 'operations', 'support', 'moderator', 'verification', 'finance', 'auditor',
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const STAFF_PERMISSIONS = [
  'ops.staff.read', 'ops.staff.roles.assign', 'ops.staff.permissions.update',
  'ops.staff.sessions.revoke',
  'ops.admin.overview.read', 'ops.admin.dashboard-stats.read',
  'ops.user-management.read', 'ops.user-management.update', 'ops.user-status.manage',
  'ops.user-verification-queue.read', 'ops.user-verification.review',
  'ops.user-strike.manage', 'ops.user-featured.manage',
  'ops.admin.booking-list.read', 'ops.admin.booking-detail.read',
  'ops.admin.booking-status.update',
  'ops.support.ticket.read', 'ops.support.ticket.reply', 'ops.support.ticket.note',
  'ops.support.ticket.assign', 'ops.support.ticket.escalate',
  'ops.support.ticket.status.update',
  'ops.admin.service-list.read', 'ops.admin.post-list.read', 'ops.admin.flag.read',
  'ops.verification.document.read',
  'ops.moderation.report.read', 'ops.moderation.report.resolve',
  'ops.moderation.review.read', 'ops.moderation.review.moderate',
  'ops.admin.service.moderate', 'ops.admin.content.delete',
  'ops.admin.payment-list.read', 'ops.admin.payment-summary.read',
  'ops.admin.dispute-list.read', 'ops.admin.dispute-detail.read', 'ops.admin.dispute.resolve',
  'billing.admin.transaction.read', 'billing.admin.transaction.reconcile',
  'billing.admin.refund.request', 'billing.admin.refund.approve',
  'billing.admin.payout.request', 'billing.admin.payout.approve',
  'billing.payout.release.read.admin',
  'ops.admin.operation.read', 'ops.admin.waitlist.read', 'ops.admin.waitlist.create', 'ops.admin.waitlist.convert',
  'ops.admin.ads.read', 'ops.admin.ads.review',
  'ops.admin.ads.status.update', 'ops.admin.settings.read', 'ops.admin.settings.update',
  'ops.admin.penalty-settings.read', 'ops.admin.penalty-settings.update',
  'ops.reporting.audit-log.read', 'ops.reporting.user-growth.read',
  'ops.reporting.revenue.read', 'ops.reporting.service-performance.read',
  'ops.reporting.export.request', 'ops.reporting.export.download',
  'ops.incident.read', 'ops.incident.acknowledge',
  'ops.integration.event.read', 'ops.integration.event.retry',
] as const;
export type StaffPermission = (typeof STAFF_PERMISSIONS)[number];

export const PROTECTED_STAFF_PERMISSIONS: readonly string[] = [
  'ops.staff.roles.assign', 'ops.staff.permissions.update', 'ops.staff.sessions.revoke',
  'billing.admin.refund.approve', 'billing.admin.payout.approve',
];

/** Reviewed initial defaults; migration 1786500000000 stores its own immutable snapshot. */
export const INITIAL_STAFF_ROLE_PERMISSIONS: Record<StaffRole, readonly StaffPermission[]> = {
  owner: STAFF_PERMISSIONS,
  operations: ['ops.admin.overview.read', 'ops.user-management.read',
    'ops.admin.booking-list.read', 'ops.admin.booking-detail.read', 'ops.admin.service-list.read',
    'ops.admin.waitlist.read', 'ops.admin.waitlist.create', 'ops.admin.waitlist.convert'],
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
    'billing.admin.transaction.read', 'ops.admin.waitlist.read'],
};

# Back-office access recovery runbook

Staff access is a dedicated boundary separate from customer/provider
business accounts. Business tokens never pass the back-office guard,
and staff roles are bounded capabilities (`owner`, `operations`,
`support`, `moderator`, `verification`, `finance`, `auditor`) with no
implicit admin bypass. `admin@grapper.com` (seeded `admin@grapper.com`
in local/staging data) holds the owner role only where provisioned.

## MFA semantics

Effective requirement = global `STAFF_MFA_REQUIRED` (default **true**)
OR per-account `staff_security_state.mfa_required`. With the global
switch on, a per-account `false` does not exempt the account. With the
switch off and no per-account requirement, login issues a session
directly, but sensitive operations still require a fresh TOTP step-up.
Never reuse `JWT_SECRET` for staff tokens: staff signing and MFA
encryption use dedicated keys (`STAFF_JWT_SECRET`,
`STAFF_MFA_ENCRYPTION_KEY`, 64 hex chars), fail-closed when unset.

## Owner recovery (lost owner access)

1. Confirm at least one other owner assignment exists
   (`pnpm preflight:backoffice` → `staff_owner_coverage`). If zero
   owners exist, recovery is a reviewed database operation: assign the
   `owner` role to a named, verified staff account via the staff
   management API/service path, then audit the change. There is no
   self-service escalation and no seeded production password.
2. If an owner is locked out by MFA/rotation: verify identity through
   the account owner's out-of-band channel, reset credential
   fingerprint by rotating the account password through the supported
   identity flow, enroll a fresh TOTP secret
   (`POST /api/admin/auth/mfa/enroll-self`), and confirm step-up works
   on a sensitive route before restoring normal duties.
3. Revoke sessions for the affected account after recovery
   (`ops.staff.sessions.revoke`); session/access revisions fence old
   tokens immediately.

## Role/permission mistakes

- Owners change assignments and toggles through the staff screens/API
  (`ops.staff.roles.assign` / `ops.staff.permissions.update`, step-up
  required, maker-checker for protected changes). Changes bump access
  revision/generation and revoke affected sessions by design — expect
  staff to re-authenticate.
- The last-owner guard prevents removing the final owner; preflight
  will flag zero-owner state as a release-blocking failure.

## Suspected compromise

1. Revoke the account's staff sessions and set per-account
   `mfa_required=true` (owner action, step-up).
2. Rotate `STAFF_JWT_SECRET` only with a planned re-login window for
   all staff (all staff sessions invalidate).
3. Review audit logs by actor/request id for the exposure window;
   rotate gateway credentials separately if finance actors are
   implicated. Financial execution stays off until finance sign-off.

## Local/staging only

Seeded local credentials exist only in disposable/local databases.
Production provisioning uses named accounts enrolled by an existing
owner; never reuse local seeded passwords in any deployed environment.

# Back-office rollout runbook

Status: **not deployed**. This runbook describes the reviewed rollout
sequence. No production migrations, deploys or live business mutations
have been performed for any back-office batch (A–H state is recorded in
`backend/BACKOFFICE_BATCH_A.md`).

## Preconditions

- Database backup taken and a restore rehearsal completed in staging.
- Deployment target reconciled: Nest loads `.env.local` before `.env`,
  while the TypeORM CLI data sources load `.env` via `dotenv`. Both must
  point at the intended (staging, then production) database before any
  migration runs — verify with the read-only preflight first.
- `pnpm preflight:backoffice` and `pnpm reconcile:financial` are clean
  or every failure is explicitly quarantined in writing (see release
  checklist). Both scripts are read-only and refuse `--write`.

## Sequence

1. **Schema first (additive only).** Run migrations in staging, starting
   from the current baseline through the latest back-office migrations
   (finance schema `1787500000000`, webhook deliveries `1787600000000`,
   review columns `1787700000000`, ads/settings `1787800000000`,
   exports/incidents `1787900000000`; confirm the tip with
   `pnpm migration:show` in the target environment). No destructive
   cleanup is part of any migration step.
2. **Staff backfill.** Provision named staff owners and bounded roles
   (`owner`, `operations`, `support`, `moderator`, `verification`,
   `finance`, `auditor`) with their catalogue permissions; enroll MFA
   per account. Never seed production passwords. Verify owner recovery
   works (see `backoffice-access-recovery.md`) before any web rollout.
3. **API read contracts.** Deploy the backend with
   `FINANCIAL_EXECUTION_ENABLED=false` and the finance operation worker
   **disabled** (do not start `pnpm worker:operations`). Regenerate
   Swagger (`pnpm build`) and confirm the admin document carries the
   finance/ads/settings/dashboard/exports/incidents/integrations paths;
   regenerate web types (`npm run api:types` in `web/`) and confirm
   `npm run api:types:check` passes; regenerate mobile types
   (`pnpm api:openapi-types`) and review the diff (admin paths are
   excluded from the mobile contract by design; customer/provider
   snapshots must not change except reviewed additive fields).
4. **Web.** Deploy the permission-aware web admin with finance write
   controls still gated server-side. The web gates are UX only; the
   server remains the authority (staff boundary guard, step-up, env
   gate).
5. **Staging journeys.** Run multi-role staging journeys (owner,
   support, moderator, verification, finance, auditor):
   `pnpm api:backoffice-regression` against staging with per-role env
   credentials, `node scripts/api-security-regression.js` for legacy
   financial gates, and `npm run verify:backoffice` in `web/` with
   staging URLs. Browser verification is read-only.
6. **Gateway sandbox.** Certify refund/transfer flows in the gateway
   sandbox with fake credentials only. Paystack is currently the only
   refund-capable adapter; Flutterwave/Stripe refund methods throw
   unsupported by design. Never point test scripts at live gateways.
7. **Canary reads.** Enable read-only staff roles first; compare
   dashboard counts/filters and audit evidence against staging. Enable
   approved mutations one capability at a time (support replies,
   moderation actions, ads review, settings, then finance requests),
   each with its step-up/approval path exercised.
8. **Worker.** Start exactly one supervised finance-operation worker
   (`pnpm worker:operations`) only after sandbox certification and
   owner sign-off for `FINANCIAL_EXECUTION_ENABLED=true`. The worker
   exits immediately while the flag is off and claims are single-winner
   via kernel leases; unknown outcomes are never blindly redispatched.
   Document restart/ownership: run under the process supervisor,
   one instance per environment, alert on repeated iteration failures
   (logged as `[finance-worker]`).

## Rollback

- Web rollback is safe independently (server contracts are additive).
- Backend rollback must keep the additive schema; never run destructive
  down-migrations against data written by newer code.
- Owner access does not depend on web or worker processes: staff auth
  is API-side (`/api/admin/auth/*`). If the web build is bad, staff can
  still authenticate and operate via API; if a staff role assignment is
  wrong, use the access-recovery runbook.
- Financial safety on rollback: execution stays gated by the env flag,
  so rolling back the web/worker cannot strand in-flight money flows
  beyond approved operations already recorded; reconcile with
  `pnpm reconcile:financial` before re-enabling.

## Observability

- Request tracing: audit logs carry request ids; incidents group real
  5xx telemetry (`GET /admin/incidents`).
- Alerts: unresolved gateway outcomes, pending approvals aging,
  incident recurrence and export failures should alert the on-call
  owner. Dashboard queues (`/admin/dashboard/operations`) are the
  operator's first stop each shift.

## Sign-off gates (all still pending)

Policy sign-off (cancellation, penalties, SLA/retention targets),
security sign-off, gateway sandbox certification, and owner approval
for `FINANCIAL_EXECUTION_ENABLED=true`. See
`backoffice-release-checklist.md`.

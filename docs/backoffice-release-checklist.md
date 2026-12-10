# Back-office release checklist and handoff record

State: **not deployed to production**. All batches A–H are implemented
and verified locally against disposable/local databases. No commits,
pushes, production migrations or live business mutations were
performed. This record lists the evidence and the sign-offs that
remain gates — it is not a claim that they have been obtained.

## Evidence snapshot (2026-12-10)

| Area | Evidence |
|---|---|
| Backend suite | 100/100 disposable-PostgreSQL integration tests (`node --no-opt scripts/run-backoffice-tests.cjs --integration`), including finance, ads, settings, workload, exports, incidents, integrations and concurrency suites |
| Backend typecheck | `tsconfig.build.json` and `tsconfig.backoffice-tests.json` clean under Node 18; `pnpm arch:check` passes |
| HTTP regression | `scripts/api-backoffice-regression.js` 23/23 against the local backend (unauthenticated matrix, business-token refusal, owner reads, allowlist shape, gate probe) |
| Contracts | Admin Swagger regenerated (322 paths, 189 schemas); web types generated to `web/src/services/api/generated/admin-openapi.ts` with `npm run api:types:check` passing; mobile types regenerated via `pnpm api:openapi-types` |
| Browser verification | `npm run verify:backoffice` 23/23 with headless Chrome (12 routes rendered within deadlines, unauthenticated refusals, authenticated reads); read-only |
| Web tests | Targeted suites pass per file (finance, ads, settings, dashboard, exports, incidents, integrations, navigation, flows, staff, bookings, moderation, support, users, verification); web typecheck clean except one pre-existing unrelated PromptDialog test typing error |
| Preflight (local) | `pnpm preflight:backoffice`: all checks OK — 36 migrations applied (tip `1787900000000`), 0 release discrepancies, 0 duplicate milestone releases, 0 unresolved gateway outcomes locally, canonical review schema present, 1 staff owner locally, 0 ads awaiting review, financial gate off |
| Reconciliation (local) | `pnpm reconcile:financial`: NGN captured=107050.00 refunded=0 pending=270500.00 failed=16000.00 (local seeded data only); 0 unresolved; 0 discrepancies |

## Migration line (additive)

Latest back-office migrations by tip: `1787500000000` finance
operations schema, `1787600000000` payment webhook deliveries,
`1787700000000` webhook review columns, `1787800000000` ads lifecycle
+ settings, `1787900000000` exports + incidents. Confirm the deployed
tip in each environment with `pnpm migration:show`; Nest `.env.local`
and TypeORM CLI `.env` must target the same intended database.

## Contract snapshots

- Backend dist Swagger: client/provider unchanged in shape except
  reviewed additive fields from earlier batches; admin document carries
  all back-office paths (322). Regenerate with `pnpm build` in an
  isolated build directory pointing at a disposable database.
- Web admin types: `web/src/services/api/generated/admin-openapi.ts`
  (drift-guarded by `npm run api:types:check`).
- Mobile types: `marketplace-mobile/src/core/api/generated/openapi.ts`
  refreshed via the established exporter (admin paths excluded by
  design).

## Capabilities still disabled or gated

- `FINANCIAL_EXECUTION_ENABLED` off (default): refund/release/transfer
  **execution** and the finance worker do not move money. Request and
  approval flows work; execution fails closed with 503.
- Gateway sandbox certification not performed with live credentials
  (fake gateways only in tests). Paystack is the only refund-capable
  adapter; Flutterwave/Stripe refunds throw unsupported.
- P1 items not enabled for production: bulk actions beyond current
  queues, public-contract changes beyond reviewed additive fields,
  cancellation-policy integration (pending legal sign-off).

## Sign-offs still required before production

- [ ] Policy sign-off: cancellation policy, penalty policy, support
      SLA targets, retention targets.
- [ ] Security sign-off: staff provisioning, MFA enrollment, key
      custody (`STAFF_JWT_SECRET`, `STAFF_MFA_ENCRYPTION_KEY`).
- [ ] Provider sign-off: gateway sandbox certification for refunds and
      transfers; webhook signature/replay verification in staging.
- [ ] Owner sign-off: named staff owners enrolled, recovery rehearsed
      (`backoffice-access-recovery.md`), worker ownership assigned.
- [ ] Rollout rehearsal: backup/restore proof, staging migration run,
      canary read-only roles (see `backoffice-rollout.md`).

## Operator ownership and handoff

- Finance operations: see `backoffice-finance-operations.md`
  (daily exception checks, unknown-outcome handling, worker rules).
- Access recovery: see `backoffice-access-recovery.md`.
- Rollback contacts and escalation remain to be named by the owner at
  sign-off time; no production secrets, passwords or tokens appear in
  this record or the runbooks.

## Versions

No release tag exists (working tree uncommitted by request). Use the
migration tip (`1787900000000`), suite counts above, and regenerated
Swagger/type artifacts as the release identifiers until a tagged
build is cut.

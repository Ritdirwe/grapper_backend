# Back-office finance operations runbook

Status: **execution disabled by default**
(`FINANCIAL_EXECUTION_ENABLED` unset/false). Human request/decide flows
work through the durable operation kernel; money moves only when the
flag is exactly `true` **and** a supervised worker is running. Every
execute entry point fails closed with 503 while the flag is off, and
the worker exits immediately.

## Money vocabulary (never conflated)

- **Captured**: completed capture payments only.
- **Refunded**: refunds with verified gateway success.
- **Pending**: unsettled capture payments — never revenue.
- **Released / paid out**: gross releases consume source entitlement;
  net amounts credit providers; transfers settle only after gateway
  verification. Accepted or pending execution is never shown as settled.
- All figures are partitioned by currency; currencies are never summed
  together. Amounts are decimal strings converted to integer minor
  units per currency exponent.

## Daily operator checks

1. Dashboard financial exceptions queue: unknown refunds, unknown
   operations, stuck processing payouts (>1h), pending finance
   approvals.
2. `pnpm reconcile:financial` (read-only) each shift after any finance
   incident; discrepancies are quarantined in writing, never edited
   away.
3. Approvals queue: maker-checker pendings older than the finance
   team's review target. Requester can never approve their own
   operation; decisions require fresh MFA step-up and the observed
   operation version (409 = reload).

## Refunds

- Request → approval → execution → verified outcome. Partial refunds
  leave the transaction completed; full refunds flip it only when
  succeeded totals cover the capture.
- Timeouts stay `unknown` and are **not** re-executable: reconcile via
  the gateway reference/verification path, then record the verified
  outcome through the operation flow. Never issue a second refund to
  "be sure".
- Only Paystack currently implements refunds; Flutterwave/Stripe
  refund requests are rejected (422) at request time.

## Payout releases and transfers

- Releases consume **gross** source entitlement (penalties reduce the
  net credit only). Milestone releases are unique at the DB level.
- Transfers: create (locked, no auto-send) → request processing
  (maker-checker) → execute (single-winner claim) → verify. Pending
  verification stays `processing` and is never re-initiated.
- Legacy provider endpoints cannot bypass locked processing.

## Worker operations

- Run exactly one supervised instance: `pnpm worker:operations`
  (full ts-node; do not use transpile-only registration, which drops
  entity metadata). It polls the kernel, claims single-winner by lease,
  and logs iteration failures. Restarting is safe: leases expire and
  unknowns remain unknown until reconciled.
- Enabling execution requires sandbox certification evidence and owner
  sign-off recorded in the release checklist. There is no per-request
  override and no UI toggle.

## Exports and evidence

- Exports are bounded (5,000 rows, truncation disclosed), owner-scoped,
  expire after 15 minutes, and every create/download is audited.
  Formula-injection-safe CSV.
- Audit logs: filter by actor/action/target/request/date on the server;
  metadata is redacted before display.

## Incident response for money questions

1. Freeze: set/confirm `FINANCIAL_EXECUTION_ENABLED=false` and stop the
   worker. Approvals and reads continue; nothing new executes.
2. Identify affected operations/refunds/payouts by id; check verified
   outcomes only — gateway "accepted" is not settlement.
3. Run `pnpm reconcile:financial`; record discrepancies verbatim.
4. Re-enable only with owner sign-off after reconciliation.

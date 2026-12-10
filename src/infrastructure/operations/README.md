# Batch A operation kernel

This is persistence/coordination infrastructure, not an enabled financial workflow.
The core has no financial controllers, executors, timers, startup workers, network calls, or implicit staff permissions.
The explicitly registered staff-only controller and approval adapter are documented below.

## Registration (parent integration task)

1. Include migration `1786400000000-AddBackofficeOperations` in the reviewed marketplace migration sequence.
   Use the migration, never schema synchronization. It only creates kernel tables/indexes/a command-immutability trigger.
2. Import `OperationsModule.register({ imports, providers })` in the consuming context.
   Supply **both** tokens from `application/operations.contracts.ts`:
   - `OPERATION_AUDIT`: an `OperationAudit` adapter forwarding each event to the shared audit writer
     using the **same caller EntityManager**. Map kernel actions to migrated audit enum values.
     Put `operationId`, reason, status and version into the current shared audit contract's appropriate fields;
     preserve `eventKey`, `actorId` (including explicit `null` for system), and `requestId`.
     Redact user-authored reasons according to audit policy. Never use a reporting read service or
     an independently committed audit transaction.
   - `OPERATION_POLICY`: an `OperationPolicy` adapter. Validate current actor permissions, server-derived
     idempotency scope, allowlisted command fields, approval/step-up requirements, and worker identity.
     Revalidation must compare the authoritative target version and eligibility under owner source locks.
     `verifyOutcome` must verify a definitive gateway/webhook/reconciliation result, not gateway acceptance.
   There are intentionally no permissive/no-op defaults; missing token providers prevent bootstrap.
3. Register all `OPERATION_ENTITIES` in an explicitly configured DataSource if entity autoloading is not enabled.
   Exported module API is `AdminOperationService` only. Helpers are not alternate authorized mutation paths.

The shared audit contract was concurrently under construction at the initial kernel handoff.
The staff-only integration below now supplies a compatible adapter without editing the shared audit files.
Financial and other contexts still require their own explicit policy/audit registration.

## Protected staff integration

`staffOperationModuleRegistration()` provides only `staff.roles.set` and `staff.permissions.set`.
It binds the existing audit writer (`SETTINGS_CHANGED`, with operation/action metadata) and SQL-backed staff
policy; it does not inject `StaffAccessService`, so there is no access-service/kernel-policy cycle.
All external reservation/claim/completion paths are denied by that policy. MFA reset is not enabled.

Main registration steps:

1. Add `staffOperationModuleRegistration()` to `AuthorizationModule.imports`.
2. Re-export `OperationsModule` from AuthorizationModule so its exported `StaffOperationService` is
   visible to the admin context (the `STAFF_PROTECTED_OPERATION_KERNEL` provider is visible to
   `StaffAccessService` through the imported dynamic module).
3. Register `AdminStaffChangeRequestsController` in AdminModule. It exposes only request/detail/approve/reject,
   guarded by both staff guards and `ops.staff.read`; the SQL policy additionally requires the kind-specific
   `ops.staff.roles.assign` or `ops.staff.permissions.update` grant, current owner status and fresh MFA.
4. Pass trusted `request.staff.sessionId` as `actorSessionId` and `request.staff.accessGeneration` as
   `actorAccessGeneration` on existing set-role/set-permission commands.
   The contract's field is optional for ordinary nonprotected changes but mandatory for protected consumption.
   No caller body may select either requestor or checker session identity.

The request payload binds actor, actual authenticated session and access generation, requester access/session revisions,
target identity, expected target revision, reason and canonical values. The checker session and revisions
and access generation are appended to `staff_operation_approvals` in the approval transaction, bound to the immutable payload hash.
Consumption compares every change field and the caller's actual session; rechecks both distinct owners,
both exact live unrevoked sessions, current matching revisions/generations, effective grant possession and <=5 minute MFA;
then transitions approved -> executing -> succeeded within the caller's staff mutation transaction.
No execution outbox is created. A later grant/domain audit failure rolls consumption and kernel audit back.
Repeated consumption conflicts. Local consumption is kernel-allowlisted to the two staff kinds.

The source advisory lock `1196573008` is taken before any operation lock, including calls through the
generic kernel with this policy. Validated user/security/session rows are share-locked until commit.
Staff target revision zero maps to kernel `targetVersion = expectedRevision + 1`; fixed role keys map to
deterministic, namespace-separated UUIDs. The original role key/revision remain explicitly hashed in payload.
No fake actor UUID or invented user/role record is inserted.
Step-up generation rotation invalidates older requester payloads and checker approval evidence even when the
durable session UUID is unchanged; the operator must make/approve a new request with current credentials.
Both sessions must also retain their original credential fingerprint:
`credential_fingerprint = encode(sha256(convert_to(users.password_hash,'UTF8')),'hex')`.
Password changes therefore invalidate pending requester credentials and approved checker evidence even
without a staff revision bump. New sessions cannot replace the evidence attached to an older approval.

**Schema coordination:** SQL currently matches the checked-in Identity field `staff_sessions.last_mfa_at`
(TypeScript/session property `mfaVerifiedAt`). If Identity renames the database column to `mfa_verified_at`,
update the staff-policy query and fixture together with that reviewed migration; there is no permissive fallback.

## Transaction and locking contract

Every write takes an already-active caller transaction manager. Let exceptions escape that transaction;
do not catch a failed kernel call and commit partial work. If a caller must recover inside a transaction,
use a savepoint around its entire use case.

Owning use cases lock **source rows first**, in a stable owner-defined order, then call the kernel,
which locks **operation then outbox**. The owner creates/releases any monetary reservations or applies
domain mutations in that same transaction. This kernel does **not** calculate entitlement or reserve a
financial balance. `reserve` is a durable execution reservation with a unique operation reference/outbox.
No money movement is authorized by importing this module alone.

Idempotency is unique by `(server-derived scope, SHA-256(key))`; the command hash includes requester,
kind, scope, target identity/version, reason, JSON payload, and absolute approval expiry.
Retries must preserve those values (including expiry). A changed command conflicts; use a new key for a
new request. Keys are retained without TTL because deleting them can permit duplicate external effects.
JSON payloads are bounded to 32 KiB and must be plain, losslessly serializable JSON.
Owners must use explicit non-secret DTO allowlists; never persist bank details, tokens, private document
URLs, credentials, or unrestricted gateway payloads. Gateway receipts store identity/hash references only;
signature verification and receipt ingestion are deferred to domain adapters.

## Separately managed dispatch protocol (not implemented as an auto-start worker)

1. In a short owner transaction, lock sources, revalidate approval/eligibility, create financial reservations
   where relevant, and `reserve`. Commit operation/reference/outbox/audit together.
2. In a separate short transaction call `claim` and commit it **before** any external call.
   PostgreSQL `FOR UPDATE ... SKIP LOCKED` arbitrates claimers. Only the returned lease holder may dispatch.
   Dispatch the immutable command with its stored `externalReference`; do not generate another gateway key.
3. Perform external I/O **outside** transactions. Call the gateway at most once per claim; no client-level
   blind retries. In a new owner transaction, lock sources first and call `complete` with the claim's version,
   token and verified evidence. Apply domain outcomes atomically with operation/outbox/audit.
4. Timeout/ambiguous acceptance uses `markUnknown`. A crashed/expired lease uses `expireLease`.
   Both fence stale workers and retain reservations/reference. An unknown event is never claimed again.
5. Query/verify the gateway with the **same reference**, then call `reconcile` to record the final result.
   Release reservations only according to verified owner rules. Repeated finalization cannot mutate a terminal
   operation or append another kernel audit event.

This provides single durable claim and version/lease fencing, **not a claim of exactly-once network delivery**.
A crash before dispatch can also become unknown; conservative reconciliation is intentional.
`expiresAt` bounds approval and reservation eligibility, not already committed execution recovery.
No cancellation is allowed after execution reservation, even if the outbox has not yet been claimed.

## Verification

`scripts/tests/backoffice-operations.test.ts` runs pure checks without a DB and skips its DB group unless
the isolated runner supplies `BACKOFFICE_TEST_DATABASE_URL` and its nonce.
The DB helper rejects arbitrary local or production URLs. Run the coordinated full
`pnpm test:backoffice:integration` only when the parent session permits.

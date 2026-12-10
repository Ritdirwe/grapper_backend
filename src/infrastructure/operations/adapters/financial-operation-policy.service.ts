import { ForbiddenException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import type { OperationAction, OperationActor, OperationPolicy } from '../application/operations.contracts';
import type { AdminOperationRequest } from '../domain/entities/admin-operation-request.entity';
import { canonicalPayloadHash } from '../domain/operation-rules';
import { currencyExponent } from '@contexts/billing/payment/domain/services/money.service';

export const FINANCE_REFUND_KIND = 'finance.refund';
export const FINANCE_PAYOUT_RELEASE_KIND = 'finance.payout_release';
export const FINANCE_PAYOUT_TRANSFER_KIND = 'finance.payout_transfer';

const KINDS = [FINANCE_REFUND_KIND, FINANCE_PAYOUT_RELEASE_KIND, FINANCE_PAYOUT_TRANSFER_KIND] as const;

const REQUEST_PERMISSIONS: Record<string, string> = {
  [FINANCE_REFUND_KIND]: 'billing.admin.refund.request',
  [FINANCE_PAYOUT_RELEASE_KIND]: 'billing.admin.payout.request',
  [FINANCE_PAYOUT_TRANSFER_KIND]: 'billing.admin.payout.request',
};

const APPROVE_PERMISSIONS: Record<string, string> = {
  [FINANCE_REFUND_KIND]: 'billing.admin.refund.approve',
  [FINANCE_PAYOUT_RELEASE_KIND]: 'billing.admin.payout.approve',
  [FINANCE_PAYOUT_TRANSFER_KIND]: 'billing.admin.payout.approve',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FinancePayload {
  makerSessionId: string;
  makerAccessGeneration: number;
  makerAccessRevision: number;
  makerSessionVersion: number;
  [key: string]: unknown;
}

function assertPayload(op: AdminOperationRequest): FinancePayload {
  if (!KINDS.includes(op.kind as any)) {
    throw new ForbiddenException('Unsupported finance operation kind');
  }
  const payload = op.payload as FinancePayload;
  const required = ['makerSessionId', 'makerAccessGeneration', 'makerAccessRevision', 'makerSessionVersion'];
  for (const key of required) {
    if (payload?.[key] === undefined) {
      throw new ForbiddenException(`Finance operation payload missing ${key}`);
    }
  }
  if (typeof payload.makerSessionId !== 'string' || !UUID.test(payload.makerSessionId) ||
    !Number.isSafeInteger(payload.makerAccessGeneration) || payload.makerAccessGeneration < 1) {
    throw new ForbiddenException('Invalid maker session binding');
  }
  return payload;
}

/**
 * Owning-context policy for money operations. Maker/checker sessions are
 * bound into the immutable payload at request time and revalidated against
 * durable staff sessions (fresh MFA, fingerprint, revisions) by SQL on every
 * human action. Execution actions require the system executor identity.
 */
@Injectable()
export class FinancialOperationPolicyService implements OperationPolicy {
  async beforeLock(manager: EntityManager): Promise<void> {
    await manager.query('SELECT pg_advisory_xact_lock(1196573009)');
  }

  private async freshStaff(
    manager: EntityManager,
    userId: string,
    sessionId: string,
    accessGeneration: number,
    permission: string,
  ) {
    if (!UUID.test(userId) || !UUID.test(sessionId) ||
      !Number.isSafeInteger(accessGeneration) || accessGeneration < 1) {
      throw new ForbiddenException('Authenticated staff session is required');
    }
    const [row] = await manager.query(`
      SELECT s.access_revision, s.session_version, s.mfa_enrolled, session.access_generation
      FROM users u
      JOIN staff_security_state s ON s.user_id = u.id
      JOIN staff_sessions session ON session.user_id = u.id AND session.id = $2
      WHERE u.id = $1 AND u.status = 'active' AND u.banned_at IS NULL
        AND (u.suspended_until IS NULL OR u.suspended_until <= CURRENT_TIMESTAMP)
        AND u.email_verified = true AND u.must_reset_password = false
        AND session.revoked_at IS NULL AND session.expires_at > CURRENT_TIMESTAMP
        AND session.access_revision = s.access_revision
        AND session.session_version = s.session_version
        AND session.access_generation = $4
        AND session.credential_fingerprint = encode(sha256(convert_to(u.password_hash, 'UTF8')), 'hex')
        AND session.last_mfa_at >= CURRENT_TIMESTAMP - interval '5 minutes'
        AND session.last_mfa_at <= CURRENT_TIMESTAMP
        AND EXISTS (SELECT 1 FROM staff_role_assignments a WHERE a.user_id = u.id AND a.state = 'active')
        AND EXISTS (SELECT 1 FROM staff_role_assignments a
          JOIN staff_role_permissions p ON p.role_key = a.role_key
          WHERE a.user_id = u.id AND a.state = 'active' AND p.permission_key = $3)
      FOR SHARE OF u, s, session
    `, [userId, sessionId, permission, accessGeneration]);
    if (!row) {
      throw new ForbiddenException('Current authorized staff with fresh MFA required');
    }
    return row as { access_revision: number; session_version: number; mfa_enrolled: boolean; access_generation: number };
  }

  private async hasPermission(manager: EntityManager, userId: string, permission: string): Promise<boolean> {
    const [row] = await manager.query(`
      SELECT 1 AS ok FROM staff_role_assignments a
      JOIN staff_role_permissions p ON p.role_key = a.role_key
      JOIN users u ON u.id = a.user_id
      JOIN staff_security_state s ON s.user_id = u.id
      WHERE a.user_id = $1 AND a.state = 'active' AND p.permission_key = $2
        AND u.status = 'active' AND u.banned_at IS NULL AND u.must_reset_password = false
        AND u.email_verified = true
        AND (u.suspended_until IS NULL OR u.suspended_until <= CURRENT_TIMESTAMP)
      LIMIT 1
    `, [userId, permission]);
    return Boolean(row);
  }

  async authorize(
    manager: EntityManager,
    action: OperationAction,
    operation: AdminOperationRequest,
    actor: OperationActor,
  ): Promise<void> {
    const payload = assertPayload(operation);
    const kind = operation.kind;

    if (['reserve', 'claim', 'complete', 'reconcile', 'expire'].includes(action)) {
      if (!actor.system || actor.userId !== null) {
        throw new ForbiddenException('System executor identity required');
      }
      return;
    }

    if (action === 'request' || action === 'cancel') {
      if (actor.userId !== operation.requesterId) {
        throw new ForbiddenException('Only the requester can perform this action');
      }
      if (actor.sessionId !== payload.makerSessionId || actor.accessGeneration !== payload.makerAccessGeneration) {
        throw new ForbiddenException('Requester session mismatch');
      }
      const maker = await this.freshStaff(
        manager, operation.requesterId, payload.makerSessionId,
        payload.makerAccessGeneration as number, REQUEST_PERMISSIONS[kind],
      );
      if (maker.access_revision !== payload.makerAccessRevision || maker.session_version !== payload.makerSessionVersion) {
        throw new ForbiddenException('Stale requester access/session revision');
      }
      return;
    }

    if (action === 'approve' || action === 'reject') {
      if (!actor.userId || actor.userId === operation.requesterId) {
        throw new ForbiddenException('Requester cannot approve or reject');
      }
      const checker = await this.freshStaff(
        manager, actor.userId, actor.sessionId ?? '', actor.accessGeneration ?? 0, APPROVE_PERMISSIONS[kind],
      );
      void checker;
      return;
    }

    throw new ForbiddenException(`Unsupported finance operation action: ${action}`);
  }

  /** Kind-specific revalidation; facade MUST lock source rows before kernel.reserve. */
  async revalidate(manager: EntityManager, operation: AdminOperationRequest): Promise<void> {
    const payload = assertPayload(operation);
    // Checker must still hold the approve permission at execution time.
    if (operation.checkerId && !(await this.hasPermission(manager, operation.checkerId, APPROVE_PERMISSIONS[operation.kind]))) {
      throw new ForbiddenException('Checker no longer holds the approval permission');
    }

    if (operation.kind === FINANCE_REFUND_KIND) {
      const [refund] = await manager.query(
        'SELECT id, status, operation_id, amount, currency, transaction_id FROM refunds WHERE id = $1 FOR SHARE',
        [payload.refundId],
      );
      if (!refund || refund.operation_id !== operation.id || refund.status !== 'approved') {
        throw new ForbiddenException('Refund is not in an approved executable state');
      }
      const [tx] = await manager.query(
        'SELECT id, status, amount, currency FROM transactions WHERE id = $1 FOR SHARE',
        [refund.transaction_id],
      );
      if (!tx || tx.status !== 'completed') {
        throw new ForbiddenException('Source transaction is no longer completed');
      }
      if (String(tx.currency).toUpperCase() !== String(payload.currency).toUpperCase()) {
        throw new ForbiddenException('Refund currency mismatch');
      }
      const committed = await this.refundCommittedMinor(
        manager, refund.transaction_id, refund.id, String(payload.currency),
      );
      if (committed + BigInt(String(payload.amountMinor)) > this.majorToMinor(tx.amount, String(payload.currency))) {
        throw new ForbiddenException('Refund would exceed the transaction amount');
      }
      return;
    }

    if (operation.kind === FINANCE_PAYOUT_TRANSFER_KIND) {
      const [payout] = await manager.query(
        'SELECT id, provider_id, amount, currency, status, operation_id FROM payouts WHERE id = $1 FOR SHARE',
        [payload.payoutId],
      );
      if (!payout || payout.operation_id !== operation.id) {
        throw new ForbiddenException('Payout is not bound to this operation');
      }
      if (payout.status !== 'pending') {
        throw new ForbiddenException('Payout is no longer pending');
      }
      return;
    }

    if (operation.kind === FINANCE_PAYOUT_RELEASE_KIND) {
      // Eligibility (locks, gross entitlement, milestone state) is rechecked
      // by the facade inside the same transaction before creation.
      if (payload.sourceType !== 'order' && payload.sourceType !== 'booking') {
        throw new ForbiddenException('Invalid payout release source');
      }
      return;
    }

    throw new ForbiddenException('Unsupported finance operation kind');
  }

  private majorToMinor(amount: unknown, currency: string): bigint {
    const exponent = currencyExponent(String(currency));
    const text = String(amount);
    const [int, frac = ''] = text.split('.');
    const padded = (frac + '0'.repeat(exponent)).slice(0, exponent);
    if (/[1-9]/.test(frac.slice(exponent))) {
      throw new ForbiddenException('Transaction amount has excess precision');
    }
    return BigInt((int || '0') + padded || '0');
  }

  private async refundCommittedMinor(
    manager: EntityManager,
    transactionId: string,
    excludeRefundId: string,
    currency: string,
  ): Promise<bigint> {
    const rows = await manager.query(
      `SELECT COALESCE(SUM(amount),0) AS total FROM refunds
       WHERE transaction_id = $1 AND id <> $2 AND status IN ('pending_approval','approved','executing','unknown','succeeded')`,
      [transactionId, excludeRefundId],
    );
    // All refunds on one transaction share its currency (enforced at request time).
    return this.majorToMinor(rows[0]?.total ?? '0', currency);
  }

  async verifyOutcome(
    manager: EntityManager,
    operation: AdminOperationRequest,
    outcome: 'succeeded' | 'failed',
    evidence: unknown,
  ): Promise<void> {
    void manager;
    assertPayload(operation);
    const record = evidence as { outcome?: string; reference?: string } | null;
    if (!record || typeof record !== 'object') {
      throw new ForbiddenException('Verified outcome evidence is required');
    }
    const expected = outcome === 'succeeded' ? ['gateway_success', 'local_success'] : ['gateway_failed'];
    if (!expected.includes(String(record.outcome))) {
      throw new ForbiddenException('Outcome evidence does not prove the claimed result');
    }
    if (operation.externalReference && record.reference !== operation.externalReference) {
      throw new ForbiddenException('Outcome reference does not match the reserved operation reference');
    }
  }

  /** Stable hash helper for payload binding checks in facades/tests. */
  static payloadHash(payload: unknown): string {
    return canonicalPayloadHash(payload);
  }
}

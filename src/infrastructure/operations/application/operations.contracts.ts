import type { EntityManager } from 'typeorm';
import type { AdminOperationRequest } from '../domain/entities/admin-operation-request.entity';
import type { OperationStatus } from '../domain/operation-rules';

export const OPERATION_AUDIT = Symbol('OPERATION_AUDIT');
export const OPERATION_POLICY = Symbol('OPERATION_POLICY');

export type OperationAction = 'request' | 'approve' | 'reject' | 'cancel' | 'reserve' | 'claim' | 'complete' | 'reconcile' | 'expire' | 'consume';
export interface OperationActor { userId: string | null; requestId?: string; sessionId?: string; accessGeneration?: number; system?: boolean }

/** Deliberately narrow until the shared audit action enum/migration is ready. No no-op default. */
export interface OperationAudit {
  write(manager: EntityManager, event: {
    eventKey: string; actorId: string | null; requestId?: string;
    operationId: string; action: OperationAction; status: OperationStatus; version: number;
    reason: string;
  }): Promise<void>;
}

/**
 * Required owning-context adapter. Must validate current grants/step-up and command allowlists.
 * It must not do network I/O or take locks out of order (owner source first, operation second).
 * No permissive production implementation is provided by this kernel.
 */
export interface OperationPolicy {
  /** Optional owning-context source lock, always taken BEFORE an operation row lock. */
  beforeLock?(manager: EntityManager): Promise<void>;
  authorize(manager: EntityManager, action: OperationAction, operation: AdminOperationRequest, actor: OperationActor): Promise<void>;
  /** Recheck authoritative target version, immutable hash and source eligibility under caller-held source locks. */
  revalidate(manager: EntityManager, operation: AdminOperationRequest): Promise<void>;
  /** Verify an authoritative gateway/reconciliation result, not an HTTP acceptance or timeout. */
  verifyOutcome(manager: EntityManager, operation: AdminOperationRequest, outcome: 'succeeded' | 'failed', evidence: unknown): Promise<void>;
}

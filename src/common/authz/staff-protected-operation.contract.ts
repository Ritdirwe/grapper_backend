import type { EntityManager } from 'typeorm';

export const STAFF_PROTECTED_OPERATION_KERNEL = 'STAFF_PROTECTED_OPERATION_KERNEL';

export interface StaffProtectedChange {
  kind: 'staff.roles.set' | 'staff.permissions.set';
  actorId: string;
  /** Trusted durable session from the authenticated request; required for protected consumption. */
  actorSessionId?: string;
  actorAccessGeneration?: number;
  targetId: string;
  expectedRevision: number;
  reason: string;
  values: string[];
  operationId?: string;
}

export interface StaffProtectedOperationKernel {
  /**
   * Lock and consume an approved, unexpired, single-use operation in THIS transaction.
   * Bind the exact immutable change (including target, reason, revision and values),
   * recheck qualified distinct maker/checker and never accept a caller's approval flag.
   * Throw on absent, stale, replayed or mismatched approval. No adapter = fail closed.
   */
  assertAndConsume(manager: EntityManager, change: StaffProtectedChange): Promise<void>;
}

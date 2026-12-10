import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';

export type OperationStatus =
  | 'pending_approval' | 'approved' | 'executing' | 'succeeded'
  | 'rejected' | 'cancelled' | 'failed' | 'unknown' | 'expired';

/** Strict JSON only: never silently hash values differently from the persisted JSON. */
export function canonicalPayloadHash(value: unknown): string {
  const seen = new Set<object>();
  function canonical(input: unknown): string {
    if (input === null) return 'null';
    if (typeof input === 'string' || typeof input === 'boolean') return JSON.stringify(input);
    if (typeof input === 'number' && Number.isFinite(input) && !Object.is(input, -0)) {
      return JSON.stringify(input);
    }
    if (typeof input !== 'object' || seen.has(input)) {
      throw new BadRequestException('Operation payload must be finite, acyclic JSON');
    }
    if (!Array.isArray(input) && Object.getPrototypeOf(input) !== Object.prototype &&
      Object.getPrototypeOf(input) !== null) {
      throw new BadRequestException('Operation payload must use plain JSON objects');
    }
    seen.add(input);
    let result: string;
    if (Array.isArray(input)) {
      if (Object.keys(input).length !== input.length) throw new BadRequestException('Sparse JSON array');
      result = `[${input.map(canonical).join(',')}]`;
    } else {
      result = `{${Object.keys(input).sort().map(key => `${JSON.stringify(key)}:${canonical(input[key])}`).join(',')}}`;
    }
    seen.delete(input);
    return result;
  }
  const serialized = canonical(value);
  if (Buffer.byteLength(serialized) > 32768) throw new BadRequestException('Operation payload exceeds 32 KiB');
  return createHash('sha256').update(serialized).digest('hex');
}

const transitions: Record<OperationStatus, readonly OperationStatus[]> = {
  pending_approval: ['approved', 'rejected', 'cancelled', 'expired'],
  approved: ['executing', 'cancelled', 'expired'],
  executing: ['succeeded', 'failed', 'unknown'],
  unknown: ['succeeded', 'failed'],
  succeeded: [], rejected: [], cancelled: [], failed: [], expired: [],
};

export function assertOperationTransition(from: OperationStatus, to: OperationStatus): void {
  if (!transitions[from]?.includes(to)) throw new ConflictException(`Invalid operation transition: ${from} -> ${to}`);
}

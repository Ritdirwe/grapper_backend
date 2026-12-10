import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { requireTransaction } from './transaction';

@Injectable()
export class IdempotencyService {
  async reserve(
    manager: EntityManager, scope: string, key: string, payloadHash: string, operationId: string,
  ): Promise<{ operationId: string; replay: boolean }> {
    requireTransaction(manager);
    if (typeof scope !== 'string' || !scope.trim() || scope.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(scope) ||
      typeof key !== 'string' || !key || key.length > 200 || key.trim() !== key ||
      /[\u0000-\u001f\u007f]/.test(key)) throw new BadRequestException('Invalid idempotency scope/key');
    const keyHash = createHash('sha256').update(key).digest('hex');
    // PostgreSQL's unique-index arbitration waits for competing commits, without aborting this transaction.
    const inserted = await manager.query(
      `INSERT INTO idempotency_records(id, scope, key_hash, payload_hash, operation_id)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (scope,key_hash) DO NOTHING RETURNING operation_id`,
      [randomUUID(), scope, keyHash, payloadHash, operationId],
    );
    if (inserted.length) return { operationId, replay: false };
    const [existing] = await manager.query(
      'SELECT operation_id, payload_hash FROM idempotency_records WHERE scope=$1 AND key_hash=$2',
      [scope, keyHash],
    );
    if (!existing || existing.payload_hash !== payloadHash) {
      throw new ConflictException('Idempotency key is already bound to a different command');
    }
    return { operationId: existing.operation_id, replay: true };
  }
}

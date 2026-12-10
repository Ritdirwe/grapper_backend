import { EntityManager } from 'typeorm';

export function requireTransaction(manager: EntityManager): void {
  if (!manager.queryRunner?.isTransactionActive || manager.queryRunner.isReleased) {
    throw new Error('Operation writes require the caller active transaction');
  }
}

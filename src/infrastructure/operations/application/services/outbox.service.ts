import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { OutboxEvent } from '../../domain/entities/outbox-event.entity';
import { requireTransaction } from './transaction';

@Injectable()
export class OutboxService {
  async enqueueExecution(manager: EntityManager, operationId: string, externalReference: string): Promise<OutboxEvent> {
    requireTransaction(manager);
    const repository = manager.getRepository(OutboxEvent);
    return repository.save(repository.create({
      id: randomUUID(), operationId, topic: 'operation.execute',
      payload: { operationId, externalReference }, status: 'pending',
      leaseToken: null, leaseExpiresAt: null, attempts: 0,
    }));
  }
}

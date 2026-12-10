import { DynamicModule, Module, ModuleMetadata } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminOperationRequest } from './domain/entities/admin-operation-request.entity';
import { IdempotencyRecord } from './domain/entities/idempotency-record.entity';
import { OutboxEvent } from './domain/entities/outbox-event.entity';
import { GatewayEvent } from './domain/entities/gateway-event.entity';
import { AdminOperationService } from './application/services/admin-operation.service';
import { IdempotencyService } from './application/services/idempotency.service';
import { OutboxService } from './application/services/outbox.service';
import { StaffOperationApproval } from './domain/entities/staff-operation-approval.entity';

export const OPERATION_ENTITIES = [AdminOperationRequest, IdempotencyRecord, OutboxEvent, GatewayEvent, StaffOperationApproval];

/**
 * Intentionally not global and not registered in AppModule. Register required audit/policy
 * token providers explicitly; missing adapters cause Nest bootstrap to fail closed.
 */
@Module({})
export class OperationsModule {
  static register(adapters: Pick<ModuleMetadata, 'imports' | 'providers'>): DynamicModule {
    return {
      module: OperationsModule,
      imports: [TypeOrmModule.forFeature(OPERATION_ENTITIES), ...(adapters.imports || [])],
      providers: [IdempotencyService, OutboxService, AdminOperationService, ...(adapters.providers || [])],
      exports: [AdminOperationService],
    };
  }
}

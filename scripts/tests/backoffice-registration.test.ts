import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Global, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { staffOperationModuleRegistration } from '../../src/infrastructure/operations/staff-operation-module-registration';
import { StaffOperationService } from '../../src/common/authz/application/services/staff-operation.service';
import { STAFF_PROTECTED_OPERATION_KERNEL } from '../../src/common/authz/staff-protected-operation.contract';
import { AdminOperationService } from '../../src/infrastructure/operations/application/services/admin-operation.service';
import { OperationsModule } from '../../src/infrastructure/operations/operations.module';

// Resolves the production module graph without connecting, loading dotenv, or
// invoking application startup seeders. Database behavior is tested separately.
@Global()
@Module({
  providers: [{
    provide: DataSource, useValue: {
      entityMetadatas: [], options: { type: 'postgres' }, getRepository: () => ({}),
    },
  }],
  exports: [DataSource],
})
class NoConnectionSourceModule {}

@Global()
@Module({
  imports: [staffOperationModuleRegistration()],
  exports: [OperationsModule],
})
class OperationReexportProofModule {}

@Module({ imports: [NoConnectionSourceModule, OperationReexportProofModule] })
class RegistrationProofModule {}

test('staff-only kernel adapters and reexports resolve in Nest without a financial executor', async () => {
  const app = await NestFactory.createApplicationContext(RegistrationProofModule, { logger: false, abortOnError: false });
  try {
    assert.ok(app.get(AdminOperationService));
    assert.equal(app.get(STAFF_PROTECTED_OPERATION_KERNEL), app.get(StaffOperationService));
  } finally { await app.close(); }
});

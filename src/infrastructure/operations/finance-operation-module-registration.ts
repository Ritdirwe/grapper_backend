import { OperationsModule } from './operations.module';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { OPERATION_AUDIT, OPERATION_POLICY } from './application/operations.contracts';
import { FinancialOperationAuditAdapter } from './adapters/financial-operation-audit.adapter';
import { FinancialOperationPolicyService } from './adapters/financial-operation-policy.service';

/**
 * Finance kernel registration (Task 16 binding). Import in PaymentModule;
 * execution remains gated by FINANCIAL_EXECUTION_ENABLED in the facade.
 */
export function financeOperationModuleRegistration() {
  const registration = OperationsModule.register({
    imports: [AuditModule],
    providers: [
      FinancialOperationPolicyService,
      FinancialOperationAuditAdapter,
      { provide: OPERATION_POLICY, useExisting: FinancialOperationPolicyService },
      { provide: OPERATION_AUDIT, useExisting: FinancialOperationAuditAdapter },
    ],
  });
  return registration;
}

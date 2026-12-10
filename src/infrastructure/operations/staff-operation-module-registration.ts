import { OperationsModule } from './operations.module';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { OPERATION_AUDIT, OPERATION_POLICY } from './application/operations.contracts';
import { StaffOperationAuditAdapter } from './adapters/staff-operation-audit.adapter';
import { StaffOperationPolicyService } from '@common/authz/application/services/staff-operation-policy.service';
import { StaffOperationService } from '@common/authz/application/services/staff-operation.service';
import { STAFF_PROTECTED_OPERATION_KERNEL } from '@common/authz/staff-protected-operation.contract';

/** Import in AuthorizationModule; export its service/token for the admin controller. No HTTP/financial handlers. */
export function staffOperationModuleRegistration() {
  const registration = OperationsModule.register({
    imports: [AuditModule],
    providers: [
      StaffOperationPolicyService, StaffOperationAuditAdapter, StaffOperationService,
      { provide: OPERATION_POLICY, useExisting: StaffOperationPolicyService },
      { provide: OPERATION_AUDIT, useExisting: StaffOperationAuditAdapter },
      { provide: STAFF_PROTECTED_OPERATION_KERNEL, useExisting: StaffOperationService },
    ],
  });
  registration.exports = [
    ...(registration.exports || []), StaffOperationService, STAFF_PROTECTED_OPERATION_KERNEL,
  ];
  return registration;
}

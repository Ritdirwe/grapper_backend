import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PermissionDefinitionEntity } from '@common/authz/domain/entities/permission-definition.entity';
import { RolePermissionEntity } from '@common/authz/domain/entities/role-permission.entity';
import { RoleDefinitionEntity } from '@common/authz/domain/entities/role-definition.entity';
import { UserRoleAssignmentEntity } from '@common/authz/domain/entities/user-role-assignment.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { PermissionsService } from '@common/authz/application/services/permissions.service';
import { PermissionsGuard } from '@common/guards/permissions.guard';
import { StaffAccessService } from './application/services/staff-access.service';
import { StaffRoleDefinitionEntity } from './domain/entities/staff-role-definition.entity';
import { StaffRolePermissionEntity } from './domain/entities/staff-role-permission.entity';
import { StaffRoleAssignmentEntity } from './domain/entities/staff-role-assignment.entity';
import { StaffSecurityStateEntity } from './domain/entities/staff-security-state.entity';
import { StaffAccessGuard } from '@common/guards/staff-access.guard';
import { StaffPermissionsGuard } from '@common/guards/staff-permissions.guard';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { staffOperationModuleRegistration } from '@infrastructure/operations/staff-operation-module-registration';
import { OperationsModule } from '@infrastructure/operations/operations.module';

@Global()
@Module({
  imports: [
    AuditModule,
    staffOperationModuleRegistration(),
    TypeOrmModule.forFeature([
      PermissionDefinitionEntity,
      RolePermissionEntity,
      RoleDefinitionEntity,
      UserRoleAssignmentEntity,
      User,
      StaffRoleDefinitionEntity,
      StaffRolePermissionEntity,
      StaffRoleAssignmentEntity,
      StaffSecurityStateEntity,
    ]),
  ],
  providers: [PermissionsService, PermissionsGuard, StaffAccessService, StaffAccessGuard, StaffPermissionsGuard],
  exports: [PermissionsService, PermissionsGuard, StaffAccessService, StaffAccessGuard, StaffPermissionsGuard, OperationsModule],
})
export class AuthorizationModule {}

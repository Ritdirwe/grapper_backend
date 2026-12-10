import {
  Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { StaffAccessService } from '@common/authz/application/services/staff-access.service';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AdminStaffCommandDto, AdminStaffMfaRequirementDto, AdminStaffPermissionsDto, AdminStaffQueryDto, AdminStaffRolesDto,
} from '../application/dto/admin-staff.dto';
import { StaffManagementReadService } from '../application/services/staff-management-read.service';

interface StaffRequest { staff: VerifiedStaffContext; id: string }

@ApiTags('Staff access')
@ApiBearerAuth()
@Controller('admin/staff')
export class AdminStaffController {
  constructor(
    private readonly access: StaffAccessService,
    private readonly reads: StaffManagementReadService,
  ) {}

  @Get()
  @StaffPermissions('ops.staff.read')
  list(@Query() query: AdminStaffQueryDto) { return this.reads.list(query); }

  @Get('roles')
  @StaffPermissions('ops.staff.read')
  roles() { return this.reads.roles(); }

  @Get('permissions')
  @StaffPermissions('ops.staff.read')
  permissions() { return this.reads.permissions(); }

  @Put(':userId/roles')
  @SetMetadata('staff-step-up', true)
  @HttpCode(204)
  @StaffPermissions('ops.staff.roles.assign')
  setRoles(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffRolesDto, @Req() request: StaffRequest,
  ) {
    return this.access.setUserRoles({
      ...dto, userId, actorId: request.staff.userId, requestId: request.id,
      actorSessionId: request.staff.sessionId, actorAccessRevision: request.staff.accessRevision,
      actorSessionVersion: request.staff.sessionVersion,
      actorAccessGeneration: request.staff.accessGeneration,
    });
  }

  @Put('roles/:roleKey/permissions')
  @SetMetadata('staff-step-up', true)
  @HttpCode(204)
  @StaffPermissions('ops.staff.permissions.update')
  setPermissions(
    @Param('roleKey') roleKey: string,
    @Body() dto: AdminStaffPermissionsDto, @Req() request: StaffRequest,
  ) {
    return this.access.setRolePermissions({
      ...dto, roleKey, actorId: request.staff.userId, requestId: request.id,
      actorSessionId: request.staff.sessionId, actorAccessRevision: request.staff.accessRevision,
      actorSessionVersion: request.staff.sessionVersion,
      actorAccessGeneration: request.staff.accessGeneration,
    });
  }

  @Put(':userId/mfa-requirement')
  @SetMetadata('staff-step-up', true)
  @HttpCode(204)
  @StaffPermissions('ops.staff.roles.assign')
  setMfaRequirement(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffMfaRequirementDto, @Req() request: StaffRequest,
  ) {
    return this.access.setMfaRequirement({
      ...dto, userId, actorId: request.staff.userId, requestId: request.id,
      actorSessionId: request.staff.sessionId, actorAccessRevision: request.staff.accessRevision,
      actorSessionVersion: request.staff.sessionVersion,
      actorAccessGeneration: request.staff.accessGeneration,
    });
  }

  @Post(':userId/revoke-sessions')
  @SetMetadata('staff-step-up', true)
  @HttpCode(204)
  @StaffPermissions('ops.staff.sessions.revoke')
  revoke(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffCommandDto, @Req() request: StaffRequest,
  ) {
    return this.access.revokeSessions({
      ...dto, userId, actorId: request.staff.userId, requestId: request.id,
      actorSessionId: request.staff.sessionId, actorAccessRevision: request.staff.accessRevision,
      actorSessionVersion: request.staff.sessionVersion,
      actorAccessGeneration: request.staff.accessGeneration,
    });
  }
}

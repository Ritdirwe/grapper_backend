import {
  Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { StaffAccessService } from '@common/authz/application/services/staff-access.service';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AdminCreateStaffDto,
  AdminGlobalMfaPolicyDto,
  AdminStaffCommandDto, AdminStaffMfaRequirementDto, AdminStaffPermissionsDto, AdminStaffQueryDto,
  AdminStaffRolesDto, AdminStaffStatusDto, AdminUpdateStaffDto,
} from '../application/dto/admin-staff.dto';
import { StaffManagementReadService } from '../application/services/staff-management-read.service';
import { StaffLifecycleService } from '../application/services/staff-lifecycle.service';

interface StaffRequest { staff: VerifiedStaffContext; id: string }

@ApiTags('Staff access')
@ApiBearerAuth()
@Controller('admin/staff')
export class AdminStaffController {
  constructor(
    private readonly access: StaffAccessService,
    private readonly reads: StaffManagementReadService,
    private readonly lifecycle: StaffLifecycleService,
  ) {}

  @Get()
  @StaffPermissions('ops.staff.read')
  list(@Query() query: AdminStaffQueryDto) { return this.reads.list(query); }

  @Post()
  @HttpCode(201)
  @StaffPermissions('ops.staff.roles.assign')
  create(@Body() dto: AdminCreateStaffDto, @Req() request: StaffRequest) {
    return this.lifecycle.createStaff(dto, request.staff.userId, request.id);
  }

  @Put(':userId')
  @StaffPermissions('ops.staff.roles.assign')
  update(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminUpdateStaffDto,
    @Req() request: StaffRequest,
  ) {
    return this.lifecycle.updateStaff(userId, dto, request.staff.userId, request.id);
  }

  @Post(':userId/suspend')
  @HttpCode(200)
  @StaffPermissions('ops.staff.roles.assign')
  suspend(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffStatusDto,
    @Req() request: StaffRequest,
  ) {
    return this.lifecycle.suspendStaff(userId, dto, request.staff.userId, request.id);
  }

  @Post(':userId/activate')
  @HttpCode(200)
  @StaffPermissions('ops.staff.roles.assign')
  activate(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffStatusDto,
    @Req() request: StaffRequest,
  ) {
    return this.lifecycle.activateStaff(userId, dto, request.staff.userId, request.id);
  }

  @Delete(':userId')
  @HttpCode(204)
  @StaffPermissions('ops.staff.roles.assign')
  remove(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: AdminStaffStatusDto,
    @Req() request: StaffRequest,
  ) {
    return this.lifecycle.deleteStaff(userId, dto, request.staff.userId, request.id);
  }

  @Get('roles')
  @StaffPermissions('ops.staff.read')
  roles() { return this.reads.roles(); }

  @Get('permissions')
  @StaffPermissions('ops.staff.read')
  permissions() { return this.reads.permissions(); }

  @Get('mfa-policy')
  @StaffPermissions('ops.staff.read')
  async mfaPolicy() {
    return { globalMfaRequired: await this.access.isGlobalMfaRequired() };
  }

  @Put('mfa-policy')
  @StaffPermissions('ops.staff.roles.assign')
  setMfaPolicy(
    @Body() dto: AdminGlobalMfaPolicyDto,
    @Req() request: StaffRequest,
  ) {
    return this.access.setGlobalMfaRequired({
      actorId: request.staff.userId,
      required: dto.required,
      reason: dto.reason,
      requestId: request.id,
    });
  }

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

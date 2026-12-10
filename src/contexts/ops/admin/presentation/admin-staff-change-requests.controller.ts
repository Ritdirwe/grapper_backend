import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { StaffAccessGuard } from '@common/guards/staff-access.guard';
import { StaffPermissionsGuard } from '@common/guards/staff-permissions.guard';
import { StaffOperationService } from '@common/authz/application/services/staff-operation.service';
import type { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AdminStaffChangeApprovalDto, AdminStaffChangeRejectionDto, AdminStaffChangeRequestDto,
} from '../application/dto/admin-staff-change-requests.dto';

interface StaffRequest { staff: VerifiedStaffContext & { sessionId: string; accessGeneration: number }; id?: string }

@ApiTags('Staff change approvals')
@ApiBearerAuth()
@Controller('admin/staff/change-requests')
@UseGuards(StaffAccessGuard, StaffPermissionsGuard)
@StaffPermissions('ops.staff.read')
export class AdminStaffChangeRequestsController {
  constructor(private readonly operations: StaffOperationService) {}

  // The policy additionally checks the kind-specific roles.assign / permissions.update permission,
  // current owner membership and fresh durable MFA on every request, read and decision.
  @Post()
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  request(@Body() dto: AdminStaffChangeRequestDto, @Headers('idempotency-key') key: string, @Req() request: StaffRequest) {
    return this.operations.request(dto, key, this.actor(request));
  }

  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: StaffRequest) {
    return this.operations.detail(id, this.actor(request));
  }

  @Post(':id/approve')
  approve(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: AdminStaffChangeApprovalDto, @Req() request: StaffRequest) {
    return this.operations.decide(id, dto.expectedVersion, 'approve', this.actor(request));
  }

  @Post(':id/reject')
  reject(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: AdminStaffChangeRejectionDto, @Req() request: StaffRequest) {
    return this.operations.decide(id, dto.expectedVersion, 'reject', this.actor(request), dto.reason);
  }

  private actor(request: StaffRequest) {
    return {
      userId: request.staff.userId, sessionId: request.staff.sessionId,
      accessGeneration: request.staff.accessGeneration, requestId: request.id,
    };
  }
}

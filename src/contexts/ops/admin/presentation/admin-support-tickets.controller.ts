import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
  Req,
  ForbiddenException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '@common/guards/jwt-auth.guard';
import { PermissionsGuard } from '@common/guards/permissions.guard';
import { Permissions } from '@common/decorators/permissions.decorator';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { PERMISSIONS } from '@common/authz/permissions.enum';
import { AuthUser } from '@shared/types/auth-user.type';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AddSupportTicketMessageDto,
  AssignSupportTicketDto,
  EscalateSupportTicketDto,
  SupportTicketDetailResponseDto,
  SupportTicketListResponseDto,
  SupportTicketQueryDto,
  SupportTicketResponseDto,
  UpdateSupportTicketPriorityDto,
  UpdateSupportTicketStatusDto,
} from '../application/dto/support-ticket.dto';
import { SupportTicketService } from '../application/services/support-ticket.service';

@ApiTags('Admin Support Tickets')
@ApiBearerAuth()
@Controller('admin/support/tickets')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AdminSupportTicketsController {
  constructor(private readonly supportTicketService: SupportTicketService) {}

  @Get()
  @StaffPermissions('ops.support.ticket.read')
  @Permissions(PERMISSIONS.OPS_MODERATION_REPORT_READ)
  @ApiOperation({ summary: 'Get support tickets for admin queue management' })
  @ApiResponse({ status: 200, type: SupportTicketListResponseDto })
  async listTickets(@Query() query: SupportTicketQueryDto): Promise<SupportTicketListResponseDto> {
    return this.supportTicketService.listAdminTickets(query);
  }

  @Get(':id')
  @StaffPermissions('ops.support.ticket.read')
  @Permissions(PERMISSIONS.OPS_MODERATION_REPORT_READ)
  @ApiOperation({ summary: 'Get support ticket details with full message thread for admins' })
  @ApiResponse({ status: 200, type: SupportTicketDetailResponseDto })
  async getTicketDetail(@Param('id', new ParseUUIDPipe()) ticketId: string): Promise<SupportTicketDetailResponseDto> {
    return this.supportTicketService.getTicketDetailForAdmin(ticketId, true);
  }

  @Post(':id/messages')
  @StaffPermissions('ops.support.ticket.reply')
  @Permissions(PERMISSIONS.OPS_MODERATION_REPORT_RESOLVE)
  @ApiOperation({ summary: 'Reply to support ticket as admin' })
  @ApiResponse({ status: 200, type: SupportTicketDetailResponseDto })
  async addMessage(
    @CurrentUser() admin: AuthUser,
    @Param('id', new ParseUUIDPipe()) ticketId: string,
    @Body() dto: AddSupportTicketMessageDto,
    @Req() request: { staff: VerifiedStaffContext; id?: string },
  ): Promise<SupportTicketDetailResponseDto> {
    if (dto.isInternalNote && !request.staff.permissions.includes('ops.support.ticket.note')) {
      throw new ForbiddenException('Missing staff internal-note permission');
    }
    return this.supportTicketService.addMessageAsAdmin(admin.id, ticketId, dto, request.id);
  }

  @Put(':id/status')
  @StaffPermissions('ops.support.ticket.status.update')
  @Permissions(PERMISSIONS.OPS_MODERATION_REPORT_RESOLVE)
  @ApiOperation({ summary: 'Update support ticket status as admin' })
  @ApiResponse({ status: 200, type: SupportTicketResponseDto })
  async updateStatus(
    @CurrentUser() admin: AuthUser,
    @Param('id', new ParseUUIDPipe()) ticketId: string,
    @Body() dto: UpdateSupportTicketStatusDto,
    @Req() request: { id?: string },
  ): Promise<SupportTicketResponseDto> {
    return this.supportTicketService.updateTicketStatus(ticketId, dto, admin.id, request.id);
  }

  @Put(':id/assign')
  @StaffPermissions('ops.support.ticket.assign')
  @ApiOperation({ summary: 'Assign or unassign a support ticket to active staff' })
  @ApiResponse({ status: 200, type: SupportTicketResponseDto })
  async assignTicket(
    @CurrentUser() admin: AuthUser,
    @Param('id', new ParseUUIDPipe()) ticketId: string,
    @Body() dto: AssignSupportTicketDto,
    @Req() request: { id?: string },
  ): Promise<SupportTicketResponseDto> {
    return this.supportTicketService.assignTicket(ticketId, dto, admin.id, request.id);
  }

  @Post(':id/escalate')
  @StaffPermissions('ops.support.ticket.escalate')
  @ApiOperation({ summary: 'Escalate a support ticket (level and priority bump)' })
  @ApiResponse({ status: 200, type: SupportTicketResponseDto })
  async escalateTicket(
    @CurrentUser() admin: AuthUser,
    @Param('id', new ParseUUIDPipe()) ticketId: string,
    @Body() dto: EscalateSupportTicketDto,
    @Req() request: { id?: string },
  ): Promise<SupportTicketResponseDto> {
    return this.supportTicketService.escalateTicket(ticketId, dto, admin.id, request.id);
  }

  @Put(':id/priority')
  @StaffPermissions('ops.support.ticket.assign')
  @ApiOperation({ summary: 'Set support ticket priority' })
  @ApiResponse({ status: 200, type: SupportTicketResponseDto })
  async updatePriority(
    @CurrentUser() admin: AuthUser,
    @Param('id', new ParseUUIDPipe()) ticketId: string,
    @Body() dto: UpdateSupportTicketPriorityDto,
    @Req() request: { id?: string },
  ): Promise<SupportTicketResponseDto> {
    return this.supportTicketService.updateTicketPriority(ticketId, dto, admin.id, request.id);
  }
}

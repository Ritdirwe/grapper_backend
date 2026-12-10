import {
  Body,
  Controller,
  Get,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AdminService } from '../application/services/admin.service';
import { JwtAuthGuard } from '@common/guards/jwt-auth.guard';
import { PermissionsGuard } from '@common/guards/permissions.guard';
import { LegacyFinancialWriteGuard } from '@common/guards/legacy-financial-write.guard';
import { Permissions } from '@common/decorators/permissions.decorator';
import {
  AdminBookingListDto,
  AdminBookingsQueryDto,
  AdminReviewResponseDto,
  AdminReviewListDto,
  AdminReviewsQueryDto,
  AdminDisputeListDto,
  AdminPaymentListDto,
  AdminUpdateBookingStatusDto,
  ModerateReviewDto,
  ResolveDisputeAdminDto,
  SystemStatsDto,
} from '../application/dto/admin.dto';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PERMISSIONS } from '@common/authz/permissions.enum';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';

@ApiTags('Admin Moderation')
@ApiBearerAuth()
@Controller('moderation')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard/stats')
  @Permissions(PERMISSIONS.OPS_ADMIN_DASHBOARD_STATS_READ)
  @ApiOperation({ summary: 'Get global system statistics for admin dashboard' })
  @ApiResponse({ status: 200, type: SystemStatsDto })
  async getStats(): Promise<SystemStatsDto> {
    return this.adminService.getDashboardStats();
  }

  @Get('bookings')
  @Permissions(PERMISSIONS.OPS_ADMIN_BOOKING_LIST_READ)
  @ApiOperation({ summary: 'Get all bookings for admin monitoring' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiResponse({ status: 200, type: AdminBookingListDto })
  async getBookings(
    @Query() query?: AdminBookingsQueryDto,
  ): Promise<AdminBookingListDto> {
    return this.adminService.getBookings(query);
  }

  @Get('bookings/:id')
  @Permissions(PERMISSIONS.OPS_ADMIN_BOOKING_DETAIL_READ)
  @ApiOperation({ summary: 'Get booking detail with related transactions' })
  @ApiResponse({ status: 200 })
  async getBookingDetail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.adminService.getBookingDetail(id);
  }

  @Get('bookings/:id/timeline')
  @StaffPermissions('ops.admin.booking-detail.read')
  @ApiOperation({ summary: 'Get booking timeline (milestones and disputes)' })
  @ApiResponse({ status: 200 })
  async getBookingTimeline(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.adminService.getBookingTimeline(id, page ? parseInt(page, 10) : undefined, limit ? parseInt(limit, 10) : undefined);
  }

  @Get('bookings/:id/evidence')
  @StaffPermissions('ops.admin.booking-detail.read')
  @ApiOperation({ summary: 'Get booking evidence metadata for authorized staff' })
  @ApiResponse({ status: 200 })
  async listBookingEvidence(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.adminService.listBookingEvidence(id, page ? parseInt(page, 10) : undefined, limit ? parseInt(limit, 10) : undefined);
  }

  @Put('bookings/:id/status')
  @Permissions(PERMISSIONS.OPS_ADMIN_BOOKING_STATUS_UPDATE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Update booking status (moderation-safe actions only)' })
  @ApiResponse({ status: 204 })
  async updateBookingStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdminUpdateBookingStatusDto,
    @Req() request: { id?: string },
  ): Promise<void> {
    return this.adminService.updateBookingStatus(user.id, id, dto, request.id);
  }

  @Get('payments')
  @Permissions(PERMISSIONS.OPS_ADMIN_PAYMENT_LIST_READ)
  @ApiOperation({ summary: 'Get all transactions for admin monitoring' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiResponse({ status: 200, type: AdminPaymentListDto })
  async getPayments(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ): Promise<AdminPaymentListDto> {
    return this.adminService.getPayments(page, limit);
  }

  @Get('payments/summary')
  @Permissions(PERMISSIONS.OPS_ADMIN_PAYMENT_SUMMARY_READ)
  @ApiOperation({ summary: 'Get payment summary for selected period' })
  @ApiQuery({ name: 'period', required: false, enum: ['day', 'week', 'month'] })
  @ApiResponse({ status: 200 })
  async getPaymentSummary(
    @Query('period') period?: 'day' | 'week' | 'month',
  ): Promise<Record<string, unknown>> {
    return this.adminService.getPaymentSummary(period);
  }

  @Get('disputes')
  @Permissions(PERMISSIONS.OPS_ADMIN_DISPUTE_LIST_READ)
  @ApiOperation({ summary: 'Get all booking disputes for admin management' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiResponse({ status: 200, type: AdminDisputeListDto })
  async getDisputes(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('status') status?: string,
  ): Promise<AdminDisputeListDto> {
    return this.adminService.getDisputes(page, limit, status);
  }

  @Get('disputes/:id')
  @Permissions(PERMISSIONS.OPS_ADMIN_DISPUTE_DETAIL_READ)
  @ApiOperation({ summary: 'Get dispute detail with booking context' })
  @ApiResponse({ status: 200 })
  async getDisputeDetail(@Param('id') id: string): Promise<Record<string, unknown>> {
    return this.adminService.getDisputeDetail(id);
  }

  @Put('disputes/:id/resolve')
  @UseGuards(LegacyFinancialWriteGuard)
  @Permissions(PERMISSIONS.OPS_ADMIN_DISPUTE_RESOLVE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Resolve a dispute as admin' })
  @ApiResponse({ status: 204 })
  async resolveDispute(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ResolveDisputeAdminDto,
  ): Promise<void> {
    return this.adminService.resolveDispute(user.id, id, dto);
  }

  @Put('bookings/:id/force-refund')
  @UseGuards(LegacyFinancialWriteGuard)
  @Permissions(PERMISSIONS.OPS_ADMIN_BOOKING_FORCE_REFUND)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Force refund a booking and cancel it' })
  @ApiResponse({ status: 204 })
  async forceRefundBooking(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    // Defense in depth behind LegacyFinancialWriteGuard: status-only
    // "refunds" were removed; use the finance operation flow when enabled.
    void id;
    throw new ServiceUnavailableException(
      'Force refunds are disabled pending verified financial operations',
    );
  }

  @Put('services/:id/:action')
  @Permissions(PERMISSIONS.OPS_ADMIN_SERVICE_MODERATE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Manage service status (activate, deactivate, delete)' })
  @ApiResponse({ status: 204 })
  async manageService(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('action') action: 'activate' | 'deactivate' | 'delete',
  ) {
    return this.adminService.manageService(id, action, user.id);
  }

  @Delete('content/:type/:id')
  @Permissions(PERMISSIONS.OPS_ADMIN_CONTENT_DELETE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete global content by type and ID' })
  @ApiResponse({ status: 204 })
  async deleteContent(
    @CurrentUser() user: AuthUser,
    @Param('type') type: string,
    @Param('id') id: string,
  ) {
    return this.adminService.deleteContent(user.id, type, id);
  }

  @Get('reviews')
  @Permissions(PERMISSIONS.OPS_ADMIN_CONTENT_DELETE)
  @ApiOperation({ summary: 'Get reviews for admin moderation' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'reviewType', required: false })
  @ApiResponse({ status: 200, type: AdminReviewListDto })
  async getReviews(
    @Query() query: AdminReviewsQueryDto,
    @Req() request: { staff?: VerifiedStaffContext },
  ): Promise<AdminReviewListDto> {
    return this.adminService.getReviews(query, request.staff?.permissions ?? []);
  }

  @Put('reviews/:id/moderate')
  @StaffPermissions('ops.moderation.review.moderate')
  @ApiOperation({ summary: 'Hide, restore or remove a review (tombstone)' })
  @ApiResponse({ status: 200, type: AdminReviewResponseDto })
  async moderateReview(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ModerateReviewDto,
    @Req() request: { id?: string },
  ): Promise<AdminReviewResponseDto> {
    return this.adminService.moderateReview(id, dto, user.id, request.id);
  }

  @Delete('reviews/:id')
  @Permissions(PERMISSIONS.OPS_ADMIN_CONTENT_DELETE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a review during moderation' })
  @ApiResponse({ status: 204 })
  async deleteReview(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    return this.adminService.deleteContent(user.id, 'review', id);
  }
}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminFinanceReadService } from '../application/services/admin-finance-read.service';
import { PayoutEligibilityService } from '../application/services/payout-eligibility.service';
import { PayoutReleaseService } from '../application/services/payout-release.service';
import { PaymentService } from '../application/services/payment.service';
import { PaymentWebhookLogService } from '../application/services/payment-webhook-log.service';
import { PayoutReleaseSourceType } from '../domain/entities/payout-release.entity';
import {
  AdminFinanceSummaryQueryDto,
  AdminPayoutsQueryDto,
  AdminTransactionsQueryDto,
  AdminWebhookDeliveriesQueryDto,
  RectifyTransactionDto,
  ReviewWebhookDeliveryDto,
} from '../application/dto/admin-finance.dto';

/** Financial read models (Task 17): currency-partitioned, pending is never revenue. */
@ApiTags('Admin Finance')
@ApiBearerAuth()
@Controller('admin/finance')
export class AdminFinanceController {
  constructor(
    private readonly reads: AdminFinanceReadService,
    private readonly eligibility: PayoutEligibilityService,
    private readonly releases: PayoutReleaseService,
    private readonly payments: PaymentService,
    private readonly webhookLog: PaymentWebhookLogService,
  ) {}

  @Get('transactions')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'List transactions with currency-safe amounts' })
  listTransactions(@Query() query: AdminTransactionsQueryDto) {
    return this.reads.listTransactions(query);
  }

  @Get('transactions/:id')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Get transaction detail with source references' })
  getTransaction(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.reads.getTransactionDetail(id, request.staff?.permissions ?? []);
  }

  @Get('transactions/:id/gateway-verification')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Check the payment with its gateway without updating local records' })
  verifyTransaction(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.payments.checkGatewayPayment(id);
  }

  @Post('transactions/:id/rectify')
  @StaffPermissions('billing.admin.transaction.reconcile')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rectify an unsettled booking or order payment against live gateway verification' })
  rectifyTransaction(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RectifyTransactionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.rectifyTransaction(id, dto, { userId: user.id });
  }

  @Get('webhook-deliveries')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Review recent payment and payout webhook delivery metadata' })
  listWebhookDeliveries(@Query() query: AdminWebhookDeliveriesQueryDto) {
    return this.webhookLog.recent(query);
  }

  @Post('webhook-deliveries/:id/review')
  @StaffPermissions('billing.admin.transaction.reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark a webhook delivery as reviewed with optional note' })
  reviewWebhookDelivery(
    @Param('id') id: string,
    @Body() dto: ReviewWebhookDeliveryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.webhookLog.markReviewed(id, user.id, dto.note);
  }

  @Get('summary')
  @StaffPermissions('ops.admin.payment-summary.read')
  @ApiOperation({ summary: 'Per-currency captured/refunded/pending/failed summary' })
  getSummary(@Query() query: AdminFinanceSummaryQueryDto) {
    return this.reads.getSummary(query);
  }

  @Get('payout-releases/discrepancies')
  @StaffPermissions('billing.payout.release.read.admin')
  @ApiOperation({ summary: 'Historical payout-release discrepancy report (read-only)' })
  async discrepancies() {
    const rows = await this.eligibility.discrepancyReport();
    return { data: rows, meta: { total: rows.length } };
  }

  @Get('payout-releases')
  @StaffPermissions('billing.payout.release.read.admin')
  @ApiOperation({ summary: 'List payout releases in the staff workspace' })
  listReleases(
    @Query('providerId', new ParseUUIDPipe({ optional: true })) providerId?: string,
    @Query('sourceType', new ParseEnumPipe(PayoutReleaseSourceType, { optional: true })) sourceType?: PayoutReleaseSourceType,
    @Query('sourceId', new ParseUUIDPipe({ optional: true })) sourceId?: string,
  ) {
    return this.releases.listReleasesAdmin({ providerId, sourceType, sourceId });
  }

  @Get('payouts')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'List admin payouts with masked destinations' })
  listPayouts(@Query() query: AdminPayoutsQueryDto) {
    return this.reads.listPayouts(query);
  }

  @Get('payouts/:id')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Get admin payout detail with masked destination' })
  getPayout(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.reads.getPayoutDetail(id);
  }
}

import {
  Controller, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { FinancialOperationsService, FinanceActor } from '../application/services/financial-operations.service';

function actorOf(user: AuthUser, request: { staff?: VerifiedStaffContext; id?: string }): FinanceActor {
  const staff = request.staff as (VerifiedStaffContext & { sessionId?: string; accessGeneration?: number }) | undefined;
  return {
    userId: user.id,
    sessionId: staff?.sessionId,
    accessGeneration: staff?.accessGeneration,
    accessRevision: staff?.accessRevision,
    sessionVersion: staff?.sessionVersion,
    requestId: request.id,
  };
}

/**
 * Administrative payout processing (Task 22). Requests enter maker-checker
 * through the operation kernel; execution is env-gated in the facade and
 * claims are single-winner by kernel lease + payout CAS.
 */
@ApiTags('Admin Payouts')
@ApiBearerAuth()
@Controller('admin/finance/payouts')
export class AdminPayoutsController {
  constructor(private readonly finance: FinancialOperationsService) {}

  @Post(':id/process-request')
  @StaffPermissions('billing.admin.payout.request')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Request payout processing (maker-checker via operation kernel)' })
  async requestProcessing(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('idempotency-key') idempotencyKey: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    const { operation, payout } = await this.finance.requestPayoutTransfer(
      id, actorOf(user, request), idempotencyKey ?? '',
    );
    return {
      payoutId: payout.id,
      operation: { id: operation.id, status: operation.status, version: operation.version },
    };
  }
}

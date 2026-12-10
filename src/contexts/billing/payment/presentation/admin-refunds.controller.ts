import {
  Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { FinancialOperationsService, FinanceActor } from '../application/services/financial-operations.service';
import {
  DecideFinanceOperationDto,
  RequestPayoutReleaseDto,
  RequestRefundDto,
} from '../application/dto/admin-finance.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AdminOperationRequest } from '@infrastructure/operations/domain/entities/admin-operation-request.entity';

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
 * Billing-owned refunds and generic finance-operation approvals (Tasks 19-20).
 * Decisions never move money; execution is env-gated in the facade.
 */
@ApiTags('Admin Refunds')
@ApiBearerAuth()
@Controller('admin/finance')
export class AdminRefundsController {
  constructor(
    private readonly finance: FinancialOperationsService,
    @InjectRepository(AdminOperationRequest)
    private readonly operationRepository: Repository<AdminOperationRequest>,
  ) {}

  @Post('refunds/request')
  @StaffPermissions('billing.admin.refund.request')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Request a refund (maker-checker via operation kernel)' })
  async requestRefund(
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestRefundDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    const { refund, operation } = await this.finance.requestRefund(
      dto, actorOf(user, request), idempotencyKey ?? '',
    );
    return { refund, operation: { id: operation.id, status: operation.status, version: operation.version } };
  }

  @Get('refunds')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'List refunds' })
  listRefunds(@Query('status') status?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.finance.listRefunds({
      status,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('refunds/:id')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Get refund detail' })
  getRefund(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.finance.getRefund(id);
  }

  @Post('refunds/:id/approve')
  @StaffPermissions('billing.admin.refund.approve')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve a refund request (checker, cannot be requester)' })
  approveRefund(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: DecideFinanceOperationDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.finance.decideRefund(id, 'approve', dto.expectedVersion, actorOf(user, request), dto.reason);
  }

  @Post('refunds/:id/reject')
  @StaffPermissions('billing.admin.refund.approve')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a refund request' })
  rejectRefund(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: DecideFinanceOperationDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.finance.decideRefund(id, 'reject', dto.expectedVersion, actorOf(user, request), dto.reason);
  }

  @Post('payout-releases/request')
  @StaffPermissions('billing.admin.payout.request')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Request a payout release (maker-checker via operation kernel)' })
  async requestRelease(
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestPayoutReleaseDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    const { operation } = await this.finance.requestPayoutRelease(dto, actorOf(user, request), idempotencyKey ?? '');
    return { operation: { id: operation.id, status: operation.status, version: operation.version } };
  }

  @Get('operations/:id')
  @StaffPermissions('billing.admin.transaction.read')
  @ApiOperation({ summary: 'Get finance operation status (payload session bindings redacted)' })
  async getOperation(@Param('id', new ParseUUIDPipe()) id: string) {
    const operation = await this.operationRepository.findOne({ where: { id } });
    if (!operation) {
      return { id, status: 'not_found' };
    }
    const { makerSessionId: _a, makerAccessGeneration: _b, makerAccessRevision: _c, makerSessionVersion: _d, ...safePayload } = operation.payload as any;
    return {
      id: operation.id,
      kind: operation.kind,
      status: operation.status,
      version: operation.version,
      targetType: operation.targetType,
      targetId: operation.targetId,
      reason: operation.reason,
      payload: safePayload,
      expiresAt: operation.expiresAt,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
    };
  }

  @Post('operations/:id/approve')
  @StaffPermissions('ops.admin.operation.read')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve a finance operation (kind-specific permission enforced by policy)' })
  approveOperation(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: DecideFinanceOperationDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.finance.decideOperation(id, 'approve', dto.expectedVersion, actorOf(user, request), dto.reason);
  }

  @Post('operations/:id/reject')
  @StaffPermissions('ops.admin.operation.read')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a finance operation' })
  rejectOperation(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: DecideFinanceOperationDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.finance.decideOperation(id, 'reject', dto.expectedVersion, actorOf(user, request), dto.reason);
  }

  @Post('operations/:id/execute')
  @StaffPermissions('ops.admin.operation.read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Execute an approved finance operation (env-gated)' })
  async executeOperation(@Param('id', new ParseUUIDPipe()) id: string) {
    await this.finance.executeOperation(id);
    return { id, executed: true };
  }
}


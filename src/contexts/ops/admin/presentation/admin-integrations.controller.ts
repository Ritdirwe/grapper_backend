import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminIntegrationsService } from '../application/services/admin-integrations.service';

export class AdminIntegrationsQueryDto {
  @ApiProperty({ required: false, enum: ['gateway_event', 'outbox_event'] })
  @IsIn(['gateway_event', 'outbox_event'])
  @IsOptional()
  kind?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  status?: string;

  @ApiProperty({ required: false, example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiProperty({ required: false, example: 20 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;
}

/**
 * Integration delivery evidence (Task 29). Retries are server-gated:
 * receipts are evidence only, and outbox requeue never bypasses approval
 * or re-issues an uncertain financial outcome.
 */
@ApiTags('Admin Integrations')
@ApiBearerAuth()
@Controller('admin/integrations')
export class AdminIntegrationsController {
  constructor(private readonly integrations: AdminIntegrationsService) {}

  @Get('events')
  @StaffPermissions('ops.integration.event.read')
  @ApiOperation({ summary: 'List sanitized gateway/outbox delivery evidence' })
  list(@Query() query: AdminIntegrationsQueryDto) {
    return this.integrations.listEvents(query);
  }

  @Get('events/:kind/:id')
  @StaffPermissions('ops.integration.event.read')
  @ApiOperation({ summary: 'Get one integration event with retry eligibility' })
  get(@Param('kind') kind: string, @Param('id') id: string) {
    return this.integrations.getEvent(kind, id);
  }

  @Post('events/:kind/:id/retry')
  @StaffPermissions('ops.integration.event.retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Requeue an eligible stuck outbox event (guarded, audited)' })
  retry(
    @CurrentUser() user: AuthUser,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Body() _dto: Record<string, unknown>,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.integrations.retryEvent(kind, id, {
      userId: user.id,
      requestId: request.id,
    });
  }
}

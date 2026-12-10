import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AdminFlaggedQueryDto,
  CreateAccountRiskFlagDto,
  ResolveAccountRiskFlagDto,
} from '../application/dto/admin-flagged.dto';
import { AccountRiskFlagsService } from '../application/services/account-risk-flags.service';

/** Account risk flags over the staff boundary. Flags never alter strikes. */
@ApiTags('Admin Flagged Accounts')
@ApiBearerAuth()
@Controller('admin/flagged')
export class AdminFlaggedController {
  constructor(private readonly flags: AccountRiskFlagsService) {}

  @Get()
  @StaffPermissions('ops.admin.flag.read')
  @ApiOperation({ summary: 'List account risk flags (paginated)' })
  list(
    @Query() query: AdminFlaggedQueryDto,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.flags.listFlags(query, request.staff?.permissions ?? []);
  }

  @Get(':id')
  @StaffPermissions('ops.admin.flag.read')
  @ApiOperation({ summary: 'Get account risk flag detail' })
  detail(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.flags.getFlagDetail(id, request.staff?.permissions ?? []);
  }

  @Post()
  @StaffPermissions('ops.user-strike.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create an account risk flag' })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateAccountRiskFlagDto,
    @Req() request: { id?: string },
  ) {
    return this.flags.createFlag(dto, { userId: user.id, requestId: request.id });
  }

  @Post(':id/resolve')
  @StaffPermissions('ops.user-strike.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resolve an account risk flag (strikes unchanged)' })
  resolve(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ResolveAccountRiskFlagDto,
    @Req() request: { id?: string },
  ) {
    return this.flags.resolveFlag(id, dto, { userId: user.id, requestId: request.id });
  }
}

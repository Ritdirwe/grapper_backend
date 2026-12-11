import {
  Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, SetMetadata,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminWaitlistService } from '../application/services/admin-waitlist.service';
import { AdminCreateWaitlistEntryDto, AdminWaitlistQueryDto } from '../application/dto/admin-waitlist.dto';

/**
 * Administrative waitlist management (staff boundary enforced globally).
 * Reads require the waitlist read capability; conversion creates or links
 * the user/provider account and requires the convert capability plus a
 * fresh MFA step-up.
 */
@ApiTags('Admin Waitlist')
@ApiBearerAuth()
@Controller('admin/waitlist')
export class AdminWaitlistController {
  constructor(private readonly waitlist: AdminWaitlistService) {}

  @Get()
  @StaffPermissions('ops.admin.waitlist.read')
  @ApiOperation({ summary: 'List waitlist entries (server-filtered, paginated)' })
  list(@Query() query: AdminWaitlistQueryDto) {
    return this.waitlist.listEntries(query);
  }

  @Post()
  @StaffPermissions('ops.admin.waitlist.create')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a waitlist entry from the admin (uniqueness rules shared with public registration)' })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: AdminCreateWaitlistEntryDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.waitlist.createEntry(dto, { userId: user.id, requestId: request.id });
  }

  @Get(':id')
  @StaffPermissions('ops.admin.waitlist.read')
  @ApiOperation({ summary: 'Get waitlist entry detail (no password material)' })
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.waitlist.getEntryDetail(id);
  }

  @Post(':id/convert')
  @StaffPermissions('ops.admin.waitlist.convert')
  @SetMetadata('staff-step-up', true)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Convert a waitlisted entry into its user/provider account (idempotent, audited)' })
  convert(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.waitlist.convertEntry(id, { userId: user.id, requestId: request.id });
  }
}

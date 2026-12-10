import { Body, Controller, Get, Put, Req, SetMetadata } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminSettingsService } from '../application/services/admin-settings.service';
import { UpdateGeneralSettingsDto } from '../application/dto/admin-settings.dto';

/**
 * Allowlisted general operational settings (Task 25). Secrets and arbitrary
 * environment edits are deliberately not reachable here.
 */
@ApiTags('Admin Settings')
@ApiBearerAuth()
@Controller('admin/settings')
export class AdminSettingsController {
  constructor(private readonly settings: AdminSettingsService) {}

  @Get('general')
  @StaffPermissions('ops.admin.settings.read')
  @ApiOperation({ summary: 'List effective general settings with versions and defaults' })
  getGeneral() {
    return this.settings.getEffective();
  }

  @Put('general')
  @StaffPermissions('ops.admin.settings.update')
  @SetMetadata('staff-step-up', true)
  @ApiOperation({ summary: 'Update allowlisted general settings (version-checked, reasoned, audited)' })
  updateGeneral(
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateGeneralSettingsDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.settings.update(dto.values, dto.expectedVersions, dto.reason, {
      userId: user.id,
      requestId: request.id,
    });
  }
}

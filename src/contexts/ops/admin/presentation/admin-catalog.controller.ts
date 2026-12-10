import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminServiceCatalogQueryDto, ModerateContentDto } from '../application/dto/admin-catalog.dto';
import { AdminCatalogReadService } from '../application/services/admin-catalog-read.service';

/** Global administrative service catalogue (staff boundary enforced globally). */
@ApiTags('Admin Catalogue')
@ApiBearerAuth()
@Controller('admin/catalog')
export class AdminCatalogController {
  constructor(private readonly catalog: AdminCatalogReadService) {}

  @Get('services')
  @StaffPermissions('ops.admin.service-list.read')
  @ApiOperation({ summary: 'List all services for administration (paginated)' })
  listServices(@Query() query: AdminServiceCatalogQueryDto) {
    return this.catalog.listServices(query);
  }

  @Get('services/:id')
  @StaffPermissions('ops.admin.service-list.read')
  @ApiOperation({ summary: 'Get service detail for administration' })
  getService(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.catalog.getServiceDetail(id, request.staff?.permissions ?? []);
  }

  @Put('services/:id/moderate')
  @StaffPermissions('ops.admin.service.moderate')
  @ApiOperation({ summary: 'Hide, restore, remove or archive a service' })
  moderateService(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ModerateContentDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.catalog.moderate('service', id, dto, {
      userId: user.id, requestId: request.id, permissions: request.staff?.permissions ?? [],
    });
  }
}

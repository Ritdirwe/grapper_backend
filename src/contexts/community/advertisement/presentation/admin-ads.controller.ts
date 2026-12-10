import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminAdsService } from '../application/services/admin-ads.service';
import { AdminAdsQueryDto, ReviewAdDto, SetAdStatusDto } from '../application/dto/admin-ads.dto';

/** Global advertising administration (staff boundary enforced globally). */
@ApiTags('Admin Ads')
@ApiBearerAuth()
@Controller('admin/ads')
export class AdminAdsController {
  constructor(private readonly ads: AdminAdsService) {}

  @Get()
  @StaffPermissions('ops.admin.ads.read')
  @ApiOperation({ summary: 'List all advertisements for administration (paginated, server-filtered)' })
  listAds(
    @Query() query: AdminAdsQueryDto,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.ads.listAds(query, request.staff?.permissions ?? []);
  }

  @Get(':id')
  @StaffPermissions('ops.admin.ads.read')
  @ApiOperation({ summary: 'Get advertisement detail with advertiser, review state and actual counters' })
  getAd(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.ads.getAdDetail(id, request.staff?.permissions ?? []);
  }

  @Post(':id/review')
  @StaffPermissions('ops.admin.ads.review')
  @ApiOperation({ summary: 'Approve or reject a pending advertisement (version-checked, reasoned, audited)' })
  reviewAd(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ReviewAdDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.ads.reviewAd(id, dto, {
      userId: user.id,
      requestId: request.id,
      permissions: request.staff?.permissions ?? [],
    });
  }

  @Put(':id/status')
  @StaffPermissions('ops.admin.ads.status.update')
  @ApiOperation({ summary: 'Pause, resume or end an advertisement (version-checked, reasoned, audited)' })
  setStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SetAdStatusDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.ads.setStatus(id, dto, {
      userId: user.id,
      requestId: request.id,
      permissions: request.staff?.permissions ?? [],
    });
  }
}

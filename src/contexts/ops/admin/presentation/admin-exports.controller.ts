import {
  Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Req, Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
type CsvDownloadResponse = {
  header: (name: string, value: string) => CsvDownloadResponse;
  code: (status: number) => CsvDownloadResponse;
  send: (payload: string) => unknown;
};
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminExportService } from '../application/services/admin-export.service';
import { CreateExportDto } from '../application/dto/admin-export.dto';

function actorOf(user: AuthUser, request: { staff?: VerifiedStaffContext; id?: string }) {
  return {
    userId: user.id,
    requestId: request.id,
    permissions: request.staff?.permissions ?? [],
  };
}

/**
 * Bounded, audited, expiring exports (Task 27). Creation requires the
 * entity permission; status and download are owner-scoped and downloads
 * re-check the caller's current permission.
 */
@ApiTags('Admin Exports')
@ApiBearerAuth()
@Controller('admin/exports')
export class AdminExportsController {
  constructor(private readonly exportsService: AdminExportService) {}

  @Post()
  @StaffPermissions('ops.reporting.export.request')
  @ApiOperation({ summary: 'Create a bounded CSV export for an allowlisted entity' })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateExportDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.exportsService.createExport(dto.entity, dto.filters ?? {}, actorOf(user, request));
  }

  @Get()
  @StaffPermissions('ops.reporting.export.request')
  @ApiOperation({ summary: 'List my export jobs' })
  list(@CurrentUser() user: AuthUser, @Req() request: { staff?: VerifiedStaffContext; id?: string }) {
    return this.exportsService.listMyExports(actorOf(user, request));
  }

  @Get(':id')
  @StaffPermissions('ops.reporting.export.request')
  @ApiOperation({ summary: 'Get my export job status' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.exportsService.getExport(id, actorOf(user, request));
  }

  @Get(':id/download')
  @StaffPermissions('ops.reporting.export.download')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({ summary: 'Download my export (permission re-checked, audited, expires)' })
  async download(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
    @Res() response: CsvDownloadResponse,
  ) {
    const { content, filename } = await this.exportsService.downloadExport(id, actorOf(user, request));
    response.header('Content-Disposition', `attachment; filename="${filename}"`).code(200).send(content);
  }
}

import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminIncidentsService } from '../application/services/admin-incidents.service';
import { AdminIncidentsQueryDto, TransitionIncidentDto } from '../application/dto/admin-incidents.dto';

/** Grouped incident telemetry (Task 28); acknowledgement is not a code fix. */
@ApiTags('Admin Incidents')
@ApiBearerAuth()
@Controller('admin/incidents')
export class AdminIncidentsController {
  constructor(private readonly incidents: AdminIncidentsService) {}

  @Get()
  @StaffPermissions('ops.incident.read')
  @ApiOperation({ summary: 'List grouped incidents (sanitized, paginated)' })
  list(@Query() query: AdminIncidentsQueryDto) {
    return this.incidents.listIncidents(query);
  }

  @Get(':id')
  @StaffPermissions('ops.incident.read')
  @ApiOperation({ summary: 'Get incident detail with recent occurrences' })
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.incidents.getIncident(id);
  }

  @Patch(':id')
  @StaffPermissions('ops.incident.acknowledge')
  @ApiOperation({ summary: 'Acknowledge or resolve an incident with a note (audited)' })
  transition(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: TransitionIncidentDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.incidents.transition(id, dto.action, dto.note, {
      userId: user.id,
      requestId: request.id,
    });
  }
}

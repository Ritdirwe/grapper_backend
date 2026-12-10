import { Controller, Get, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import { AdminWorkloadService } from '../application/services/admin-workload.service';

/**
 * Operations workload (Task 26). The endpoint itself requires dashboard
 * access; each queue is further capability-filtered in the service.
 */
@ApiTags('Admin Dashboard')
@ApiBearerAuth()
@Controller('admin/dashboard')
export class AdminDashboardController {
  constructor(private readonly workload: AdminWorkloadService) {}

  @Get('operations')
  @StaffPermissions('ops.admin.overview.read')
  @ApiOperation({ summary: 'Capability-filtered operations queues with counts and oldest timestamps' })
  getOperations(@Req() request: { staff?: VerifiedStaffContext }) {
    return this.workload.getWorkload(request.staff?.permissions ?? []);
  }
}

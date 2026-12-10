import { Controller, Get, Req, SetMetadata } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';

@ApiTags('Staff access')
@ApiBearerAuth()
@Controller('admin/me')
export class AdminMeController {
  @Get()
  @StaffPermissions()
  @SetMetadata('staff-context-only', true)
  me(@Req() request: { staff: VerifiedStaffContext }) {
    const { userId, roles, permissions, accessRevision, sessionVersion, requiresMfa } = request.staff;
    return { userId, roles, permissions, accessRevision, sessionVersion, requiresMfa };
  }
}

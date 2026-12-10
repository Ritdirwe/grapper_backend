import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Permissions } from '@common/decorators/permissions.decorator';
import { PERMISSIONS } from '@common/authz/permissions.enum';
import { AdminUserContextService } from '../application/services/admin-user-context.service';

class UserContextQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 20;
}

/** Connected account context: activity and case references for one user. */
@ApiTags('Admin User Context')
@ApiBearerAuth()
@Controller('admin/users')
export class AdminUserContextController {
  constructor(private readonly context: AdminUserContextService) {}

  @Get(':userId/activity')
  @Permissions(PERMISSIONS.OPS_USER_MANAGEMENT_READ)
  @ApiOperation({ summary: 'Get authentication and audit activity for a user' })
  activity(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Query() query: UserContextQueryDto,
  ) {
    return this.context.activity(userId, query);
  }

  @Get(':userId/cases')
  @Permissions(PERMISSIONS.OPS_USER_MANAGEMENT_READ)
  @ApiOperation({ summary: 'Get support tickets and bookings linked to a user' })
  cases(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Query() query: UserContextQueryDto,
  ) {
    return this.context.cases(userId, query);
  }
}

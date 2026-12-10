import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { StaffAccessService } from '@common/authz/application/services/staff-access.service';
import { STAFF_PERMISSIONS } from '@common/authz/staff-permissions.catalogue';
import { STAFF_PERMISSIONS_META_KEY } from '@common/decorators/staff-permissions.decorator';
import { reloadVerifiedStaff } from './staff-access.guard';

@Injectable()
export class StaffPermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: StaffAccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const staff = await reloadVerifiedStaff(context.switchToHttp().getRequest(), this.access);
    const required = this.reflector.getAllAndOverride<string[]>(STAFF_PERMISSIONS_META_KEY, [
      context.getHandler(), context.getClass(),
    ]);
    if (!required?.length || required.some(permission =>
      !(STAFF_PERMISSIONS as readonly string[]).includes(permission) ||
      !staff.permissions.includes(permission))) {
      throw new ForbiddenException('Missing explicit staff permission');
    }
    return true;
  }
}

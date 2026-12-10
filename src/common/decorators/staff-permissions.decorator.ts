import { SetMetadata } from '@nestjs/common';
import { StaffPermission } from '@common/authz/staff-permissions.catalogue';

export const STAFF_PERMISSIONS_META_KEY = 'staff-permissions';
export const StaffPermissions = (...permissions: StaffPermission[]) =>
  SetMetadata(STAFF_PERMISSIONS_META_KEY, permissions);

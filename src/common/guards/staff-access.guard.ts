import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { StaffAccessService, StaffContext } from '@common/authz/application/services/staff-access.service';
import { VERIFIED_STAFF_SESSION } from '@shared/contracts/staff-session.contract';

/** The marker is set only by the dedicated, durable staff-session authentication boundary. */
export async function reloadVerifiedStaff(
  request: {
    [VERIFIED_STAFF_SESSION]?: boolean;
    staff?: StaffContext;
  },
  access: StaffAccessService,
): Promise<StaffContext> {
  const session = request.staff;
  if (request[VERIFIED_STAFF_SESSION] !== true || !session?.userId ||
    !Number.isSafeInteger(session.accessRevision) || session.accessRevision < 1 ||
    !Number.isSafeInteger(session.sessionVersion) || session.sessionVersion < 1) {
    throw new ForbiddenException('A verified staff session is required');
  }
  const staff = await access.getContext(session.userId, {
    accessRevision: session.accessRevision,
    sessionVersion: session.sessionVersion,
  });
  if (staff.requiresMfa) throw new ForbiddenException('Staff MFA verification is required');
  request.staff = { ...session, ...staff };
  return staff;
}

@Injectable()
export class StaffAccessGuard implements CanActivate {
  constructor(private readonly access: StaffAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await reloadVerifiedStaff(context.switchToHttp().getRequest(), this.access);
    return true;
  }
}

import {
  CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_META_KEY } from '@common/decorators/permissions.decorator';
import { STAFF_PERMISSIONS } from '@common/authz/staff-permissions.catalogue';
import {
  STAFF_SESSION_AUTHENTICATOR, StaffSessionAuthenticator, VERIFIED_STAFF_SESSION,
} from '@shared/contracts/staff-session.contract';

/** Boundary for old and new admin routes; ordinary business JWTs are insufficient. */
@Injectable()
export class BackofficeBoundaryGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(STAFF_SESSION_AUTHENTICATOR)
    private readonly sessions: StaffSessionAuthenticator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    // The dedicated auth controller validates its own restricted challenges.
    // This marker must never be placed on a business/admin resource controller.
    if (this.reflector.getAllAndOverride<boolean>('staff-auth-entry', targets)) return true;
    const legacy = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_META_KEY, targets) || [];
    const explicit = this.reflector.getAllAndOverride<string[]>('staff-permissions', targets);
    const roles = this.reflector.getAllAndOverride<string[]>('roles', targets) || [];
    const paths = [Reflect.getMetadata(PATH_METADATA, context.getClass()) || ''].flat();
    const administrative = explicit !== undefined ||
      paths.some(path => /(^|\/)admin(\/|$)/.test(path)) ||
      roles.includes('admin') || legacy.some(isAdministrativePermission);
    if (!administrative) return true;

    const request = context.switchToHttp().getRequest();
    const authorization = request.headers?.authorization;
    if (typeof authorization !== 'string' || !/^Bearer \S+$/i.test(authorization)) {
      throw new UnauthorizedException('An MFA-authenticated staff session is required');
    }
    const staff = await this.sessions.authenticateAccessToken(authorization.slice(7));
    if (staff.requiresMfa) throw new ForbiddenException('Staff MFA is required');
    if (this.reflector.getAllAndOverride<boolean>('staff-step-up', targets)) {
      const verifiedAt = Date.parse(staff.mfaVerifiedAt || '');
      const age = Date.now() - verifiedAt;
      if (!Number.isFinite(age) || age < 0 || age > 5 * 60 * 1000) {
        throw new ForbiddenException('Recent staff MFA step-up is required');
      }
    }
    const required = explicit ?? legacy;
    // Unmapped legacy permissions/routes fail closed, including the old
    // business-role matrix and privileged role assignment endpoints.
    const contextOnly = explicit?.length === 0 &&
      this.reflector.getAllAndOverride<boolean>('staff-context-only', targets) === true;
    if ((!required.length && !contextOnly) || required.some(permission =>
      !(STAFF_PERMISSIONS as readonly string[]).includes(permission) ||
      !staff.permissions.includes(permission))) {
      throw new ForbiddenException('Missing bounded staff permission');
    }
    request.staff = staff;
    request[VERIFIED_STAFF_SESSION] = true;
    request.user = { id: staff.userId };
    return true;
  }
}

export function isAdministrativePermission(permission: string): boolean {
  return (
    (permission.startsWith('ops.') &&
      permission !== 'ops.analytics.self' &&
      permission !== 'ops.moderation.report.create') ||
    permission.startsWith('billing.admin.') ||
    permission.endsWith('.admin') ||
    permission === 'billing.plan.manage' ||
    permission === 'community.push.broadcast'
  );
}

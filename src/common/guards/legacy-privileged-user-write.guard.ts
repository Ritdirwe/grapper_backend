import { CanActivate, Injectable, ServiceUnavailableException } from '@nestjs/common';

/**
 * Generic legacy DTOs combine profile, account status and privileged fields.
 * These writes cannot participate in the staff-owner transaction/lock protocol.
 * Task 07 replaces them with scoped, audited owning-context commands.
 */
@Injectable()
export class LegacyPrivilegedUserWriteGuard implements CanActivate {
  canActivate(): never {
    throw new ServiceUnavailableException(
      'This legacy privileged account write is disabled pending scoped audited commands',
    );
  }
}

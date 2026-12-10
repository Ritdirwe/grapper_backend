import { CanActivate, Injectable, ServiceUnavailableException } from '@nestjs/common';

/**
 * No environment-variable bypass: these legacy handlers do not yet satisfy the
 * approved accounting, gateway confirmation and maker/checker requirements.
 * Replace the handler with a verified owning-context command before removal.
 */
@Injectable()
export class LegacyFinancialWriteGuard implements CanActivate {
  canActivate(): never {
    throw new ServiceUnavailableException(
      'This legacy financial write is disabled pending verified operation safeguards',
    );
  }
}

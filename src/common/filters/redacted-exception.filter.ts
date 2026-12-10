import {
  ArgumentsHost, Catch, HttpException, Inject, Optional,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { AdminIncidentsService } from '@contexts/ops/admin/application/services/admin-incidents.service';

/**
 * Genuine telemetry capture (Task 28): records sanitized 5xx/unhandled
 * exceptions into grouped incidents, then delegates to Nest's default
 * exception handling unchanged. Recording failures are swallowed so
 * telemetry storage problems can never alter application responses.
 */
@Catch()
export class RedactedExceptionFilter extends BaseExceptionFilter {
  constructor(
    @Optional() @Inject(AdminIncidentsService)
    private readonly incidents?: AdminIncidentsService,
  ) {
    super();
  }

  async catch(exception: unknown, host: ArgumentsHost) {
    try {
      if (this.incidents) {
        const status = exception instanceof HttpException
          ? exception.getStatus()
          : 500;
        if (status >= 500) {
          const request = host.switchToHttp().getRequest<any>();
          const routePath = request?.route?.path ?? request?.url;
          await this.incidents.record({
            exceptionName: exception instanceof Error ? exception.constructor.name : 'UnknownError',
            message: exception instanceof Error ? exception.message : String(exception ?? 'Unknown error'),
            requestId: typeof request?.id === 'string' ? request.id : undefined,
            path: routePath,
            statusCode: status,
            severity: status >= 503 ? 'critical' : 'error',
          });
        }
      }
    } catch {
      // Telemetry is best-effort; delivery and error responses continue unchanged.
    }
    return super.catch(exception, host);
  }
}

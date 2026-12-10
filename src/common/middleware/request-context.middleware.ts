import { Injectable, NestMiddleware } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { AUDIT_UUID } from '@shared/utils/audit-redaction';

export interface AuditRequestContext {
  requestId: string;
  actorId: string | null;
  ipAddress?: string;
}

const storage = new AsyncLocalStorage<() => AuditRequestContext>();

interface AuditHttpRequest {
  headers: IncomingHttpHeaders;
  ip?: string;
  id?: string;
  user?: { id?: string };
}

/** Read after authentication, not at middleware entry. Never copies JWT claims wholesale. */
export function getAuditRequestContext(): AuditRequestContext | undefined {
  return storage.getStore()?.();
}

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  /** Preferred Fastify registration: addHook('onRequest', middleware.onRequest). */
  readonly onRequest = (
    req: AuditHttpRequest,
    reply: { raw: ServerResponse },
    next: () => void,
  ): void => this.use(req, reply.raw, next);

  use(req: AuditHttpRequest, res: Pick<ServerResponse, 'setHeader'>, next: () => void): void {
    const supplied = req.headers['x-request-id'];
    const requestId = typeof supplied === 'string' && AUDIT_UUID.test(supplied)
      ? supplied
      : randomUUID();
    // Align the application's existing Fastify onSend request.id response header.
    req.id = requestId;
    res.setHeader('x-request-id', requestId);
    storage.run(() => {
      const user = req.user;
      if (user && (typeof user.id !== 'string' || !AUDIT_UUID.test(user.id))) {
        throw new Error('Authenticated audit actor must have a valid UUID');
      }
      return {
        requestId,
        actorId: user?.id ?? null,
        ipAddress: req.ip && isIP(req.ip) ? req.ip : undefined,
      };
    }, next);
  }
}

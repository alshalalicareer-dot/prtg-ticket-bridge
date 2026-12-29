import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { Config } from './config.ts';
import { errorBody, HttpError, statusOf } from './http/errors.ts';
import { registerAlertRoutes } from './http/routes/alerts.ts';
import { registerHealthRoutes, type LivenessCheck } from './http/routes/health.ts';
import { createIpAllowlist, createTokenVerifier } from './http/security.ts';
import type { Clock } from './ports/clock.ts';
import type { EventInbox } from './ports/event-inbox.ts';
import type { EventQueue } from './ports/event-queue.ts';

/** Maximum request body (docs/api-spec.md). */
export const BODY_LIMIT_BYTES = 16 * 1024;

export interface AppDependencies {
  readonly config: Pick<Config, 'server' | 'security' | 'processing'>;
  readonly logger: Logger;
  readonly inbox: EventInbox;
  readonly queue: Pick<EventQueue, 'stats'>;
  readonly clock: Clock;
  readonly checkLiveness: LivenessCheck;
}

/** Builds the HTTP application without listening, so tests can use inject(). */
export function buildApp(deps: AppDependencies): FastifyInstance {
  // Widen to Fastify's logger type so the instance uses Fastify's default generics.
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance,
    genReqId: () => `req-${randomUUID()}`,
    // Never adopt a caller-supplied request id: it would let callers forge log correlation.
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    bodyLimit: BODY_LIMIT_BYTES,
    // X-Forwarded-For is honoured only when the direct peer is our reverse proxy.
    trustProxy: deps.config.server.trustedProxy ?? false,
    // Only the health checks are GET routes; no HEAD variants are needed.
    exposeHeadRoutes: false,
  });

  // Accepted bodies: JSON (built in) and form-encoded. Nothing else, so text/plain gets 415.
  app.removeContentTypeParser('text/plain');
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body.toString())));
    },
  );

  const isAllowed = createIpAllowlist(deps.config.security.allowedIps);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (!isAllowed(request.ip)) {
      request.log.warn({ remote_address: request.ip }, 'source IP not allowed');
      throw new HttpError(403);
    }
  });

  app.setErrorHandler(async (error, request, reply) => {
    const status = statusOf(error);
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      const level = status === 401 || status === 403 ? 'warn' : 'info';
      request.log[level]({ status_code: status, code: codeOf(error) }, 'request rejected');
    }
    const publicMessage = error instanceof HttpError ? error.publicMessage : undefined;
    return reply.code(status).send(errorBody(status, request.id, publicMessage));
  });

  app.setNotFoundHandler(async (request, reply) => {
    return reply.code(404).send(errorBody(404, request.id));
  });

  registerHealthRoutes(app, {
    checkLiveness: deps.checkLiveness,
    queueStats: () => deps.queue.stats(),
    queueStaleSeconds: deps.config.processing.queueStaleSeconds,
    clock: deps.clock,
  });
  registerAlertRoutes(app, {
    verifyToken: createTokenVerifier(deps.config.security.tokens),
    inbox: deps.inbox,
    clock: deps.clock,
  });

  return app;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined;
  }
  return undefined;
}

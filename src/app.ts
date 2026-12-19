import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { errorBody, statusOf } from './http/errors.ts';
import { registerHealthRoutes, type LivenessCheck } from './http/routes/health.ts';

export interface AppDependencies {
  readonly logger: Logger;
  /** Liveness probe for /healthz. Defaults to "healthy" until the database exists (M1). */
  readonly checkLiveness?: LivenessCheck;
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
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.setErrorHandler(async (error, request, reply) => {
    const status = statusOf(error);
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      request.log.info({ status_code: status, code: codeOf(error) }, 'request rejected');
    }
    return reply.code(status).send(errorBody(status, request.id));
  });

  app.setNotFoundHandler(async (request, reply) => {
    return reply.code(404).send(errorBody(404, request.id));
  });

  registerHealthRoutes(app, { checkLiveness: deps.checkLiveness ?? (() => Promise.resolve(true)) });

  return app;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined;
  }
  return undefined;
}

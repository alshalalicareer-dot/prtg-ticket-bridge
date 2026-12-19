import type { FastifyInstance } from 'fastify';

/** Returns true when the service can do its work. Must not throw for "unhealthy". */
export type LivenessCheck = () => Promise<boolean>;

export interface HealthRouteOptions {
  readonly checkLiveness: LivenessCheck;
}

/** GET /healthz: liveness for monitoring (docs/api-spec.md). */
export function registerHealthRoutes(app: FastifyInstance, options: HealthRouteOptions): void {
  app.get('/healthz', async (request, reply) => {
    let healthy = false;
    try {
      healthy = await options.checkLiveness();
    } catch (err: unknown) {
      request.log.error({ err }, 'liveness check failed');
    }
    return reply
      .code(healthy ? 200 : 503)
      .header('cache-control', 'no-store')
      .send({ status: healthy ? 'ok' : 'unavailable' });
  });
}

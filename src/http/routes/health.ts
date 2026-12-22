import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../ports/clock.ts';
import type { QueueStats } from '../../ports/event-queue.ts';

/** Returns true when the service can do its work. Must not throw for "unhealthy". */
export type LivenessCheck = () => Promise<boolean>;

export interface HealthRouteOptions {
  readonly checkLiveness: LivenessCheck;
  readonly queueStats: () => Promise<QueueStats>;
  /** `/healthz/queue` turns 503 when the oldest pending event is older than this. */
  readonly queueStaleSeconds: number;
  readonly clock: Clock;
}

/** GET /healthz and GET /healthz/queue for monitoring (docs/api-spec.md). Counts only, no alert content. */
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

  app.get('/healthz/queue', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    let stats: QueueStats;
    try {
      stats = await options.queueStats();
    } catch (err: unknown) {
      request.log.error({ err }, 'queue statistics failed');
      return reply.code(503).send({ status: 'unavailable' });
    }

    const oldestPendingSeconds =
      stats.oldestPendingAt === null
        ? 0
        : Math.max(
            0,
            Math.floor((options.clock.now().getTime() - stats.oldestPendingAt.getTime()) / 1000),
          );
    const healthy = stats.dead === 0 && oldestPendingSeconds <= options.queueStaleSeconds;
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
      pending: stats.pending,
      dead: stats.dead,
      oldest_pending_seconds: oldestPendingSeconds,
    });
  });
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../ports/clock.ts';
import type { EventInbox } from '../../ports/event-inbox.ts';
import { HttpError } from '../errors.ts';
import { parseAlert, readParam } from '../schemas.ts';
import type { TokenVerifier } from '../security.ts';

export const ALERTS_PATH = '/api/v1/prtg/alerts';

export interface AlertRouteOptions {
  readonly verifyToken: TokenVerifier;
  readonly inbox: EventInbox;
  readonly clock: Clock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Query string plus body; body values win. Spread copies own properties only and never
 * invokes the __proto__ setter, so a crafted key cannot change the prototype.
 */
function collectInput(request: FastifyRequest): Record<string, unknown> {
  const query = isRecord(request.query) ? request.query : {};
  const body: unknown = request.body;
  if (body === undefined || body === null) return { ...query };
  if (!isRecord(body)) throw new HttpError(400, 'Request body must be an object');
  return { ...query, ...body };
}

/**
 * POST (and GET fallback) /api/v1/prtg/alerts: authenticate, validate, store, reply 202.
 * No ticketing work happens here (docs/architecture.md, "Store, then process").
 */
export function registerAlertRoutes(app: FastifyInstance, options: AlertRouteOptions): void {
  app.route({
    method: ['GET', 'POST'],
    url: ALERTS_PATH,
    handler: async (request, reply) => {
      const input = collectInput(request);

      const token = readParam(input, 'token');
      if (!options.verifyToken(token)) {
        request.log.warn(
          { reason: token === undefined ? 'missing_token' : 'invalid_token' },
          'authentication failed',
        );
        throw new HttpError(401);
      }

      const parsed = parseAlert(input);
      if (!parsed.ok) {
        // Issues name the field and the rule only, never the submitted value.
        request.log.warn({ invalid_fields: parsed.issues }, 'alert validation failed');
        throw new HttpError(400, parsed.issues.join('; '));
      }

      const alert = parsed.value;
      const { eventId, duplicate } = await options.inbox.append(alert, options.clock.now());

      request.log.info(
        { event_id: eventId, sensor_id: alert.sensorId, event: alert.event, duplicate },
        duplicate ? 'duplicate alert received' : 'alert accepted',
      );
      return reply.code(202).send({
        status: 'accepted',
        event_id: eventId,
        sensor_id: alert.sensorId,
        duplicate,
      });
    },
  });
}

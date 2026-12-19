import { createHash } from 'node:crypto';
import type { AlertEvent } from './types.ts';

/**
 * Inbox deduplication key: sha256(sensor_id | event | event_time) (docs/architecture.md).
 * Without event_time there is no key; the state machine then guards against duplicates.
 */
export function dedupeKeyFor(
  alert: Pick<AlertEvent, 'sensorId' | 'event' | 'eventTime'>,
): string | null {
  if (alert.eventTime === undefined) return null;
  return createHash('sha256')
    .update(`${alert.sensorId}|${alert.event}|${alert.eventTime}`)
    .digest('hex');
}

import { randomUUID } from 'node:crypto';
import type { Statement } from 'better-sqlite3';
import { dedupeKeyFor } from '../../domain/dedupe.ts';
import type { AlertEvent } from '../../domain/types.ts';
import type { AppendResult, EventInbox } from '../../ports/event-inbox.ts';
import type { SqliteDatabase } from './connection.ts';

interface InsertParams {
  id: string;
  dedupe_key: string | null;
  sensor_id: string;
  event: string;
  payload: string;
  received_at: string;
}

/** EventInbox backed by the SQLite `events` table. */
export class SqliteEventInbox implements EventInbox {
  private readonly insert: Statement<[InsertParams]>;
  private readonly findByKey: Statement<[string], string>;
  private readonly newId: () => string;

  constructor(db: SqliteDatabase, newId: () => string = randomUUID) {
    this.newId = newId;
    // ON CONFLICT targets only dedupe_key: any other failure still raises.
    this.insert = db.prepare<[InsertParams]>(`
      INSERT INTO events (id, dedupe_key, sensor_id, event, payload, received_at, next_attempt_at)
      VALUES (@id, @dedupe_key, @sensor_id, @event, @payload, @received_at, @received_at)
      ON CONFLICT (dedupe_key) DO NOTHING
    `);
    this.findByKey = db
      .prepare<[string], string>('SELECT id FROM events WHERE dedupe_key = ?')
      .pluck();
  }

  append(alert: AlertEvent, receivedAt: Date): Promise<AppendResult> {
    try {
      return Promise.resolve(this.appendSync(alert, receivedAt));
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private appendSync(alert: AlertEvent, receivedAt: Date): AppendResult {
    const id = this.newId();
    const dedupeKey = dedupeKeyFor(alert);
    const result = this.insert.run({
      id,
      dedupe_key: dedupeKey,
      sensor_id: alert.sensorId,
      event: alert.event,
      payload: JSON.stringify(alert),
      received_at: receivedAt.toISOString(),
    });
    if (result.changes === 1) return { eventId: id, duplicate: false };

    // Only a dedupe_key conflict can skip the insert, so the key is non-null here.
    const existing = dedupeKey === null ? undefined : this.findByKey.get(dedupeKey);
    if (existing === undefined) {
      throw new Error('Event was not stored and no duplicate was found');
    }
    return { eventId: existing, duplicate: true };
  }
}

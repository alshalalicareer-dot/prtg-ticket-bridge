import { randomUUID } from 'node:crypto';
import type { Statement } from 'better-sqlite3';
import { dedupeKeyFor } from '../../domain/dedupe.ts';
import type { AlertEvent, Outcome } from '../../domain/types.ts';
import type { AppendResult, EventInbox } from '../../ports/event-inbox.ts';
import type { ClaimedEvent, EventQueue, QueueStats } from '../../ports/event-queue.ts';
import { attempt } from './attempt.ts';
import type { SqliteDatabase } from './connection.ts';

interface InsertParams {
  id: string;
  dedupe_key: string | null;
  sensor_id: string;
  event: string;
  payload: string;
  received_at: string;
}

interface DueRow {
  id: string;
  sensor_id: string;
  payload: string;
  received_at: string;
}

interface StatsRow {
  pending: number;
  dead: number;
  oldest_pending: string | null;
}

/**
 * Inbox and queue backed by the SQLite `events` table: the HTTP layer appends, the worker
 * claims. Insertion order (rowid) is the order in which events were received.
 */
export class SqliteEventInbox implements EventInbox, EventQueue {
  private readonly db: SqliteDatabase;
  private readonly insert: Statement<[InsertParams]>;
  private readonly findByKey: Statement<[string], string>;
  private readonly selectDue: Statement<[{ now: string }], DueRow>;
  private readonly lease: Statement<[{ id: string; locked_until: string }], number>;
  private readonly finish: Statement<[{ id: string; outcome: Outcome; ticket_id: string | null }]>;
  private readonly retry: Statement<[{ id: string; next_attempt_at: string; error: string }]>;
  private readonly kill: Statement<[{ id: string; error: string }]>;
  private readonly selectStats: Statement<[], StatsRow>;
  private readonly purge: Statement<[string]>;
  private readonly requeueOne: Statement<[{ id: string; now: string }]>;
  private readonly requeueAll: Statement<[string]>;
  private readonly discardOne: Statement<[string]>;
  private readonly newId: () => string;

  constructor(db: SqliteDatabase, newId: () => string = randomUUID) {
    this.db = db;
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

    // Due = waiting and its backoff has passed, or leased and the lease has expired.
    // A sensor's event waits while any earlier event of that sensor is PENDING or PROCESSING.
    // DEAD and DONE events do not block, so one dead event never stalls a sensor.
    this.selectDue = db.prepare<[{ now: string }], DueRow>(`
      SELECT e.id, e.sensor_id, e.payload, e.received_at
      FROM events e
      WHERE ((e.status = 'PENDING' AND e.next_attempt_at <= @now)
          OR (e.status = 'PROCESSING' AND e.locked_until <= @now))
        AND NOT EXISTS (
          SELECT 1 FROM events earlier
          WHERE earlier.sensor_id = e.sensor_id
            AND earlier.rowid < e.rowid
            AND earlier.status IN ('PENDING', 'PROCESSING'))
      ORDER BY e.rowid
      LIMIT 1
    `);
    this.lease = db
      .prepare<[{ id: string; locked_until: string }], number>(
        `UPDATE events
         SET status = 'PROCESSING', attempts = attempts + 1, locked_until = @locked_until
         WHERE id = @id
         RETURNING attempts`,
      )
      .pluck();
    this.finish = db.prepare(`
      UPDATE events
      SET status = 'DONE', outcome = @outcome, ticket_id = @ticket_id,
          locked_until = NULL, last_error = NULL
      WHERE id = @id
    `);
    this.retry = db.prepare(`
      UPDATE events
      SET status = 'PENDING', next_attempt_at = @next_attempt_at, locked_until = NULL,
          last_error = @error
      WHERE id = @id
    `);
    this.kill = db.prepare(`
      UPDATE events SET status = 'DEAD', locked_until = NULL, last_error = @error WHERE id = @id
    `);
    this.selectStats = db.prepare<[], StatsRow>(`
      SELECT COALESCE(SUM(status = 'PENDING'), 0) AS pending,
             COALESCE(SUM(status = 'DEAD'), 0) AS dead,
             MIN(CASE WHEN status = 'PENDING' THEN received_at END) AS oldest_pending
      FROM events
    `);
    this.purge = db.prepare("DELETE FROM events WHERE status = 'DONE' AND received_at < ?");
    const requeueSql = `
      UPDATE events
      SET status = 'PENDING', attempts = 0, next_attempt_at = @now, locked_until = NULL
      WHERE status = 'DEAD'`;
    this.requeueOne = db.prepare(`${requeueSql} AND id = @id`);
    this.requeueAll = db.prepare(requeueSql.replace('@now', '?'));
    this.discardOne = db.prepare(`
      UPDATE events
      SET status = 'DONE', outcome = 'ignored', locked_until = NULL,
          last_error = 'discarded by operator'
      WHERE id = ? AND status IN ('DEAD', 'PENDING')
    `);
  }

  append(alert: AlertEvent, receivedAt: Date): Promise<AppendResult> {
    return attempt(() => this.appendSync(alert, receivedAt));
  }

  claimNext(now: Date, leaseMs: number): Promise<ClaimedEvent | null> {
    return attempt(() =>
      this.db.transaction((): ClaimedEvent | null => {
        const row = this.selectDue.get({ now: now.toISOString() });
        if (row === undefined) return null;
        const lockedUntil = new Date(now.getTime() + leaseMs).toISOString();
        const attempts = this.lease.get({ id: row.id, locked_until: lockedUntil });
        if (attempts === undefined) throw new Error('Leased event vanished');
        return {
          id: row.id,
          sensorId: row.sensor_id,
          payload: row.payload,
          receivedAt: new Date(row.received_at),
          attempts,
        };
      })(),
    );
  }

  complete(id: string, outcome: Outcome, ticketId: string | null): Promise<void> {
    return attempt(() => {
      this.finish.run({ id, outcome, ticket_id: ticketId });
    });
  }

  retryLater(id: string, nextAttemptAt: Date, error: string): Promise<void> {
    return attempt(() => {
      this.retry.run({ id, next_attempt_at: nextAttemptAt.toISOString(), error });
    });
  }

  markDead(id: string, error: string): Promise<void> {
    return attempt(() => {
      this.kill.run({ id, error });
    });
  }

  stats(): Promise<QueueStats> {
    return attempt(() => {
      const row = this.selectStats.get();
      if (row === undefined) throw new Error('Queue statistics unavailable');
      return {
        pending: row.pending,
        dead: row.dead,
        oldestPendingAt: row.oldest_pending === null ? null : new Date(row.oldest_pending),
      };
    });
  }

  purgeDone(cutoff: Date): Promise<number> {
    return attempt(() => this.purge.run(cutoff.toISOString()).changes);
  }

  requeueDead(now: Date, ids?: readonly string[]): Promise<number> {
    return attempt(() => {
      const nowIso = now.toISOString();
      if (ids === undefined) return this.requeueAll.run(nowIso).changes;
      return this.db.transaction(() =>
        ids.reduce((count, id) => count + this.requeueOne.run({ id, now: nowIso }).changes, 0),
      )();
    });
  }

  discard(ids: readonly string[]): Promise<number> {
    return attempt(() =>
      this.db.transaction(() =>
        ids.reduce((count, id) => count + this.discardOne.run(id).changes, 0),
      )(),
    );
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

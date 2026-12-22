import type { Statement } from 'better-sqlite3';
import type { AlertRecord, AlertState } from '../../domain/types.ts';
import type { AlertRepository } from '../../ports/alert-repository.ts';
import { attempt } from './attempt.ts';
import type { SqliteDatabase } from './connection.ts';

interface AlertRow {
  sensor_id: string;
  device_id: string;
  device_name: string;
  host: string;
  ticket_id: string;
  state: AlertState;
  first_seen: string;
  last_seen: string;
  resolved_at: string | null;
  repeat_count: number;
}

/** AlertRepository backed by the SQLite `alerts` table. Times are ISO 8601 UTC text. */
export class SqliteAlertRepository implements AlertRepository {
  private readonly select: Statement<[string], AlertRow>;
  private readonly upsert: Statement<[AlertRow]>;

  constructor(db: SqliteDatabase) {
    this.select = db.prepare<[string], AlertRow>('SELECT * FROM alerts WHERE sensor_id = ?');
    this.upsert = db.prepare<[AlertRow]>(`
      INSERT INTO alerts (sensor_id, device_id, device_name, host, ticket_id, state,
                          first_seen, last_seen, resolved_at, repeat_count)
      VALUES (@sensor_id, @device_id, @device_name, @host, @ticket_id, @state,
              @first_seen, @last_seen, @resolved_at, @repeat_count)
      ON CONFLICT (sensor_id) DO UPDATE SET
        device_id = excluded.device_id,
        device_name = excluded.device_name,
        host = excluded.host,
        ticket_id = excluded.ticket_id,
        state = excluded.state,
        first_seen = excluded.first_seen,
        last_seen = excluded.last_seen,
        resolved_at = excluded.resolved_at,
        repeat_count = excluded.repeat_count
    `);
  }

  get(sensorId: string): Promise<AlertRecord | null> {
    return attempt(() => {
      const row = this.select.get(sensorId);
      return row === undefined ? null : fromRow(row);
    });
  }

  save(record: AlertRecord): Promise<void> {
    return attempt(() => {
      this.upsert.run(toRow(record));
    });
  }
}

function fromRow(row: AlertRow): AlertRecord {
  return {
    sensorId: row.sensor_id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    host: row.host,
    ticketId: row.ticket_id,
    state: row.state,
    firstSeen: new Date(row.first_seen),
    lastSeen: new Date(row.last_seen),
    resolvedAt: row.resolved_at === null ? null : new Date(row.resolved_at),
    repeatCount: row.repeat_count,
  };
}

function toRow(record: AlertRecord): AlertRow {
  return {
    sensor_id: record.sensorId,
    device_id: record.deviceId,
    device_name: record.deviceName,
    host: record.host,
    ticket_id: record.ticketId,
    state: record.state,
    first_seen: record.firstSeen.toISOString(),
    last_seen: record.lastSeen.toISOString(),
    resolved_at: record.resolvedAt === null ? null : record.resolvedAt.toISOString(),
    repeat_count: record.repeatCount,
  };
}

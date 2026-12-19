import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AlertEvent } from '../../src/domain/types.ts';
import {
  IN_MEMORY,
  migrate,
  openDatabase,
  pingDatabase,
  type SqliteDatabase,
} from '../../src/infra/db/connection.ts';
import { MIGRATIONS } from '../../src/infra/db/migrations/index.ts';
import { SqliteEventInbox } from '../../src/infra/db/sqlite-event-inbox.ts';
import { FIXED_NOW } from '../helpers.ts';

const ALERT: AlertEvent = {
  event: 'down',
  sensorId: '2041',
  deviceId: '2040',
  deviceName: 'SW-HQ-01',
  host: '10.1.1.5',
  message: 'Ping timeout',
  eventTime: '2026-12-19 10:15:02',
};

const opened: SqliteDatabase[] = [];
const tempDirs: string[] = [];

function open(path = IN_MEMORY): SqliteDatabase {
  const db = openDatabase(path);
  opened.push(db);
  return db;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase', () => {
  it('creates the events and alerts tables and records the migration', () => {
    const db = open();
    const tables = db
      .prepare<[], string>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .pluck()
      .all();
    expect(tables).toEqual(['alerts', 'events', 'schema_migrations']);
    expect(db.prepare('SELECT version, name FROM schema_migrations').all()).toEqual([
      { version: 1, name: 'init' },
    ]);
  });

  it('uses WAL with full synchronous writes on a file database', () => {
    const db = open(join(tempDir(), 'bridge.db'));
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(2); // FULL
  });

  it('is safe to open again: migrations are applied once', () => {
    const path = join(tempDir(), 'bridge.db');
    open(path).close();
    const db = open(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 1 });
  });

  it('fails fast when the directory does not exist', () => {
    const path = join(tempDir(), 'missing', 'bridge.db');
    expect(() => openDatabase(path)).toThrow(/Database directory does not exist/);
  });

  it('refuses a database migrated by a newer build', () => {
    const db = open();
    db.prepare("INSERT INTO schema_migrations VALUES (99, 'future', 'x')").run();
    expect(() => {
      migrate(db, MIGRATIONS);
    }).toThrow(/newer than this build \(unknown migrations: 99\)/);
  });

  it('rolls back a failing migration completely', () => {
    const db = open();
    const broken = {
      version: 2,
      name: 'broken',
      sql: 'CREATE TABLE t (x TEXT); SELECT * FROM nope;',
    };
    expect(() => {
      migrate(db, [...MIGRATIONS, broken]);
    }).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 't'").get()).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 1 });
  });

  it('enforces allowed values with CHECK constraints', () => {
    const db = open();
    expect(() =>
      db
        .prepare(
          "INSERT INTO events (id, sensor_id, event, payload, received_at, next_attempt_at) VALUES ('x', '1', 'restart', '{}', 't', 't')",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });
});

describe('pingDatabase', () => {
  it('is true for an open database and false for a closed one', () => {
    const db = open();
    expect(pingDatabase(db)).toBe(true);
    db.close();
    expect(pingDatabase(db)).toBe(false);
  });
});

describe('SqliteEventInbox', () => {
  let counter = 0;
  const ids = (): string => `evt-${String(++counter)}`;

  it('stores a new event as PENDING, due immediately', async () => {
    const db = open();
    const inbox = new SqliteEventInbox(db, ids);

    const result = await inbox.append(ALERT, FIXED_NOW);

    expect(result.duplicate).toBe(false);
    const row = db.prepare('SELECT * FROM events WHERE id = ?').get(result.eventId);
    expect(row).toMatchObject({
      id: result.eventId,
      sensor_id: '2041',
      event: 'down',
      received_at: FIXED_NOW.toISOString(),
      next_attempt_at: FIXED_NOW.toISOString(),
      status: 'PENDING',
      attempts: 0,
      locked_until: null,
      outcome: null,
      ticket_id: null,
      last_error: null,
    });
    expect(JSON.parse((row as { payload: string }).payload)).toEqual(ALERT);
  });

  it('stores the same event once and returns the original id for repeats', async () => {
    const db = open();
    const inbox = new SqliteEventInbox(db, ids);

    const first = await inbox.append(ALERT, FIXED_NOW);
    const second = await inbox.append(ALERT, new Date(FIXED_NOW.getTime() + 1000));

    expect(second).toEqual({ eventId: first.eventId, duplicate: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
  });

  it('stores every event that has no event_time (state machine dedupes later)', async () => {
    const db = open();
    const inbox = new SqliteEventInbox(db, ids);
    const noTime = { ...ALERT, eventTime: undefined };

    const first = await inbox.append(noTime, FIXED_NOW);
    const second = await inbox.append(noTime, FIXED_NOW);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    expect(first.eventId).not.toBe(second.eventId);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 2 });
  });

  it('treats a different event at the same time as a separate event', async () => {
    const db = open();
    const inbox = new SqliteEventInbox(db, ids);

    await inbox.append(ALERT, FIXED_NOW);
    const up = await inbox.append({ ...ALERT, event: 'up' }, FIXED_NOW);

    expect(up.duplicate).toBe(false);
  });

  it('rejects when the database cannot be written', async () => {
    const db = open();
    const inbox = new SqliteEventInbox(db, ids);
    db.close();

    await expect(inbox.append(ALERT, FIXED_NOW)).rejects.toThrow();
  });
});

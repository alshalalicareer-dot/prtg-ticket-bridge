import type { Migration } from './index.ts';

/** Inbox and per-sensor state tables (docs/architecture.md, "Data model"). Times are ISO 8601 UTC text. */
export const migration001: Migration = {
  version: 1,
  name: 'init',
  sql: `
    CREATE TABLE events (
      id              TEXT PRIMARY KEY,
      dedupe_key      TEXT UNIQUE,
      sensor_id       TEXT NOT NULL,
      event           TEXT NOT NULL CHECK (event IN ('down', 'up')),
      payload         TEXT NOT NULL,
      received_at     TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'DEAD')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      locked_until    TEXT,
      outcome         TEXT CHECK (outcome IN ('created', 'updated', 'resolved', 'reopened', 'ignored')),
      ticket_id       TEXT,
      last_error      TEXT
    ) STRICT;

    CREATE INDEX events_sensor_received ON events (sensor_id, received_at);
    CREATE INDEX events_status_next_attempt ON events (status, next_attempt_at);

    CREATE TABLE alerts (
      sensor_id    TEXT PRIMARY KEY,
      device_id    TEXT NOT NULL,
      device_name  TEXT NOT NULL,
      host         TEXT NOT NULL,
      ticket_id    TEXT NOT NULL,
      state        TEXT NOT NULL CHECK (state IN ('OPEN', 'RESOLVED')),
      first_seen   TEXT NOT NULL,
      last_seen    TEXT NOT NULL,
      resolved_at  TEXT,
      repeat_count INTEGER NOT NULL DEFAULT 0
    ) STRICT;
  `,
};

import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { AlertEvent } from '../src/domain/types.ts';
import {
  IN_MEMORY,
  openDatabase,
  pingDatabase,
  type SqliteDatabase,
} from '../src/infra/db/connection.ts';
import { SqliteEventInbox } from '../src/infra/db/sqlite-event-inbox.ts';
import { createLogger } from '../src/logger.ts';
import type { Clock } from '../src/ports/clock.ts';
import type { EventInbox } from '../src/ports/event-inbox.ts';
import type { EventQueue } from '../src/ports/event-queue.ts';

export const TEST_TOKEN = 'test-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const TEST_TOKEN_NEXT = 'test-token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const TEST_API_KEY = 'test-api-key-CCCCCCCCCCCC';

/** A complete, valid environment. Override or delete keys per test. */
export function validEnv(): Record<string, string | undefined> {
  return {
    BRIDGE_TOKEN: TEST_TOKEN,
    BRIDGE_ALLOWED_IPS: '10.0.0.5',
    BRIDGE_DB_PATH: './data/test.db',
    BRIDGE_PRTG_BASE_URL: 'https://prtg.example.local/',
    BRIDGE_TICKETING_BASE_URL: 'https://tickets.example.local/api/',
    BRIDGE_TICKETING_API_KEY: TEST_API_KEY,
    BRIDGE_TICKETING_QUEUE: 'NETWORK',
  };
}

export interface CapturedLogger {
  readonly logger: Logger;
  /** Raw output, exactly as it would be written to stdout. */
  readonly output: () => string;
  /** Parsed JSON log lines. */
  readonly lines: () => Record<string, unknown>[];
}

/** A real logger (same redaction as production) writing to memory. */
export function captureLogger(
  secrets: readonly string[] = [TEST_TOKEN, TEST_API_KEY],
): CapturedLogger {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger({ level: 'trace', secrets, destination });
  const output = (): string => chunks.join('');
  const lines = (): Record<string, unknown>[] =>
    output()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, output, lines };
}

export const FIXED_NOW = new Date('2026-12-19T10:00:00.000Z');
export const fixedClock: Clock = { now: () => FIXED_NOW };

/** A clock tests can move forward. */
export class MutableClock implements Clock {
  private current: Date;

  constructor(start: Date = FIXED_NOW) {
    this.current = start;
  }

  now(): Date {
    return this.current;
  }

  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}

/** A valid down alert for sensor 2041; override fields per test. */
export function makeAlert(overrides: Partial<AlertEvent> = {}): AlertEvent {
  return {
    event: 'down',
    sensorId: '2041',
    deviceId: '2040',
    deviceName: 'SW-HQ-01',
    host: '10.1.1.5',
    sensorName: 'Ping',
    message: 'Ping timeout',
    ...overrides,
  };
}

/** Source address used by inject() unless a test overrides it. */
export const ALLOWED_IP = '127.0.0.1';

export interface TestAppOptions {
  readonly env?: Record<string, string | undefined>;
  /** Replaces the SQLite inbox, e.g. to simulate a write failure. */
  readonly inbox?: EventInbox;
  /** Replaces the queue behind /healthz/queue. */
  readonly queue?: Pick<EventQueue, 'stats'>;
  /** Replaces the clock used by the app (default: fixed at FIXED_NOW). */
  readonly clock?: Clock;
  /** Replaces the database ping used by /healthz. */
  readonly checkLiveness?: () => Promise<boolean>;
}

export interface TestApp {
  readonly app: FastifyInstance;
  readonly db: SqliteDatabase;
  readonly log: CapturedLogger;
  readonly close: () => Promise<void>;
}

/** The real app on an in-memory database, allowlisting the inject() default address. */
export function buildTestApp(options: TestAppOptions = {}): TestApp {
  const config = loadConfig({ ...validEnv(), BRIDGE_ALLOWED_IPS: ALLOWED_IP, ...options.env });
  const db = openDatabase(IN_MEMORY);
  const log = captureLogger();
  const events = new SqliteEventInbox(db);
  const app = buildApp({
    config,
    logger: log.logger,
    inbox: options.inbox ?? events,
    queue: options.queue ?? events,
    clock: options.clock ?? fixedClock,
    checkLiveness: options.checkLiveness ?? (() => Promise.resolve(pingDatabase(db))),
  });
  const close = async (): Promise<void> => {
    await app.close();
    if (db.open) db.close();
  };
  return { app, db, log, close };
}

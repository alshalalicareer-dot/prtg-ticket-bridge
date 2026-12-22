import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTicketAdapter } from '../../src/adapters/fake-ticket-adapter.ts';
import { AlertProcessor } from '../../src/domain/alert-processor.ts';
import type { AlertEvent } from '../../src/domain/types.ts';
import { IN_MEMORY, openDatabase, type SqliteDatabase } from '../../src/infra/db/connection.ts';
import { SqliteAlertRepository } from '../../src/infra/db/sqlite-alert-repository.ts';
import { SqliteEventInbox } from '../../src/infra/db/sqlite-event-inbox.ts';
import {
  OutboxWorker,
  backoffDelayMs,
  type EventProcessor,
  type WorkerOptions,
} from '../../src/infra/worker.ts';
import {
  captureLogger,
  makeAlert,
  MutableClock,
  TEST_API_KEY,
  type CapturedLogger,
} from '../helpers.ts';

interface EventRow {
  id: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  locked_until: string | null;
  outcome: string | null;
  ticket_id: string | null;
  last_error: string | null;
}

const BASE_MS = 5_000;
const LEASE_MS = 60_000;

let db: SqliteDatabase;
let inbox: SqliteEventInbox;
let alerts: SqliteAlertRepository;
let tickets: FakeTicketAdapter;
let clock: MutableClock;
let log: CapturedLogger;
let counter = 0;

function build(overrides: Partial<WorkerOptions> = {}, processor?: EventProcessor): OutboxWorker {
  return new OutboxWorker({
    queue: inbox,
    processor:
      processor ??
      new AlertProcessor(tickets, alerts, {
        debounceSeconds: 120,
        prtgBaseUrl: 'https://prtg.example.local',
        ticket: { priority: 'High', category: 'Network', assignmentGroup: 'NetOps' },
      }),
    clock,
    logger: log.logger,
    options: {
      maxAttempts: 10,
      retentionDays: 30,
      leaseMs: LEASE_MS,
      backoffBaseMs: BASE_MS,
      pollIntervalMs: 5,
      secrets: [TEST_API_KEY],
      ...overrides,
    },
  });
}

/** Stores an alert the way the HTTP layer does. Each call gets a unique event_time. */
async function enqueue(alert: AlertEvent = makeAlert()): Promise<string> {
  counter += 1;
  const { eventId } = await inbox.append(
    { ...alert, eventTime: `t${String(counter)}` },
    clock.now(),
  );
  return eventId;
}

function row(id: string): EventRow {
  const found = db.prepare<[string], EventRow>('SELECT * FROM events WHERE id = ?').get(id);
  if (found === undefined) throw new Error(`no event ${id}`);
  return found;
}

beforeEach(() => {
  db = openDatabase(IN_MEMORY);
  inbox = new SqliteEventInbox(db);
  alerts = new SqliteAlertRepository(db);
  tickets = new FakeTicketAdapter();
  clock = new MutableClock();
  log = captureLogger();
  counter = 0;
});

afterEach(() => {
  db.close();
});

describe('backoffDelayMs', () => {
  it('doubles from the base and stops at the cap', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelayMs(n, 5_000, 300_000));
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
  });

  it('with the default 12 attempts the waits add up to about 30 minutes', () => {
    const waits = Array.from({ length: 11 }, (_, i) => backoffDelayMs(i + 1, 5_000, 300_000));
    expect(waits.reduce((sum, ms) => sum + ms, 0) / 60_000).toBeCloseTo(30.25, 2);
  });
});

describe('OutboxWorker', () => {
  it('returns false when nothing is due', async () => {
    expect(await build().runOnce()).toBe(false);
  });

  it('processes an event: ticket created, event DONE with outcome and ticket id', async () => {
    const id = await enqueue();

    expect(await build().runOnce()).toBe(true);

    const done = row(id);
    expect(done).toMatchObject({
      status: 'DONE',
      outcome: 'created',
      attempts: 1,
      locked_until: null,
    });
    expect(done.ticket_id).toBe(tickets.ticketsFor('prtg:2041')[0]?.id);
    const line = log.lines().find((l) => l['message'] === 'event processed');
    expect(line).toMatchObject({ event_id: id, sensor_id: '2041', outcome: 'created', attempt: 1 });
  });

  it('8: a retryable failure keeps the event PENDING, pushes out the next attempt and leaves state alone', async () => {
    const worker = build();
    const id = await enqueue();
    tickets.failNext(1);

    expect(await worker.runOnce()).toBe(true);

    expect(row(id)).toMatchObject({
      status: 'PENDING',
      attempts: 1,
      next_attempt_at: new Date(clock.now().getTime() + BASE_MS).toISOString(),
      locked_until: null,
    });
    expect(row(id).last_error).toContain('fake ticketing failure');
    expect(await alerts.get('2041')).toBeNull();

    // Not due yet.
    expect(await worker.runOnce()).toBe(false);

    clock.advance(BASE_MS);
    expect(await worker.runOnce()).toBe(true);
    expect(row(id)).toMatchObject({
      status: 'DONE',
      outcome: 'created',
      attempts: 2,
      last_error: null,
    });
  });

  it('backs off exponentially between attempts', async () => {
    const worker = build();
    const id = await enqueue();
    tickets.failNext();

    const gaps: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      await worker.runOnce();
      const gap = new Date(row(id).next_attempt_at).getTime() - clock.now().getTime();
      gaps.push(gap);
      clock.advance(gap);
    }

    expect(gaps).toEqual([5_000, 10_000, 20_000, 40_000]);
  });

  it('9: a non-retryable error sends the event DEAD at once', async () => {
    const worker = build();
    const id = await enqueue();
    tickets.failNext(1, false);

    await worker.runOnce();

    expect(row(id)).toMatchObject({ status: 'DEAD', attempts: 1 });
    expect(row(id).last_error).toContain('fake ticketing failure');
    expect(log.lines().some((l) => l['level'] === 'error' && l['event_id'] === id)).toBe(true);
  });

  it('10: exhausted retries mark the event DEAD, and later events for the sensor still run', async () => {
    const worker = build({ maxAttempts: 3 });
    const first = await enqueue(makeAlert({ event: 'down' }));
    const second = await enqueue(makeAlert({ event: 'down', message: 'later' }));
    tickets.failNext(3);

    for (let i = 0; i < 3; i += 1) {
      await worker.runOnce();
      clock.advance(60_000);
    }
    expect(row(first)).toMatchObject({ status: 'DEAD', attempts: 3 });
    expect(row(second).status).toBe('PENDING');

    expect(await worker.runOnce()).toBe(true);
    expect(row(second)).toMatchObject({ status: 'DONE', outcome: 'created' });
  });

  it('11: two events for one sensor run in received order; the second waits for the first', async () => {
    const worker = build();
    const down = await enqueue(makeAlert({ event: 'down' }));
    const up = await enqueue(makeAlert({ event: 'up' }));
    tickets.failNext(1);

    // First attempt of `down` fails. `up` must not jump ahead even though it is due.
    await worker.runOnce();
    expect(await worker.runOnce()).toBe(false);
    expect(row(up)).toMatchObject({ status: 'PENDING', attempts: 0 });

    clock.advance(BASE_MS);
    await worker.runOnce();
    await worker.runOnce();

    expect(row(down).outcome).toBe('created');
    expect(row(up).outcome).toBe('resolved');
    // The first attempt failed on findOpen, so `create` ran exactly once.
    expect(tickets.calls.filter((c) => c === 'create')).toHaveLength(1);
    expect(tickets.ticketsFor('prtg:2041')[0]?.status).toBe('resolved');
  });

  it('keeps other sensors flowing while one sensor waits for a retry', async () => {
    const worker = build();
    const blocked = await enqueue(makeAlert({ sensorId: '1' }));
    const other = await enqueue(makeAlert({ sensorId: '2' }));
    tickets.failNext(1);

    await worker.runOnce();
    await worker.runOnce();

    expect(row(blocked).status).toBe('PENDING');
    expect(row(other)).toMatchObject({ status: 'DONE', outcome: 'created' });
  });

  it('12: an event left PROCESSING by a crash is reclaimed after its lease and processed once', async () => {
    const worker = build();
    const id = await enqueue();
    // Simulate a worker that claimed the event and then died.
    const claimed = await inbox.claimNext(clock.now(), LEASE_MS);
    expect(claimed?.id).toBe(id);
    expect(row(id).status).toBe('PROCESSING');

    expect(await worker.runOnce()).toBe(false);

    clock.advance(LEASE_MS);
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);

    expect(row(id)).toMatchObject({ status: 'DONE', outcome: 'created', attempts: 2 });
    expect(tickets.calls.filter((c) => c === 'create')).toHaveLength(1);
  });

  it('treats an unexpected error as retryable', async () => {
    const worker = build({}, { process: () => Promise.reject(new Error('database is locked')) });
    const id = await enqueue();

    await worker.runOnce();

    expect(row(id)).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(row(id).last_error).toContain('database is locked');
  });

  it('removes secrets from stored and logged error text', async () => {
    const worker = build(
      {},
      { process: () => Promise.reject(new Error(`401 for key ${TEST_API_KEY}`)) },
    );
    const id = await enqueue();

    await worker.runOnce();

    expect(row(id).last_error).toContain('[REDACTED]');
    expect(row(id).last_error).not.toContain(TEST_API_KEY);
    expect(log.output()).not.toContain(TEST_API_KEY);
  });

  it('sends an event with a damaged payload DEAD without retrying', async () => {
    db.prepare(
      `INSERT INTO events (id, sensor_id, event, payload, received_at, next_attempt_at)
       VALUES ('bad', '9', 'down', 'not json', ?, ?)`,
    ).run(clock.now().toISOString(), clock.now().toISOString());

    await build().runOnce();

    expect(row('bad')).toMatchObject({ status: 'DEAD', attempts: 1 });
    expect(row('bad').last_error).toContain('not a valid alert');
  });

  it('purges processed events older than the retention period, but keeps DEAD ones', async () => {
    const worker = build({ retentionDays: 30 });
    const done = await enqueue(makeAlert({ sensorId: '1' }));
    await worker.runOnce();
    const dead = await enqueue(makeAlert({ sensorId: '2' }));
    tickets.failNext(1, false);
    await worker.runOnce();
    expect([row(done).status, row(dead).status]).toEqual(['DONE', 'DEAD']);

    clock.advance(29 * 86_400_000);
    await worker.runOnce();
    expect(db.prepare('SELECT COUNT(*) FROM events').pluck().get()).toBe(2);

    clock.advance(2 * 86_400_000);
    await worker.runOnce();
    expect(db.prepare('SELECT status FROM events').pluck().all()).toEqual(['DEAD']);
  });

  describe('background loop', () => {
    it('picks up events by itself and stops cleanly', async () => {
      const worker = build();
      const id = await enqueue();

      worker.start();
      worker.start(); // idempotent
      await vi.waitFor(() => {
        expect(row(id).status).toBe('DONE');
      });
      const late = await enqueue(makeAlert({ sensorId: '77' }));
      await vi.waitFor(() => {
        expect(row(late).status).toBe('DONE');
      });
      await worker.stop();

      const after = await enqueue(makeAlert({ sensorId: '78' }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(row(after).status).toBe('PENDING');
    });

    it('survives a failing queue and keeps polling', async () => {
      const worker = build();
      const id = await enqueue();
      const claim = vi.spyOn(inbox, 'claimNext').mockRejectedValueOnce(new Error('disk I/O error'));

      worker.start();
      await vi.waitFor(() => {
        expect(row(id).status).toBe('DONE');
      });
      await worker.stop();

      expect(claim).toHaveBeenCalled();
      expect(log.lines().some((l) => l['message'] === 'worker iteration failed')).toBe(true);
    });
  });
});

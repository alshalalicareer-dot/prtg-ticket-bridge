import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InHouseTicketAdapter } from '../../src/adapters/in-house-ticket-adapter.ts';
import { AlertProcessor } from '../../src/domain/alert-processor.ts';
import { SqliteAlertRepository } from '../../src/infra/db/sqlite-alert-repository.ts';
import { SqliteEventInbox } from '../../src/infra/db/sqlite-event-inbox.ts';
import { OutboxWorker } from '../../src/infra/worker.ts';
import {
  createMockTicketingServer,
  type MockTicket,
  type MockTicketingServer,
} from '../../tools/mock-ticketing/mock-ticketing-server.ts';
import { buildTestApp, MutableClock, TEST_API_KEY, TEST_TOKEN, type TestApp } from '../helpers.ts';

/*
 * The whole Phase 1 flow, wired the way server.ts wires it, with a real HTTP hop to the mock
 * ticketing server: PRTG request -> inbox -> worker -> InHouseTicketAdapter -> mock.
 */

const DEBOUNCE_SECONDS = 120;
const MAX_ATTEMPTS = 3;

let mock: MockTicketingServer;
let mockUrl: string;
let clock: MutableClock;
let test: TestApp;
let queue: SqliteEventInbox;
let worker: OutboxWorker;
let eventTimes = 0;

async function mockApi(method: string, path: string, body?: unknown): Promise<void> {
  await fetch(`${mockUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${TEST_API_KEY}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Sends an alert as PRTG would (form POST) and returns the stored event id. */
async function send(
  event: 'down' | 'up',
  sensorId = '2041',
  eventTime = `2026-12-19 10:00:${String((eventTimes += 1)).padStart(2, '0')}`,
): Promise<string> {
  const form = new URLSearchParams({
    token: TEST_TOKEN,
    event,
    sensor_id: sensorId,
    device_id: '2040',
    device_name: 'SW-HQ-01',
    host: '10.1.1.5',
    message: 'Ping timeout',
    event_time: eventTime,
  });
  const res = await test.app.inject({
    method: 'POST',
    url: '/api/v1/prtg/alerts',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: form.toString(),
  });
  expect(res.statusCode).toBe(202);
  return res.json<{ event_id: string }>().event_id;
}

function eventRow(id: string): { status: string; outcome: string | null; attempts: number } {
  return test.db
    .prepare<[string], { status: string; outcome: string | null; attempts: number }>(
      'SELECT status, outcome, attempts FROM events WHERE id = ?',
    )
    .get(id) as { status: string; outcome: string | null; attempts: number };
}

/** Runs the worker until nothing more is due now. */
async function drain(): Promise<void> {
  while (await worker.runOnce()) {
    // keep going
  }
}

function ticketsFor(sensorId: string): MockTicket[] {
  return [...mock.tickets.values()].filter((t) => t.external_key === `prtg:${sensorId}`);
}

async function queueHealth(): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await test.app.inject({ method: 'GET', url: '/healthz/queue' });
  return { status: res.statusCode, body: res.json() };
}

beforeEach(async () => {
  mock = createMockTicketingServer({ apiKey: TEST_API_KEY });
  mockUrl = `http://127.0.0.1:${String(await mock.listen(0))}/api`;
  clock = new MutableClock();
  eventTimes = 0;
  test = buildTestApp({ clock });
  queue = new SqliteEventInbox(test.db);
  worker = new OutboxWorker({
    queue,
    clock,
    logger: test.log.logger,
    processor: new AlertProcessor(
      new InHouseTicketAdapter({
        baseUrl: mockUrl,
        apiKey: TEST_API_KEY,
        queue: 'NETWORK',
        timeoutMs: 2000,
      }),
      new SqliteAlertRepository(test.db),
      {
        debounceSeconds: DEBOUNCE_SECONDS,
        prtgBaseUrl: 'https://prtg.example.local',
        ticket: { priority: 'High', category: 'Network', assignmentGroup: 'NetOps' },
      },
    ),
    options: { maxAttempts: MAX_ATTEMPTS, retentionDays: 30, secrets: [TEST_API_KEY, TEST_TOKEN] },
  });
});

afterEach(async () => {
  await test.close();
  await mock.close();
});

describe('Phase 1 flow, end to end', () => {
  it('down creates a ticket with the right content', async () => {
    const id = await send('down');
    await drain();

    expect(eventRow(id)).toMatchObject({ status: 'DONE', outcome: 'created' });
    const [ticket] = ticketsFor('2041');
    expect(ticket).toMatchObject({
      status: 'open',
      queue: 'NETWORK',
      priority: 'High',
      title: '[PRTG] SW-HQ-01 (10.1.1.5) is DOWN - Ping',
    });
    expect(ticket?.description).toContain(
      'Open in PRTG: https://prtg.example.local/device.htm?id=2040',
    );
  });

  it('repeat down adds a comment, not a ticket; a duplicate delivery changes nothing', async () => {
    await send('down');
    await drain();
    clock.advance(30 * 60_000);
    const repeat = await send('down', '2041', 'repeat-1');
    await drain();

    expect(eventRow(repeat).outcome).toBe('updated');
    expect(ticketsFor('2041')).toHaveLength(1);
    expect(ticketsFor('2041')[0]?.comments.map((c) => c.text)).toEqual([
      expect.stringContaining('Repeat #1'),
    ]);

    const duplicate = await send('down', '2041', 'repeat-1');
    expect(duplicate).toBe(repeat);
    await drain();
    expect(ticketsFor('2041')[0]?.comments).toHaveLength(1);
  });

  it('up resolves the ticket and notes the downtime', async () => {
    await send('down');
    await drain();
    clock.advance(5 * 60_000);
    const up = await send('up');
    await drain();

    expect(eventRow(up).outcome).toBe('resolved');
    expect(ticketsFor('2041')[0]).toMatchObject({ status: 'resolved' });
    expect(ticketsFor('2041')[0]?.resolution_note).toContain('Downtime: 5 min');
  });

  it('flapping reopens the same ticket inside the window, and opens a new one outside it', async () => {
    await send('down');
    await drain();
    clock.advance(60_000);
    await send('up');
    await drain();

    clock.advance(30_000);
    const flap = await send('down');
    await drain();
    expect(eventRow(flap).outcome).toBe('reopened');
    expect(ticketsFor('2041')).toHaveLength(1);
    expect(ticketsFor('2041')[0]).toMatchObject({ status: 'open', reopen_count: 1 });

    clock.advance(60_000);
    await send('up');
    await drain();
    clock.advance((DEBOUNCE_SECONDS + 1) * 1000);
    const later = await send('down');
    await drain();

    expect(eventRow(later).outcome).toBe('created');
    expect(ticketsFor('2041')).toHaveLength(2);
  });

  it('a ticketing outage is retried with backoff and the ticket appears once it is back', async () => {
    await mockApi('POST', '/__admin/fail', { status: 503, count: 2 });
    const id = await send('down');

    await drain();
    expect(eventRow(id)).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(await queueHealth()).toMatchObject({ status: 200, body: { pending: 1, dead: 0 } });
    expect(ticketsFor('2041')).toHaveLength(0);

    clock.advance(5_000);
    await drain();
    expect(eventRow(id)).toMatchObject({ status: 'PENDING', attempts: 2 });

    clock.advance(10_000);
    await drain();
    expect(eventRow(id)).toMatchObject({ status: 'DONE', outcome: 'created', attempts: 3 });
    expect(ticketsFor('2041')).toHaveLength(1);
    expect(await queueHealth()).toMatchObject({ status: 200, body: { pending: 0, dead: 0 } });
  });

  it('a long outage ends DEAD, /healthz/queue says so, and requeue recovers it', async () => {
    await mockApi('POST', '/__admin/fail', { status: 503, count: 100 });
    const id = await send('down');

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      await drain();
      clock.advance(60_000);
    }
    expect(eventRow(id)).toMatchObject({ status: 'DEAD', attempts: MAX_ATTEMPTS });
    expect(await queueHealth()).toMatchObject({
      status: 503,
      body: { status: 'degraded', dead: 1 },
    });

    await mockApi('DELETE', '/__admin/fail');
    expect(await queue.requeueDead(clock.now())).toBe(1);
    await drain();

    expect(eventRow(id)).toMatchObject({ status: 'DONE', outcome: 'created' });
    expect(ticketsFor('2041')).toHaveLength(1);
    expect(await queueHealth()).toMatchObject({ status: 200, body: { dead: 0 } });
  });

  it('a non-retryable ticketing error (bad request) goes DEAD on the first attempt', async () => {
    await mockApi('POST', '/__admin/fail', { status: 400, count: 1 });
    const id = await send('down');

    await drain();

    expect(eventRow(id)).toMatchObject({ status: 'DEAD', attempts: 1 });
  });

  it('keeps one sensor from blocking another during an outage', async () => {
    await mockApi('POST', '/__admin/fail', { status: 503, count: 1 });
    const blocked = await send('down', '1');
    const other = await send('down', '2');

    await drain();

    expect(eventRow(blocked).status).toBe('PENDING');
    expect(eventRow(other)).toMatchObject({ status: 'DONE', outcome: 'created' });
  });

  it('never writes the bridge token or the ticketing key to logs, events or tickets', async () => {
    await mockApi('POST', '/__admin/fail', { status: 503, count: 1 });
    await send('down');
    await drain();
    clock.advance(5_000);
    await drain();

    const stored = JSON.stringify(test.db.prepare('SELECT * FROM events').all());
    const tickets = JSON.stringify([...mock.tickets.values()]);
    for (const secret of [TEST_TOKEN, TEST_API_KEY]) {
      expect(test.log.output()).not.toContain(secret);
      expect(stored).not.toContain(secret);
      expect(tickets).not.toContain(secret);
    }
  });
});

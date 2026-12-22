import { afterEach, describe, expect, it } from 'vitest';
import { SqliteEventInbox } from '../../src/infra/db/sqlite-event-inbox.ts';
import { buildTestApp, FIXED_NOW, makeAlert, TEST_TOKEN, type TestApp } from '../helpers.ts';

let current: TestApp | undefined;

function setup(...args: Parameters<typeof buildTestApp>): TestApp {
  current = buildTestApp(...args);
  return current;
}

afterEach(async () => {
  await current?.close();
  current = undefined;
});

/** Stores an event that arrived `secondsAgo` before the app's fixed clock. */
async function storeEvent({ db }: TestApp, secondsAgo: number, sensorId = '2041'): Promise<string> {
  const inbox = new SqliteEventInbox(db);
  const receivedAt = new Date(FIXED_NOW.getTime() - secondsAgo * 1000);
  const { eventId } = await inbox.append(makeAlert({ sensorId }), receivedAt);
  return eventId;
}

describe('GET /healthz/queue', () => {
  it('returns 200 with zero counts when the queue is empty', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', pending: 0, dead: 0, oldest_pending_seconds: 0 });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('stays 200 while pending events are fresh, and reports their age', async () => {
    const test = setup();
    await storeEvent(test, 30);

    const res = await test.app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', pending: 1, dead: 0, oldest_pending_seconds: 30 });
  });

  it('turns 503 only once the oldest pending event is older than the stale limit', async () => {
    const test = setup({ env: { BRIDGE_QUEUE_STALE_SECONDS: '600' } });
    await storeEvent(test, 600);
    expect((await test.app.inject({ method: 'GET', url: '/healthz/queue' })).statusCode).toBe(200);

    await storeEvent(test, 601, '9');
    const res = await test.app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'degraded',
      pending: 2,
      dead: 0,
      oldest_pending_seconds: 601,
    });
  });

  it('turns 503 when any event is DEAD', async () => {
    const test = setup();
    const id = await storeEvent(test, 5);
    test.db.prepare("UPDATE events SET status = 'DEAD' WHERE id = ?").run(id);

    const res = await test.app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'degraded',
      pending: 0,
      dead: 1,
      oldest_pending_seconds: 0,
    });
  });

  it('returns counts only, never alert content', async () => {
    const test = setup();
    await storeEvent(test, 5);

    const res = await test.app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.body).not.toMatch(/SW-HQ-01|2041|10\.1\.1\.5|Ping timeout/);
  });

  it('returns 503 and logs when the statistics cannot be read, without leaking the error', async () => {
    const { app, log } = setup({
      queue: { stats: () => Promise.reject(new Error('no such table: events')) },
    });

    const res = await app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable' });
    expect(res.body).not.toContain('table');
    expect(log.lines().some((l) => l['message'] === 'queue statistics failed')).toBe(true);
  });

  it('is subject to the IP allowlist and needs no token', async () => {
    const { app } = setup();

    const blocked = await app.inject({
      method: 'GET',
      url: '/healthz/queue',
      remoteAddress: '10.9.9.9',
    });
    const allowed = await app.inject({ method: 'GET', url: '/healthz/queue' });

    expect(blocked.statusCode).toBe(403);
    expect(allowed.statusCode).toBe(200);
  });
});

describe('GET /healthz', () => {
  it('returns 200 ok with no-store caching', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/healthz' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns 503 when the database does not answer', async () => {
    const { app, db } = setup();
    db.close();
    const res = await app.inject({ method: 'GET', url: '/healthz' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable' });
  });

  it('returns 503 and logs when the liveness check throws, without leaking the error', async () => {
    const { app, log } = setup({
      checkLiveness: () => Promise.reject(new Error('database is locked at C:\\data\\bridge.db')),
    });
    const res = await app.inject({ method: 'GET', url: '/healthz' });

    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('database');
    expect(log.lines().some((l) => l['message'] === 'liveness check failed')).toBe(true);
  });

  it('is subject to the IP allowlist', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/healthz', remoteAddress: '10.9.9.9' });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'forbidden' });
  });

  it('does not answer HEAD (no implicit HEAD routes)', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'HEAD', url: '/healthz' });
    expect(res.statusCode).toBe(404);
  });
});

describe('request ids', () => {
  it('sets a generated X-Request-Id and logs it as request_id', async () => {
    const { app, log } = setup();
    const res = await app.inject({ method: 'GET', url: '/healthz' });

    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^req-[0-9a-f-]{36}$/);
    const requestLines = log.lines().filter((l) => l['request_id'] === id);
    expect(requestLines.map((l) => l['message'])).toEqual([
      'incoming request',
      'request completed',
    ]);
  });

  it('ignores a caller-supplied request id', async () => {
    const { app } = setup();
    const res = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'forged-id' },
    });
    expect(res.headers['x-request-id']).not.toBe('forged-id');
  });

  it('sets X-Request-Id on rejected requests too', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/healthz', remoteAddress: '10.9.9.9' });
    expect(res.headers['x-request-id']).toMatch(/^req-/);
  });
});

describe('error responses', () => {
  it('returns the standard error body for unknown routes', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/nope' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: 'not_found',
      message: 'Not found',
      request_id: res.headers['x-request-id'],
    });
  });

  it('hides internal details of unexpected errors', async () => {
    const { app, log } = setup();
    app.get('/boom', () => {
      throw new Error('secret internal detail at /srv/app/x.ts:42');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: 'internal_error',
      message: 'Internal server error',
      request_id: res.headers['x-request-id'],
    });
    expect(log.output()).toContain('secret internal detail');
  });

  it('does not echo framework error messages that can quote the request', async () => {
    const { app } = setup();
    app.post('/echo', () => ({}));
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"token": "quoted-in-parser-error',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_parameter', message: 'Invalid request' });
    expect(res.body).not.toContain('quoted-in-parser-error');
  });
});

describe('token redaction in request logs', () => {
  it('never writes the token to the log when it is sent in the query string', async () => {
    const { app, log } = setup();
    await app.inject({ method: 'GET', url: `/healthz?token=${TEST_TOKEN}&sensor_id=2041` });
    await app.inject({ method: 'GET', url: `/nope?token=${encodeURIComponent(TEST_TOKEN)}` });

    expect(log.output()).not.toContain(TEST_TOKEN);
    const incoming = log.lines().find((l) => l['message'] === 'incoming request');
    expect(incoming?.['req']).toMatchObject({ url: '/healthz?token=[REDACTED]&sensor_id=2041' });
  });
});

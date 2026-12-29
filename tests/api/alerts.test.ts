import { afterEach, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'fastify';
import { ALERTS_PATH } from '../../src/http/routes/alerts.ts';
import type { EventInbox } from '../../src/ports/event-inbox.ts';
import {
  buildTestApp,
  FIXED_NOW,
  TEST_TOKEN,
  TEST_TOKEN_NEXT,
  type TestApp,
  type TestAppOptions,
} from '../helpers.ts';

const ALERT = {
  event: 'down',
  sensor_id: '2041',
  device_id: '2040',
  device_name: 'SW-HQ-01',
  host: '10.1.1.5',
  message: 'Ping timeout',
  event_time: '2026-12-19 10:15:02',
} as const;

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let current: TestApp | undefined;

function setup(options?: TestAppOptions): TestApp {
  current = buildTestApp(options);
  return current;
}

afterEach(async () => {
  await current?.close();
  current = undefined;
});

const form = (params: Record<string, string>): string => new URLSearchParams(params).toString();

function postForm(
  params: Record<string, string>,
  extra: Partial<InjectOptions> = {},
): InjectOptions {
  return { method: 'POST', url: ALERTS_PATH, headers: FORM, payload: form(params), ...extra };
}

function countEvents(app: TestApp): number {
  return (app.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
}

describe('accepted input formats', () => {
  it('accepts a form-encoded POST with 202 and stores one PENDING event', async () => {
    const t = setup();
    const res = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));

    expect(res.statusCode).toBe(202);
    const body = res.json<{ event_id: string }>();
    expect(body).toEqual({
      status: 'accepted',
      event_id: expect.stringMatching(UUID) as unknown,
      sensor_id: '2041',
      duplicate: false,
    });
    expect(t.db.prepare('SELECT id, status, received_at FROM events').get()).toEqual({
      id: body.event_id,
      status: 'PENDING',
      received_at: FIXED_NOW.toISOString(),
    });
  });

  it('accepts form-encoded with a charset parameter', async () => {
    const t = setup();
    const res = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        { headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } },
      ),
    );
    expect(res.statusCode).toBe(202);
  });

  it('accepts JSON, including numeric ids', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'POST',
      url: ALERTS_PATH,
      payload: { token: TEST_TOKEN, ...ALERT, sensor_id: 2041, device_id: 2040 },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ sensor_id: '2041' });
  });

  it('does not accept GET: nothing is stored', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'GET',
      url: `${ALERTS_PATH}?${form({ token: TEST_TOKEN, ...ALERT })}`,
    });
    expect(res.statusCode).toBe(404);
    expect(countEvents(t)).toBe(0);
  });

  it('does not read the token from the query string', async () => {
    const t = setup();
    const noBody = await t.app.inject({
      method: 'POST',
      url: `${ALERTS_PATH}?${form({ token: TEST_TOKEN, ...ALERT })}`,
    });
    const bodyWithoutToken = await t.app.inject({
      method: 'POST',
      url: `${ALERTS_PATH}?token=${TEST_TOKEN}`,
      headers: FORM,
      payload: form({ ...ALERT }),
    });
    expect(noBody.statusCode).toBe(401);
    expect(bodyWithoutToken.statusCode).toBe(401);
    expect(countEvents(t)).toBe(0);
  });

  it('ignores alert fields in the query string', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'POST',
      url: `${ALERTS_PATH}?sensor_id=9999`,
      headers: FORM,
      payload: form({ token: TEST_TOKEN, ...ALERT }),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ sensor_id: '2041' });
  });

  it('rejects unsupported content types with 415', async () => {
    const t = setup();
    for (const type of ['text/plain', 'application/xml', 'multipart/form-data; boundary=x']) {
      const res = await t.app.inject({
        method: 'POST',
        url: ALERTS_PATH,
        headers: { 'content-type': type },
        payload: form({ token: TEST_TOKEN, ...ALERT }),
      });
      expect(res.statusCode, type).toBe(415);
      expect(res.json()).toMatchObject({ error: 'unsupported_media_type' });
    }
    expect(countEvents(t)).toBe(0);
  });

  it('rejects a body over 16 KB with 413', async () => {
    const t = setup();
    const res = await t.app.inject(
      postForm({ token: TEST_TOKEN, ...ALERT, message: 'x'.repeat(16 * 1024) }),
    );
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ error: 'payload_too_large' });
  });

  it('rejects a JSON body that is not an object', async () => {
    const t = setup();
    const res = await t.app.inject({ method: 'POST', url: ALERTS_PATH, payload: [ALERT] });
    expect(res.statusCode).toBe(400);
  });

  it.each(['PUT', 'DELETE', 'PATCH', 'HEAD'] as const)('does not serve %s', async (method) => {
    const t = setup();
    const res = await t.app.inject({ method, url: ALERTS_PATH });
    expect(res.statusCode).toBe(404);
    expect(countEvents(t)).toBe(0);
  });
});

describe('authentication', () => {
  it.each([
    ['missing token', {}],
    ['wrong token', { token: 'w'.repeat(48) }],
    ['empty token', { token: '' }],
  ])('rejects %s with 401 and stores nothing', async (_label, tokenParams) => {
    const t = setup();
    const res = await t.app.inject(postForm({ ...tokenParams, ...ALERT }));

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: 'unauthorized',
      message: 'Unauthorized',
      request_id: res.headers['x-request-id'],
    });
    expect(countEvents(t)).toBe(0);
  });

  it('accepts the rotation token', async () => {
    const t = setup({ env: { BRIDGE_TOKEN_NEXT: TEST_TOKEN_NEXT } });
    const res = await t.app.inject(postForm({ token: TEST_TOKEN_NEXT, ...ALERT }));
    expect(res.statusCode).toBe(202);
  });

  it('checks the token before validating, so unauthenticated callers learn nothing', async () => {
    const t = setup();
    const res = await t.app.inject(postForm({ event: 'bogus' }));
    expect(res.statusCode).toBe(401);
  });

  it('logs the failure reason without the submitted token', async () => {
    const t = setup();
    const attempted = 'attempted-token-value-1234567890';
    await t.app.inject(postForm({ token: attempted, ...ALERT }));

    const line = t.log.lines().find((l) => l['message'] === 'authentication failed');
    expect(line).toMatchObject({ level: 'warn', reason: 'invalid_token' });
    expect(t.log.output()).not.toContain(attempted);
  });
});

describe('source IP allowlist', () => {
  it('rejects a disallowed source with 403 before reading the body', async () => {
    const t = setup();
    const res = await t.app.inject(
      postForm({ token: TEST_TOKEN, ...ALERT }, { remoteAddress: '10.9.9.9' }),
    );
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'forbidden' });
    expect(countEvents(t)).toBe(0);
  });

  it('ignores X-Forwarded-For when no trusted proxy is configured', async () => {
    const t = setup({ env: { BRIDGE_ALLOWED_IPS: '10.0.0.5' } });
    const res = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        { remoteAddress: '10.9.9.9', headers: { ...FORM, 'x-forwarded-for': '10.0.0.5' } },
      ),
    );
    expect(res.statusCode).toBe(403);
  });

  it('ignores a spoofed X-Forwarded-For from a peer that is not the trusted proxy', async () => {
    const t = setup({
      env: { BRIDGE_ALLOWED_IPS: '10.0.0.5', BRIDGE_TRUSTED_PROXY: '127.0.0.1' },
    });
    const res = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        { remoteAddress: '10.9.9.9', headers: { ...FORM, 'x-forwarded-for': '10.0.0.5' } },
      ),
    );
    expect(res.statusCode).toBe(403);
  });

  it('uses X-Forwarded-For when the request comes through the trusted proxy', async () => {
    const t = setup({
      env: { BRIDGE_ALLOWED_IPS: '10.0.0.5', BRIDGE_TRUSTED_PROXY: '127.0.0.1' },
    });
    const allowed = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        { remoteAddress: '127.0.0.1', headers: { ...FORM, 'x-forwarded-for': '10.0.0.5' } },
      ),
    );
    expect(allowed.statusCode).toBe(202);

    const blocked = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        { remoteAddress: '127.0.0.1', headers: { ...FORM, 'x-forwarded-for': '10.9.9.9' } },
      ),
    );
    expect(blocked.statusCode).toBe(403);
  });

  it('takes the client address nearest the proxy, not a value prepended by the client', async () => {
    const t = setup({
      env: { BRIDGE_ALLOWED_IPS: '10.0.0.5', BRIDGE_TRUSTED_PROXY: '127.0.0.1' },
    });
    // The client claims 10.0.0.5; the proxy appends the real peer 10.9.9.9.
    const res = await t.app.inject(
      postForm(
        { token: TEST_TOKEN, ...ALERT },
        {
          remoteAddress: '127.0.0.1',
          headers: { ...FORM, 'x-forwarded-for': '10.0.0.5, 10.9.9.9' },
        },
      ),
    );
    expect(res.statusCode).toBe(403);
  });
});

describe('validation', () => {
  it.each([
    ['missing sensor_id', { sensor_id: '' }, 'sensor_id is required'],
    ['missing event', { event: '' }, 'event is required'],
    ['invalid event', { event: 'restart' }, 'event must be "down" or "up"'],
    ['non-numeric sensor_id', { sensor_id: 'abc' }, 'sensor_id must contain digits only'],
    [
      'unreplaced placeholder',
      { sensor_id: '%sensorid' },
      'sensor_id contains an unreplaced PRTG placeholder',
    ],
  ])('rejects %s with 400 and a field-level message', async (_label, override, message) => {
    const t = setup();
    const res = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT, ...override }));

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: 'invalid_parameter',
      message,
      request_id: res.headers['x-request-id'],
    });
    expect(countEvents(t)).toBe(0);
  });

  it('logs the invalid field names, never the submitted values or the token', async () => {
    const t = setup();
    const secretValue = 'SECRET-VALUE-abc123';
    const res = await t.app.inject(
      postForm({
        token: TEST_TOKEN,
        ...ALERT,
        sensor_id: '%sensorid',
        device_id: `x${secretValue}`,
        host: '',
      }),
    );

    expect(res.statusCode).toBe(400);
    const line = t.log.lines().find((l) => l['message'] === 'alert validation failed');
    expect(line).toMatchObject({
      level: 'warn',
      invalid_fields: [
        'sensor_id contains an unreplaced PRTG placeholder',
        'device_id must contain digits only',
        'host is required',
      ],
    });
    expect(t.log.output()).not.toContain(secretValue);
    expect(t.log.output()).not.toContain(TEST_TOKEN);
  });

  it('rejects a list where a single text value is expected', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'POST',
      url: ALERTS_PATH,
      payload: { token: TEST_TOKEN, ...ALERT, host: ['a', 'b'] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ message: 'host must be a single text value' });
  });

  it('rejects a prototype-polluting JSON body', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'POST',
      url: ALERTS_PATH,
      headers: { 'content-type': 'application/json' },
      payload: `{"token":"${TEST_TOKEN}","__proto__":{"event":"down"}}`,
    });
    expect(res.statusCode).toBe(400);
    expect(({} as Record<string, unknown>)['event']).toBeUndefined();
  });

  it('does not let a form __proto__ key change the input', async () => {
    const t = setup();
    const res = await t.app.inject({
      method: 'POST',
      url: ALERTS_PATH,
      headers: FORM,
      payload: `token=${TEST_TOKEN}&__proto__[event]=down&sensor_id=1`,
    });
    expect(res.statusCode).toBe(400);
    expect(({} as Record<string, unknown>)['event']).toBeUndefined();
  });
});

describe('idempotency', () => {
  it('stores the same event once; repeats get 202 with the same event_id', async () => {
    const t = setup();
    const first = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));
    const second = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));
    const viaJson = await t.app.inject({
      method: 'POST',
      url: ALERTS_PATH,
      payload: { token: TEST_TOKEN, ...ALERT },
    });

    const id = first.json<{ event_id: string }>().event_id;
    expect(second.statusCode).toBe(202);
    expect(second.json()).toEqual({
      status: 'accepted',
      event_id: id,
      sensor_id: '2041',
      duplicate: true,
    });
    expect(viaJson.json()).toMatchObject({ event_id: id, duplicate: true });
    expect(countEvents(t)).toBe(1);
  });

  it('treats a repeat-down with a new event_time as a new event', async () => {
    const t = setup();
    await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));
    const repeat = await t.app.inject(
      postForm({ token: TEST_TOKEN, ...ALERT, event_time: '2026-12-19 10:45:02' }),
    );
    expect(repeat.json()).toMatchObject({ duplicate: false });
    expect(countEvents(t)).toBe(2);
  });

  it('treats event case and whitespace as the same event', async () => {
    const t = setup();
    await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));
    const res = await t.app.inject(
      postForm({ token: TEST_TOKEN, ...ALERT, event: 'DOWN', event_time: ` ${ALERT.event_time} ` }),
    );
    expect(res.json()).toMatchObject({ duplicate: true });
  });
});

describe('storage failure', () => {
  it('returns 500 without internal details when the event cannot be stored', async () => {
    const failing: EventInbox = {
      append: () => Promise.reject(new Error('SQLITE_FULL: database or disk is full at /data')),
    };
    const t = setup({ inbox: failing });
    const res = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: 'internal_error',
      message: 'Internal server error',
      request_id: res.headers['x-request-id'],
    });
    expect(countEvents(t)).toBe(0);
    expect(t.log.output()).toContain('SQLITE_FULL');
  });

  it('returns 500 when the real database is unavailable', async () => {
    const t = setup();
    t.db.close();
    const res = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));
    expect(res.statusCode).toBe(500);
  });
});

describe('secrets', () => {
  it('never puts the token in logs, stored payloads or responses', async () => {
    const t = setup();
    const responses = await Promise.all([
      t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT })),
      // A token wrongly sent in the URL is rejected and must still stay out of the logs.
      t.app.inject({
        method: 'POST',
        url: `${ALERTS_PATH}?${form({ token: TEST_TOKEN, ...ALERT, event_time: 't2' })}`,
      }),
      t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT, sensor_id: 'bad' })),
      t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }, { remoteAddress: '10.9.9.9' })),
    ]);

    for (const res of responses) expect(res.body).not.toContain(TEST_TOKEN);
    expect(t.log.output()).not.toContain(TEST_TOKEN);
    const payloads = t.db.prepare<[], string>('SELECT payload FROM events').pluck().all();
    expect(payloads).toHaveLength(1);
    for (const payload of payloads) {
      expect(payload).not.toContain(TEST_TOKEN);
      expect(payload).not.toContain('token');
    }
  });

  it('logs each accepted alert with event_id, sensor_id, event and duplicate flag', async () => {
    const t = setup();
    const res = await t.app.inject(postForm({ token: TEST_TOKEN, ...ALERT }));

    const line = t.log.lines().find((l) => l['message'] === 'alert accepted');
    expect(line).toMatchObject({
      request_id: res.headers['x-request-id'],
      event_id: res.json<{ event_id: string }>().event_id,
      sensor_id: '2041',
      event: 'down',
      duplicate: false,
    });
  });
});

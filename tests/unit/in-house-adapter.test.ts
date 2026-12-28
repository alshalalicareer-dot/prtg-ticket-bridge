import { describe, expect, it } from 'vitest';
import { InHouseTicketAdapter } from '../../src/adapters/in-house-ticket-adapter.ts';
import { TicketingError, type TicketDraft } from '../../src/ports/ticket-adapter.ts';
import { TEST_API_KEY } from '../helpers.ts';

const BASE = 'https://tickets.example.local/api';

const DRAFT: TicketDraft = {
  externalKey: 'prtg:2041',
  title: 'T',
  description: 'D',
  priority: 'High',
  category: 'Network',
  assignmentGroup: 'NetOps',
};

interface Captured {
  url: string;
  init: RequestInit;
}

type Responder = (call: Captured) => Response | Promise<Response>;

function setup(responder: Responder = () => json(200, {})): {
  adapter: InHouseTicketAdapter;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init: init ?? {} };
    calls.push(call);
    return responder(call);
  };
  const adapter = new InHouseTicketAdapter({
    baseUrl: BASE,
    apiKey: TEST_API_KEY,
    queue: 'NETWORK',
    timeoutMs: 1000,
    fetch: fetchStub,
  });
  return { adapter, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function headersOf(call: Captured | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>;
}

async function failureOf(work: Promise<unknown>): Promise<TicketingError> {
  try {
    await work;
  } catch (err: unknown) {
    if (err instanceof TicketingError) return err;
    throw err;
  }
  throw new Error('expected a TicketingError');
}

describe('request shape', () => {
  it('create: POSTs the ticket with the queue, Bearer auth and no idempotency key', async () => {
    const { adapter, calls } = setup(() => json(201, { id: 'T-9' }));

    expect(await adapter.create(DRAFT)).toBe('T-9');

    const call = calls[0];
    expect(call?.url).toBe(`${BASE}/tickets`);
    expect(call?.init.method).toBe('POST');
    expect(headersOf(call)).toMatchObject({
      authorization: `Bearer ${TEST_API_KEY}`,
      'content-type': 'application/json',
    });
    expect(headersOf(call)).not.toHaveProperty('idempotency-key');
    expect(JSON.parse(call?.init.body as string)).toEqual({
      external_key: 'prtg:2041',
      queue: 'NETWORK',
      title: 'T',
      description: 'D',
      priority: 'High',
      category: 'Network',
      assignment_group: 'NetOps',
    });
    expect(call?.init.redirect).toBe('error');
  });

  it('create accepts 200 for an existing open ticket (R2)', async () => {
    const { adapter } = setup(() => json(200, { id: 'T-1' }));
    expect(await adapter.create(DRAFT)).toBe('T-1');
  });

  it.each([
    [
      'comment',
      (a: InHouseTicketAdapter) => a.comment('T 1', 'hello'),
      'comments',
      { text: 'hello' },
    ],
    [
      'resolve',
      (a: InHouseTicketAdapter) => a.resolve('T 1', 'fixed'),
      'resolve',
      { note: 'fixed' },
    ],
    ['reopen', (a: InHouseTicketAdapter) => a.reopen('T 1', 'again'), 'reopen', { note: 'again' }],
  ] as const)('%s: POSTs to the ticket with an idempotency key', async (_name, run, path, body) => {
    const { adapter, calls } = setup();

    await run(adapter);
    await run(adapter);

    expect(calls[0]?.url).toBe(`${BASE}/tickets/T%201/${path}`);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual(body);
    const key = headersOf(calls[0])['idempotency-key'];
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // The same request repeats the same key, so the server can ignore it (R5).
    expect(headersOf(calls[1])['idempotency-key']).toBe(key);
  });

  it('uses different idempotency keys for different text or operation', async () => {
    const { adapter, calls } = setup();

    await adapter.comment('T-1', 'one');
    await adapter.comment('T-1', 'two');
    await adapter.reopen('T-1', 'one');

    const keys = calls.map((c) => headersOf(c)['idempotency-key']);
    expect(new Set(keys).size).toBe(3);
  });

  it('findOpen: queries by key, open status and queue; returns the first id or null', async () => {
    const { adapter, calls } = setup((call) =>
      call.url.includes('missing')
        ? json(200, { tickets: [] })
        : json(200, { tickets: [{ id: 'T-4' }, { id: 'T-5' }] }),
    );

    expect(await adapter.findOpen('prtg:2041')).toBe('T-4');
    expect(await adapter.findOpen('prtg:missing')).toBeNull();

    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe('/api/tickets');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      external_key: 'prtg:2041',
      status: 'open',
      queue: 'NETWORK',
    });
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.body).toBeUndefined();
  });
});

describe('error mapping', () => {
  it.each([
    [500, true],
    [502, true],
    [503, true],
    [429, true],
    [408, true],
    [400, false],
    [401, false],
    [403, false],
    [404, false],
    [409, false],
    [422, false],
  ])('HTTP %i is retryable: %s', async (status, retryable) => {
    const { adapter } = setup(() => json(status, { error: 'nope' }));

    const error = await failureOf(adapter.comment('T-1', 'x'));

    expect(error.retryable).toBe(retryable);
    expect(error.status).toBe(status);
    expect(error.message).toBe(`ticketing comment failed: HTTP ${String(status)}`);
  });

  it('treats a network error as retryable', async () => {
    const { adapter } = setup(() => {
      throw new TypeError('fetch failed');
    });

    const error = await failureOf(adapter.create(DRAFT));

    expect(error).toMatchObject({
      retryable: true,
      message: 'ticketing create failed: network error',
    });
  });

  it('treats a timeout as retryable', async () => {
    const adapter = new InHouseTicketAdapter({
      baseUrl: BASE,
      apiKey: TEST_API_KEY,
      queue: 'NETWORK',
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    });

    const error = await failureOf(adapter.findOpen('prtg:1'));

    expect(error).toMatchObject({ retryable: true, message: 'ticketing findOpen failed: timeout' });
  });

  it.each([
    ['not json', () => new Response('<html>proxy error</html>', { status: 200 })],
    ['wrong shape', () => json(200, { ticket: 'T-1' })],
    ['empty id', () => json(201, { id: '' })],
  ])('treats an unreadable 2xx (%s) as retryable', async (_name, respond) => {
    const { adapter } = setup(respond);

    const error = await failureOf(adapter.create(DRAFT));

    expect(error).toMatchObject({
      retryable: true,
      message: 'ticketing create failed: unexpected response',
    });
  });

  it('never puts the credential, URL or response body in an error message', async () => {
    const { adapter } = setup(() => json(500, { error: `echo ${TEST_API_KEY} at ${BASE}` }));

    const error = await failureOf(adapter.resolve('T-1', 'note'));

    expect(JSON.stringify([error.message, error.name, error.cause])).not.toContain(TEST_API_KEY);
    expect(error.message).not.toContain('tickets.example.local');
  });
});

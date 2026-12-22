import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InHouseTicketAdapter } from '../../src/adapters/in-house-ticket-adapter.ts';
import { TicketingError, type TicketDraft } from '../../src/ports/ticket-adapter.ts';
import {
  createMockTicketingServer,
  type MockTicketingServer,
} from '../../tools/mock-ticketing/mock-ticketing-server.ts';

const KEY = 'dev-key-for-tests';

const DRAFT: TicketDraft = {
  externalKey: 'prtg:2041',
  title: 'T',
  description: 'D',
  priority: 'High',
  category: 'Network',
  assignmentGroup: 'NetOps',
};

let mock: MockTicketingServer;
let baseUrl: string;
let adapter: InHouseTicketAdapter;
const extraServers: Server[] = [];

function adapterFor(url: string, apiKey = KEY, timeoutMs = 2000): InHouseTicketAdapter {
  return new InHouseTicketAdapter({ baseUrl: url, apiKey, queue: 'NETWORK', timeoutMs });
}

async function api(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  mock = createMockTicketingServer({ apiKey: KEY });
  baseUrl = `http://127.0.0.1:${String(await mock.listen(0))}/api`;
  adapter = adapterFor(baseUrl);
});

afterEach(async () => {
  await mock.close();
  await Promise.all(
    extraServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
          s.closeAllConnections();
        }),
    ),
  );
});

describe('InHouseTicketAdapter against the mock ticketing server', () => {
  it('create, then create again with the same key returns the same open ticket (R2)', async () => {
    const first = await adapter.create(DRAFT);
    const again = await adapter.create({ ...DRAFT, title: 'different title' });

    expect(again).toBe(first);
    expect(mock.tickets.size).toBe(1);
    expect(mock.tickets.get(first)).toMatchObject({
      external_key: 'prtg:2041',
      queue: 'NETWORK',
      status: 'open',
      priority: 'High',
      category: 'Network',
      assignment_group: 'NetOps',
    });
  });

  it('comment, resolve, reopen and findOpen work together', async () => {
    const id = await adapter.create(DRAFT);
    expect(await adapter.findOpen('prtg:2041')).toBe(id);

    await adapter.comment(id, 'Still down');
    await adapter.resolve(id, 'Recovered');
    expect(await adapter.findOpen('prtg:2041')).toBeNull();
    expect(mock.tickets.get(id)).toMatchObject({
      status: 'resolved',
      resolution_note: 'Recovered',
    });

    await adapter.reopen(id, 'Down again');
    expect(await adapter.findOpen('prtg:2041')).toBe(id);
    const ticket = mock.tickets.get(id);
    expect(ticket).toMatchObject({ status: 'open', reopen_count: 1, resolution_note: null });
    expect(ticket?.comments.map((c) => c.text)).toEqual(['Still down', 'Down again']);
  });

  it('a resolved key can get a new ticket', async () => {
    const first = await adapter.create(DRAFT);
    await adapter.resolve(first, 'ok');

    const second = await adapter.create(DRAFT);

    expect(second).not.toBe(first);
    expect(mock.tickets.size).toBe(2);
  });

  it('ignores a repeated comment, resolve and reopen (R5)', async () => {
    const id = await adapter.create(DRAFT);

    await adapter.comment(id, 'once');
    await adapter.comment(id, 'once');
    await adapter.resolve(id, 'done');
    await adapter.resolve(id, 'done');
    await adapter.reopen(id, 'flap');
    await adapter.reopen(id, 'flap');

    const ticket = mock.tickets.get(id);
    expect(ticket?.comments.map((c) => c.text)).toEqual(['once', 'flap']);
    expect(ticket?.reopen_count).toBe(1);
  });

  it('wrong credentials: non-retryable 401', async () => {
    const error = await adapterFor(baseUrl, 'wrong-key')
      .create(DRAFT)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TicketingError);
    expect(error).toMatchObject({ retryable: false, status: 401 });
  });

  it('unknown ticket: non-retryable 404', async () => {
    const error = await adapter.comment('MOCK-404', 'x').catch((e: unknown) => e);

    expect(error).toMatchObject({ retryable: false, status: 404 });
  });

  it('timeout: retryable, and does not hang', async () => {
    const silent = createServer(() => {
      // Never answers.
    });
    extraServers.push(silent);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((silent.address() as AddressInfo).port)}/api`;

    const error = await adapterFor(url, KEY, 100)
      .findOpen('prtg:1')
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ retryable: true, message: 'ticketing findOpen failed: timeout' });
  });

  it('nothing listening: retryable network error', async () => {
    const gone = createMockTicketingServer({ apiKey: KEY });
    const port = await gone.listen(0);
    await gone.close();

    const error = await adapterFor(`http://127.0.0.1:${String(port)}/api`)
      .create(DRAFT)
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      retryable: true,
      message: 'ticketing create failed: network error',
    });
  });
});

describe('mock ticketing server behaviour', () => {
  it('requires the API key on every route', async () => {
    const response = await fetch(`${baseUrl}/tickets`);
    expect(response.status).toBe(401);
    const admin = await fetch(`${baseUrl}/__admin/reset`, { method: 'POST' });
    expect(admin.status).toBe(401);
  });

  it('validates create requests and JSON bodies', async () => {
    expect((await api('POST', '/tickets', { title: 'only title' })).status).toBe(400);
    const bad = await fetch(`${baseUrl}/tickets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}` },
      body: '{not json',
    });
    expect(bad.status).toBe(400);
    expect((await api('POST', '/tickets/MOCK-1/comments', {})).status).toBe(404);
  });

  it('lists tickets with filters and reads one by id', async () => {
    const id = await adapter.create(DRAFT);
    await adapter.create({ ...DRAFT, externalKey: 'prtg:7' });
    await adapter.resolve(id, 'done');

    const all = await api('GET', '/tickets');
    const open = await api('GET', '/tickets?status=open');
    const one = await api('GET', `/tickets/${id}`);

    expect((all.json['tickets'] as unknown[]).length).toBe(2);
    expect((open.json['tickets'] as { external_key: string }[]).map((t) => t.external_key)).toEqual(
      ['prtg:7'],
    );
    expect(one.json).toMatchObject({ id, status: 'resolved' });
    expect((await api('GET', '/tickets/nope')).status).toBe(404);
  });

  it('injects failures for write and findOpen calls but never for inspection calls', async () => {
    const id = await adapter.create(DRAFT);

    expect((await api('POST', '/__admin/fail', { status: 503, count: 2 })).status).toBe(200);
    // Looking is allowed while it "fails".
    expect((await api('GET', '/tickets')).status).toBe(200);
    expect((await api('GET', `/tickets/${id}`)).status).toBe(200);

    const first = await adapter.comment(id, 'a').catch((e: unknown) => e);
    const second = await adapter.findOpen('prtg:2041').catch((e: unknown) => e);
    expect(first).toMatchObject({ retryable: true, status: 503 });
    expect(second).toMatchObject({ retryable: true, status: 503 });

    // Count used up: back to normal.
    await adapter.comment(id, 'a');
    expect(mock.tickets.get(id)?.comments).toHaveLength(1);
  });

  it('can fail with a non-retryable status, and the failure can be cleared and reset', async () => {
    await api('POST', '/__admin/fail', { status: 400, count: 5 });
    expect(await adapter.create(DRAFT).catch((e: unknown) => e)).toMatchObject({
      retryable: false,
      status: 400,
    });

    await api('DELETE', '/__admin/fail');
    const id = await adapter.create(DRAFT);
    expect(id).toBe('MOCK-1');

    await api('POST', '/__admin/reset');
    expect(mock.tickets.size).toBe(0);
    expect(await adapter.create(DRAFT)).toBe('MOCK-1');
  });

  it('rejects an invalid failure request', async () => {
    expect((await api('POST', '/__admin/fail', { status: 200 })).status).toBe(400);
    expect((await api('POST', '/__admin/fail', { count: 0 })).status).toBe(400);
  });
});

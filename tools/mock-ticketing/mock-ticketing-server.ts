/*
 * DEVELOPMENT ONLY. A stand-in for the in-house ticketing API so the bridge can be exercised
 * end to end (Postman, demos) before the real API exists. Not part of the build, not shipped.
 * It implements the contract in docs/ticketing-adapter.md, including R2 (create returns the
 * existing open ticket) and R5 (repeated comment/resolve/reopen are ignored), keeps everything
 * in memory, and can be told to fail so retry and DEAD handling can be seen.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const API_PREFIX = '/api';
const MAX_BODY_BYTES = 64 * 1024;

export interface MockComment {
  readonly id: number;
  readonly text: string;
  readonly created_at: string;
}

export interface MockTicket {
  id: string;
  external_key: string;
  queue: string;
  title: string;
  description: string;
  priority: string;
  category: string;
  assignment_group: string;
  status: 'open' | 'resolved';
  comments: MockComment[];
  resolution_note: string | null;
  reopen_count: number;
  created_at: string;
  updated_at: string;
}

export interface MockTicketingOptions {
  readonly apiKey: string;
  /** One line per request, without credentials. */
  readonly log?: (line: string) => void;
}

export interface MockTicketingServer {
  readonly server: Server;
  readonly tickets: ReadonlyMap<string, MockTicket>;
  /** Listens on loopback only. Port 0 picks a free one. Resolves to the port. */
  listen(port: number): Promise<number>;
  close(): Promise<void>;
}

interface Failure {
  status: number;
  remaining: number;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

const REQUIRED_CREATE_FIELDS = [
  'external_key',
  'queue',
  'title',
  'description',
  'priority',
  'category',
  'assignment_group',
] as const;

function reply(status: number, body: unknown): Reply {
  return { status, body };
}

function errorReply(status: number, error: string): Reply {
  return reply(status, { error });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

class BodyTooLargeError extends Error {}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function createMockTicketingServer(options: MockTicketingOptions): MockTicketingServer {
  const tickets = new Map<string, MockTicket>();
  const replays = new Map<string, Reply>();
  let nextTicket = 1;
  let nextComment = 1;
  let failure: Failure | null = null;

  const now = (): string => new Date().toISOString();

  function find(id: string): MockTicket | undefined {
    return tickets.get(id);
  }

  function open(externalKey: string): MockTicket | undefined {
    return [...tickets.values()].find((t) => t.external_key === externalKey && t.status === 'open');
  }

  function addComment(ticket: MockTicket, text: string): MockComment {
    const comment: MockComment = { id: nextComment++, text, created_at: now() };
    ticket.comments.push(comment);
    ticket.updated_at = comment.created_at;
    return comment;
  }

  function createTicket(body: unknown): Reply {
    if (!isRecord(body)) return errorReply(400, 'body must be a JSON object');
    const missing = REQUIRED_CREATE_FIELDS.filter((field) => !nonEmptyString(body[field]));
    if (missing.length > 0) return errorReply(400, `missing or empty: ${missing.join(', ')}`);

    // R2: an open ticket with this external key already exists, so return it, do not create.
    const existing = open(String(body['external_key']));
    if (existing !== undefined) {
      return reply(200, {
        id: existing.id,
        external_key: existing.external_key,
        status: existing.status,
      });
    }
    const stamp = now();
    const ticket: MockTicket = {
      id: `MOCK-${String(nextTicket++)}`,
      external_key: String(body['external_key']),
      queue: String(body['queue']),
      title: String(body['title']),
      description: String(body['description']),
      priority: String(body['priority']),
      category: String(body['category']),
      assignment_group: String(body['assignment_group']),
      status: 'open',
      comments: [],
      resolution_note: null,
      reopen_count: 0,
      created_at: stamp,
      updated_at: stamp,
    };
    tickets.set(ticket.id, ticket);
    return reply(201, { id: ticket.id, external_key: ticket.external_key, status: ticket.status });
  }

  function listTickets(params: URLSearchParams): Reply {
    const externalKey = params.get('external_key');
    const status = params.get('status');
    const queue = params.get('queue');
    const matches = [...tickets.values()].filter(
      (t) =>
        (externalKey === null || t.external_key === externalKey) &&
        (status === null || t.status === status) &&
        (queue === null || t.queue === queue),
    );
    return reply(200, { tickets: matches });
  }

  /** Comment, resolve and reopen. A repeat of the same request (R5) changes nothing. */
  function mutate(
    id: string,
    action: 'comments' | 'resolve' | 'reopen',
    body: unknown,
    idempotencyKey: string | undefined,
  ): Reply {
    const ticket = find(id);
    if (ticket === undefined) return errorReply(404, 'ticket not found');
    const field = action === 'comments' ? 'text' : 'note';
    const text = isRecord(body) ? body[field] : undefined;
    if (!nonEmptyString(text)) return errorReply(400, `${field} is required`);

    const replayKey =
      idempotencyKey === undefined ? undefined : `${id}|${action}|${idempotencyKey}`;
    const replayed = replayKey === undefined ? undefined : replays.get(replayKey);
    if (replayed !== undefined) return reply(200, replayed.body);

    let result: Reply;
    if (action === 'comments') {
      result = reply(201, { id: addComment(ticket, text).id });
    } else if (action === 'resolve') {
      if (ticket.status === 'open') {
        ticket.status = 'resolved';
        ticket.resolution_note = text;
        ticket.updated_at = now();
      }
      result = reply(200, { id: ticket.id, status: ticket.status });
    } else {
      if (ticket.status === 'resolved') {
        ticket.status = 'open';
        ticket.reopen_count += 1;
        ticket.resolution_note = null;
        addComment(ticket, text);
      }
      result = reply(200, { id: ticket.id, status: ticket.status });
    }
    if (replayKey !== undefined) replays.set(replayKey, result);
    return result;
  }

  async function route(request: IncomingMessage): Promise<Reply> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return errorReply(404, 'not found');
    const path = url.pathname.slice(API_PREFIX.length);

    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (given === undefined || !sameSecret(given, options.apiKey)) {
      return errorReply(401, 'unauthorized');
    }

    let body: unknown;
    if (method === 'POST') {
      try {
        body = await readBody(request);
      } catch (err: unknown) {
        return err instanceof BodyTooLargeError
          ? errorReply(413, 'body too large')
          : errorReply(400, 'body is not valid JSON');
      }
    }

    // Admin controls for demos. Never subject to injected failures.
    if (path === '/__admin/fail' && method === 'POST') {
      const status = isRecord(body) && typeof body['status'] === 'number' ? body['status'] : 503;
      const count = isRecord(body) && typeof body['count'] === 'number' ? body['count'] : 1;
      if (status < 400 || status > 599 || !Number.isInteger(count) || count < 1) {
        return errorReply(400, 'status must be 400-599 and count a positive integer');
      }
      failure = { status, remaining: count };
      return reply(200, { failing: failure });
    }
    if (path === '/__admin/fail' && method === 'DELETE') {
      failure = null;
      return reply(200, { failing: null });
    }
    if (path === '/__admin/reset' && method === 'POST') {
      tickets.clear();
      replays.clear();
      failure = null;
      nextTicket = 1;
      nextComment = 1;
      return reply(200, { reset: true });
    }

    // Inspection calls (list all, read one) are never failed, so you can look while it "fails".
    const inspection =
      method === 'GET' && (!url.searchParams.has('external_key') || path !== '/tickets');
    if (failure !== null && !inspection) {
      const injected = failure.status;
      failure.remaining -= 1;
      if (failure.remaining <= 0) failure = null;
      return errorReply(injected, 'injected_failure');
    }

    const ticketPath = /^\/tickets\/([^/]+)(?:\/(comments|resolve|reopen))?$/.exec(path);
    const id = ticketPath?.[1] === undefined ? undefined : decodeURIComponent(ticketPath[1]);
    const action = ticketPath?.[2];

    if (path === '/tickets' && method === 'GET') return listTickets(url.searchParams);
    if (path === '/tickets' && method === 'POST') return createTicket(body);
    if (id !== undefined && action === undefined && method === 'GET') {
      const ticket = find(id);
      return ticket === undefined ? errorReply(404, 'ticket not found') : reply(200, ticket);
    }
    if (id !== undefined && action !== undefined && method === 'POST') {
      const key = request.headers['idempotency-key'];
      return mutate(
        id,
        action as 'comments' | 'resolve' | 'reopen',
        body,
        typeof key === 'string' ? key : undefined,
      );
    }
    return errorReply(404, 'not found');
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    route(request)
      .catch((): Reply => errorReply(500, 'internal_error'))
      .then((result) => {
        options.log?.(
          `${request.method ?? '?'} ${(request.url ?? '').split('?')[0] ?? ''} -> ${String(result.status)}`,
        );
        response.writeHead(result.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result.body));
      })
      .catch(() => {
        response.destroy();
      });
  });

  return {
    server,
    tickets,
    listen: (port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          resolve((server.address() as AddressInfo).port);
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => {
          if (err === undefined) resolve();
          else reject(err);
        });
        server.closeAllConnections();
      }),
  };
}

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { TicketingError, type TicketAdapter, type TicketDraft } from '../ports/ticket-adapter.ts';

export interface InHouseAdapterOptions {
  /** API root, e.g. `https://tickets.example.local/api` (no trailing slash). */
  readonly baseUrl: string;
  /** Service account credential, sent as a Bearer token (requirement R4). Never logged. */
  readonly apiKey: string;
  /** Queue / project new tickets are created in. */
  readonly queue: string;
  readonly timeoutMs: number;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

type Operation = 'create' | 'comment' | 'resolve' | 'reopen' | 'findOpen';

const createdTicket = z.object({ id: z.string().min(1) });
const ticketList = z.object({ tickets: z.array(z.object({ id: z.string().min(1) })) });

/**
 * TicketAdapter for the in-house ticketing API (contract: docs/ticketing-adapter.md,
 * "Ticketing API contract"). The only module that knows its URLs and payloads.
 *
 * It never retries (the worker owns retry policy). Error messages carry the operation and
 * HTTP status only: no URL, no response body, no credentials, because they are logged and stored.
 */
export class InHouseTicketAdapter implements TicketAdapter {
  private readonly options: InHouseAdapterOptions;
  private readonly fetchFn: typeof fetch;

  constructor(options: InHouseAdapterOptions) {
    this.options = options;
    this.fetchFn = options.fetch ?? fetch;
  }

  async create(draft: TicketDraft): Promise<string> {
    // No Idempotency-Key here: the external key already makes creation safe to repeat (R2),
    // and a reused key could replay the response of an earlier, resolved ticket.
    const body = await this.send('create', 'POST', '/tickets', {
      external_key: draft.externalKey,
      queue: this.options.queue,
      title: draft.title,
      description: draft.description,
      priority: draft.priority,
      category: draft.category,
      assignment_group: draft.assignmentGroup,
    });
    return this.parse('create', createdTicket, body).id;
  }

  async comment(ticketId: string, text: string): Promise<void> {
    await this.send(
      'comment',
      'POST',
      `/tickets/${encodeURIComponent(ticketId)}/comments`,
      { text },
      idempotencyKey('comment', ticketId, text),
    );
  }

  async resolve(ticketId: string, resolutionNote: string): Promise<void> {
    await this.send(
      'resolve',
      'POST',
      `/tickets/${encodeURIComponent(ticketId)}/resolve`,
      { note: resolutionNote },
      idempotencyKey('resolve', ticketId, resolutionNote),
    );
  }

  async reopen(ticketId: string, text: string): Promise<void> {
    await this.send(
      'reopen',
      'POST',
      `/tickets/${encodeURIComponent(ticketId)}/reopen`,
      { note: text },
      idempotencyKey('reopen', ticketId, text),
    );
  }

  async findOpen(externalKey: string): Promise<string | null> {
    const query = new URLSearchParams({
      external_key: externalKey,
      status: 'open',
      queue: this.options.queue,
    });
    const body = await this.send('findOpen', 'GET', `/tickets?${query.toString()}`);
    return this.parse('findOpen', ticketList, body).tickets[0]?.id ?? null;
  }

  private async send(
    operation: Operation,
    method: 'GET' | 'POST',
    path: string,
    payload?: Record<string, string>,
    idempotency?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.apiKey}`,
      accept: 'application/json',
    };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (idempotency !== undefined) headers['idempotency-key'] = idempotency;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.options.baseUrl}${path}`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
        // A redirect from an API endpoint is a misconfiguration; never follow it with credentials.
        redirect: 'error',
      });
    } catch (err: unknown) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new TicketingError(
        `ticketing ${operation} failed: ${timedOut ? 'timeout' : 'network error'}`,
        { retryable: true },
      );
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new TicketingError(`ticketing ${operation} failed: HTTP ${String(response.status)}`, {
        retryable: isRetryableStatus(response.status),
        status: response.status,
      });
    }

    if (operation !== 'create' && operation !== 'findOpen') {
      await response.body?.cancel();
      return undefined;
    }
    try {
      return await response.json();
    } catch {
      throw malformedResponse(operation);
    }
  }

  private parse<T>(operation: Operation, schema: z.ZodType<T>, body: unknown): T {
    const result = schema.safeParse(body);
    if (!result.success) throw malformedResponse(operation);
    return result.data;
  }
}

/** Network errors, timeouts, 408, 429 and 5xx are worth retrying; other 4xx need a person. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** A 2xx we cannot read points at a proxy or a deploy in progress, so it is retried. */
function malformedResponse(operation: Operation): TicketingError {
  return new TicketingError(`ticketing ${operation} failed: unexpected response`, {
    retryable: true,
  });
}

/** Same request, same key (requirement R5); different text or ticket, different key. */
function idempotencyKey(operation: string, ticketId: string, text: string): string {
  return createHash('sha256').update(`${operation}|${ticketId}|${text}`).digest('hex');
}

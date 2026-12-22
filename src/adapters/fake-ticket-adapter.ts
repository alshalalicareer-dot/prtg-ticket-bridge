import { TicketingError, type TicketAdapter, type TicketDraft } from '../ports/ticket-adapter.ts';

export interface FakeTicket {
  readonly id: string;
  readonly externalKey: string;
  readonly draft: TicketDraft;
  status: 'open' | 'resolved';
  readonly comments: string[];
  resolutionNote: string | null;
  reopenCount: number;
}

export type FakeOperation = 'create' | 'comment' | 'resolve' | 'reopen' | 'findOpen';

/**
 * In-memory TicketAdapter for tests. Behaves like the ticketing API we require (R2: creating
 * while one is open returns the existing ticket) and can be told to fail on demand.
 */
export class FakeTicketAdapter implements TicketAdapter {
  readonly tickets = new Map<string, FakeTicket>();
  /** Every call in order, e.g. `create`, `comment`. Failed calls are included. */
  readonly calls: FakeOperation[] = [];
  private nextNumber = 1;
  private failures: {
    remaining: number;
    retryable: boolean;
    only: FakeOperation | undefined;
  } | null = null;

  /**
   * Fails the next `count` calls (default: all calls until `heal()`). With `only`, just calls
   * of that operation fail; others pass through and do not use up the count.
   */
  failNext(count = Number.POSITIVE_INFINITY, retryable = true, only?: FakeOperation): void {
    this.failures = { remaining: count, retryable, only };
  }

  heal(): void {
    this.failures = null;
  }

  ticketsFor(externalKey: string): FakeTicket[] {
    return [...this.tickets.values()].filter((t) => t.externalKey === externalKey);
  }

  create(draft: TicketDraft): Promise<string> {
    return this.run('create', () => {
      const existing = this.openTicket(draft.externalKey);
      if (existing !== undefined) return existing.id;
      const id = `FAKE-${String(this.nextNumber++)}`;
      this.tickets.set(id, {
        id,
        externalKey: draft.externalKey,
        draft,
        status: 'open',
        comments: [],
        resolutionNote: null,
        reopenCount: 0,
      });
      return id;
    });
  }

  comment(ticketId: string, text: string): Promise<void> {
    return this.run('comment', () => {
      this.get(ticketId).comments.push(text);
    });
  }

  resolve(ticketId: string, resolutionNote: string): Promise<void> {
    return this.run('resolve', () => {
      const ticket = this.get(ticketId);
      ticket.status = 'resolved';
      ticket.resolutionNote = resolutionNote;
    });
  }

  reopen(ticketId: string, text: string): Promise<void> {
    return this.run('reopen', () => {
      const ticket = this.get(ticketId);
      ticket.status = 'open';
      ticket.reopenCount += 1;
      ticket.comments.push(text);
    });
  }

  findOpen(externalKey: string): Promise<string | null> {
    return this.run('findOpen', () => this.openTicket(externalKey)?.id ?? null);
  }

  private run<T>(operation: FakeOperation, work: () => T): Promise<T> {
    this.calls.push(operation);
    const failure = this.failures;
    if (failure !== null && (failure.only === undefined || failure.only === operation)) {
      failure.remaining -= 1;
      if (failure.remaining <= 0) this.failures = null;
      return Promise.reject(
        new TicketingError(`fake ticketing failure on ${operation}`, {
          retryable: failure.retryable,
          status: failure.retryable ? 503 : 400,
        }),
      );
    }
    try {
      return Promise.resolve(work());
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private openTicket(externalKey: string): FakeTicket | undefined {
    return [...this.tickets.values()].find(
      (t) => t.externalKey === externalKey && t.status === 'open',
    );
  }

  private get(ticketId: string): FakeTicket {
    const ticket = this.tickets.get(ticketId);
    if (ticket === undefined) {
      throw new TicketingError(`ticket ${ticketId} not found`, { retryable: false, status: 404 });
    }
    return ticket;
  }
}

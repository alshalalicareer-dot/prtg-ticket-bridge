/** Ticket content and routing fields (docs/ticketing-adapter.md). */
export interface TicketDraft {
  /** `prtg:<sensor_id>`; unique among open tickets (requirement R1/R2). */
  readonly externalKey: string;
  readonly title: string;
  /** Already escaped, see "Content rules". */
  readonly description: string;
  readonly priority: string;
  readonly category: string;
  readonly assignmentGroup: string;
}

/** The only door to the ticketing system. Implementations live in `src/adapters/`. */
export interface TicketAdapter {
  /** Creates a ticket, or returns the existing open one with the same externalKey. Returns the ticket ID. */
  create(draft: TicketDraft): Promise<string>;

  /** Adds an update / work note. */
  comment(ticketId: string, text: string): Promise<void>;

  /** Moves the ticket to its resolved state with a resolution note. */
  resolve(ticketId: string, resolutionNote: string): Promise<void>;

  /** Reopens a recently resolved ticket (flap handling). */
  reopen(ticketId: string, text: string): Promise<void>;

  /** Returns the open ticket ID for this key, or null. Rebuilds state if the local store is lost. */
  findOpen(externalKey: string): Promise<string | null>;
}

export interface TicketingErrorOptions {
  /** Network errors, timeouts, 429 and 5xx are retryable; other 4xx are not. */
  readonly retryable: boolean;
  readonly status?: number;
  readonly cause?: unknown;
}

/**
 * Failure talking to the ticketing system. The message must never contain credentials:
 * it is logged and stored in `events.last_error`.
 */
export class TicketingError extends Error {
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(message: string, options: TicketingErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'TicketingError';
    this.retryable = options.retryable;
    this.status = options.status;
  }
}

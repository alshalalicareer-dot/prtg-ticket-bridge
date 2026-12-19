import type { AlertEvent } from '../domain/types.ts';

export interface AppendResult {
  /** ID of the stored event; for a duplicate, the ID of the original. */
  readonly eventId: string;
  readonly duplicate: boolean;
}

/** Durable queue of received alerts (docs/architecture.md, "events" table). */
export interface EventInbox {
  /** Stores the event as PENDING, or recognises it as a duplicate. Rejects if it cannot be stored. */
  append(alert: AlertEvent, receivedAt: Date): Promise<AppendResult>;
}

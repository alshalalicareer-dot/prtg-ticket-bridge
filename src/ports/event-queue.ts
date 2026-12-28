import type { Outcome } from '../domain/types.ts';

/** An event the worker has leased and must now process. */
export interface ClaimedEvent {
  readonly id: string;
  readonly sensorId: string;
  /** Stored JSON of the validated alert; the token is never part of it. */
  readonly payload: string;
  readonly receivedAt: Date;
  /** Includes this claim. */
  readonly attempts: number;
}

export interface QueueStats {
  readonly pending: number;
  readonly dead: number;
  /** Receive time of the oldest PENDING event, or null when none is pending. */
  readonly oldestPendingAt: Date | null;
}

/** Worker-side view of the durable event queue (docs/architecture.md, "Reliability and ordering"). */
export interface EventQueue {
  /**
   * Leases the next event that may run now: the oldest due event whose sensor has no earlier
   * unfinished event. Also reclaims events whose lease has expired. Null when nothing is due.
   */
  claimNext(now: Date, leaseMs: number): Promise<ClaimedEvent | null>;

  complete(id: string, outcome: Outcome, ticketId: string | null): Promise<void>;

  /** Back to PENDING for another attempt. `error` must not contain secrets. */
  retryLater(id: string, nextAttemptAt: Date, error: string): Promise<void>;

  markDead(id: string, error: string): Promise<void>;

  stats(): Promise<QueueStats>;

  /** Deletes DONE events received before `cutoff`. Returns how many. */
  purgeDone(cutoff: Date): Promise<number>;

  /** DEAD -> PENDING with attempts reset. Without ids, every DEAD event. Returns how many. */
  requeueDead(now: Date, ids?: readonly string[]): Promise<number>;

  /** DEAD or PENDING -> DONE (`ignored`) so it is never processed. Returns how many. */
  discard(ids: readonly string[]): Promise<number>;
}

import type { Logger } from 'pino';
import type { AlertEvent, ProcessResult } from '../domain/types.ts';
import type { Clock } from '../ports/clock.ts';
import type { ClaimedEvent, EventQueue } from '../ports/event-queue.ts';
import { TicketingError } from '../ports/ticket-adapter.ts';

export interface EventProcessor {
  process(alert: AlertEvent, receivedAt: Date): Promise<ProcessResult>;
}

export interface WorkerOptions {
  /** Attempts (including the first) before an event goes DEAD. */
  readonly maxAttempts: number;
  readonly retentionDays: number;
  /** Secret values removed from error text before it is logged or stored. */
  readonly secrets?: readonly string[];
  /** How long a claimed event is reserved. Must exceed the longest possible processing time. */
  readonly leaseMs?: number;
  /** Sleep when no event is due. */
  readonly pollIntervalMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffCapMs?: number;
  readonly purgeIntervalMs?: number;
}

export interface WorkerDependencies {
  readonly queue: EventQueue;
  readonly processor: EventProcessor;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly options: WorkerOptions;
}

export const DEFAULT_LEASE_MS = 120_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_CAP_MS = 300_000;
export const DEFAULT_PURGE_INTERVAL_MS = 3_600_000;
const MAX_ERROR_LENGTH = 500;
const MS_PER_DAY = 86_400_000;

/** Exponential backoff: base, 2x base, 4x base ... capped. `attempts` counts the one that just failed. */
export function backoffDelayMs(attempts: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

/**
 * Outbox worker (docs/architecture.md, "Reliability and ordering"): one event at a time,
 * per-sensor order enforced by the queue, retries with backoff, DEAD after the limit or
 * on a non-retryable ticketing error.
 */
export class OutboxWorker {
  private readonly deps: WorkerDependencies;
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private lastPurge: number | undefined;

  constructor(deps: WorkerDependencies) {
    this.deps = deps;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Stops claiming new events and waits for the one in flight. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.loop = undefined;
  }

  /** Processes one due event. Returns false when nothing was due. */
  async runOnce(): Promise<boolean> {
    const { queue, clock } = this.deps;
    await this.purgeIfDue(clock.now());

    const claimed = await queue.claimNext(
      clock.now(),
      this.deps.options.leaseMs ?? DEFAULT_LEASE_MS,
    );
    if (claimed === null) return false;

    const log = this.deps.logger.child({
      event_id: claimed.id,
      sensor_id: claimed.sensorId,
      attempt: claimed.attempts,
    });
    try {
      const alert = parseStoredAlert(claimed.payload);
      const result = await this.deps.processor.process(alert, claimed.receivedAt);
      await queue.complete(claimed.id, result.outcome, result.ticketId);
      log.info({ outcome: result.outcome, ticket_id: result.ticketId }, 'event processed');
    } catch (err: unknown) {
      await this.fail(claimed, err, log);
    }
    return true;
  }

  private async fail(claimed: ClaimedEvent, err: unknown, log: Logger): Promise<void> {
    const { queue, clock, options } = this.deps;
    const error = this.describe(err);
    // Unknown errors (bugs, database hiccups) are treated as retryable; only a ticketing
    // system that says "your request is wrong" or a corrupt payload is final.
    const retryable =
      err instanceof TicketingError ? err.retryable : !(err instanceof StoredPayloadError);

    if (!retryable) {
      await queue.markDead(claimed.id, error);
      log.error({ error }, 'event is dead: error is not retryable');
      return;
    }
    if (claimed.attempts >= options.maxAttempts) {
      await queue.markDead(claimed.id, error);
      log.error({ error }, 'event is dead: retries exhausted');
      return;
    }
    const delayMs = backoffDelayMs(
      claimed.attempts,
      options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      options.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS,
    );
    await queue.retryLater(claimed.id, new Date(clock.now().getTime() + delayMs), error);
    log.warn({ error, retry_in_ms: delayMs }, 'event failed, will retry');
  }

  private describe(err: unknown): string {
    const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const scrubbed = (this.deps.options.secrets ?? [])
      .filter((secret) => secret.length > 0)
      .reduce((text, secret) => text.split(secret).join('[REDACTED]'), raw);
    return scrubbed.length > MAX_ERROR_LENGTH
      ? `${scrubbed.slice(0, MAX_ERROR_LENGTH)}...`
      : scrubbed;
  }

  private async purgeIfDue(now: Date): Promise<void> {
    const interval = this.deps.options.purgeIntervalMs ?? DEFAULT_PURGE_INTERVAL_MS;
    if (this.lastPurge !== undefined && now.getTime() - this.lastPurge < interval) return;
    this.lastPurge = now.getTime();
    const cutoff = new Date(now.getTime() - this.deps.options.retentionDays * MS_PER_DAY);
    const purged = await this.deps.queue.purgeDone(cutoff);
    if (purged > 0) this.deps.logger.info({ purged }, 'purged processed events');
  }

  private async run(): Promise<void> {
    while (this.isRunning()) {
      let worked = false;
      try {
        worked = await this.runOnce();
      } catch (err: unknown) {
        // The queue itself failed (e.g. database error). Keep the loop alive and try again.
        this.deps.logger.error({ err }, 'worker iteration failed');
      }
      // stop() may have been called while the iteration was in flight.
      if (!worked && this.isRunning()) await this.sleep();
    }
  }

  private isRunning(): boolean {
    return this.running;
  }

  private sleep(): Promise<void> {
    const interval = this.deps.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(done, interval);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }
}

class StoredPayloadError extends Error {
  constructor() {
    super('Stored event payload is not a valid alert');
    this.name = 'StoredPayloadError';
  }
}

/** The payload was validated before it was stored; this only guards against a damaged row. */
function parseStoredAlert(payload: string): AlertEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new StoredPayloadError();
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('sensorId' in parsed) ||
    !('event' in parsed) ||
    (parsed.event !== 'down' && parsed.event !== 'up')
  ) {
    throw new StoredPayloadError();
  }
  return parsed as AlertEvent;
}

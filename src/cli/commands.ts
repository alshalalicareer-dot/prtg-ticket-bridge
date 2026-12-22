import type { Clock } from '../ports/clock.ts';
import type { EventQueue } from '../ports/event-queue.ts';

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** `events:requeue -- <event_id>... | --all-dead`: puts DEAD events back in the queue. */
export async function requeueCommand(
  args: readonly string[],
  queue: EventQueue,
  clock: Clock,
): Promise<string> {
  const all = args.includes('--all-dead');
  const ids = args.filter((arg) => !arg.startsWith('--'));
  const unknownFlags = args.filter((arg) => arg.startsWith('--') && arg !== '--all-dead');
  if (unknownFlags.length > 0) throw new UsageError(`Unknown option: ${unknownFlags.join(' ')}`);
  if (all === ids.length > 0) {
    throw new UsageError('Usage: events:requeue -- <event_id> [<event_id>...] | --all-dead');
  }

  const count = await queue.requeueDead(clock.now(), all ? undefined : ids);
  if (!all && count < ids.length) {
    throw new UsageError(
      `Requeued ${String(count)} of ${String(ids.length)}: the rest are not DEAD or do not exist`,
    );
  }
  return `Requeued ${String(count)} event(s).`;
}

/** `events:discard -- <event_id>...`: marks DEAD or PENDING events as handled without processing. */
export async function discardCommand(args: readonly string[], queue: EventQueue): Promise<string> {
  if (args.length === 0 || args.some((arg) => arg.startsWith('--'))) {
    throw new UsageError('Usage: events:discard -- <event_id> [<event_id>...]');
  }
  const count = await queue.discard(args);
  if (count < args.length) {
    throw new UsageError(
      `Discarded ${String(count)} of ${String(args.length)}: the rest are not DEAD or PENDING, or do not exist`,
    );
  }
  return `Discarded ${String(count)} event(s).`;
}

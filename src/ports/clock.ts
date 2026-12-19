/** Source of the current time. Injected so tests control time (docs/architecture.md). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

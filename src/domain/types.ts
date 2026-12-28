export const EVENT_TYPES = ['down', 'up'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** A validated PRTG alert (docs/api-spec.md). Never contains the token. */
export interface AlertEvent {
  readonly event: EventType;
  readonly sensorId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly host: string;
  readonly sensorName?: string | undefined;
  readonly status?: string | undefined;
  readonly message?: string | undefined;
  readonly eventTime?: string | undefined;
  readonly group?: string | undefined;
  readonly probe?: string | undefined;
}

/** What the worker did for one event (docs/api-spec.md, "Processing result"). */
export const OUTCOMES = ['created', 'updated', 'resolved', 'reopened', 'ignored'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type AlertState = 'OPEN' | 'RESOLVED';

/** Per-sensor state (docs/architecture.md, table `alerts`). */
export interface AlertRecord {
  readonly sensorId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly host: string;
  readonly ticketId: string;
  readonly state: AlertState;
  /** Start of the current outage. */
  readonly firstSeen: Date;
  readonly lastSeen: Date;
  readonly resolvedAt: Date | null;
  readonly repeatCount: number;
}

export interface ProcessResult {
  readonly outcome: Outcome;
  /** The ticket the event concerned; null when an `up` was ignored for lack of a ticket. */
  readonly ticketId: string | null;
}

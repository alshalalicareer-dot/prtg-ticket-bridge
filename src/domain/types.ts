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

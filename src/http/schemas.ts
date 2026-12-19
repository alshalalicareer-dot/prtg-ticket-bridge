import { EVENT_TYPES, type AlertEvent, type EventType } from '../domain/types.ts';

/** PRTG placeholders used by our notifications (docs/prtg-setup.md). Longer names first. */
const PLACEHOLDER =
  /%(?:sensorid|deviceid|datetime|device|host|name|status|message|group|probe)\b/i;

interface FieldRule {
  readonly required: boolean;
  readonly max: number;
  readonly digitsOnly?: boolean;
}

/** Parameter rules from docs/api-spec.md. `event` is checked separately. */
const FIELDS = {
  sensor_id: { required: true, max: 32, digitsOnly: true },
  device_id: { required: true, max: 32, digitsOnly: true },
  device_name: { required: true, max: 255 },
  host: { required: true, max: 255 },
  sensor_name: { required: false, max: 255 },
  status: { required: false, max: 255 },
  message: { required: false, max: 2000 },
  event_time: { required: false, max: 64 },
  group: { required: false, max: 255 },
  probe: { required: false, max: 255 },
} as const satisfies Record<string, FieldRule>;

type FieldName = keyof typeof FIELDS;

export type ParseResult =
  | { readonly ok: true; readonly value: AlertEvent }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Reads an own property only, so inherited names like "constructor" never count as input. */
export function readParam(input: Readonly<Record<string, unknown>>, name: string): unknown {
  return Object.hasOwn(input, name) ? input[name] : undefined;
}

/**
 * Normalises one raw value: numbers (from JSON) become text, text is trimmed,
 * empty text counts as missing. Arrays and objects are rejected.
 */
function toText(raw: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw === 'number' && Number.isFinite(raw)) return { ok: true, value: String(raw) };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  return { ok: true, value: trimmed === '' ? undefined : trimmed };
}

/**
 * Validates PRTG parameters (docs/api-spec.md). Unknown parameters are ignored.
 * Issue messages name the field but never echo its value.
 */
export function parseAlert(input: Readonly<Record<string, unknown>>): ParseResult {
  const issues: string[] = [];
  const values: Partial<Record<FieldName, string>> = {};

  let event: EventType | undefined;
  const rawEvent = toText(readParam(input, 'event'));
  if (!rawEvent.ok) {
    issues.push('event must be a single text value');
  } else if (rawEvent.value === undefined) {
    issues.push('event is required');
  } else {
    const lowered = rawEvent.value.toLowerCase();
    if (PLACEHOLDER.test(lowered)) {
      issues.push('event contains an unreplaced PRTG placeholder');
    } else if (!(EVENT_TYPES as readonly string[]).includes(lowered)) {
      issues.push('event must be "down" or "up"');
    } else {
      event = lowered as EventType;
    }
  }

  for (const [name, rule] of Object.entries(FIELDS) as [FieldName, FieldRule][]) {
    const text = toText(readParam(input, name));
    if (!text.ok) {
      issues.push(`${name} must be a single text value`);
      continue;
    }
    const value = text.value;
    if (value === undefined) {
      if (rule.required) issues.push(`${name} is required`);
      continue;
    }
    if (PLACEHOLDER.test(value)) {
      issues.push(`${name} contains an unreplaced PRTG placeholder`);
    } else if (value.length > rule.max) {
      issues.push(`${name} must be at most ${String(rule.max)} characters`);
    } else if (rule.digitsOnly === true && !/^\d+$/.test(value)) {
      issues.push(`${name} must contain digits only`);
    } else {
      values[name] = value;
    }
  }

  if (issues.length > 0 || event === undefined) return { ok: false, issues };

  return {
    ok: true,
    value: {
      event,
      // Required fields are present: a missing one would have produced an issue above.
      sensorId: values.sensor_id ?? '',
      deviceId: values.device_id ?? '',
      deviceName: values.device_name ?? '',
      host: values.host ?? '',
      sensorName: values.sensor_name,
      status: values.status,
      message: values.message,
      eventTime: values.event_time,
      group: values.group,
      probe: values.probe,
    },
  };
}

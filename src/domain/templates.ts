import type { AlertEvent } from './types.ts';

/*
 * Ticket text (docs/ticketing-adapter.md, "Field mapping"). Every PRTG value is untrusted:
 * control characters become spaces and markup characters are HTML-escaped, which is also
 * safe for Markdown renderers that pass raw HTML. Plain-text views show the entities.
 */

const CONTROL_CHARACTERS = /\p{Cc}+/gu;

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Makes one untrusted value safe to place in ticket text. Single line, markup neutralised. */
export function escapeText(value: string): string {
  return value
    .replace(CONTROL_CHARACTERS, ' ')
    .trim()
    .replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** External key shared with the ticketing system (requirement R1). */
export function externalKeyFor(sensorId: string): string {
  return `prtg:${sensorId}`;
}

/** `1 h 12 min`, `4 min 30 s`, `45 s`. Negative input counts as zero. */
export function formatDuration(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0)
    return minutes > 0 ? `${String(hours)} h ${String(minutes)} min` : `${String(hours)} h`;
  if (minutes > 0) {
    return seconds > 0 ? `${String(minutes)} min ${String(seconds)} s` : `${String(minutes)} min`;
  }
  return `${String(seconds)} s`;
}

/** The time shown to people: PRTG's own timestamp, or our receive time if PRTG sent none. */
function timeOf(alert: AlertEvent, receivedAt: Date): string {
  return escapeText(alert.eventTime ?? receivedAt.toISOString());
}

export function ticketTitle(alert: AlertEvent): string {
  return `[PRTG] ${escapeText(alert.deviceName)} (${escapeText(alert.host)}) is DOWN - Ping`;
}

export function ticketDescription(
  alert: AlertEvent,
  receivedAt: Date,
  prtgBaseUrl: string,
): string {
  const sensor =
    alert.sensorName === undefined || alert.sensorName === ''
      ? `ID ${escapeText(alert.sensorId)}`
      : `${escapeText(alert.sensorName)} (ID ${escapeText(alert.sensorId)})`;

  const rows: [label: string, value: string | undefined][] = [
    ['Device:', escapeText(alert.deviceName)],
    ['Host:', escapeText(alert.host)],
    ['Sensor:', sensor],
    ['Group:', alert.group === undefined ? undefined : escapeText(alert.group)],
    ['Probe:', alert.probe === undefined ? undefined : escapeText(alert.probe)],
    ['Down since:', timeOf(alert, receivedAt)],
    ['PRTG says:', alert.message === undefined ? undefined : escapeText(alert.message)],
  ];
  const details = rows
    .filter((row): row is [string, string] => row[1] !== undefined && row[1] !== '')
    .map(([label, value]) => `${label.padEnd(12)}${value}`);

  const link = `${prtgBaseUrl}/device.htm?id=${encodeURIComponent(alert.deviceId)}`;
  return [
    'Switch unreachable (ping)',
    '',
    ...details,
    '',
    `Open in PRTG: ${escapeText(link)}`,
    '',
    'This ticket is managed automatically by the PRTG Ticket Bridge.',
    'It will be updated while the device stays down and resolved when it recovers.',
  ].join('\n');
}

export function repeatComment(alert: AlertEvent, receivedAt: Date, repeatCount: number): string {
  const message = alert.message === undefined ? '' : ` PRTG says: ${escapeText(alert.message)}`;
  return `Still down at ${timeOf(alert, receivedAt)}. Repeat #${String(repeatCount)}.${message}`;
}

export function reopenComment(
  alert: AlertEvent,
  receivedAt: Date,
  secondsSinceRecovery: number,
): string {
  return (
    `Down again at ${timeOf(alert, receivedAt)}, ${String(Math.max(0, Math.round(secondsSinceRecovery)))} s ` +
    'after recovery. Ticket reopened instead of creating a new one.'
  );
}

export function resolutionNote(alert: AlertEvent, receivedAt: Date, downtimeMs: number): string {
  return `Recovered at ${timeOf(alert, receivedAt)}. Downtime: ${formatDuration(downtimeMs)}.`;
}

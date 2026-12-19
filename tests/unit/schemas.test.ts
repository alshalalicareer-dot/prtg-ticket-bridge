import { describe, expect, it } from 'vitest';
import { parseAlert, type ParseResult } from '../../src/http/schemas.ts';

const VALID = {
  event: 'down',
  sensor_id: '2041',
  device_id: '2040',
  device_name: 'SW-HQ-01',
  host: '10.1.1.5',
} as const;

function issuesOf(result: ParseResult): readonly string[] {
  return result.ok ? [] : result.issues;
}

describe('parseAlert', () => {
  it('accepts the required fields and maps them to the domain shape', () => {
    expect(parseAlert(VALID)).toEqual({
      ok: true,
      value: {
        event: 'down',
        sensorId: '2041',
        deviceId: '2040',
        deviceName: 'SW-HQ-01',
        host: '10.1.1.5',
        sensorName: undefined,
        status: undefined,
        message: undefined,
        eventTime: undefined,
        group: undefined,
        probe: undefined,
      },
    });
  });

  it('accepts every optional field', () => {
    const result = parseAlert({
      ...VALID,
      sensor_name: 'Ping',
      status: 'Down',
      message: 'Request timed out (100% loss)',
      event_time: '19.12.2026 10:15:02',
      group: 'Switches',
      probe: 'Local Probe',
    });
    expect(result.ok && result.value).toMatchObject({
      sensorName: 'Ping',
      status: 'Down',
      message: 'Request timed out (100% loss)',
      eventTime: '19.12.2026 10:15:02',
      group: 'Switches',
      probe: 'Local Probe',
    });
  });

  it('normalises event case and trims values', () => {
    const result = parseAlert({ ...VALID, event: ' UP ', device_name: '  SW-HQ-01  ' });
    expect(result.ok && result.value.event).toBe('up');
    expect(result.ok && result.value.deviceName).toBe('SW-HQ-01');
  });

  it('turns JSON numbers into text', () => {
    const result = parseAlert({ ...VALID, sensor_id: 2041, device_id: 2040 });
    expect(result.ok && result.value.sensorId).toBe('2041');
  });

  it('treats empty optional values as absent', () => {
    const result = parseAlert({ ...VALID, message: '   ', event_time: '' });
    expect(result.ok && result.value.message).toBeUndefined();
    expect(result.ok && result.value.eventTime).toBeUndefined();
  });

  it('ignores unknown parameters and the token', () => {
    const result = parseAlert({ ...VALID, token: 'secret-value', extra: 'x' });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secret-value');
  });

  it('reports every missing required field at once', () => {
    expect(issuesOf(parseAlert({}))).toEqual([
      'event is required',
      'sensor_id is required',
      'device_id is required',
      'device_name is required',
      'host is required',
    ]);
  });

  it('does not read inherited properties as input', () => {
    // "constructor" and "toString" exist on every object's prototype.
    const input = Object.create({ event: 'down', sensor_id: '1' }) as Record<string, unknown>;
    expect(issuesOf(parseAlert(input))).toContain('event is required');
  });

  it.each([
    ['event', 'restart', 'event must be "down" or "up"'],
    ['sensor_id', '20a1', 'sensor_id must contain digits only'],
    ['sensor_id', '-1', 'sensor_id must contain digits only'],
    ['device_id', '1.5', 'device_id must contain digits only'],
    ['sensor_id', '1'.repeat(33), 'sensor_id must be at most 32 characters'],
    ['device_name', 'x'.repeat(256), 'device_name must be at most 255 characters'],
    ['message', 'x'.repeat(2001), 'message must be at most 2000 characters'],
    ['event_time', 'x'.repeat(65), 'event_time must be at most 64 characters'],
    ['host', ['a', 'b'], 'host must be a single text value'],
    ['host', { a: 1 }, 'host must be a single text value'],
    ['sensor_id', Number.NaN, 'sensor_id must be a single text value'],
    ['event', true, 'event must be a single text value'],
  ])('rejects %s=%j', (field, value, issue) => {
    expect(issuesOf(parseAlert({ ...VALID, [field]: value }))).toEqual([issue]);
  });

  it('accepts values exactly at the length limit', () => {
    expect(parseAlert({ ...VALID, message: 'x'.repeat(2000), sensor_id: '1'.repeat(32) }).ok).toBe(
      true,
    );
  });

  it.each([
    ['sensor_id', '%sensorid'],
    ['device_id', '%deviceid'],
    ['device_name', '%device'],
    ['host', '%host'],
    ['event_time', '%datetime'],
    ['message', 'Sensor %name is %status'],
    ['event', '%status'],
  ])('rejects unreplaced placeholder in %s (%s)', (field, value) => {
    expect(issuesOf(parseAlert({ ...VALID, [field]: value }))).toEqual([
      `${field} contains an unreplaced PRTG placeholder`,
    ]);
  });

  it('does not mistake ordinary percent signs for placeholders', () => {
    expect(parseAlert({ ...VALID, message: '100% packet loss; 50%hosted' }).ok).toBe(true);
  });

  it('never echoes a rejected value in an issue', () => {
    const marker = 'VALUE-MARKER';
    const issues = issuesOf(
      parseAlert({
        ...VALID,
        sensor_id: marker,
        event: marker,
        host: 'x'.repeat(300) + marker,
      }),
    );
    expect(issues).toHaveLength(3);
    expect(issues.join(' ')).not.toContain(marker);
  });
});

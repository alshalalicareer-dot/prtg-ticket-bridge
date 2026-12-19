import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dedupeKeyFor } from '../../src/domain/dedupe.ts';

describe('dedupeKeyFor', () => {
  it('is sha256 of sensor_id|event|event_time', () => {
    const expected = createHash('sha256').update('2041|down|2026-12-19 10:15:02').digest('hex');
    expect(
      dedupeKeyFor({ sensorId: '2041', event: 'down', eventTime: '2026-12-19 10:15:02' }),
    ).toBe(expected);
  });

  it('differs per sensor, event and time', () => {
    const base = { sensorId: '2041', event: 'down', eventTime: 't1' } as const;
    const keys = new Set([
      dedupeKeyFor(base),
      dedupeKeyFor({ ...base, sensorId: '2042' }),
      dedupeKeyFor({ ...base, event: 'up' }),
      dedupeKeyFor({ ...base, eventTime: 't2' }),
    ]);
    expect(keys.size).toBe(4);
  });

  it('is null without event_time', () => {
    expect(dedupeKeyFor({ sensorId: '2041', event: 'down', eventTime: undefined })).toBeNull();
  });
});

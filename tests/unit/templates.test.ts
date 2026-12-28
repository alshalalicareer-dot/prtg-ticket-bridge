import { describe, expect, it } from 'vitest';
import {
  escapeText,
  externalKeyFor,
  formatDuration,
  reopenComment,
  repeatComment,
  resolutionNote,
  ticketDescription,
  ticketTitle,
} from '../../src/domain/templates.ts';
import { FIXED_NOW, makeAlert } from '../helpers.ts';

const PRTG = 'https://prtg.example.local';

describe('formatDuration', () => {
  it.each([
    [0, '0 s'],
    [-5000, '0 s'],
    [45_000, '45 s'],
    [60_000, '1 min'],
    [270_000, '4 min 30 s'],
    [3_600_000, '1 h'],
    [4_320_000, '1 h 12 min'],
    [93_900_000, '26 h 5 min'],
    [1_499, '1 s'],
  ])('%i ms -> %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('escapeText', () => {
  it('escapes markup characters', () => {
    expect(escapeText(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('turns control characters, including newlines, into a single space and trims', () => {
    expect(escapeText('  one\r\ntwo\u0000\u0007three\t')).toBe('one two three');
  });
});

describe('templates', () => {
  it('uses the external key format agreed with the ticketing team', () => {
    expect(externalKeyFor('2041')).toBe('prtg:2041');
  });

  it('builds the title from device and host', () => {
    expect(ticketTitle(makeAlert())).toBe('[PRTG] SW-HQ-01 (10.1.1.5) is DOWN - Ping');
  });

  it('renders every provided field in the description', () => {
    const text = ticketDescription(
      makeAlert({ group: 'Switches', probe: 'Local probe', eventTime: '2026-12-19 10:15:02' }),
      FIXED_NOW,
      PRTG,
    );

    expect(text).toBe(
      [
        'Switch unreachable (ping)',
        '',
        'Device:     SW-HQ-01',
        'Host:       10.1.1.5',
        'Sensor:     Ping (ID 2041)',
        'Group:      Switches',
        'Probe:      Local probe',
        'Down since: 2026-12-19 10:15:02',
        'PRTG says:  Ping timeout',
        '',
        'Open in PRTG: https://prtg.example.local/device.htm?id=2040',
        '',
        'This ticket is managed automatically by the PRTG Ticket Bridge.',
        'It will be updated while the device stays down and resolved when it recovers.',
      ].join('\n'),
    );
  });

  it('leaves out empty optional fields and falls back to the receive time', () => {
    const text = ticketDescription(
      makeAlert({ sensorName: undefined, message: '   ' }),
      FIXED_NOW,
      PRTG,
    );

    expect(text).toContain('Sensor:     ID 2041');
    expect(text).toContain('Down since: 2026-12-19T10:00:00.000Z');
    expect(text).not.toContain('Group:');
    expect(text).not.toContain('Probe:');
    expect(text).not.toContain('PRTG says:');
  });

  it('writes the update, reopen and resolution texts from the spec', () => {
    const alert = makeAlert({ eventTime: '2026-12-19 10:20:00' });

    expect(repeatComment(alert, FIXED_NOW, 3)).toBe(
      'Still down at 2026-12-19 10:20:00. Repeat #3. PRTG says: Ping timeout',
    );
    expect(reopenComment(alert, FIXED_NOW, 45)).toBe(
      'Down again at 2026-12-19 10:20:00, 45 s after recovery. Ticket reopened instead of creating a new one.',
    );
    expect(resolutionNote(alert, FIXED_NOW, 4_320_000)).toBe(
      'Recovered at 2026-12-19 10:20:00. Downtime: 1 h 12 min.',
    );
  });

  it('escapes PRTG text in every template', () => {
    const alert = makeAlert({ message: '<script>x</script>', eventTime: '<t>' });

    for (const text of [
      repeatComment(alert, FIXED_NOW, 1),
      reopenComment(alert, FIXED_NOW, 1),
      resolutionNote(alert, FIXED_NOW, 1),
      ticketDescription(alert, FIXED_NOW, PRTG),
    ]) {
      expect(text).not.toContain('<script>');
      expect(text).not.toContain('<t>');
    }
  });
});

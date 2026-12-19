import { describe, expect, it } from 'vitest';
import { createScrubber, REDACTED, redactUrl } from '../../src/logger.ts';
import { captureLogger, TEST_API_KEY, TEST_TOKEN } from '../helpers.ts';

describe('redactUrl', () => {
  it.each([
    ['/healthz', '/healthz'],
    ['/a?x=1', '/a?x=1'],
    ['/a?token=abc&x=1', `/a?token=${REDACTED}&x=1`],
    ['/a?x=1&TOKEN=abc', `/a?x=1&TOKEN=${REDACTED}`],
    ['/a?%74oken=abc', `/a?%74oken=${REDACTED}`],
    ['/a?token', `/a?token=${REDACTED}`],
    ['/a?token=a&token=b', `/a?token=${REDACTED}&token=${REDACTED}`],
    ['/a?x=%E0%A4%A', '/a?x=%E0%A4%A'],
  ])('%s -> %s', (input, expected) => {
    expect(redactUrl(input)).toBe(expected);
  });
});

describe('createScrubber', () => {
  const scrub = createScrubber([TEST_TOKEN, 'a/b+c=d&e?long-secret', 'short']);

  it('removes plain, URL-encoded and JSON-escaped forms', () => {
    expect(scrub(`x ${TEST_TOKEN} y`)).toBe(`x ${REDACTED} y`);
    expect(scrub(`q=${encodeURIComponent('a/b+c=d&e?long-secret')}`)).toBe(`q=${REDACTED}`);
    expect(scrub(JSON.stringify({ m: 'a/b+c=d&e?long-secret' }))).toBe(`{"m":"${REDACTED}"}`);
  });

  it('leaves secrets shorter than 8 characters alone, to avoid masking normal text', () => {
    expect(scrub('a short message')).toBe('a short message');
  });
});

describe('createLogger', () => {
  it('writes one JSON object per line with ISO time, level label, service and message', () => {
    const { logger, lines } = captureLogger();
    logger.info({ sensor_id: '2041' }, 'hello');

    const [line] = lines();
    expect(line).toMatchObject({
      level: 'info',
      service: 'prtg-ticket-bridge',
      message: 'hello',
      sensor_id: '2041',
    });
    expect(typeof line?.['time']).toBe('string');
    expect(new Date(line?.['time'] as string).toISOString()).toBe(line?.['time']);
  });

  it('masks secret keys by path', () => {
    const { logger, output, lines } = captureLogger([]);
    logger.info(
      {
        token: 'top-level-value',
        body: { token: 'body-value', sensor_id: '1' },
        query: { token: 'query-value' },
        headers: { authorization: 'Bearer header-value' },
        ticketing: { apiKey: 'api-key-value' },
      },
      'payload',
    );

    expect(lines()[0]).toMatchObject({
      token: REDACTED,
      body: { token: REDACTED, sensor_id: '1' },
      query: { token: REDACTED },
      headers: { authorization: REDACTED },
      ticketing: { apiKey: REDACTED },
    });
    for (const value of [
      'top-level-value',
      'body-value',
      'query-value',
      'header-value',
      'api-key-value',
    ]) {
      expect(output()).not.toContain(value);
    }
  });

  it('scrubs known secret values from free text and errors', () => {
    const { logger, output } = captureLogger();
    logger.error(
      { err: new Error(`upstream rejected key ${TEST_API_KEY}`), note: `token was ${TEST_TOKEN}` },
      `failed with ${encodeURIComponent(TEST_TOKEN)}`,
    );

    expect(output()).not.toContain(TEST_TOKEN);
    expect(output()).not.toContain(TEST_API_KEY);
    expect(output()).toContain(REDACTED);
  });

  it('serialises requests with the token removed from the URL', () => {
    const { logger, lines } = captureLogger([]);
    logger.info({ req: { method: 'GET', url: '/x?token=abc&sensor_id=1', ip: '10.0.0.5' } }, 'r');

    expect(lines()[0]?.['req']).toEqual({
      method: 'GET',
      url: `/x?token=${REDACTED}&sensor_id=1`,
      remote_address: '10.0.0.5',
    });
  });
});

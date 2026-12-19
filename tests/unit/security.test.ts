import * as crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createIpAllowlist, createTokenVerifier, normalizeIp } from '../../src/http/security.ts';
import { TEST_TOKEN, TEST_TOKEN_NEXT } from '../helpers.ts';

vi.mock('node:crypto', { spy: true });

describe('createTokenVerifier', () => {
  const verify = createTokenVerifier([TEST_TOKEN, TEST_TOKEN_NEXT]);

  it('accepts the current and the rotation token', () => {
    expect(verify(TEST_TOKEN)).toBe(true);
    expect(verify(TEST_TOKEN_NEXT)).toBe(true);
  });

  it.each([
    ['wrong token of same length', TEST_TOKEN.replace(/A$/, 'Z')],
    ['prefix of the token', TEST_TOKEN.slice(0, -1)],
    ['token with extra character', `${TEST_TOKEN}A`],
    ['token with surrounding space', ` ${TEST_TOKEN}`],
    ['empty string', ''],
    ['undefined', undefined],
    ['number', 42],
    ['array holding the token', [TEST_TOKEN]],
  ])('rejects %s', (_label, candidate) => {
    expect(verify(candidate)).toBe(false);
  });

  it('compares in constant time against every token, even after a match', () => {
    const spy = vi.mocked(crypto.timingSafeEqual);
    spy.mockClear();

    verify(TEST_TOKEN);
    expect(spy).toHaveBeenCalledTimes(2);

    spy.mockClear();
    verify('not-a-token');
    expect(spy).toHaveBeenCalledTimes(2);
    // Hashing makes both buffers 32 bytes whatever the input length.
    for (const [a, b] of spy.mock.calls) {
      expect((a as Buffer).length).toBe(32);
      expect((b as Buffer).length).toBe(32);
    }
  });
});

describe('normalizeIp', () => {
  it.each([
    ['::ffff:10.0.0.5', '10.0.0.5'],
    ['::FFFF:10.0.0.5', '10.0.0.5'],
    ['10.0.0.5', '10.0.0.5'],
    ['fd00::1', 'fd00::1'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });
});

describe('createIpAllowlist', () => {
  const isAllowed = createIpAllowlist(['10.0.0.5', '192.168.10.0/24', 'fd00::/8']);

  it.each([
    ['exact IPv4', '10.0.0.5', true],
    ['IPv4-mapped IPv6 of an allowed address', '::ffff:10.0.0.5', true],
    ['neighbour of exact IPv4', '10.0.0.6', false],
    ['inside IPv4 CIDR', '192.168.10.200', true],
    ['outside IPv4 CIDR', '192.168.11.1', false],
    ['inside IPv6 CIDR', 'fd12:3456::1', true],
    ['outside IPv6 CIDR', 'fe80::1', false],
    ['not an IP', 'localhost', false],
    ['empty', '', false],
  ])('%s (%s) -> %s', (_label, ip, expected) => {
    expect(isAllowed(ip)).toBe(expected);
  });
});

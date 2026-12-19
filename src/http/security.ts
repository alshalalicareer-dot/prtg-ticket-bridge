import { createHash, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

export type TokenVerifier = (candidate: unknown) => boolean;
export type IpAllowlist = (ip: string) => boolean;

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Constant-time check against every accepted token (current and rotation).
 * Hashing first gives equal-length buffers, so neither the length nor the content
 * of a token leaks through timing; all tokens are always compared.
 */
export function createTokenVerifier(tokens: readonly string[]): TokenVerifier {
  const digests = tokens.map(sha256);
  return (candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const digest = sha256(candidate);
    let match = false;
    for (const expected of digests) {
      match = timingSafeEqual(digest, expected) || match;
    }
    return match;
  };
}

/** Turns an IPv4-mapped IPv6 address (::ffff:10.0.0.5) into plain IPv4. */
export function normalizeIp(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped?.[1] ?? ip;
}

/** Builds a matcher for a list of IPs and CIDRs (already validated by config). */
export function createIpAllowlist(entries: readonly string[]): IpAllowlist {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = '', prefix] = entry.split('/');
    const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) {
      list.addAddress(address, family);
    } else {
      list.addSubnet(address, Number(prefix), family);
    }
  }
  return (ip) => {
    const address = normalizeIp(ip);
    const family = isIP(address);
    if (family === 0) return false;
    return list.check(address, family === 6 ? 'ipv6' : 'ipv4');
  };
}

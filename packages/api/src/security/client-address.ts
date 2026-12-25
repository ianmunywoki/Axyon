import { BlockList, isIP } from 'node:net';

/**
 * Which proxies in front of the API may say who the client is (AXYON_TRUST_PROXY), and the client
 * address the sign-in limits count by.
 *
 * Supported layout: an edge that overwrites X-Forwarded-For → the Next.js web server → the API, with
 * AXYON_TRUST_PROXY set to the web server's address. Without it, every request seems to come from
 * the web server, so nobody can be told apart by address.
 */

export type TrustProxy =
  | { kind: 'none' }
  /** Trust every forwarded address: only if the edge replaces X-Forwarded-For entirely. */
  | { kind: 'all' }
  /** Trust this many proxies, whoever connects: only if the API can be reached through them alone. */
  | { kind: 'hops'; hops: number }
  /** Trust forwarded addresses only from these proxies (addresses, CIDR ranges or loopback / linklocal / uniquelocal). */
  | { kind: 'addresses'; list: string[] };

const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);

function validEntry(entry: string): boolean {
  if (NAMED.has(entry)) return true;
  const [addr, bits, extra] = entry.split('/');
  if (extra !== undefined || !addr) return false;
  const family = isIP(addr);
  if (!family) return false;
  if (bits === undefined) return true;
  if (!/^\d{1,3}$/.test(bits)) return false;
  return Number(bits) <= (family === 4 ? 32 : 128);
}

/** Read AXYON_TRUST_PROXY: unset → none; a whole number → that many hops; "true" → all; otherwise a comma-separated list. */
export function parseTrustProxy(raw: string | undefined): TrustProxy {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'false') return { kind: 'none' };
  if (value === 'true') return { kind: 'all' };
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return hops === 0 ? { kind: 'none' } : { kind: 'hops', hops };
  }
  const list = value.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((entry) => !validEntry(entry));
  if (bad.length || !list.length) {
    throw new Error(
      `AXYON_TRUST_PROXY: ${bad.map((b) => JSON.stringify(b)).join(', ') || 'empty list'} is not an address, a CIDR range, ` +
        'loopback, linklocal or uniquelocal. Use the web server’s address (for example 127.0.0.1), a number of proxies, or true.',
    );
  }
  return { kind: 'addresses', list };
}

/**
 * The value for Fastify's `trustProxy`. A hop count becomes a function: Fastify 5 treats a bare
 * number as "trust nobody", so passing the number on would silently do nothing.
 */
export function fastifyTrustProxy(trust: TrustProxy): boolean | string[] | ((address: string, hop: number) => boolean) {
  switch (trust.kind) {
    case 'none':
      return false;
    case 'all':
      return true;
    case 'hops':
      return (_address: string, hop: number) => hop < trust.hops;
    case 'addresses':
      return trust.list;
  }
}

/** One clear line for the logs when the API can't tell clients apart; null when it can. */
export function trustProxyWarning(trust: TrustProxy, production: boolean): string | null {
  if (!production || trust.kind !== 'none') return null;
  return (
    'AXYON_TRUST_PROXY is not set, so every request seems to come from the web server. Sign-in limits can then only count ' +
    'per email (a stranger can delay one person’s sign-in by 15 minutes), and audit logs show the web server’s address. ' +
    'Set AXYON_TRUST_PROXY to the web server’s address (for example 127.0.0.1) and make sure the edge in front overwrites X-Forwarded-For.'
  );
}

// ---------------------------------------------------------------- addresses

const SHARED = new BlockList();
SHARED.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
SHARED.addSubnet('10.0.0.0', 8, 'ipv4'); // private
SHARED.addSubnet('172.16.0.0', 12, 'ipv4');
SHARED.addSubnet('192.168.0.0', 16, 'ipv4');
SHARED.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local
SHARED.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
SHARED.addAddress('::1', 'ipv6');
SHARED.addSubnet('fc00::', 7, 'ipv6'); // unique local
SHARED.addSubnet('fe80::', 10, 'ipv6'); // link-local

/** The address as Node gives it, with IPv4 written as IPv4 (not ::ffff:1.2.3.4) and no IPv6 zone. */
function plain(ip: string): string {
  const noZone = ip.split('%')[0]!.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(noZone);
  return mapped ? mapped[1]! : noZone;
}

/** The eight groups of an IPv6 address (an embedded IPv4 tail becomes two groups). */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    text = text.slice(0, -v4[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

export interface ClientAddress {
  /** What the limits count by: an IPv4 address, or an IPv6 /64 (one home or phone connection has a whole /64). */
  key: string;
  /**
   * The network it belongs to, for what one connection must not take too much of: an IPv4 address, or
   * an IPv6 /56 (a home connection is often given one: 256 of the /64s above).
   */
  network: string;
  /**
   * False when this address can't tell clients apart, so a limit on it alone would be a limit on
   * everyone: loopback or private (with no proxy trusted, every request comes from the web server;
   * with one trusted, a private address still means a proxy that didn't pass the client on), or not
   * an address at all. Then only the per-email limits apply.
   */
  distinct: boolean;
}

/**
 * The client address as it may be stored (sessions, the person's audit log, a client's answer to a
 * quote): an IPv4 or IPv6 address in its plain form, at most 45 characters, or null. Behind a trusted
 * proxy the address comes from X-Forwarded-For and need not be an address at all; if the edge failed
 * to overwrite it, a caller could otherwise write kilobytes of text into a log that is never trimmed
 * (review of 34d7183, L14).
 */
export function recordedAddress(ip: string | undefined | null): string | null {
  if (!ip || ip.length > 100) return null;
  const address = plain(ip);
  return isIP(address) && address.length <= 45 ? address : null;
}

export function clientAddress(ip: string | undefined): ClientAddress {
  const address = plain(ip ?? '');
  const family = isIP(address);
  // Anything that isn't an address shares one bucket, so made-up values can't each get their own.
  if (family === 0) return { key: 'not-an-address', network: 'not-an-address', distinct: false };
  const shared = SHARED.check(address, family === 6 ? 'ipv6' : 'ipv4');
  const groups = family === 6 ? ipv6Groups(address) : null;
  const key = groups ? `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64` : address;
  const network = groups ? `${[...groups.slice(0, 3), groups[3]! & 0xff00].map((g) => g.toString(16)).join(':')}::/56` : address;
  return { key, network, distinct: !shared };
}

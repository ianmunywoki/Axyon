import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

// Which mail servers Axyon may connect to. The host is typed in by a company, so it must never be a
// way to reach something inside the network Axyon runs in (waves 2 and 3 design, 2.4): it is a public
// name, every address it resolves to is a public one, and the connection goes to an address that was
// checked, never to the name again (mail/sender.ts).

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** Endings that only mean something inside a network, or are kept for examples. */
const NOT_PUBLIC = /(?:^|\.)(?:localhost|localdomain|local|internal|intranet|private|corp|home|lan|arpa|onion|test|example|invalid)$/;

/** A public host name, lower case, never an address. The database checks the same (mail_host_ok, 0031). */
export const isMailHost = (h: string): boolean => h.length <= 253 && HOST.test(h) && !NOT_PUBLIC.test(h) && isIP(h) === 0;

const blocked = new BlockList();
// IANA's special-purpose IPv4 blocks: this network, private, shared (carrier NAT), loopback, link-local
// (cloud metadata lives there), protocol assignments, documentation, 6to4 relays, benchmarking, multicast, reserved.
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
// IPv6: only global unicast (2000::/3) is allowed at all, so loopback, private, link-local, multicast,
// IPv4 written as IPv6 and NAT64 are out already. Within it: protocol assignments and Teredo,
// documentation, and 6to4, which can carry a private IPv4 address inside.
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(net, bits, 'ipv6');

/** An address on the public internet: not private, loopback, link-local, metadata or otherwise special. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  // A zone ("fe80::1%eth0") only ever belongs to a local address.
  if (family === 6) return !address.includes('%') && globalUnicast.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/** Every address a name has now. */
export type ResolveHost = (host: string) => Promise<string[]>;

const DNS_TIMEOUT_MS = 8_000;
/** The real one: the system's resolver, which also reads the hosts file, so what it says is checked like any other answer. */
export const systemResolver: ResolveHost = async (host) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS timed out')), DNS_TIMEOUT_MS); }),
    ]);
    return found.map((a) => a.address);
  } finally {
    clearTimeout(timer);
  }
};

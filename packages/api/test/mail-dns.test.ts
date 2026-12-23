import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { dnsResolver } from '../src/mail/address.js';

// How a mail server's name is looked up (mail/address.ts), against a small name server on 127.0.0.1
// inside this process. Review of pull request 55, M3: a few names whose server never answers held up
// every other lookup in the API for half a minute.

let socket: Socket | null = null;
let asked = 0;

/** A name server. `answer`: the addresses for a question, 'none' (no such record), 'fail' (it can't say), or nothing at all. */
async function nameServer(answer: (type: 'A' | 'AAAA') => Buffer[] | 'none' | 'fail' | undefined): Promise<string> {
  asked = 0;
  socket = createSocket('udp4');
  socket.on('message', (q, from) => {
    asked += 1;
    let end = 12;
    while (q[end] !== 0) end += q[end]! + 1;
    const type = q.readUInt16BE(end + 1) === 28 ? 'AAAA' : 'A';
    const got = answer(type);
    if (got === undefined) return;
    const list = Array.isArray(got) ? got : [];
    const head = Buffer.alloc(12);
    q.copy(head, 0, 0, 2);
    head.writeUInt16BE(got === 'fail' ? 0x8182 : 0x8180, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(list.length, 6);
    const records = list.map((ip) => { const r = Buffer.alloc(12); r.writeUInt16BE(0xc00c, 0); r.writeUInt16BE(type === 'A' ? 1 : 28, 2); r.writeUInt16BE(1, 4); r.writeUInt32BE(60, 6); r.writeUInt16BE(ip.length, 10); return Buffer.concat([r, ip]); });
    socket!.send(Buffer.concat([head, q.subarray(12, end + 5), ...records]), from.port, from.address);
  });
  await new Promise<void>((r) => socket!.bind(0, '127.0.0.1', r));
  return `127.0.0.1:${(socket.address() as AddressInfo).port}`;
}
afterEach(() => { socket?.close(); socket = null; });

const V4 = [Buffer.from([8, 8, 8, 8]), Buffer.from([10, 0, 0, 5])];
const V6 = [Buffer.from('20014860486000000000000000008888', 'hex')];

describe('looking up a mail server', () => {
  it('gives every IPv4 and IPv6 address, so that all of them are checked', async () => {
    const servers = [await nameServer((t) => (t === 'A' ? V4 : V6))];
    expect((await dnsResolver({ servers })('mail.duka.co.ke')).sort()).toEqual(['10.0.0.5', '2001:4860:4860::8888', '8.8.8.8']);
  });

  it('tells a name with no address from a name server that can’t say', async () => {
    const none = [await nameServer(() => 'none')];
    expect(await dnsResolver({ servers: none })('mail.duka.co.ke')).toEqual([]);
    socket!.close();
    const fails = [await nameServer(() => 'fail')];
    await expect(dnsResolver({ servers: fails })('mail.duka.co.ke')).rejects.toThrow();
  });

  it('gives up at its deadline, and holds up nobody else’s lookup meanwhile', async () => {
    const servers = [await nameServer(() => undefined)];
    const at = Date.now();
    const slow = Array.from({ length: 12 }, (_, i) => dnsResolver({ servers, deadlineMs: 1500 })(`h${i}.duka.co.ke`).then(() => 'answered', () => Date.now() - at));
    await new Promise((r) => setTimeout(r, 200));
    const t = Date.now();
    await lookup('localhost');
    expect(Date.now() - t).toBeLessThan(500);
    for (const ms of await Promise.all(slow)) { expect(ms).toBeGreaterThan(1000); expect(ms).toBeLessThan(3000); }
    // Nothing goes on asking afterwards.
    const n = asked;
    expect(n).toBeGreaterThanOrEqual(12);
    await new Promise((r) => setTimeout(r, 2500));
    expect(asked).toBe(n);
  });
});

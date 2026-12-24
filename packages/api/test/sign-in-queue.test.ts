import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { clientAddress } from '../src/security/client-address.js';
import { DEFAULT_PARAMS, hashPassword } from '../src/security/password.js';
import * as pool from '../src/security/password-pool.js';
import { DEFAULT_SIGN_IN_LIMITS, signInLimits, signInThrottle } from '../src/security/throttle.js';
import { makeKit, onboard, type Kit } from './gate2-kit.js';

// Password checks are slow, so the places to have one are few. Neither one address nor a few may take
// them all and keep the owner out, and nothing said or done may show who has an account (review of
// 2529817, M2).

// Every password hash asked for, as it was asked for; the real threads still do the work.
const hashes = vi.hoisted(() => [] as { keylen: number; options: unknown }[]);
/** While set, every check waits for it: a queue that stays full for as long as the test needs. */
const gate = vi.hoisted(() => ({ shut: null as Promise<void> | null }));
vi.mock('../src/security/password-pool.js', async (original) => {
  const real = await original<typeof import('../src/security/password-pool.js')>();
  return {
    ...real,
    scryptOnThread: async (...args: Parameters<typeof real.scryptOnThread>) => {
      hashes.push({ keylen: args[2], options: args[3] });
      await gate.shut;
      return real.scryptOnThread(...args);
    },
  };
});

const PASSWORD = 'Nairobi rains in November';
const OWNER = 'owner@slots.example';
const START = Date.parse('2026-12-24T08:00:00Z');

describe('signing in during a flood', () => {
  let kit: Kit;
  let app: FastifyInstance;
  let cookie = '';
  beforeAll(async () => {
    kit = await makeKit(START);
    cookie = (await onboard(kit, OWNER, 'Slots Ltd')).c.cookie!;
  }, 60_000);
  afterAll(async () => void (await kit.close()));
  // Each test starts with nothing counted or remembered.
  beforeEach(async () => {
    app = buildApp({ ...kit.deps, signInThrottle: signInThrottle(kit.deps.now) });
    await app.ready();
    return () => app.close();
  });

  const login = (ip: string, email: string, password = 'wrong wrong wrong 123') =>
    app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: ip, payload: { email, password } });
  /** The owner, already signed in, opens a page from this address. */
  const visit = async (ip: string) => expect((await app.inject({ url: '/v1/me', remoteAddress: ip, cookies: { axyon_session: cookie } })).statusCode).toBe(200);
  const said = (r: { statusCode: number; body: string }) => ({ status: r.statusCode, body: r.body });
  /** Wrong tries, one from each address given, held in their places until `end`, which gives back their answers. */
  const flood = async (addresses: string[], places: number) => {
    let open!: () => void;
    gate.shut = new Promise((r) => (open = r));
    hashes.length = 0;
    let refused = 0;
    const tries = addresses.map((ip, i) => login(ip, `nobody${i}@slots.example`).then((r) => (r.statusCode === 503 && refused++, r.statusCode)));
    await vi.waitFor(() => expect([hashes.length, refused]).toEqual([places, addresses.length - places]), 10_000);
    return {
      end: async () => {
        gate.shut = null;
        open();
        return Promise.all(tries);
      },
    };
  };
  const MANY = Array.from({ length: 20 }, (_, i) => `41.90.7.${Math.floor(i / 2) + 1}`);

  it('32 wrong tries from one address, then the owner from another: the owner gets in (the reviewer’s test)', async () => {
    const tries = await flood(Array(32).fill('41.90.7.7'), 2);
    const owner = login('196.201.1.1', OWNER, PASSWORD);
    await vi.waitFor(() => expect(hashes).toHaveLength(3), 10_000); // the owner has a place while the 32 are still there
    expect((await tries.end()).filter((c) => c === 401)).toHaveLength(2);
    expect((await owner).statusCode).toBe(200);
    // The places are given back.
    expect((await login('41.90.7.7', 'nobody@slots.example')).statusCode).toBe(401);
  }, 60_000);

  it('a flood from many networks can’t take the places kept for a network someone is signed in from', async () => {
    await visit('196.201.1.1');
    const tries = await flood(MANY, 6); // of eight places, two are kept
    expect((await login('196.201.2.2', OWNER, PASSWORD)).statusCode).toBe(503);
    const owner = login('196.201.1.1', OWNER, PASSWORD);
    await vi.waitFor(() => expect(hashes).toHaveLength(7), 10_000);
    await tries.end();
    expect((await owner).statusCode).toBe(200);
  }, 60_000);

  it('says the same for an email with an account and one without, from a stranger’s network and from the owner’s', async () => {
    await visit('196.201.1.1');
    const tries = await flood(MANY, 6);
    const reads = vi.spyOn(kit.deps.db, 'run');
    const [known, unknown] = [await login('196.201.2.2', OWNER, PASSWORD), await login('196.201.2.2', 'nobody@slots.example', PASSWORD)];
    expect(known.statusCode).toBe(503);
    expect(said(known)).toEqual(said(unknown));
    // Refused before anything was looked up or hashed, so there is no difference to time.
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(hashes).toHaveLength(6);
    // From where the owner is signed in, both get a kept place: a neighbour there learns nothing about either.
    const both = [login('196.201.1.1', OWNER), login('196.201.1.1', 'nobody@slots.example')];
    await vi.waitFor(() => expect(hashes).toHaveLength(8), 10_000);
    await tries.end();
    const [a, b] = await Promise.all(both);
    expect(a!.statusCode).toBe(401);
    expect(said(a!)).toEqual(said(b!));
  }, 60_000);

  it('does the same work for both: one hash of the same cost, the first time too', async () => {
    const work = async (email: string, ip: string) => {
      hashes.length = 0;
      expect((await login(ip, email)).statusCode).toBe(401);
      return [...hashes];
    };
    const unknown = await work('nobody@slots.example', '41.91.0.1');
    expect(unknown).toHaveLength(1);
    expect(await work(OWNER, '41.91.0.2')).toEqual(unknown);
  }, 60_000);
});

describe('who gets a password-check place', () => {
  const slots = (limits = DEFAULT_SIGN_IN_LIMITS) => {
    const clock = { ms: START };
    return { clock, th: signInThrottle(() => new Date(clock.ms), limits) };
  };

  it('two for each network, an IPv6 /56 counting as one', () => {
    const { th } = slots({ ...DEFAULT_SIGN_IN_LIMITS, passwordChecksInFlight: 100 });
    const first = th.passwordCheckSlot(clientAddress('2c0f:fe38:1:ab00::1'))!;
    expect(first).not.toBeNull();
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:ab07::1'))).not.toBeNull();
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:abff::1'))).toBeNull(); // the same /56
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:ac00::1'))).not.toBeNull(); // the next one
    first();
    first(); // a release counts once
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:abff::1'))).not.toBeNull();
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:ab00::1'))).toBeNull();
    // A signed-in person has no more than their share either.
    expect(th.passwordCheckSlot(clientAddress('2c0f:fe38:1:ab00::1'), true)).toBeNull();
  });

  it('four for each thread, one of them kept for signed-in people and the networks they use', () => {
    for (const threads of [1, 2, 4]) {
      const { clock, th } = slots(signInLimits(threads));
      const home = clientAddress('196.201.1.1');
      th.signedInFrom(home);
      let taken = 0;
      while (th.passwordCheckSlot(clientAddress(`41.90.7.${taken + 1}`))) taken++;
      expect(taken).toBe(3 * threads);
      clock.ms += 29 * 86_400_000;
      expect(th.passwordCheckSlot(home)).not.toBeNull();
      if (threads > 1) expect(th.passwordCheckSlot(clientAddress('41.90.8.1'), true)).not.toBeNull();
      // After 30 days without a visit it is a network like any other.
      clock.ms += 2 * 86_400_000;
      expect(th.passwordCheckSlot(home)).toBeNull();
    }
  });

  it('an address that can’t tell clients apart has no share of its own, and is never remembered', () => {
    const { th } = slots();
    const shared = clientAddress('172.18.0.1');
    th.signedInFrom(shared);
    for (let i = 0; i < 6; i++) expect(th.passwordCheckSlot(shared)).not.toBeNull();
    expect(th.passwordCheckSlot(shared)).toBeNull();
  });

  it('one IPv6 /56 gets 200 wrong passwords in 15 minutes, however many of its /64s it uses', () => {
    const { clock, th } = slots();
    const from = (n: number) => clientAddress(`2c0f:fe38:1:ab${(n % 256).toString(16).padStart(2, '0')}::1`);
    let tried = 0;
    while (tried < 1000 && th.begin(from(tried), `someone${tried}@x.example`)) tried++;
    expect(tried).toBe(200);
    expect(th.begin(clientAddress('2c0f:fe38:1:ac00::1'), 'someone@x.example')).not.toBeNull();
    clock.ms += DEFAULT_SIGN_IN_LIMITS.windowMs;
    expect(th.begin(from(0), 'someone@x.example')).not.toBeNull();
  });
});

describe('the password threads', () => {
  it('a name lookup and a file read don’t wait behind a full queue of checks', async () => {
    const done: string[] = [];
    const start = performance.now();
    const mark = (what: string) => () => void done.push(`${what} ${Math.round(performance.now() - start)} ms`);
    const checks = Array.from({ length: DEFAULT_SIGN_IN_LIMITS.passwordChecksInFlight }, (_, i) => hashPassword(`full strength ${i}`, DEFAULT_PARAMS).then(mark('check')));
    const others = Array.from({ length: 8 }, () => [lookup('localhost').then(mark('lookup')), readFile(new URL(import.meta.url)).then(mark('file'))]).flat();
    await Promise.all([...checks, ...others]);
    console.log(done.join(', '));
    // Every one of them is back before the first check is.
    expect(done.slice(0, 16).filter((d) => d.startsWith('check'))).toEqual([]);
    expect(pool.passwordThreadsOpen()).toBe(pool.DEFAULT_PASSWORD_THREADS);
  }, 60_000);

  it('a check that fails says so, and the next one runs', async () => {
    await expect(pool.scryptOnThread('x', Buffer.alloc(16), 32, { N: 3, r: 8, p: 1 })).rejects.toThrow('Password check failed');
    expect(await pool.scryptOnThread('x', Buffer.alloc(16), 32, { N: 1024, r: 8, p: 1 })).toHaveLength(32);
  });
});

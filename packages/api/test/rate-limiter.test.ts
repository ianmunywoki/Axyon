import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, GLIMPSE_PER_MINUTE } from '../src/app.js';
import { MAX_LIMITER_KEYS, rateLimiter } from '../src/security/rate-limiter.js';
import { Client, makeKit, onboard, type Kit } from './gate2-kit.js';

// The request limits keep their counts in memory, so what they remember has a ceiling. A flood of new
// addresses must neither free an address that is held back nor lock everyone else out.

const clocked = (maxKeys?: number) => {
  const clock = { ms: Date.parse('2026-12-24T08:00:00Z') };
  return { clock, limiter: rateLimiter(() => new Date(clock.ms), maxKeys) };
};

describe('the request limiter', () => {
  it('allows so many a minute for each key, then starts again', () => {
    const { clock, limiter } = clocked();
    for (let i = 0; i < 3; i++) expect(limiter.allow('a', 3)).toBe(true);
    expect(limiter.allow('a', 3)).toBe(false);
    expect(limiter.allow('b', 3)).toBe(true);
    clock.ms += 60_000;
    expect(limiter.allow('a', 3)).toBe(false);
    clock.ms += 1;
    for (let i = 0; i < 3; i++) expect(limiter.allow('a', 3)).toBe(true);
    expect(limiter.allow('a', 3)).toBe(false);
  });

  it('never remembers more than its ceiling', () => {
    const { limiter } = clocked();
    for (let i = 0; i < MAX_LIMITER_KEYS + 50_000; i++) limiter.allow(`a:${i}`, 600);
    expect(limiter.size()).toBe(MAX_LIMITER_KEYS);
  });

  it('keeps an address at its limit held back through a flood ten times the ceiling', () => {
    const { clock, limiter } = clocked(100);
    for (let i = 0; i < 5; i++) limiter.allow('held', 5);
    expect(limiter.allow('held', 5)).toBe(false);
    for (let i = 0; i < 1000; i++) {
      clock.ms += 50;
      limiter.allow(`flood:${i}`, 5);
      expect(limiter.allow('held', 5)).toBe(false);
    }
    expect(limiter.size()).toBe(100);
    clock.ms += 10_001;
    expect(limiter.allow('held', 5)).toBe(true);
  });

  it('lets a new visitor in during a flood, and forgets the oldest count under its limit first', () => {
    const { limiter } = clocked(3);
    limiter.allow('first', 2);
    limiter.allow('second', 3);
    limiter.allow('second', 3);
    limiter.allow('third', 2);
    expect(limiter.allow('visitor', 2)).toBe(true); // takes the place of "first"
    expect(limiter.allow('second', 3)).toBe(true); // its third: still remembered
    expect(limiter.allow('second', 3)).toBe(false);
  });

  it('refuses a new key only when every place is held by one at its limit, and only until their minute is over', () => {
    const { clock, limiter } = clocked(3);
    for (const k of ['a', 'b', 'c']) expect(limiter.allow(k, 1)).toBe(true);
    expect(limiter.allow('visitor', 5)).toBe(false);
    expect(limiter.allow('a', 1)).toBe(false);
    clock.ms += 60_001;
    expect(limiter.allow('visitor', 5)).toBe(true);
    expect(limiter.size()).toBe(1);
  });

  it('drops expired counts as new ones come, without waiting for the ceiling', () => {
    const { clock, limiter } = clocked();
    for (let i = 0; i < 5000; i++) limiter.allow(`old:${i}`, i % 2 ? 1 : 600);
    clock.ms += 60_001;
    limiter.allow('new', 600);
    expect(limiter.size()).toBe(1);
  });
});

describe('what a new key costs once the limiter is full (review of 2529817, M1)', () => {
  it('stays within a few times the normal work through 300,000 of them', () => {
    const { limiter } = clocked();
    let i = 0;
    /** Processor time for each of `n` new keys, in microseconds. */
    const cost = (n: number) => {
      const from = process.cpuUsage();
      for (const end = i + n; i < end; i++) limiter.allow(`f:${i}`, 600);
      const { user, system } = process.cpuUsage(from);
      return (user + system) / n;
    };
    const median = (all: number[]) => all.sort((a, b) => a - b)[Math.floor(all.length / 2)]!;
    const normal = median(Array.from({ length: 5 }, () => cost(20_000)));
    expect(limiter.size()).toBe(MAX_LIMITER_KEYS);
    const full = median(Array.from({ length: 15 }, () => cost(20_000)));
    console.log(`a new key: ${normal.toFixed(2)} µs below the ceiling, ${full.toFixed(2)} µs at it`);
    expect(full).toBeLessThan(5 * normal); // it was 150 times
    expect(limiter.size()).toBe(MAX_LIMITER_KEYS);
  }, 60_000);

  it('keeps the oldest first whatever leaves the middle of the queue', () => {
    const { clock, limiter } = clocked(4);
    for (const k of ['a', 'b', 'c', 'd']) limiter.allow(k, 3);
    // "b" reaches its limit and leaves the middle; "e" then takes the place of "a", and "f" that of "c".
    for (let i = 0; i < 2; i++) limiter.allow('b', 3);
    limiter.allow('e', 3);
    limiter.allow('f', 3);
    expect(limiter.size()).toBe(4);
    expect(limiter.allow('b', 3)).toBe(false);
    for (let i = 0; i < 2; i++) expect(limiter.allow('d', 3)).toBe(true);
    expect(limiter.allow('d', 3)).toBe(false); // still remembered: its fourth
    clock.ms += 60_001;
    limiter.allow('g', 3);
    expect(limiter.size()).toBe(1);
  });
});

describe('a flood of public addresses, with room for 50 counts', () => {
  let kit: Kit;
  let app: FastifyInstance;
  let owner: Client;
  let base = '';

  beforeAll(async () => {
    kit = await makeKit(Date.parse('2026-12-24T08:00:00Z'));
    const made = await onboard(kit, 'owner@flood.example', 'Flood Test Ltd');
    base = made.base;
    app = buildApp(kit.deps, { limiterKeys: 50 });
    await app.ready();
    owner = new Client(app);
    owner.cookie = made.c.cookie;
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await kit.close();
  });

  const link = (n: number) => `/v1/public/documents/${String(n).padStart(43, 'T')}`;
  const visit = async (ip: string, n: number) => (await app.inject({ url: link(n), remoteAddress: ip })).statusCode;
  const flood = async (from: number) => {
    for (let i = 0; i < 200; i++) await visit(`41.91.${from}.${i}`, from * 1000 + i);
  };

  it('neither frees the address that was held back nor shuts out a new visitor', async () => {
    for (let i = 0; i < 600; i++) expect(await visit('41.90.0.1', i)).toBe(404);
    expect(await visit('41.90.0.1', 700)).toBe(429);
    await flood(1);
    expect(await visit('41.90.0.1', 701)).toBe(429);
    expect(await visit('41.92.0.1', 702)).toBe(404);
  }, 60_000);

  it('leaves a signed-in person’s counts alone', async () => {
    const glimpse = async () => (await owner.get(`${base}/reports/glimpse`)).status;
    for (let i = 0; i < GLIMPSE_PER_MINUTE - 1; i++) expect(await glimpse()).not.toBe(429);
    await flood(2);
    expect(await glimpse()).not.toBe(429); // the last one allowed: the count was kept
    expect(await glimpse()).toBe(429);
  }, 60_000);

  it('an address over its limit adds nothing more to remember', async () => {
    kit.clock.ms += 61_000;
    const held = '41.93.0.1';
    for (let i = 0; i < 600; i++) await visit(held, 5000);
    // The visitor's own two counts are the newest here. Were each refused try to add its link, 200 would push them out.
    for (let i = 0; i < 9; i++) await app.inject({ method: 'POST', url: `${link(9000)}/response`, remoteAddress: '41.94.0.1', payload: { accept: false } });
    for (let i = 0; i < 200; i++) expect(await visit(held, 10_000 + i)).toBe(429);
    const post = async () => (await app.inject({ method: 'POST', url: `${link(9000)}/response`, remoteAddress: '41.94.0.1', payload: { accept: false } })).statusCode;
    expect(await post()).not.toBe(429);
    expect(await post()).toBe(429);
  }, 60_000);
});

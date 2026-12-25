import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { totp } from '../src/security/totp.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';

// Migration 0063 with two sessions at the same moment: one serial number sold by both, one trip billed
// by both. Through the API they queue on the company's lock; by SQL as the app's role, past that lock,
// the database settles it. Runs only against a real PostgreSQL (race-kit.ts).

describe.skipIf(!RACE_PG_URL)('one serial number and one trip, two sessions at once, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let base: string;
  let client: string;
  let laptop: string;
  let place: string;
  let van: string;
  let project: string;
  let app: ReturnType<typeof buildApp>;
  let cookie = '';
  let number = 9000;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const req = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<any> => {
    const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}), headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) cookie = set.value;
    return res.body ? { ...(Array.isArray(res.json()) ? { list: res.json() } : res.json()), http: res.statusCode } : undefined;
  };

  beforeAll(async () => {
    db = await makeRaceDb();
    app = buildApp(db.deps);
    await app.ready();
    const s = await req('POST', '/v1/signup', { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@gaprace.co.ke', password: 'Nairobi rains in November' });
    await req('POST', '/v1/auth/login', { email: 'ian@gaprace.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, raceNowMs) });
    companyId = s.companyId;
    owner = s.userId;
    base = `/v1/companies/${companyId}`;
    client = (await req('POST', `${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).id;
    await req('PUT', `${base}/stock/settings`, { enabled: true });
    place = (await req('GET', `${base}/stock/locations`)).list[0].id;
    laptop = (await req('POST', `${base}/stock/items`, { name: 'Laptop', kind: 'stocked', salePrice: 100, vat: 'exempt', trackSerials: true })).id;
    const serials = ['R-1', 'R-2', 'R-3'];
    expect((await req('POST', `${base}/stock/opening`, { date: '2026-12-01', lines: [{ itemId: laptop, locationId: place, quantity: 3, unitCost: 0, serials }] })).http).toBe(201);
    const category = (await req('GET', `${base}/assets/categories`)).categories.find((c: { kind: string }) => c.kind === 'vehicles').id;
    van = (await req('POST', `${base}/assets/opening`, { categoryId: category, name: 'Probox', cost: 150_000_000, acquiredOn: '2026-01-10', asAt: '2026-11-30' })).asset.id;
    await req('PUT', `${base}/assets/${van}/vehicle`, { registration: 'KDA 123A', ratePerKm: 6_000 });
    project = (await req('POST', `${base}/projects`, { name: 'Pump house', status: 'active', clientId: client })).id;
  }, 120_000);
  afterAll(async () => {
    await app?.close();
    await db?.close();
  }, 30_000);

  async function session(isolation = 'read committed'): Promise<pg.PoolClient> {
    const c = await db.pool.connect();
    await c.query(`begin isolation level ${isolation}`);
    await c.query(`set local role axyon_app`);
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, owner]);
    return c;
  }
  async function finish(c: pg.PoolClient): Promise<string | null> {
    try {
      await c.query('commit');
      return null;
    } catch (err) {
      return (err as Error).message;
    } finally {
      c.release();
    }
  }
  async function drop(c: pg.PoolClient) {
    await c.query('rollback');
    c.release();
  }

  async function invoice(c: pg.PoolClient, line: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    const entry = randomUUID();
    await c.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, (1000000 + random() * 1e12)::bigint, '2026-12-09', 'race', 'invoice', $3, $4)`, [entry, companyId, id, owner]);
    await c.query(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1100', $3, 0), ($1, $2, 2, '4000', 0, $3)`, [entry, companyId, line.net]);
    await c.query(
      `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
       values ($1, $2, $3, '2026-12-09', '2026-12-30', 'Race', $4, $5::jsonb, $6, 0, $6, $7, $8)`,
      [id, companyId, `INV-2025-${++number}`, client, JSON.stringify([{ description: 'x', vat: 'exempt', revenueAccount: '4000', dimensions: {}, ...line }]), line.net, entry, owner]);
    return id;
  }
  const sell = async (c: pg.PoolClient, serial: string) => {
    const id = await invoice(c, { quantity: 1, rate: 100, net: 100, itemId: laptop, locationId: place, location: 'Main store', serials: [serial] });
    await c.query(
      `insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, serial, source_type, source_id, moved_on, created_by)
       values ($1, $2, $3, $4, 'sold', -1, 0, $5, 'invoice', $6, '2026-12-09', $7)`, [randomUUID(), companyId, laptop, place, serial, id, owner]);
  };
  /** The item's kept quantity set to what the movements say, so 0028's own "in step" check has nothing to refuse. */
  const inStep = (c: pg.PoolClient) => c.query(`update stock_values set quantity = (select sum(quantity) from stock_movements where item_id = $1) where item_id = $1`, [laptop]);

  it('sells a serial number once: the second session waits for the first, then finds it gone', async () => {
    const a = await session();
    const b = await session();
    await sell(a, 'R-1');
    const second = sell(b, 'R-1').then(() => null, (err: Error) => err.message);
    // Still waiting while the first is open.
    expect(await Promise.race([second, new Promise((r) => setTimeout(() => r('waiting'), 400))])).toBe('waiting');
    await inStep(a);
    expect(await finish(a)).toBeNull();
    expect(await second).toMatch(/Serial number R-1 is not where that says|Not enough stock/);
    await drop(b);
    const { rows } = await db.pool.query(`select count(*)::int as n from stock_movements where serial = 'R-1' and kind = 'sold'`);
    expect(rows[0].n).toBe(1);
  });

  it('does not let a session that began earlier sell it from an old picture of the stock', async () => {
    const old = await session('repeatable read');
    await old.query(`select 1 from stock_movements limit 1`);
    const a = await session();
    await sell(a, 'R-2');
    await inStep(a);
    expect(await finish(a)).toBeNull();
    await expect(old.query(
      `insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, serial, source_type, source_id, moved_on, created_by)
       values ($1, $2, $3, $4, 'sold', -1, 0, 'R-2', 'invoice', $5, '2026-12-09', $6)`, [randomUUID(), companyId, laptop, place, randomUUID(), owner])).rejects.toThrow(/read committed/);
    await drop(old);
  });

  it('through the API: two people selling the same serial number, and billing the same trip, at once', async () => {
    const post = (line: object) => req('POST', `${base}/invoices`, { clientId: client, issueDate: '2026-12-09', lines: [{ description: 'x', vat: 'exempt', ...line }] });
    const sold = await Promise.all([1, 2, 3].map(() => post({ quantity: 1, rate: 100, itemId: laptop, stockLocationId: place, serials: ['R-3'] })));
    expect(sold.map((r) => r.http).sort()).toEqual([201, 409, 409]);
    const trip = (await req('POST', `${base}/assets/${van}/trips`, { date: '2026-12-08', startKm: 100, endKm: 150, purpose: 'Site', projectId: project, billable: true })).id;
    const billed = await Promise.all([1, 2, 3].map(() => post({ tripIds: [trip] })));
    expect(billed.map((r) => r.http).sort()).toEqual([201, 409, 409]);
  });

  it('bills a trip once by SQL too: the unique index makes the second wait, then refuses it', async () => {
    const trip = (await req('POST', `${base}/assets/${van}/trips`, { date: '2026-12-08', startKm: 150, endKm: 190, purpose: 'Site', projectId: project, billable: true })).id;
    const bill = async (c: pg.PoolClient) => {
      const id = await invoice(c, { quantity: 40, rate: 6_000, net: 240_000 });
      await c.query(`insert into invoice_trips (company_id, invoice_id, line_no, trip_id, km, amount_minor, created_by) values ($1, $2, 1, $3, 40, 240000, $4)`, [companyId, id, trip, owner]);
    };
    const a = await session();
    const b = await session();
    await bill(a);
    const second = bill(b).then(() => null, (err: { code?: string }) => err.code);
    expect(await finish(a)).toBeNull();
    expect(await second).toBe('23505');
    await drop(b);
  });
});

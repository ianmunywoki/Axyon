import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { conflictsOf } from '../src/services/permissions.js';
import { registerForVat } from './vat-kit.js';

// Goods, mileage and assets: the three gaps closed by migration 0063. Where goods leave from and which
// serial numbers are sold, on the invoice line and back on a credit note; a vehicle's billable trips
// on a client's invoice, once each; an asset with no bill, against the owners' capital or the money
// account that paid for it. For each: the real path, what the client sees, and forgeries by SQL as the
// app's own role.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.4.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: (isJson && res.body ? res.json() : undefined) as any };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function signIn(c: Client, email: string, password: string) {
  await c.post('/v1/auth/login', { email, password });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await signIn(c, email, 'Nairobi rains in November');
  await registerForVat(pg, signup.body.companyId);
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

/** A person in the company with a standard role, or one of the company's own made here with these grants. */
async function member(companyId: string, email: string, role: string, grants?: string[]) {
  if (grants) {
    await pg.query(`insert into roles (company_id, name) select $1, $2 where not exists (select 1 from roles where company_id = $1 and name = $2)`, [companyId, role]);
    for (const g of grants) {
      const [m, a] = g.split(':');
      await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, $2, $3 from roles where company_id = $1 and name = $4 on conflict do nothing`, [companyId, m, a, role]);
    }
  }
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

type Q = (t: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let A: { c: Client; companyId: string; userId: string };
let base: string;
let accountant: Awaited<ReturnType<typeof member>>;
let billing: Awaited<ReturnType<typeof member>>;
let partner: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
let clientA: string;
let clientB: string;

/** Everything `fn` does, in one transaction as the app's own role. Answers the error, or null when it committed. */
async function asApp(userId: string, fn: (q: Q) => Promise<unknown>, companyId = A.companyId): Promise<{ code?: string; message: string } | null> {
  try {
    await pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
      await fn((t, p) => tx.query(t, p as never[]) as never);
    });
    return null;
  } catch (err) {
    return err as { code?: string; message: string };
  }
}

const one = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params as never[])).rows[0]!;
const bal = async (code: string) => Number((await one<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [A.companyId, code])).v);

/** A journal entry by hand: [account, debit, credit]. */
async function entryBy(q: Q, o: { type: string; source: string; date: string; by: string; approvedBy?: string; document?: string; lines: [string, number, number][] }) {
  const id = randomUUID();
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by)
           values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7, $8)`, [id, A.companyId, o.date, o.type, o.source, o.document ?? null, o.by, o.approvedBy ?? null]);
  for (const [n, [code, d, c]] of o.lines.entries()) await q(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [id, A.companyId, n + 1, code, d, c]);
  return id;
}

let invNo = 9000;
/** An invoice by hand, balanced and in the writer's own name, for whatever lines are given (no VAT). */
async function invoiceBy(q: Q, by: string, client: string, lines: Record<string, unknown>[]) {
  const id = randomUUID();
  const net = lines.reduce((t, l) => t + Number(l.net), 0);
  const entry = await entryBy(q, { type: 'invoice', source: id, date: '2026-12-16', by, lines: [['1100', net, 0], ['4000', 0, net]] });
  await q(`insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
           values ($1, $2, $3, '2026-12-16', '2026-12-30', 'By hand', $4, $5::jsonb, $6, 0, $6, $7, $8)`, [id, A.companyId, `INV-2025-${++invNo}`, client, JSON.stringify(lines), net, entry, by]);
  return id;
}

/** A credit note by hand, with its balanced entry and the invoice's running total, for whatever its lines say. */
async function noteBy(q: Q, by: string, invoice: string, net: number, lines: unknown) {
  const id = randomUUID();
  const entry = await entryBy(q, { type: 'credit_note', source: id, document: invoice, date: '2026-12-16', by, lines: [['4000', net, 0], ['1100', 0, net]] });
  await q(`insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
           values ($1, $2, $3, '2026-12-16', $4, '{}', '{}', 'by hand', $5::jsonb, $6, 0, $6, $7, $8)`, [id, A.companyId, `CN-2025-${++invNo}`, invoice, JSON.stringify(lines), net, entry, by]);
  await q(`update invoices set credited_minor = credited_minor + $2 where id = $1`, [invoice, net]);
  return id;
}

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
  A = await onboard('ian@pengo.co.ke', 'Pengo Ltd');
  base = `/v1/companies/${A.companyId}`;
  accountant = await member(A.companyId, 'books@pengo.co.ke', 'Accountant');
  billing = await member(A.companyId, 'billing@pengo.co.ke', 'Billing');
  partner = await member(A.companyId, 'partner@pengo.co.ke', 'Owner');
  viewer = await member(A.companyId, 'auditor@pengo.co.ke', 'Viewer');
  clientA = (await A.c.post(`${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).body.id;
  clientB = (await A.c.post(`${base}/clients`, { name: 'Bahari Logistics', kraPin: 'P051234568B' })).body.id;
}, 60_000);
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('goods on an invoice line', () => {
  let main: string;
  let shop: string;
  let laptop: string;
  let paper: string;
  const DATE = '2026-12-16';
  const sell = (lines: object[], extra: object = {}, who: Client = A.c) => who.post(`${base}/invoices`, { clientId: clientA, issueDate: DATE, lines, ...extra });
  const line = (itemId: string, quantity: number, extra: object = {}) => ({ description: 'Goods', quantity, rate: 90_000_00, vat: 'exempt', account: '4050', itemId, ...extra });
  const held = async (id: string) => (await A.c.get(`${base}/stock/items/${id}`)).body.lots.map((l: { serial: string; locationId: string }) => `${l.serial}@${l.locationId === main ? 'main' : 'shop'}`).sort();
  const credit = (invoice: string, returns: object[], extra: object = { full: true }, who: Client = A.c) => who.post(`${base}/invoices/${invoice}/credit-notes`, { date: DATE, reason: 'Goods came back', returns, ...extra });

  beforeAll(async () => {
    expect((await A.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(200);
    main = (await A.c.get(`${base}/stock/locations`)).body[0].id;
    shop = (await A.c.post(`${base}/stock/locations`, { name: 'Westlands shop', kind: 'shop' })).body.find((l: { name: string }) => l.name === 'Westlands shop').id;
    laptop = (await A.c.post(`${base}/stock/items`, { name: 'Laptop', kind: 'stocked', salePrice: 90_000_00, vat: 'exempt', trackSerials: true })).body.id;
    paper = (await A.c.post(`${base}/stock/items`, { name: 'Copy paper', kind: 'stocked', salePrice: 600_00, vat: 'exempt' })).body.id;
    const opened = await A.c.post(`${base}/stock/opening`, {
      date: '2026-12-01',
      lines: [
        { itemId: laptop, locationId: main, quantity: 4, unitCost: 60_000_00, serials: ['SN-1', 'SN-2', 'SN-3', 'SN-4'] },
        { itemId: laptop, locationId: shop, quantity: 2, unitCost: 60_000_00, serials: ['SH-1', 'SH-2'] },
        { itemId: paper, locationId: main, quantity: 50, unitCost: 400_00 }, { itemId: paper, locationId: shop, quantity: 20, unitCost: 400_00 },
      ],
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  });

  let first: string;
  it('sells the serial numbers named, from the place named, line by line, and keeps both on the invoice', async () => {
    const before = [await bal('1200'), await bal('5050')];
    const inv = await sell([
      line(laptop, 2, { stockLocationId: main, serials: ['SN-3', 'SN-1'] }),
      line(laptop, 1, { stockLocationId: shop, serials: ['SH-2'] }),
      line(paper, 5, { stockLocationId: shop, rate: 600_00 }),
      { description: 'Set-up', quantity: 1, rate: 5_000_00, vat: 'exempt' },
    ], {}, billing.c);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    first = inv.body.id;
    expect(inv.body.lines.map((l: Record<string, unknown>) => [l.location, l.serials, l.detail])).toEqual([
      ['Main store', ['SN-3', 'SN-1'], 'Serial numbers: SN-3, SN-1'], ['Westlands shop', ['SH-2'], 'Serial number: SH-2'], ['Westlands shop', undefined, undefined], [undefined, undefined, undefined],
    ]);
    expect(await held(laptop)).toEqual(['SH-1@shop', 'SN-2@main', 'SN-4@main']);
    expect([await bal('1200') - before[0]!, await bal('5050') - before[1]!]).toEqual([-182_000_00, 182_000_00]);
    expect(inv.body.goods.find((g: { itemId: string }) => g.itemId === laptop)).toMatchObject({
      sold: 3, returned: 0, places: [{ locationId: main, sold: 2, serials: [{ serial: 'SN-1', returned: false }, { serial: 'SN-3', returned: false }] }, { locationId: shop, sold: 1 }],
    });
  });

  it('takes the oldest there when none are named, and says which it took', async () => {
    const inv = await sell([line(laptop, 1)]);
    expect(inv.body.lines[0]).toMatchObject({ location: 'Main store', serials: ['SN-2'], detail: 'Serial number: SN-2' });
    // The invoice's own place still counts for lines that don't say.
    expect((await sell([line(paper, 1, { rate: 600_00 })], { stockLocationId: shop })).body.lines[0]).toMatchObject({ locationId: shop });
  });

  it('refuses a serial number sold already, in another place, listed twice, or too many or too few', async () => {
    const code = async (lines: object[]) => (await sell(lines)).body.error?.code;
    expect(await code([line(laptop, 1, { serials: ['SN-1'] })])).toBe('SERIAL_NOT_THERE');
    expect(await code([line(laptop, 1, { serials: ['SH-1'] })])).toBe('SERIAL_NOT_THERE');
    expect(await code([line(laptop, 1, { serials: ['SN-4'] }), line(laptop, 1, { serials: ['SN-4'] })])).toBe('SERIAL_NOT_THERE');
    expect(await code([line(laptop, 2, { serials: ['SN-4', 'SN-4'] })])).toBe('INVALID_SERIALS');
    expect(await code([line(laptop, 2, { serials: ['SN-4'] })])).toBe('SERIALS_REQUIRED');
    expect(await code([line(paper, 1, { serials: ['SN-4'] })])).toBe('INVALID_SERIALS');
    expect(await code([{ description: 'Set-up', quantity: 1, rate: 100_00, vat: 'exempt', serials: ['SN-4'] }])).toBe('INVALID_SERIALS');
    expect(await code([line(paper, 1, { stockLocationId: randomUUID() })])).toBeDefined();
    expect(await code([line(paper, 100, { stockLocationId: shop })])).toBe('NOT_ENOUGH_STOCK');
    expect(await held(laptop)).toEqual(['SH-1@shop', 'SN-4@main']);
  });

  it('tells the invoice editor where an item is and which serial numbers are there: places and quantities, no costs', async () => {
    const goods = (await billing.c.get(`${base}/invoices/goods?item=${laptop}`)).body;
    expect(goods).toEqual({
      stocked: true, trackSerials: true, unit: null, print: { serials: true, location: false },
      places: [{ id: main, name: 'Main store', main: true, onHand: 1, serials: ['SN-4'] }, { id: shop, name: 'Westlands shop', main: false, onHand: 1, serials: ['SH-1'] }],
    });
    expect((await billing.c.get(`${base}/invoices/goods?item=nonsense`)).body.stocked).toBe(false);
    expect((await viewer.c.get(`${base}/invoices/goods?item=${laptop}`)).status).toBe(403);
  });

  it('prints them where the company wants them, and the client’s link shows the words and nothing else', async () => {
    const shared = async (id: string) => {
      const link = (await A.c.post(`${base}/documents/invoice/${id}/link`)).body;
      return (await new Client().get(`/v1/public/documents/${link.token}`)).body.lines[0];
    };
    expect(await shared(first)).toEqual({ description: 'Goods', detail: 'Serial numbers: SN-3, SN-1', quantity: 2, rate: 90_000_00, net: 180_000_00, vat: 'exempt' });
    expect((await accountant.c.put(`${base}/stock/settings`, { invoiceSerials: false })).status).toBe(403);
    expect((await A.c.put(`${base}/stock/settings`, { invoiceSerials: false, invoiceLocation: true })).body).toMatchObject({ enabled: true, invoiceSerials: false, invoiceLocation: true });
    const inv = (await sell([line(laptop, 1, { serials: ['SN-4'] })])).body;
    // Kept on the invoice for the company, printed as chosen; a document already issued stays as it was.
    expect(inv.lines[0]).toMatchObject({ serials: ['SN-4'], detail: 'From Main store' });
    const seen = await shared(inv.id);
    expect(seen.detail).toBe('From Main store');
    expect(JSON.stringify(seen)).not.toContain('SN-4');
    expect((await shared(first)).detail).toBe('Serial numbers: SN-3, SN-1');
    expect((await credit(inv.id, [{ line: 0, quantity: 1 }])).status).toBe(201);
    await A.c.put(`${base}/stock/settings`, { invoiceSerials: true, invoiceLocation: false });
  });

  it('brings the same serial numbers back on a credit note, to where they left, and says so on it', async () => {
    const bad = async (returns: object[]) => (await credit(first, returns)).body.error?.code;
    // Part of a line kept by serial number: which ones has to be said.
    expect(await bad([{ line: 0, quantity: 1 }])).toBe('SERIALS_REQUIRED');
    expect(await bad([{ line: 0, quantity: 2, serials: ['SN-1'] }])).toBe('SERIALS_REQUIRED');
    // One this invoice never sold, and one it sold on another line.
    expect(await bad([{ line: 0, quantity: 1, serials: ['SN-2'] }])).toBe('SERIAL_NOT_SOLD');
    expect(await bad([{ line: 0, quantity: 1, serials: ['SH-2'] }])).toBe('SERIAL_NOT_SOLD');
    expect(await bad([{ line: 2, quantity: 1, serials: ['SH-2'] }])).toBe('INVALID_SERIALS');
    expect(await bad([{ line: 0, quantity: 3 }])).toBe('INVALID_RETURN');

    const before = await bal('1200');
    const note = await credit(first, [{ line: 0, quantity: 1, serials: ['SN-1'] }], { lines: [{ line: 0, net: 90_000_00 }] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.lines[0]).toMatchObject({ serials: ['SN-1'], detail: 'Serial number: SN-1' });
    expect(await bal('1200') - before).toBe(60_000_00);
    expect(await held(laptop)).toEqual(['SH-1@shop', 'SN-1@main', 'SN-4@main']);
    // Once only: it is back already.
    expect(await bad([{ line: 0, quantity: 1, serials: ['SN-1'] }])).toBe('SERIAL_NOT_SOLD');
    // The rest of the invoice: each line's own, to its own place, without having to name them.
    expect((await credit(first, [{ line: 0, quantity: 1 }, { line: 1, quantity: 1 }, { line: 2, quantity: 5 }])).status).toBe(201);
    expect(await held(laptop)).toEqual(['SH-1@shop', 'SH-2@shop', 'SN-1@main', 'SN-3@main', 'SN-4@main']);
    expect((await A.c.get(`${base}/invoices/${first}`)).body.goods.every((g: { sold: number; returned: number }) => g.sold === g.returned)).toBe(true);
    // Back in stock, so it can be sold again.
    expect((await sell([line(laptop, 1, { serials: ['SN-1'] })])).status).toBe(201);
  });

  it('takes goods back on an invoice from before lines kept their place and serial numbers', async () => {
    const old = (await sell([line(laptop, 1, { serials: ['SN-4'] }), line(paper, 3, { rate: 600_00, stockLocationId: shop })])).body;
    // As 0028 left them: only the item.
    await pg.query(`update invoices set lines = (select jsonb_agg(l - 'locationId' - 'location' - 'serials' - 'detail') from jsonb_array_elements(lines) l) where id = $1`, [old.id]);
    const note = await credit(old.id, [{ line: 0, quantity: 1 }, { line: 1, quantity: 2 }]);
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.lines[0].serials).toEqual(['SN-4']);
    expect(await held(laptop)).toContain('SN-4@main');
  });

  describe('by SQL, as the app’s own role', () => {
    /** A movement by hand, worth nothing, with the item's quantity kept in step. */
    const move = async (q: Q, o: { by: string; kind: 'sold' | 'returned'; doc: string; serial?: string; qty: number; place: string; item?: string }) => {
      const item = o.item ?? laptop;
      await q(`update stock_values set quantity = quantity + $2 where item_id = $1`, [item, o.qty]);
      await q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, serial, source_type, source_id, moved_on, created_by)
               values ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, '2026-12-16', $10)`,
      [randomUUID(), A.companyId, item, o.place, o.kind, o.qty, o.serial ?? null, o.kind === 'sold' ? 'invoice' : 'credit_note', o.doc, o.by]);
    };
    const goods = (o: object) => ({ description: 'Laptop', vat: 'exempt', revenueAccount: '4050', dimensions: {}, quantity: 1, rate: 100, net: 100, itemId: laptop, ...('locationId' in o ? { location: o.locationId === main ? 'Main store' : 'Westlands shop' } : {}), ...o });

    it('commits an invoice whose lines and movements agree', async () => {
      expect(await asApp(billing.id, async (q) => {
        const inv = await invoiceBy(q, billing.id, clientA, [goods({ locationId: main, serials: ['SN-3'] })]);
        await move(q, { by: billing.id, kind: 'sold', doc: inv, serial: 'SN-3', qty: -1, place: main });
      })).toBeNull();
    });

    it('refuses a serial number sold twice, another than the line says, from another place, or named and not moved', async () => {
      const forged = (lines: object[], moves: { serial?: string; place: string; qty?: number; item?: string }[]) => asApp(billing.id, async (q) => {
        const inv = await invoiceBy(q, billing.id, clientA, lines as Record<string, unknown>[]);
        for (const m of moves) await move(q, { by: billing.id, kind: 'sold', doc: inv, qty: -1, ...m });
      });
      expect((await forged([goods({ locationId: main, serials: ['SN-3'] })], [{ serial: 'SN-3', place: main }]))?.message).toMatch(/Serial number SN-3 is not where that says|Not enough stock/);
      expect((await forged([goods({ locationId: main, serials: ['SN-4'] })], [{ serial: 'SH-1', place: shop }]))?.message).toMatch(/its lines say/);
      expect((await forged([goods({ locationId: main, serials: ['SH-1'] })], [{ serial: 'SH-1', place: shop }]))?.message).toMatch(/its lines say/);
      expect((await forged([goods({ locationId: shop })], [{ serial: 'SH-1', place: shop }]))?.message).toMatch(/its lines say/);
      expect((await forged([goods({})], [{ serial: 'SH-1', place: shop }]))?.message).toMatch(/its lines say/);
      expect((await forged([goods({ locationId: shop, serials: ['SH-1', 'SH-2'] })], [{ serial: 'SH-1', place: shop }]))?.message).toMatch(/its lines say/);
      // A line that names goods, and nothing leaves stock.
      expect((await forged([goods({ locationId: main, serials: ['SN-4'] })], []))?.message).toMatch(/its lines say/);
      expect((await forged([goods({ itemId: paper, locationId: main, quantity: 2, rate: 50 })], []))?.message).toMatch(/its lines say/);
      // Checked early, then moved: 0029a's and this one's checks are queued again by the movement.
      expect((await asApp(billing.id, async (q) => {
        const inv = await invoiceBy(q, billing.id, clientA, [goods({})]);
        await q(`set constraints all immediate`);
        await q(`set constraints all deferred`);
        await move(q, { by: billing.id, kind: 'sold', doc: inv, serial: 'SH-1', qty: -1, place: shop });
      }))?.message).toMatch(/its lines say/);
    });

    it('refuses printed words that are not the line’s own serial numbers and place (review of 86, M3)', async () => {
      const printed = (o: object) => asApp(billing.id, async (q) => {
        const inv = await invoiceBy(q, billing.id, clientA, [goods({ locationId: main, serials: ['SN-4'], ...o })]);
        await move(q, { by: billing.id, kind: 'sold', doc: inv, serial: 'SN-4', qty: -1, place: main });
      });
      for (const detail of ['Serial number: FAKE-999', 'Serial numbers: SN-4', 'Serial number: SN-4, FAKE-999', 'From Westlands shop', 'Serial number: SN-4\nFrom Westlands shop', 'Under warranty', '', null, ['Serial number: SN-4']]) {
        expect((await printed({ detail }))?.message, JSON.stringify(detail)).toMatch(/its lines say/);
      }
      // The place under another name, and words on a line that sells nothing from stock.
      expect((await printed({ location: 'Head office', detail: 'From Head office' }))?.message).toMatch(/its lines say/);
      expect((await asApp(billing.id, (q) => invoiceBy(q, billing.id, clientA, [{ description: 'Advice', net: 100, vat: 'exempt', detail: 'Serial number: SN-4' }])))?.message).toMatch(/its lines say/);
      // Each of the three ways a company can choose goes in; the last is kept, and SN-4 is put back for the tests below.
      for (const detail of ['Serial number: SN-4', 'From Main store', 'Serial number: SN-4\nFrom Main store']) {
        expect(await asApp(billing.id, async (q) => {
          const inv = await invoiceBy(q, billing.id, clientA, [goods({ locationId: main, serials: ['SN-4'], detail })]);
          await move(q, { by: billing.id, kind: 'sold', doc: inv, serial: 'SN-4', qty: -1, place: main });
          await q(`set constraints all immediate`);
          throw new Error(`went in: ${inv}`);
        }), detail).toMatchObject({ message: expect.stringMatching(/^went in/) });
      }
      // On a credit note: numbers that came back with it, and those words.
      const sold = (await sell([line(laptop, 1, { serials: ['SN-4'] })])).body;
      const back = (o: object, moved = true) => asApp(accountant.id, async (q) => {
        const note = await noteBy(q, accountant.id, sold.id, 100, [{ description: 'Laptop', net: 100, sourceLine: 0, vat: 'exempt', ...o }]);
        if (moved) await move(q, { by: accountant.id, kind: 'returned', doc: note, serial: 'SN-4', qty: 1, place: main });
      });
      expect((await back({ serials: ['FAKE-999'], detail: 'Serial number: FAKE-999' }))?.message).toMatch(/names the serial numbers that came back/);
      expect((await back({ serials: ['SN-4'], detail: 'Serial number: FAKE-999' }))?.message).toMatch(/names the serial numbers that came back/);
      expect((await back({ detail: 'Serial number: SN-4' }))?.message).toMatch(/names the serial numbers that came back/);
      expect((await back({ serials: ['SN-4'], detail: 'Serial number: SN-4' }, false))?.message).toMatch(/names the serial numbers that came back/);
      expect(await back({ serials: ['SN-4'], detail: 'Serial number: SN-4' })).toBeNull();
    });

    it('refuses bringing back what another client’s invoice sold', async () => {
      // SH-1 and SH-2 on one invoice; SH-1 comes back and is sold to somebody else.
      const x = (await sell([line(laptop, 2, { stockLocationId: shop, serials: ['SH-1', 'SH-2'] })])).body;
      expect((await credit(x.id, [{ line: 0, quantity: 1, serials: ['SH-1'] }], { lines: [{ line: 0, net: 90_000_00 }] })).status).toBe(201);
      expect((await sell([line(laptop, 1, { stockLocationId: shop, serials: ['SH-1'] })], { clientId: clientB })).status).toBe(201);
      const back = (serial: string, place: string) => asApp(accountant.id, async (q) => {
        const note = randomUUID();
        const entry = await entryBy(q, { type: 'credit_note', source: note, document: x.id, date: '2026-12-16', by: accountant.id, lines: [['4050', 100, 0], ['1100', 0, 100]] });
        await q(`insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
                 values ($1, $2, $3, '2026-12-16', $4, '{}', '{}', 'by hand', '[{"net":100,"sourceLine":0}]', 100, 0, 100, $5, $6)`, [note, A.companyId, `CN-2025-${++invNo}`, x.id, entry, accountant.id]);
        await q(`update invoices set credited_minor = credited_minor + 100 where id = $1`, [x.id]);
        await move(q, { by: accountant.id, kind: 'returned', doc: note, serial, qty: 1, place });
      });
      expect((await back('SH-1', shop))?.message).toMatch(/brings back what its invoice sold/);
      expect((await back('SH-2', main))?.message).toMatch(/brings back what its invoice sold/);
      expect(await back('SH-2', shop)).toBeNull();
    });
  });
});

describe('mileage on an invoice', () => {
  let van: string;
  let project: string;
  let other: string;
  const trips: string[] = [];
  let odo = 10_000;
  const trip = async (km: number, patch: object = {}) => {
    const r = await accountant.c.post(`${base}/assets/${van}/trips`, { date: '2026-12-10', startKm: odo, endKm: odo + km, purpose: 'Site visit', projectId: project, billable: true, ...patch });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    odo += km;
    return r.body.id as string;
  };
  const bill = (lines: object[], extra: object = {}, who: Client = accountant.c) => who.post(`${base}/invoices`, { clientId: clientA, issueDate: '2026-12-16', lines, ...extra });
  const mileage = (tripIds: unknown, extra: object = {}) => ({ description: 'Mileage, KDA 123A', vat: 'standard', account: '4020', tripIds, ...extra });
  const waiting = async (client = clientA) => (await accountant.c.get(`${base}/invoices/trips-to-bill?client=${client}`)).body.lines;

  beforeAll(async () => {
    const cats = (await A.c.get(`${base}/assets/categories`)).body.categories as { id: string; kind: string }[];
    van = (await A.c.post(`${base}/assets/opening`, { categoryId: cats.find((c) => c.kind === 'vehicles')!.id, name: 'Probox', cost: 1_500_000_00, acquiredOn: '2026-01-10', asAt: '2026-11-30', accumulated: 100_000_00 })).body.asset.id;
    expect((await A.c.put(`${base}/assets/${van}/vehicle`, { registration: 'KDA 123A', ratePerKm: 60_00 })).status).toBe(200);
    project = (await A.c.post(`${base}/projects`, { name: 'Pump house', status: 'active', clientId: clientA })).body.id;
    other = (await A.c.post(`${base}/projects`, { name: 'Depot', status: 'active', clientId: clientB })).body.id;
    trips.push(await trip(120), await trip(30, { date: '2026-12-12' }), await trip(50, { ratePerKm: 75_00 }), await trip(80, { projectId: other }));
    await trip(5, { projectId: undefined, billable: false });
  });

  let inv: string;
  it('offers a client’s trips not billed yet, a line for each vehicle, project and rate, to people who may see trips', async () => {
    expect(await waiting()).toMatchObject([
      { vehicle: 'KDA 123A', project: 'Pump house', rate: 60_00, km: 150, amount: 9_000_00, from: '2026-12-10', to: '2026-12-12', trips: [{ id: trips[0], km: 120 }, { id: trips[1], km: 30 }] },
      { rate: 75_00, km: 50, amount: 3_750_00 },
    ]);
    // Billing issues invoices but doesn't see the vehicles; the Viewer sees them and issues nothing.
    for (const who of [billing, viewer]) expect((await who.c.get(`${base}/invoices/trips-to-bill?client=${clientA}`)).status).toBe(403);
    expect((await bill([mileage([trips[0]])], {}, billing.c)).status).toBe(403);
    // Refused before anything is looked up: a client that isn't there answers the same (review of 86, L4).
    expect((await bill([mileage([trips[0]])], { clientId: 'nobody' }, billing.c)).status).toBe(403);
  });

  it('charges the trips’ kilometres at their rate, whatever the request says, and once', async () => {
    const r = await bill([mileage([trips[0], trips[1]], { quantity: 1, rate: 1, net: 5 }), { description: 'Labour', quantity: 1, rate: 1_000_00, vat: 'exempt' }]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    inv = r.body.id;
    expect(r.body.lines[0]).toMatchObject({ quantity: 150, rate: 60_00, net: 9_000_00, revenueAccount: '4020' });
    expect(r.body.lines[0].dimensions.project).toBe((await A.c.get(`${base}/projects/${project}`)).body.code);
    expect(r.body).toMatchObject({ net: 10_000_00, vat: 1_440_00, mileage: [{ line: 0, trips: 2, km: 150, amount: 9_000_00, freed: false }] });
    const again = await bill([mileage([trips[1]])]);
    expect([again.status, again.body.error.code]).toEqual([409, 'TRIP_BILLED']);
    expect(again.body.error.message).toContain(r.body.number);
    expect(await waiting()).toHaveLength(1);
    const seen = (await accountant.c.get(`${base}/assets/${van}`)).body.vehicle.trips.find((t: { id: string }) => t.id === trips[0]);
    expect(seen).toMatchObject({ billed: true, invoice: { id: inv, number: r.body.number } });
    expect((await viewer.c.get(`${base}/assets/vehicles`)).body.vehicles[0]).toMatchObject({ toBill: 3_750_00 + 4_800_00 });
  });

  it('refuses another client’s trips, trips not billable, mixed rates, repeats and nonsense', async () => {
    const own = (await one<{ id: string }>(`select id from vehicle_trips where not billable`)).id;
    const code = async (ids: unknown, extra: object = {}) => (await bill([mileage(ids, extra)])).body.error?.code;
    expect(await code([trips[3]])).toBe('INVALID_TRIPS');
    expect(await code([own])).toBe('INVALID_TRIPS');
    expect(await code([randomUUID()])).toBe('INVALID_TRIPS');
    const extra = await trip(10);
    expect(await code([extra, trips[2]])).toBe('INVALID_TRIPS');
    expect(await code([extra, extra])).toBe('INVALID_TRIPS');
    for (const bad of [[], 'x', [1]]) expect(await code(bad)).toBe('INVALID_TRIPS');
    expect(await code([extra], { itemId: randomUUID() })).toBe('INVALID_TRIPS');
    expect((await bill([mileage([extra]), mileage([extra])])).body.error.code).toBe('INVALID_TRIPS');
  });

  it('frees them when a credit note takes the line back in full, and not before', async () => {
    const credit = (lines: object[]) => accountant.c.post(`${base}/invoices/${inv}/credit-notes`, { date: '2026-12-16', reason: 'Billed to the wrong month', lines });
    expect((await credit([{ line: 0, net: 4_000_00 }])).status).toBe(201);
    expect((await waiting()).flatMap((l: { trips: { id: string }[] }) => l.trips.map((t) => t.id))).not.toContain(trips[0]);
    expect((await credit([{ line: 0, net: 5_000_00 }])).status).toBe(201);
    expect((await accountant.c.get(`${base}/invoices/${inv}`)).body).toMatchObject({ status: 'issued', mileage: [{ line: 0, freed: true }] });
    expect((await waiting()).flatMap((l: { trips: { id: string }[] }) => l.trips.map((t) => t.id))).toEqual(expect.arrayContaining([trips[0], trips[1]]));
    // And an invoice cancelled whole.
    const next = (await bill([mileage([trips[0], trips[1]])])).body;
    expect((await accountant.c.post(`${base}/invoices/${next.id}/credit-notes`, { date: '2026-12-16', reason: 'Cancelled', full: true })).status).toBe(201);
    expect((await accountant.c.get(`${base}/invoices/${next.id}`)).body).toMatchObject({ status: 'credited', mileage: [{ freed: true }] });
    expect((await bill([mileage([trips[0], trips[1]])])).status).toBe(201);
  });

  it('is not freed by a credit note that says more than it credits (review of 86, H1)', async () => {
    const mine = await trip(100);
    const billed = (await bill([mileage([mine], { vat: 'exempt' }), { description: 'Labour', quantity: 1, rate: 1_000_00, vat: 'exempt' }])).body;
    const row = (await one<{ id: string }>(`select id from invoice_trips where trip_id = $1 and released_at is null`, [mine])).id;
    const forge = (net: number, lines: unknown, free = true) => asApp(accountant.id, async (q) => {
      const note = await noteBy(q, accountant.id, billed.id, net, lines);
      if (free) await q(`update invoice_trips set released_at = now(), released_by = $2, credit_note_id = $3 where id = $1`, [row, accountant.id, note]);
    });
    // The reviewer's: one shilling credited, and lines that claim all 6,000.
    expect((await forge(100, [{ net: 6_000_00, sourceLine: 0 }]))?.message).toMatch(/add up to what it credits/);
    // The same made to add up: below nothing, nothing, a fraction, text, twice the line, a line that isn't there, no line.
    expect((await forge(100, [{ net: 6_000_00, sourceLine: 0 }, { net: -5_999_00, sourceLine: 1 }]))?.message).toMatch(/credits an amount on a line/);
    for (const l of [{ net: 0, sourceLine: 0 }, { net: 100.5, sourceLine: 0 }, { net: 'all', sourceLine: 0 }, { sourceLine: 0 }, { net: 100, sourceLine: -1 }, { net: 100, sourceLine: 'x' }, { net: 100 }]) {
      expect((await forge(100, [l]))?.message, JSON.stringify(l)).toMatch(/credits an amount on a line/);
    }
    expect((await forge(100, { net: 100, sourceLine: 0 }))?.message).toMatch(/lines are a list/);
    expect((await forge(1_500_00, [{ net: 1_500_00, sourceLine: 1 }], false))?.message).toMatch(/no more on a line/);
    expect((await forge(100, [{ net: 100, sourceLine: 7 }], false))?.message).toMatch(/no more on a line/);
    // Honest, and too little; honest in two notes, the second for more than is left; with no lines at all.
    expect((await forge(100, [{ net: 100, sourceLine: 0 }]))?.message).toMatch(/credited in full/);
    expect((await forge(100, []))?.message).toMatch(/credited in full/);
    expect(await forge(100, [{ net: 100, sourceLine: 0 }], false)).toBeNull();
    expect((await forge(6_000_00, [{ net: 6_000_00, sourceLine: 0 }]))?.message).toMatch(/no more on a line/);
    expect((await one<{ released_at: string | null }>(`select released_at from invoice_trips where id = $1`, [row])).released_at).toBeNull();
    expect((await bill([mileage([mine])])).body.error.code).toBe('TRIP_BILLED');
    // The rest of the line, credited for real: freed.
    expect(await forge(5_999_00, [{ net: 5_999_00, sourceLine: 0 }])).toBeNull();
  });

  it('holds all of it by SQL, as the app’s own role', async () => {
    const free = await trip(40);
    const t = { trip: free, km: 40, amount: 2_400_00 };
    const link = (q: Q, invoice: string, by: string, o: Partial<typeof t> = {}) =>
      q(`insert into invoice_trips (company_id, invoice_id, line_no, trip_id, km, amount_minor, created_by) values ($1, $2, 1, $3, $4, $5, $6)`, [A.companyId, invoice, o.trip ?? t.trip, o.km ?? t.km, o.amount ?? t.amount, by]);
    const forge = (o: Partial<typeof t> & { net?: number; quantity?: number; client?: string; by?: string }) => {
      const by = o.by ?? accountant.id;
      return asApp(by, async (q) => link(q, await invoiceBy(q, by, o.client ?? clientA, [{ description: 'Mileage', quantity: o.quantity ?? 40, rate: 60_00, net: o.net ?? 2_400_00, vat: 'exempt' }]), by, o));
    };
    // The line says more than its trips, another distance, the wrong amount, another client, and no right to see trips.
    expect((await forge({ net: 9_999_00 }))?.message).toMatch(/its trips' distance at their rate/);
    expect((await forge({ quantity: 41 }))?.message).toMatch(/its trips' distance at their rate/);
    expect((await forge({ amount: 9_999_00, net: 9_999_00 }))?.code).toBe('23514');
    expect((await forge({ client: clientB }))?.code).toBe('23514');
    expect((await forge({ by: billing.id }))?.code).toBe('23514');
    // One already billed: the unique index, whatever else is right.
    expect((await forge({ trip: trips[0]!, km: 120, amount: 7_200_00, net: 7_200_00, quantity: 120 }))?.code).toBe('23505');
    // On an invoice issued earlier.
    expect((await asApp(accountant.id, (q) => link(q, inv, accountant.id)))?.code).toBe('23514');
    // Freed without a credit note, rewritten, removed, truncated.
    const live = (await one<{ id: string; invoice_id: string }>(`select id, invoice_id from invoice_trips where trip_id = $1 and released_at is null`, [trips[0]]));
    const note = (await one<{ id: string }>(`select id from credit_notes order by created_at desc limit 1`)).id;
    const freeing = `update invoice_trips set released_at = now(), released_by = $2, credit_note_id = $3 where id = $1`;
    expect((await asApp(accountant.id, (q) => q(freeing, [live.id, accountant.id, note])))?.code).toBe('23514');
    expect((await asApp(accountant.id, (q) => q(freeing, [live.id, A.userId, note])))?.code).toBe('42501');
    await asApp(billing.id, (q) => q(freeing, [live.id, billing.id, note]));
    expect((await one<{ released_at: string | null }>(`select released_at from invoice_trips where id = $1`, [live.id])).released_at).toBeNull();
    for (const sql of [`update invoice_trips set amount_minor = 1`, `delete from invoice_trips`, `truncate invoice_trips`]) expect((await asApp(A.userId, (q) => q(sql)))?.code).toBe('42501');
    await expect(pg.query(`truncate invoice_trips`)).rejects.toThrow();
    // Real, and by hand.
    expect(await forge({})).toBeNull();
  });
});

describe('an asset without a bill', () => {
  let cat: string;
  let bank: string;
  let mpesa: string;
  let paystack: string;
  const URL = () => `${base}/assets/additions`;
  const desk = () => ({ kind: 'paid', name: 'Standing desk', categoryId: cat, cost: 45_000_00, acquiredOn: '2026-12-05', moneyAccountId: mpesa, reference: 'TLA7XK2P9Q', reason: 'Bought second-hand, no bill given' });
  const van = () => ({ kind: 'owner', name: 'Ian’s Hilux', categoryId: cat, cost: 1_200_000_00, acquiredOn: '2026-12-01', reason: 'Put into the company by Ian; valued by AA Kenya' });

  beforeAll(async () => {
    cat = ((await A.c.get(`${base}/assets/categories`)).body.categories as { id: string; kind: string }[]).find((c) => c.kind === 'furniture')!.id;
    const accounts = (await A.c.get(`${base}/money-accounts`)).body.items as { id: string; kind: string }[];
    [bank, mpesa, paystack] = ['bank', 'mpesa', 'paystack'].map((k) => accounts.find((a) => a.kind === k)!.id) as [string, string, string];
  });

  it('is recorded by the company’s owner alone: money out, or capital introduced', async () => {
    const before = { m: await bal('1020'), a: await bal('1510'), o: await bal('3050') };
    const paid = await A.c.post(URL(), desk());
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.asset.asset).toMatchObject({ origin: 'paid', cost: 45_000_00, accumulated: 0, acquiredOn: '2026-12-05', depreciatedThrough: null });
    expect(paid.body.addition).toMatchObject({ status: 'approved', paidFrom: 'M-Pesa', mine: true });
    expect([await bal('1020') - before.m, await bal('1510') - before.a]).toEqual([-45_000_00, 45_000_00]);
    const e = await one<{ entry_date: string; prepared_by: string; approved_by: string | null; source_type: string }>(
      `select entry_date::text as entry_date, prepared_by, approved_by, source_type from journal_entries where source_id = $1`, [paid.body.addition.id]);
    expect(e).toEqual({ entry_date: '2026-12-05', prepared_by: A.userId, approved_by: null, source_type: 'asset' });

    const brought = await A.c.post(URL(), van());
    expect(brought.body.asset.asset).toMatchObject({ origin: 'owner', cost: 1_200_000_00 });
    expect(await bal('3050') - before.o).toBe(-1_200_000_00);
    // The register still agrees with the books, and the balance sheet shows the capital on a line of its own.
    expect((await A.c.get(`${base}/assets`)).body.books.find((b: { account: string }) => b.account === '1510')).toMatchObject({ agrees: true });
    const sheet = (await A.c.get(`${base}/reports/balance-sheet`)).body;
    expect(JSON.stringify(sheet)).toContain('Capital introduced');
  });

  it('waits for a second person when anyone else asks, and posts nothing until then', async () => {
    const before = [await bal('1010'), (await A.c.get(`${base}/assets`)).body.totals.count];
    const asked = await accountant.c.post(URL(), { ...desk(), name: 'Safe', moneyAccountId: bank, serialNumber: 'CH-88', location: 'Office', tag: 'SAFE-1' });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ asset: null, addition: { status: 'pending', paidFrom: 'Bank', serialNumber: 'CH-88', mine: true, canDecide: false, canWithdraw: true } });
    expect([await bal('1010'), (await A.c.get(`${base}/assets`)).body.totals.count]).toEqual(before);
    const id = asked.body.addition.id;
    expect((await A.c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'asset_additions_waiting')).toMatchObject({ count: 1 });
    expect((await accountant.c.get(`${base}/home`)).body.attention.some((a: { kind: string }) => a.kind === 'asset_additions_waiting')).toBe(false);
    expect((await accountant.c.post(`${URL()}/${id}/decision`, { approve: true })).status).toBe(403);
    expect((await viewer.c.post(`${URL()}/${id}/withdraw`)).status).toBe(403);
    expect((await A.c.post(`${URL()}/${id}/withdraw`)).status).toBe(403);
    expect((await partner.c.post(`${URL()}/${id}/decision`, {})).body.error.code).toBe('INVALID_DECISION');
    const ok = await partner.c.post(`${URL()}/${id}/decision`, { approve: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.asset.asset).toMatchObject({ tag: 'SAFE-1', serialNumber: 'CH-88', location: 'Office', origin: 'paid' });
    expect(await bal('1010') - Number(before[0])).toBe(-45_000_00);
    expect(await one(`select prepared_by, approved_by from journal_entries where source_id = $1`, [id])).toEqual({ prepared_by: accountant.id, approved_by: partner.id });
    expect((await partner.c.post(`${URL()}/${id}/decision`, { approve: true })).body.error.code).toBe('ALREADY_DECIDED');

    // A partner on the Owner role is not the company's owner: theirs waits too, and never for themselves.
    const theirs = (await partner.c.post(URL(), van())).body.addition;
    expect(theirs.status).toBe('pending');
    expect((await partner.c.post(`${URL()}/${theirs.id}/decision`, { approve: true })).status).toBe(403);
    expect((await A.c.post(`${URL()}/${theirs.id}/decision`, { approve: false })).body.error.code).toBe('REASON_REQUIRED');
    expect((await A.c.post(`${URL()}/${theirs.id}/decision`, { approve: false, note: 'Already recorded' })).body.addition).toMatchObject({ status: 'declined', note: 'Already recorded' });
    const back = (await accountant.c.post(URL(), van())).body.addition.id;
    expect((await accountant.c.post(`${URL()}/${back}/withdraw`)).body.addition.status).toBe('withdrawn');
    expect((await viewer.c.get(URL())).body).toMatchObject({ can: { add: false }, accounts: [], alone: false });
    expect((await accountant.c.get(URL())).body.accounts.map((a: { name: string }) => a.name)).toEqual(['Bank', 'M-Pesa', 'Wise']);
    expect(conflictsOf(['assets:create', 'assets:approve']).map((c) => c.id)).toEqual(['add-own-assets']);
  });

  it('is approved by someone who may approve assets and not add them, news and all (review of 86, M1)', async () => {
    const approver = await member(A.companyId, 'approver@pengo.co.ke', 'Asset approver', ['assets:view', 'assets:approve']);
    const id = (await accountant.c.post(URL(), { ...desk(), name: 'Projector' })).body.addition.id;
    expect((await approver.c.post(URL(), desk())).status).toBe(403);
    const ok = await approver.c.post(`${URL()}/${id}/decision`, { approve: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await one(`select type, subject_id from activity_events where subject_id = $1`, [ok.body.asset.asset.id])).toEqual({ type: 'asset.added', subject_id: ok.body.asset.asset.id });
    // Only that kind of news, and only for someone who adds or approves.
    const news = (by: string, type: string) => asApp(by, (q) => q(`insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, $2, 'asset', $3, '{}')`, [A.companyId, type, ok.body.asset.asset.id]));
    expect((await news(approver.id, 'asset.depreciated'))?.code).toBe('42501');
    expect((await news(viewer.id, 'asset.added'))?.code).toBe('42501');
    // And only of the asset they are approving, as they do (go_live_lows; review of 86, N1): not of it again later, nor of another asset or a bill.
    expect((await news(approver.id, 'asset.added'))?.code).toBe('42501');
    const other = await one<{ id: string }>(`select id from fixed_assets where company_id = $1 and id <> $2 limit 1`, [A.companyId, ok.body.asset.asset.id]);
    for (const about of [`'asset', '${other.id}'`, `'bill', '${other.id}'`]) {
      expect((await asApp(approver.id, (q) => q(`insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, 'asset.added', ${about}, '{}')`, [A.companyId])))?.code).toBe('42501');
    }
    expect(await news(accountant.id, 'asset.added')).toBeNull();
  });

  it('never at or under the small-items limit, in the future, or from an account that doesn’t pay', async () => {
    const code = async (patch: object, who: Client = A.c) => (await who.post(URL(), { ...desk(), ...patch })).body.error?.code;
    expect(await code({ cost: 5_000_00 })).toBe('SMALL_ITEM');
    expect(await code({ cost: 5_000_00 }, accountant.c)).toBe('SMALL_ITEM');
    expect(await code({ acquiredOn: '2026-12-18' })).toBe('INVALID_DATE');
    expect(await code({ entryDate: '2026-12-18' })).toBe('INVALID_DATE');
    expect(await code({ entryDate: '2026-12-04' })).toBe('INVALID_DATE');
    expect(await code({ moneyAccountId: undefined })).toBe('MONEY_ACCOUNT_REQUIRED');
    expect(await code({ moneyAccountId: paystack })).toBe('MONEY_ACCOUNT_REQUIRED');
    expect(await code({ kind: 'owner' })).toBe('INVALID_MONEY_ACCOUNT');
    expect(await code({ kind: 'opening' })).toBe('INVALID_KIND');
    expect(await code({ reason: '' })).toBe('REASON_REQUIRED');
    expect(await code({ residual: 45_000_00 })).toBe('INVALID_AMOUNT');
    expect(await code({ categoryId: randomUUID() })).toBe('CATEGORY_REQUIRED');
    expect((await billing.c.post(URL(), desk())).status).toBe(403);
    // A little over the limit is an asset.
    expect((await A.c.post(URL(), { ...desk(), name: 'Chair', cost: 5_000_01 })).status).toBe(201);
  });

  it('is never dated into a locked month: asked, approved or by SQL', async () => {
    const early = (await accountant.c.post(URL(), { ...desk(), name: 'Shelf', acquiredOn: '2026-11-20' })).body.addition.id;
    expect((await A.c.post(`${base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    expect((await A.c.get(URL())).body.openFrom).toBe('2026-12-01');
    expect((await A.c.post(URL(), { ...desk(), acquiredOn: '2026-11-20' })).body.error.code).toBe('PERIOD_LOCKED');
    expect((await A.c.post(`${URL()}/${early}/decision`, { approve: true })).body.error.code).toBe('PERIOD_LOCKED');
    expect((await A.c.post(`${URL()}/${early}/decision`, { approve: false, note: 'November is closed' })).status).toBe(200);
    // Bought in the closed month, in the books on the first day still open; depreciation still starts when it was bought.
    const late = await A.c.post(URL(), { ...desk(), name: 'Shelf', acquiredOn: '2026-11-20', entryDate: '2026-12-01' });
    expect(late.status).toBe(201);
    expect(late.body.asset.asset.acquiredOn).toBe('2026-11-20');
    expect(late.body.asset.upcoming[0].month).toBe('2026-11');
    expect((await one<{ d: string }>(`select entry_date::text as d from journal_entries where source_id = $1`, [late.body.addition.id])).d).toBe('2026-12-01');
  });

  it('holds all of it by SQL, as the app’s own role', async () => {
    // The database's own clock says what today is (review of 86, L1).
    const day = async (n: number) => (await one<{ d: string }>(`select ((now() at time zone 'UTC') + interval '3 hours')::date + $1::int || '' as d`, [n])).d;
    /** Ask as one person and approve as another, with the entry and the asset the forger wants. */
    const ask = (by: string, patch: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const v = { kind: 'paid', cost: 60_000_00, money: mpesa, date: '2026-12-10', status: 'pending', by, ...patch } as Record<string, unknown>;
      return { id, run: (q: Q) => q(`insert into asset_additions (id, company_id, kind, name, category_id, cost_minor, acquired_on, entry_date, money_account_id, reason, status, requested_by)
                                     values ($1, $2, $3, 'Forged', $4, $5, $6, $6, $7, 'by hand', $8, $9)`, [id, A.companyId, v.kind, cat, v.cost, v.date, v.money, v.status, v.by]) };
    };
    const approve = async (q: Q, id: string, by: string, o: { asked: string; lines?: [string, number, number][]; assetCost?: number; origin?: string; noAsset?: string; date?: string; asset?: Record<string, unknown> }) => {
      const entry = await entryBy(q, { type: 'asset', source: id, date: o.date ?? '2026-12-10', by: o.asked, ...(o.asked !== by ? { approvedBy: by } : {}), lines: o.lines ?? [['1510', 60_000_00, 0], ['1020', 0, 60_000_00]] });
      const asset = o.noAsset ?? randomUUID();
      if (!o.noAsset) {
        await q(`insert into fixed_assets (id, company_id, tag, name, category_id, cost_minor, acquired_on, origin, journal_entry_id, created_by, serial_number, location, notes, condition, warranty_end)
                 values ($1, $2, $3, $9, $4, $5, '2026-12-10', $6, $7, $8, $10, $11, $12, $13, $14)`,
          [asset, A.companyId, `F-${++invNo}`, cat, o.assetCost ?? 60_000_00, o.origin ?? 'paid', entry, by, o.asset?.name ?? 'Forged',
            o.asset?.serial ?? null, o.asset?.location ?? null, o.asset?.notes ?? null, o.asset?.condition ?? 'good', o.asset?.warranty ?? null]);
      }
      await q(`update asset_additions set status = 'approved', decided_by = $2, decided_at = now(), asset_id = $3, journal_entry_id = $4 where id = $1`, [id, by, asset, entry]);
    };
    // Asking: in one's own name, waiting, above the limit, from an account that pays, with the grant.
    expect((await asApp(accountant.id, ask(A.userId).run))?.code).toBe('42501');
    expect((await asApp(accountant.id, ask(accountant.id, { cost: 5_000_00 }).run))?.code).toBe('23514');
    expect((await asApp(accountant.id, ask(accountant.id, { money: paystack }).run))?.code).toBe('23514');
    expect((await asApp(accountant.id, ask(accountant.id, { status: 'withdrawn' }).run))?.code).toBe('42501');
    expect((await asApp(viewer.id, ask(viewer.id).run))?.code).toBe('42501');

    expect((await asApp(accountant.id, ask(accountant.id, { date: await day(1) }).run))?.message).toMatch(/on a day that has come/);
    expect((await asApp(accountant.id, ask(accountant.id, { date: '2099-01-01' }).run))?.message).toMatch(/on a day that has come/);

    const mine = ask(partner.id);
    expect(await asApp(partner.id, mine.run)).toBeNull();
    const forged = (by: string, o: Partial<Parameters<typeof approve>[3]> = {}) => asApp(by, (q) => approve(q, mine.id, by, { asked: partner.id, ...o }));
    // One's own, without the grant, changed on the way.
    expect((await forged(partner.id))?.code).toBe('42501');
    expect((await forged(accountant.id))?.code).toBe('42501');
    expect((await asApp(A.userId, (q) => q(`update asset_additions set cost_minor = 1 where id = $1`, [mine.id])))?.code).toBe('42501');
    // The entry of another shape: off payables, for more, dated otherwise; the asset for more; another asset's name.
    expect((await forged(A.userId, { lines: [['1510', 60_000_00, 0], ['2000', 0, 60_000_00]] }))?.code).toBe('23514');
    expect((await forged(A.userId, { lines: [['1510', 70_000_00, 0], ['1020', 0, 70_000_00]] }))?.code).toBe('23514');
    expect((await forged(A.userId, { lines: [['1510', 60_000_00, 0], ['1020', 0, 60_000_00], ['6900', 5, 0], ['1010', 0, 5]] }))?.code).toBe('23514');
    expect((await forged(A.userId, { date: '2026-12-11' }))?.code).toBe('23514');
    expect((await forged(A.userId, { date: '2026-11-10' }))?.code).toBe('P0003');
    expect((await forged(A.userId, { assetCost: 90_000_00 }))?.code).toBe('23514');
    expect((await forged(A.userId, { origin: 'owner' }))?.code).toBe('23514');
    // Another asset than the one read: its name, or anything else that was (or wasn't) asked for (M2).
    for (const asset of [{ name: 'Bicycle' }, { serial: 'X-1' }, { location: 'Home' }, { notes: 'For Ian' }, { condition: 'broken' }, { warranty: '2027-01-01' }]) {
      expect((await forged(A.userId, { asset }))?.message, JSON.stringify(asset)).toMatch(/as it was asked for/);
    }
    // Turned down without a word (L2).
    expect((await asApp(A.userId, (q) => q(`update asset_additions set status = 'declined', decided_by = $2, decided_at = now(), decision_note = ' ' where id = $1`, [mine.id, A.userId])))?.message).toMatch(/says why/);
    // The limit went up after it was asked for (L3).
    await pg.query(`insert into approval_limits (company_id, key, amount_minor) values ($1, 'asset_capitalisation', 7000000)`, [A.companyId]);
    expect((await forged(A.userId))?.message).toMatch(/small item, not an asset/);
    await pg.query(`delete from approval_limits where company_id = $1 and key = 'asset_capitalisation'`, [A.companyId]);
    const real = (await one<{ id: string }>(`select id from fixed_assets where origin = 'opening' limit 1`)).id;
    expect((await forged(A.userId, { noAsset: real }))?.code).toBe('23514');
    // An asset with no approval at all, and an opening one whose entry leaves out its depreciation.
    expect((await asApp(accountant.id, (q) => q(`insert into fixed_assets (company_id, tag, name, category_id, cost_minor, acquired_on, origin, created_by) values ($1, 'F-1', 'x', $2, 6000000, '2026-12-10', 'paid', $3)`, [A.companyId, cat, accountant.id])))?.code).toBe('23514');
    expect((await asApp(A.userId, async (q) => {
      const id = randomUUID();
      const entry = await entryBy(q, { type: 'asset', source: id, date: '2026-12-10', by: A.userId, lines: [['1510', 60_000_00, 0], ['1010', 0, 60_000_00]] });
      await q(`insert into fixed_assets (id, company_id, tag, name, category_id, cost_minor, acquired_on, origin, journal_entry_id, created_by) values ($1, $2, 'F-2', 'x', $3, 6000000, '2026-01-10', 'opening', $4, $5)`, [id, A.companyId, cat, entry, A.userId]);
    }))?.code).toBe('23514');
    for (const sql of [`delete from asset_additions`, `truncate asset_additions`]) expect((await asApp(A.userId, (q) => q(sql)))?.code).toBe('42501');
    // As it should be: it commits.
    expect(await forged(A.userId)).toBeNull();
  });

  it('keeps each company to its own', async () => {
    const B = await onboard('ian@nyingine.co.ke', 'Nyingine Ltd');
    const id = (await accountant.c.post(URL(), van())).body.addition.id;
    expect((await B.c.get(URL())).status).toBe(404);
    expect((await B.c.post(`/v1/companies/${B.companyId}/assets/additions/${id}/decision`, { approve: true })).status).toBe(404);
    expect((await B.c.get(`/v1/companies/${B.companyId}/assets/additions`)).body.additions).toEqual([]);
    expect(await asApp(B.userId, async (q) => {
      for (const t of ['asset_additions', 'invoice_trips']) expect((await q(`select 1 from ${t}`)).rows).toEqual([]);
    }, B.companyId)).toBeNull();
  });
});

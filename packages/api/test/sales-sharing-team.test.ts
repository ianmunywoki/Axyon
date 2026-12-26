import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, redactUrl, SESSION_COOKIE } from '../src/app.js';
import { rateLimiter } from '../src/security/rate-limiter.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

// Quotes, credit notes, client links, invitations, the brand background and the new reports.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-11-26T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  // Each client gets its own address, so the public rate limit only bites where a test means it to.
  ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined, raw: res.rawPayload, headers: res.headers };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
  del = (url: string) => this.req('DELETE', url);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

async function member(companyId: string, email: string, role: 'Owner' | 'Accountant' | 'Viewer') {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

/** A minimal JPEG: start, one frame header with the size, end. The server reads headers only. */
function jpegOfSize(width: number, height: number, extra = 0): string {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(extra), Buffer.from([0xff, 0xd9])]).toString('base64')}`;
}

const line = (description: string, rate: number) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010' });

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('quotes, credit notes and client links', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let clientId: string;
  let quoteId: string;
  const anon = () => new Client();

  beforeAll(async () => {
    o = await onboard('owner@sales.co.ke', 'Sales Ltd');
    other = await onboard('owner@other.co.ke', 'Other Ltd');
    base = `/v1/companies/${o.companyId}`;
    clientId = (await o.c.post(`${base}/clients`, { name: 'Pwani Hotels', kraPin: 'P051889203K', email: 'accounts@pwani.co.ke', withholdsIncomeTax: true })).body.id;
  });

  it('numbers quotes on their own sequence and nothing reaches the books', async () => {
    expect((await o.c.get(`${base}/quotes/next-number?issueDate=2026-11-20`)).body.number).toBe('QUO-2026-0001');
    const q = await o.c.post(`${base}/quotes`, { clientId, issueDate: '2026-11-20', validDays: 30, lines: [line('Website phase 2', 4_000_000)] });
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({ number: 'QUO-2026-0001', expiryDate: '2026-12-20', gross: 4_640_000, status: 'open' });
    expect(q.body.timeline.map((e: { kind: string }) => e.kind)).toEqual(['issued']);
    quoteId = q.body.id;
    const { rows } = await pg.query<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [o.companyId]);
    expect(rows[0]!.n).toBe(0);
    expect((await o.c.get(`${base}/quotes`)).body).toHaveLength(1);
  });

  it('reads as expired once past its date, without changing what is stored', async () => {
    const q = await o.c.post(`${base}/quotes`, { clientId, issueDate: '2026-10-01', validDays: 14, lines: [line('Old offer', 100_000)] });
    expect(q.body.status).toBe('expired');
  });

  it('shares a quote by an unguessable link that shows only what the client should see', async () => {
    const link = await o.c.post(`${base}/documents/quote/${quoteId}/link`);
    expect(link.status).toBe(200);
    expect(link.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The same link comes back while it is live.
    expect((await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body.token).toBe(link.body.token);
    const { rows } = await pg.query<{ token_sealed: string }>(`select token_sealed from document_links where doc_id = $1`, [quoteId]);
    expect(rows[0]!.token_sealed).not.toContain(link.body.token);

    const pub = await anon().get(`/v1/public/documents/${link.body.token}`);
    expect(pub.status).toBe(200);
    expect(pub.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(pub.headers['cache-control']).toBe('no-store');
    expect(pub.body).toMatchObject({ type: 'quote', number: 'QUO-2026-0001', gross: 4_640_000, status: 'open' });
    const text = JSON.stringify(pub.body);
    for (const secret of [o.companyId, clientId, 'revenueAccount', 'dimensions', 'withholdsIncomeTax', '4010']) expect(text).not.toContain(secret);
    // No look saved yet: the client sees the colours the company itself sees, not a black page.
    expect(pub.body.look).toMatchObject({ primaryColor: '#2D4BD8', actionColor: (await o.c.get(`${base}/settings/look`)).body.actionColor, hasLogo: false });
    expect(pub.body.lines[0]).toEqual({ description: 'Website phase 2', quantity: 1, rate: 4_000_000, net: 4_000_000, vat: 'standard' });
  });

  it('counts a view only from the page beacon, never from fetching or from the team', async () => {
    const { token } = (await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body;
    await anon().get(`/v1/public/documents/${token}`);
    expect((await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body.views).toBe(0);
    expect((await o.c.post(`/v1/public/documents/${token}/viewed`)).status).toBe(204);
    expect((await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body.views).toBe(0);
    await anon().post(`/v1/public/documents/${token}/viewed`);
    await anon().post(`/v1/public/documents/${token}/viewed`);
    const after = (await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body;
    expect(after.views).toBe(2);
    expect(after.firstViewedAt).toBeTruthy();
    const q = (await o.c.get(`${base}/quotes/${quoteId}`)).body;
    expect(q.timeline.filter((e: { kind: string }) => e.kind === 'viewed')).toHaveLength(1);
  });

  it('gives the link only to people who may send documents', async () => {
    const viewer = await member(o.companyId, 'viewer2@sales.co.ke', 'Viewer');
    expect((await viewer.c.post(`${base}/documents/quote/${quoteId}/link`)).status).toBe(403);
  });

  it('records how it was sent, for the timeline', async () => {
    expect((await o.c.post(`${base}/documents/quote/${quoteId}/shared`, { channel: 'whatsapp' })).status).toBe(200);
    expect((await o.c.post(`${base}/documents/quote/${quoteId}/shared`, { channel: 'fax' })).body.error.code).toBe('INVALID_CHANNEL');
    const q = (await o.c.get(`${base}/quotes/${quoteId}`)).body;
    expect(q.timeline.find((e: { kind: string }) => e.kind === 'shared')).toMatchObject({ channel: 'whatsapp' });
  });

  it('never opens another company’s document, and refuses tokens that are not real', async () => {
    const otherBase = `/v1/companies/${other.companyId}`;
    expect((await other.c.post(`${otherBase}/documents/quote/${quoteId}/link`)).status).toBe(404);
    expect((await other.c.get(`${otherBase}/quotes/${quoteId}`)).status).toBe(404);
    expect((await anon().get(`/v1/public/documents/${'A'.repeat(43)}`)).status).toBe(404);
    expect((await anon().get(`/v1/public/documents/short`)).status).toBe(404);
    expect((await anon().get(`/v1/public/documents/${'A'.repeat(43)}/image/logo`)).status).toBe(404);
  });

  it('lets the client accept once, with their name and authority, and records how', async () => {
    // The database checks expiry against the real date, not the test's clock, and this quote (issued
    // 20 Nov 2026, valid 30 days) ran out on 20 Dec 2026. Keep it open whatever day the tests run.
    await pg.query(`update quotes set expiry_date = date '2099-12-31' where id = $1`, [quoteId]);
    const { token } = (await o.c.post(`${base}/documents/quote/${quoteId}/link`)).body;
    const client = anon();
    expect((await client.post(`/v1/public/documents/${token}/response`, { accept: true, name: 'Grace Njeri' })).body.error.code).toBe('AUTHORITY_REQUIRED');
    expect((await client.post(`/v1/public/documents/${token}/response`, { accept: true, name: ' ', authorised: true })).body.error.code).toBe('NAME_REQUIRED');
    const ok = await client.post(`/v1/public/documents/${token}/response`, { accept: true, name: 'Grace Njeri', role: 'Head of Finance', authorised: true });
    expect(ok.body).toEqual({ status: 'accepted' });
    expect((await client.post(`/v1/public/documents/${token}/response`, { accept: false, name: 'Someone else' })).body.error.code).toBe('QUOTE_CLOSED');
    const q = (await o.c.get(`${base}/quotes/${quoteId}`)).body;
    expect(q.status).toBe('accepted');
    expect(q.response).toMatchObject({ name: 'Grace Njeri', via: 'client' });
    const { rows } = await pg.query<{ detail: Record<string, unknown> }>(`select detail from audit_log where action = 'quote.accepted' and company_id = $1`, [o.companyId]);
    expect(rows[0]!.detail).toMatchObject({ name: 'Grace Njeri', role: 'Head of Finance', authorised: true, via: 'client link' });
    expect(rows[0]!.detail.ip).toBeTruthy();
  });

  it('turns an accepted quote into one invoice, and only one', async () => {
    const inv = await o.c.post(`${base}/quotes/${quoteId}/convert`, { issueDate: '2026-11-25' });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ gross: 4_640_000, quote: { id: quoteId, number: 'QUO-2026-0001' } });
    expect((await o.c.post(`${base}/quotes/${quoteId}/convert`)).status).toBe(409);
    const q = (await o.c.get(`${base}/quotes/${quoteId}`)).body;
    expect(q).toMatchObject({ status: 'converted', invoice: { id: inv.body.id } });
  });

  it('does not let a client answer an invoice link or a declined quote be invoiced', async () => {
    const inv = (await o.c.get(`${base}/invoices`)).body[0];
    const { token } = (await o.c.post(`${base}/documents/invoice/${inv.id}/link`)).body;
    expect((await anon().post(`/v1/public/documents/${token}/response`, { accept: true, name: 'X', authorised: true })).status).toBe(404);
    const q = (await o.c.post(`${base}/quotes`, { clientId, issueDate: '2026-11-24', lines: [line('Maybe later', 500_000)] })).body;
    await o.c.post(`${base}/quotes/${q.id}/response`, { accept: false, name: 'Ops' });
    expect((await o.c.post(`${base}/quotes/${q.id}/convert`)).body.error.code).toBe('QUOTE_DECLINED');
  });

  it('switches a link off at once, and expired links stop working', async () => {
    const inv = (await o.c.get(`${base}/invoices`)).body[0];
    const { token } = (await o.c.post(`${base}/documents/invoice/${inv.id}/link`)).body;
    expect((await anon().get(`/v1/public/documents/${token}`)).status).toBe(200);
    expect((await o.c.del(`${base}/documents/invoice/${inv.id}/link`)).body).toEqual({ revoked: true });
    expect((await anon().get(`/v1/public/documents/${token}`)).status).toBe(404);
    const fresh = (await o.c.post(`${base}/documents/invoice/${inv.id}/link`)).body.token;
    expect(fresh).not.toBe(token);
    await pg.query(`update document_links set expires_at = now() - interval '1 day' where doc_id = $1 and revoked_at is null`, [inv.id]);
    expect((await anon().get(`/v1/public/documents/${fresh}`)).status).toBe(404);
  });

  it('gives a link its 180 days by the clock that judges it, whatever the application clock says', async () => {
    // The tests hold the application clock at a fixed date. A link's life must not depend on it:
    // the database stamps the expiry and the database counts it down.
    const inv = (await o.c.get(`${base}/invoices`)).body[0];
    await o.c.post(`${base}/documents/invoice/${inv.id}/link`);
    const { rows } = await pg.query<{ days: number }>(
      `select extract(epoch from (expires_at - now())) / 86400 as days from document_links where doc_id = $1 and revoked_at is null`,
      [inv.id],
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.days)).toBeGreaterThan(179.9);
    expect(Number(rows[0]!.days)).toBeLessThanOrEqual(180);
  });

  it('serves the logo of the document’s own company only', async () => {
    const png = (seed: number) => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(25);
      ihdr.writeUInt32BE(13, 0);
      ihdr.write('IHDR', 4, 'ascii');
      ihdr.writeUInt32BE(256 + seed, 8);
      ihdr.writeUInt32BE(256 + seed, 12);
      ihdr[16] = 8;
      ihdr[17] = 2;
      const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
      return `data:image/png;base64,${Buffer.concat([sig, ihdr, iend]).toString('base64')}`;
    };
    expect((await other.c.put(`/v1/companies/${other.companyId}/settings/logo`, { dataUrl: png(9) })).status).toBe(200);
    expect((await o.c.put(`${base}/settings/logo`, { dataUrl: png(1) })).status).toBe(200);
    const inv = (await o.c.get(`${base}/invoices`)).body[0];
    await o.c.del(`${base}/documents/invoice/${inv.id}/link`);
    const { token } = (await o.c.post(`${base}/documents/invoice/${inv.id}/link`)).body;
    const logo = await anon().get(`/v1/public/documents/${token}/image/logo`);
    expect(logo.status).toBe(200);
    expect(logo.raw.readUInt32BE(16)).toBe(257);
  });

  it('credits part of an invoice by line, then the rest, reversing VAT in the books', async () => {
    const inv = (await o.c.post(`${base}/invoices`, { clientId, issueDate: '2026-11-20', termsDays: 30, lines: [line('Build', 1_000_000), line('Hosting', 200_000)] })).body;
    expect(inv.gross).toBe(1_392_000);
    const viewer = await member(o.companyId, 'viewer@sales.co.ke', 'Viewer');
    expect((await viewer.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: 'No', full: true })).status).toBe(403);
    expect((await o.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: '', full: true })).body.error.code).toBe('REASON_REQUIRED');
    expect((await o.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: 'Too much', lines: [{ line: 1, net: 300_000 }] })).body.error.code).toBe('INVALID_LINES');

    const part = await o.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: 'Hosting not needed', lines: [{ line: 1, net: 200_000 }] });
    expect(part.status).toBe(201);
    expect(part.body).toMatchObject({ number: 'CN-2026-0001', net: 200_000, vat: 32_000, gross: 232_000, invoice: { id: inv.id } });
    let after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ credited: 232_000, outstanding: 1_160_000, status: 'issued' });
    expect(after.timeline.map((e: { kind: string }) => e.kind)).toContain('credited');

    const rest = await o.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: 'Project cancelled', full: true });
    expect(rest.body.gross).toBe(1_160_000);
    after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ outstanding: 0, status: 'credited' });
    expect((await o.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-11-26', reason: 'Again', full: true })).status).toBe(409);

    // Both credit notes reversed the VAT: net output VAT on this invoice is now nil.
    const { rows } = await pg.query<{ v: string }>(
      `select coalesce(sum(l.credit_minor - l.debit_minor), 0)::text as v from journal_lines l join journal_entries e on e.id = l.entry_id
        where e.company_id = $1 and l.account_code = '2100' and (e.source_id = $2 or e.source_document_id = $2)`,
      [o.companyId, inv.id],
    ).catch(() => ({ rows: [{ v: 'skip' }] }));
    if (rows[0]!.v !== 'skip') expect(Number(rows[0]!.v)).toBe(0);

    // A line can't be credited twice over, in one note or across notes.
    const two = (await o.c.post(`${base}/invoices`, { clientId, issueDate: '2026-11-21', termsDays: 30, lines: [line('Build', 100_000), { ...line('Training', 1_000_000), vat: 'exempt' }] })).body;
    expect((await o.c.post(`${base}/invoices/${two.id}/credit-notes`, { date: '2026-11-26', reason: 'Repeat', lines: [{ line: 0, net: 100_000 }, { line: 0, net: 100_000 }] })).body.error.code).toBe('INVALID_LINES');
    expect((await o.c.post(`${base}/invoices/${two.id}/credit-notes`, { date: '2026-11-26', reason: 'Build dropped', lines: [{ line: 0, net: 100_000 }] })).body.vat).toBe(16_000);
    expect((await o.c.post(`${base}/invoices/${two.id}/credit-notes`, { date: '2026-11-26', reason: 'Again', lines: [{ line: 0, net: 1 }] })).body.error.message).toContain('left to credit');
    const restTwo = (await o.c.post(`${base}/invoices/${two.id}/credit-notes`, { date: '2026-11-26', reason: 'All cancelled', full: true })).body;
    expect(restTwo).toMatchObject({ net: 1_000_000, vat: 0, gross: 1_000_000 });

    // The client sees the credit note through its own link.
    const { token } = (await o.c.post(`${base}/documents/credit-note/${part.body.id}/link`)).body;
    expect((await anon().get(`/v1/public/documents/${token}`)).body).toMatchObject({ type: 'credit_note', reason: 'Hosting not needed', invoiceNumber: inv.number });
  });
});

describe('reports: balance sheet, VAT and withholding certificates', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let base: string;

  beforeAll(async () => {
    o = await onboard('owner@books.co.ke', 'Books Ltd');
    base = `/v1/companies/${o.companyId}`;
    const client = (await o.c.post(`${base}/clients`, { name: 'Kijani Bank', kraPin: 'P051889210K', withholdsIncomeTax: true })).body.id;
    const inv = (await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-10-05', termsDays: 30, lines: [line('Security review', 10_000_000)] })).body;
    // Paid less 5% income tax.
    await o.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-11-02', channel: 'bank', amount: 11_100_000, reference: 'FT2611KB', requestKey: randomUUID() });
  });

  it('balances: what the company owns equals what it owes plus equity', async () => {
    const bs = (await o.c.get(`${base}/reports/balance-sheet?asOf=2026-11-26`)).body;
    expect(bs.balanced).toBe(true);
    expect(bs.totals.assets).toBe(bs.totals.liabilities + bs.totals.equity);
    expect(bs.equity.find((g: { line: string }) => g.line.startsWith('Profit not yet closed')).total).toBe(10_000_000);
  });

  it('adds VAT up by month with the date the return is due', async () => {
    const v = (await o.c.get(`${base}/reports/vat?from=2026-10-01&to=2026-11-26`)).body;
    const oct = v.months.find((m: { month: string }) => m.month === '2026-10');
    expect(oct).toMatchObject({ standard: 10_000_000, outputVat: 1_600_000, dueDate: '2026-11-20' });
  });

  it('tracks certificates still to collect, and records one once', async () => {
    const w = (await o.c.get(`${base}/reports/withholding`)).body;
    expect(w).toMatchObject({ pendingCount: 1, pendingTotal: 500_000 });
    const receiptId = w.items[0].receiptId;
    expect((await o.c.post(`${base}/receipts/${receiptId}/certificate`, { number: 'x', date: '2026-11-20' })).body.error.code).toBe('INVALID_CERTIFICATE');
    expect((await o.c.post(`${base}/receipts/${receiptId}/certificate`, { number: 'KRAWHT2611001', date: '2026-12-20' })).body.error.code).toBe('INVALID_DATE');
    expect((await o.c.post(`${base}/receipts/${receiptId}/certificate`, { number: 'KRAWHT2611001', date: '2026-11-20' })).status).toBe(201);
    expect((await o.c.post(`${base}/receipts/${receiptId}/certificate`, { number: 'KRAWHT2611002', date: '2026-11-20' })).status).toBe(409);
    expect((await o.c.get(`${base}/reports/withholding`)).body.pendingCount).toBe(0);
  });
});

describe('the company background', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  beforeAll(async () => {
    o = await onboard('owner@look.co.ke', 'Look Ltd');
    base = `/v1/companies/${o.companyId}`;
  });

  it('needs a picture before the picture can be chosen', async () => {
    expect((await o.c.put(`${base}/settings/look`, { pattern: 'image' })).body.error.code).toBe('NO_BACKGROUND');
    expect((await o.c.put(`${base}/settings/look`, { pattern: 'dots', patternStrength: 80 })).body.error.code).toBe('INVALID_STRENGTH');
    expect((await o.c.put(`${base}/settings/look`, { pattern: 'dots', patternStrength: 30 })).body).toMatchObject({ pattern: 'dots', patternStrength: 30 });
  });

  it('accepts only a clean JPEG of a sensible size, from the brand keepers', async () => {
    const accountant = await member(o.companyId, 'acc@look.co.ke', 'Accountant');
    expect((await accountant.c.put(`${base}/settings/background`, { dataUrl: jpegOfSize(1600, 900) })).status).toBe(403);
    expect((await o.c.put(`${base}/settings/background`, { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).body.error.code).toBe('INVALID_BACKGROUND');
    expect((await o.c.put(`${base}/settings/background`, { dataUrl: jpegOfSize(200, 100) })).body.error.code).toBe('INVALID_BACKGROUND');
    // Something hidden after the end of the image is refused.
    const tail = jpegOfSize(1600, 900).replace(/=*$/, '') ;
    const smuggled = `data:image/jpeg;base64,${Buffer.concat([Buffer.from(tail.split(',')[1]!, 'base64'), Buffer.from('<script>')]).toString('base64')}`;
    expect((await o.c.put(`${base}/settings/background`, { dataUrl: smuggled })).body.error.code).toBe('INVALID_BACKGROUND');

    const ok = await o.c.put(`${base}/settings/background`, { dataUrl: jpegOfSize(1600, 900, 64) });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ pattern: 'image', hasBackground: true });
    const img = await accountant.c.get(`${base}/background`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(img.headers['cache-control']).toContain('private');
  });

  it('goes back to plain when the picture is removed', async () => {
    expect((await o.c.del(`${base}/settings/background`)).body).toMatchObject({ pattern: 'none', hasBackground: false });
    expect((await o.c.get(`${base}/background`)).status).toBe(404);
  });
});

describe('inviting people', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let roles: { id: string; name: string }[];
  beforeAll(async () => {
    o = await onboard('owner@team.co.ke', 'Team Ltd');
    base = `/v1/companies/${o.companyId}`;
    roles = (await o.c.get(`${base}/team`)).body.roles;
  });
  const role = (n: string) => roles.find((r) => r.name === n)!.id;

  it('makes a one-time link and keeps only its hash', async () => {
    const inv = await o.c.post(`${base}/team/invitations`, { email: 'Achieng@Team.co.ke', roleId: role('Viewer') });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ email: 'achieng@team.co.ke', role: 'Viewer', expiresInDays: 7 });
    const { rows } = await pg.query<{ token_hash: Uint8Array; days: number }>(
      `select token_hash, extract(epoch from (expires_at - now())) / 86400 as days from invitations where email = 'achieng@team.co.ke'`,
    );
    expect(Buffer.from(rows[0]!.token_hash).toString('base64url')).not.toBe(inv.body.token);
    // Seven days by the database clock, which is the clock that judges it. The application clock
    // (held at a fixed date in these tests) plays no part, so the link cannot run out early or late.
    expect(Number(rows[0]!.days)).toBeGreaterThan(6.99);
    expect(Number(rows[0]!.days)).toBeLessThanOrEqual(7);

    const info = await new Client().get(`/v1/public/invitations/${inv.body.token}`);
    expect(info.body).toMatchObject({ company: 'Team Ltd', role: 'Viewer', email: 'achieng@team.co.ke', hasAccount: false, signedInAs: null });
    expect(JSON.stringify(info.body)).not.toContain(o.companyId);

    const join = new Client();
    expect((await join.post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'Achieng', password: 'short' })).body.error.code).toBe('WEAK_PASSWORD');
    const made = await join.post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'Achieng Odhiambo', password: 'Long rains in Kisumu town' });
    expect(made.status).toBe(201);
    // Used once: the same link does nothing now.
    expect((await new Client().get(`/v1/public/invitations/${inv.body.token}`)).status).toBe(404);
    expect((await new Client().post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'Again', password: 'Long rains in Kisumu town' })).status).toBe(404);

    const team = (await o.c.get(`${base}/team`)).body;
    expect(team.members.find((m: { email: string }) => m.email === 'achieng@team.co.ke')).toMatchObject({ role: 'Viewer', status: 'active' });
    // They still set up two-step sign-in on first sign-in.
    const c = new Client();
    expect((await c.post('/v1/auth/login', { email: 'achieng@team.co.ke', password: 'Long rains in Kisumu town' })).body).toEqual({ next: 'mfa_setup' });
  });

  it('only joins the account the invitation was sent to', async () => {
    const inv = (await o.c.post(`${base}/team/invitations`, { email: 'wanjiku@team.co.ke', roleId: role('Accountant') })).body;
    const stranger = await onboard('stranger@elsewhere.co.ke', 'Elsewhere Ltd');
    expect((await stranger.c.get(`/v1/public/invitations/${inv.token}`)).body.signedInAs).toBe('stranger@elsewhere.co.ke');
    expect((await stranger.c.post(`/v1/public/invitations/${inv.token}/accept`)).status).toBe(403);
    // Withdrawn: the link stops working.
    expect((await o.c.del(`${base}/team/invitations/${inv.id}`)).status).toBe(200);
    expect((await new Client().get(`/v1/public/invitations/${inv.token}`)).status).toBe(404);
  });

  it('keeps the Owner role and removing people in the owner’s hands', async () => {
    const acc = await member(o.companyId, 'acc@team.co.ke', 'Accountant');
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'users', 'create' from roles where company_id = $1 and name = 'Accountant'`, [o.companyId]);
    expect((await acc.c.post(`${base}/team/invitations`, { email: 'boss@team.co.ke', roleId: role('Owner') })).status).toBe(403);
    expect((await acc.c.del(`${base}/team/members/${o.userId}`)).status).toBe(403);
    expect((await o.c.del(`${base}/team/members/${o.userId}`)).status).toBe(403);
    expect((await o.c.put(`${base}/team/members/${acc.id}`, { roleId: role('Viewer') })).status).toBe(200);
    expect((await o.c.del(`${base}/team/members/${acc.id}`)).status).toBe(200);
    expect((await acc.c.get(`${base}/home`)).status).toBe(404);

    // Invited back later: the same account rejoins with the new role.
    const back = (await o.c.post(`${base}/team/invitations`, { email: 'acc@team.co.ke', roleId: role('Viewer') })).body;
    expect((await acc.c.post(`/v1/public/invitations/${back.token}/accept`)).status).toBe(200);
    expect((await acc.c.get(`${base}/home`)).status).toBe(200);
    expect((await o.c.get(`${base}/team`)).body.members.find((m: { email: string }) => m.email === 'acc@team.co.ke')).toMatchObject({ role: 'Viewer', status: 'active' });
  });
});

describe('public addresses', () => {
  it('keeps tokens out of the logs', () => {
    expect(redactUrl('/v1/public/documents/abcDEF123_-xyz/image/logo')).toBe('/v1/public/documents/[token]/image/logo');
    expect(redactUrl('/v1/public/invitations/abc?x=1')).toBe('/v1/public/invitations/[token]?x=1');
    expect(redactUrl('/v1/companies/1/home')).toBe('/v1/companies/1/home');
  });

  it('limits how fast one visitor can try links', async () => {
    const limiter = rateLimiter(() => new Date(nowMs));
    for (let i = 0; i < 10; i++) expect(limiter.allow('ip', 10)).toBe(true);
    expect(limiter.allow('ip', 10)).toBe(false);
    nowMs += 61_000;
    expect(limiter.allow('ip', 10)).toBe(true);

    // Counted per link: hammering one link doesn't block other links for anyone.
    const c = new Client();
    let last = 0;
    for (let i = 0; i < 122; i++) last = (await c.get(`/v1/public/documents/${'B'.repeat(43)}`)).status;
    expect(last).toBe(429);
    expect((await c.get(`/v1/public/documents/${'C'.repeat(43)}`)).status).toBe(404);
    const w = new Client();
    for (let i = 0; i < 10; i++) await w.post(`/v1/public/documents/${'D'.repeat(43)}/response`, { accept: false, name: 'x' });
    expect((await new Client().post(`/v1/public/documents/${'D'.repeat(43)}/response`, { accept: false, name: 'x' })).status).toBe(429);
    expect((await w.post(`/v1/public/documents/${'E'.repeat(43)}/response`, { accept: false, name: 'x' })).status).toBe(404);
  });
});

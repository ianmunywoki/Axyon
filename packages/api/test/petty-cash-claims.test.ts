import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { RECEIPTS_PER_MINUTE } from '../src/routes/pettycash.js';
import { MAX_LOOSE_RECEIPTS } from '../src/services/pettycash.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

// Petty cash (boxes, vouchers, top-ups, cash counts) and staff expense claims.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.1.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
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
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  await registerForVat(pg, signup.body.companyId);
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

/** A person in the company with a standard role, or with "Staff": a role with no permissions at all. */
async function member(companyId: string, email: string, role: 'Owner' | 'Accountant' | 'Viewer' | 'Staff') {
  if (role === 'Staff') {
    await pg.query(`insert into roles (company_id, name) select $1, 'Staff' where not exists (select 1 from roles where company_id = $1 and name = 'Staff')`, [companyId]);
  }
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

/** A minimal JPEG: start, one frame header with the size, padding, end. The server reads headers only. */
function jpeg(width = 800, height = 1200, extra = 200): string {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(extra), Buffer.from([0xff, 0xd9])]).toString('base64')}`;
}

/** Sum of debits less credits on an account for one company, straight from the journal. */
async function accountBalance(companyId: string, code: string): Promise<number> {
  const { rows } = await pg.query<{ v: string }>(
    `select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`,
    [companyId, code],
  );
  return Number(rows[0]!.v);
}

async function entryLines(entryId: string) {
  const { rows } = await pg.query<{ account_code: string; debit_minor: string; credit_minor: string; person: string | null }>(
    `select account_code, debit_minor::text, credit_minor::text, person from journal_lines where entry_id = $1 order by line_no`,
    [entryId],
  );
  return rows.map((r) => ({ account: r.account_code, debit: Number(r.debit_minor), credit: Number(r.credit_minor), person: r.person }));
}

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

describe('permissions for petty cash and claims', () => {
  it('gives the standard roles the new modules: owner everything, accountant view to approve, viewer view', async () => {
    const o = await onboard('owner@perm.co.ke', 'Perm Ltd');
    const acc = await member(o.companyId, 'acc@perm.co.ke', 'Accountant');
    const viewer = await member(o.companyId, 'view@perm.co.ke', 'Viewer');
    const access = async (c: Client) => (await c.get(`/v1/companies/${o.companyId}/access`)).body.permissions as string[];
    const own = await access(o.c);
    for (const a of ['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin']) {
      expect(own).toContain(`pettycash:${a}`);
      expect(own).toContain(`claims:${a}`);
    }
    const a = await access(acc.c);
    expect(a.filter((p) => p.startsWith('pettycash:') || p.startsWith('claims:')).sort()).toEqual([
      'claims:approve', 'claims:create', 'claims:edit', 'claims:view', 'pettycash:approve', 'pettycash:create', 'pettycash:edit', 'pettycash:view',
    ]);
    const v = await access(viewer.c);
    expect(v.filter((p) => p.startsWith('pettycash:') || p.startsWith('claims:')).sort()).toEqual(['claims:view', 'pettycash:view']);
  });

  it('the migration gives companies made before it the same grants and the cash over and short account', async () => {
    const o = await onboard('owner@older.co.ke', 'Older Ltd');
    // As if made before 0015: no grants for the new modules, no account 6330.
    await pg.query(`delete from role_permissions where company_id = $1 and module in ('pettycash', 'claims')`, [o.companyId]);
    await pg.query(`delete from accounts where company_id = $1 and code = '6330'`, [o.companyId]);
    const sql = migrations().find((m) => m.name === '0015_petty_cash_claims.sql')!.sql;
    const backfill = sql.slice(sql.indexOf('-- --------------------------------------------- existing companies catch up'), sql.lastIndexOf('commit;'));
    await pg.exec(backfill);
    const { rows } = await pg.query<{ n: number }>(
      `select count(*)::int as n from role_permissions rp join roles r on r.id = rp.role_id where rp.company_id = $1 and rp.module in ('pettycash', 'claims')`,
      [o.companyId],
    );
    expect(rows[0]!.n).toBe(14 + 8 + 2);
    const { rows: acct } = await pg.query(`select name from accounts where company_id = $1 and code = '6330'`, [o.companyId]);
    expect(acct).toEqual([{ name: 'Cash over and short' }]);
    // Running it again adds nothing.
    await pg.exec(backfill);
    const { rows: again } = await pg.query<{ n: number }>(`select count(*)::int as n from role_permissions where company_id = $1 and module in ('pettycash', 'claims')`, [o.companyId]);
    expect(again[0]!.n).toBe(24);
  });
});

describe('petty cash', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let acc: Awaited<ReturnType<typeof member>>;
  let acc2: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let staff: Awaited<ReturnType<typeof member>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let box: string;
  let firstVoucher: string;

  beforeAll(async () => {
    o = await onboard('owner@cash.co.ke', 'Cash Ltd');
    acc = await member(o.companyId, 'kim@cash.co.ke', 'Accountant');
    acc2 = await member(o.companyId, 'wanjiru@cash.co.ke', 'Accountant');
    viewer = await member(o.companyId, 'otieno@cash.co.ke', 'Viewer');
    staff = await member(o.companyId, 'staff@cash.co.ke', 'Staff');
    other = await onboard('owner@elsewhere.co.ke', 'Elsewhere Ltd');
    base = `/v1/companies/${o.companyId}/petty-cash`;
  });

  it('sets up a box with a custodian and a float; refuses bad input and people without the right', async () => {
    expect((await viewer.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 2_000_000 })).status).toBe(403);
    expect((await staff.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 2_000_000 })).status).toBe(403);
    expect((await o.c.post(`${base}/boxes`, { name: '', custodianId: acc.id, float: 2_000_000 })).body.error.code).toBe('NAME_REQUIRED');
    expect((await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: other.userId, float: 2_000_000 })).body.error.code).toBe('INVALID_CUSTODIAN');
    expect((await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 0 })).body.error.code).toBe('INVALID_AMOUNT');
    expect((await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 20000.5 })).body.error.code).toBe('INVALID_AMOUNT');
    const r = await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 2_000_000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: 'Office', custodian: 'kim', float: 2_000_000, balance: 0, toTopUp: 2_000_000 });
    box = r.body.id;
    expect((await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: acc.id, float: 100 })).body.error.code).toBe('DUPLICATE_BOX');
    // Viewers see boxes; staff with no petty cash rights don't.
    expect((await viewer.c.get(base)).body.boxes).toHaveLength(1);
    expect((await staff.c.get(base)).status).toBe(403);
  });

  it('keeps each company to its own boxes', async () => {
    // Another company's owner can't reach this company at all, nor this box through their own company.
    expect((await other.c.get(base)).status).toBe(404);
    expect((await other.c.get(`${base}/boxes/${box}`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/petty-cash/boxes/${box}`)).status).toBe(404);
    expect((await other.c.post(`/v1/companies/${other.companyId}/petty-cash/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: 100 })).status).toBe(404);
    expect((await other.c.post(`/v1/companies/${other.companyId}/petty-cash/boxes/${box}/vouchers`, { date: '2026-12-01', payee: 'x', description: 'y', account: '6500', amount: 100 })).status).toBe(404);
  });

  it('tops up from the bank or M-Pesa as a transfer', async () => {
    expect((await viewer.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: 2_000_000 })).status).toBe(403);
    expect((await acc.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'cash', amount: 2_000_000 })).body.error.code).toBe('INVALID_CHANNEL');
    expect((await acc.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-11', channel: 'bank', amount: 2_000_000 })).body.error.code).toBe('INVALID_DATE');
    expect((await acc.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: -5 })).body.error.code).toBe('INVALID_AMOUNT');
    const r = await acc.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: 1_500_000, reference: 'CHQ 0042' });
    expect(r.status).toBe(201);
    expect(r.body.balance).toBe(1_500_000);
    await acc.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-02', channel: 'mpesa', amount: 500_000 });
    expect(await accountBalance(o.companyId, '1030')).toBe(2_000_000);
    expect(await accountBalance(o.companyId, '1010')).toBe(-1_500_000);
    expect(await accountBalance(o.companyId, '1020')).toBe(-500_000);
    const { rows } = await pg.query<{ source_type: string }>(`select distinct source_type from journal_entries where company_id = $1`, [o.companyId]);
    expect(rows).toEqual([{ source_type: 'transfer' }]);
  });

  it('pays a voucher under the limit at once: expense debited, petty cash credited', async () => {
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-03', payee: 'Mama Njeri', description: 'Tea and milk', account: '6040', amount: 85_000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ number: 'PCV-2026-0001', status: 'posted', amount: 85_000, vat: 0, approvedBy: null });
    firstVoucher = r.body.id;
    const { rows } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from petty_cash_vouchers where id = $1`, [firstVoucher]);
    expect(await entryLines(rows[0]!.journal_entry_id)).toEqual([
      { account: '6040', debit: 85_000, credit: 0, person: null },
      { account: '1030', debit: 0, credit: 85_000, person: null },
    ]);
    const b = (await viewer.c.get(`${base}/boxes/${box}`)).body;
    expect(b.balance).toBe(1_915_000);
    expect(b.movements.map((m: { balance: number }) => m.balance)).toEqual([1_500_000, 2_000_000, 1_915_000]);
  });

  it('claims VAT only with an eTIMS number and the supplier’s PIN, and never more than the amount holds', async () => {
    const v = { date: '2026-12-04', payee: 'Naivas', description: 'Printer paper', account: '6900', amount: 116_000 };
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_000 })).body.error.code).toBe('VAT_NEEDS_ETIMS');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_000, etimsInvoiceNumber: 'KRA0012345' })).body.error.code).toBe('VAT_NEEDS_ETIMS');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_000, supplierPin: 'P051234567A' })).body.error.code).toBe('VAT_NEEDS_ETIMS');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_001, etimsInvoiceNumber: 'KRA0012345', supplierPin: 'P051234567A' })).body.error.code).toBe('INVALID_VAT');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_000, etimsInvoiceNumber: 'KRA0012345', supplierPin: 'bad' })).body.error.code).toBe('INVALID_KRA_PIN');
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, vat: 16_000, etimsInvoiceNumber: 'kra0012345', supplierPin: 'p051234567a' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ vat: 16_000, etimsInvoiceNumber: 'KRA0012345', supplierPin: 'P051234567A' });
    const { rows } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from petty_cash_vouchers where id = $1`, [r.body.id]);
    expect(await entryLines(rows[0]!.journal_entry_id)).toEqual([
      { account: '6900', debit: 100_000, credit: 0, person: null },
      { account: '1160', debit: 16_000, credit: 0, person: null },
      { account: '1030', debit: 0, credit: 116_000, person: null },
    ]);
  });

  it('refuses bad vouchers: missing words, accounts that are not expenses, future dates, more cash than the box holds', async () => {
    const v = { date: '2026-12-04', payee: 'Boda', description: 'Delivery', account: '6400', amount: 30_000 };
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, payee: ' ' })).body.error.code).toBe('PAYEE_REQUIRED');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, description: '' })).body.error.code).toBe('DESCRIPTION_REQUIRED');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, account: '1010' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, account: '4010' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, account: '9999' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, date: '2026-12-11' })).body.error.code).toBe('INVALID_DATE');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, date: '2026-02-30' })).body.error.code).toBe('INVALID_DATE');
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { ...v, amount: '300' })).body.error.code).toBe('INVALID_AMOUNT');
    expect((await acc.c.post(`${base}/boxes/not-a-box/vouchers`, v)).status).toBe(404);
    // The owner (no approval needed) still can't pay out more than is in the box.
    const big = await o.c.post(`${base}/boxes/${box}/vouchers`, { ...v, amount: 5_000_000 });
    expect(big.status).toBe(422);
    expect(big.body.error.code).toBe('NOT_ENOUGH_CASH');
    expect((await viewer.c.post(`${base}/boxes/${box}/vouchers`, v)).status).toBe(403);
  });

  it('holds a voucher above the limit for someone else to approve', async () => {
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-05', payee: 'Juma Fundi', description: 'Fixing the door', account: '6500', amount: 700_000 });
    expect(r.body).toMatchObject({ status: 'awaiting_approval', approvedBy: null });
    const id = r.body.id;
    const { rows } = await pg.query(`select journal_entry_id from petty_cash_vouchers where id = $1`, [id]);
    expect(rows).toEqual([{ journal_entry_id: null }]);
    expect((await viewer.c.get(`${base}/boxes/${box}`)).body.balance).toBe(1_915_000 - 116_000);
    // Not the person who wrote it, not a viewer, not a bad decision.
    expect((await acc.c.post(`${base}/vouchers/${id}/decision`, { approve: true })).status).toBe(403);
    expect((await viewer.c.post(`${base}/vouchers/${id}/decision`, { approve: true })).status).toBe(403);
    expect((await acc2.c.post(`${base}/vouchers/${id}/decision`, { approve: 'yes' })).body.error.code).toBe('INVALID_DECISION');
    expect((await other.c.post(`/v1/companies/${other.companyId}/petty-cash/vouchers/${id}/decision`, { approve: true })).status).toBe(404);
    const ok = await acc2.c.post(`${base}/vouchers/${id}/decision`, { approve: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'posted', approvedBy: 'wanjiru' });
    const { rows: e } = await pg.query<{ prepared_by: string; approved_by: string }>(
      `select e.prepared_by, e.approved_by from journal_entries e join petty_cash_vouchers v on v.journal_entry_id = e.id where v.id = $1`,
      [id],
    );
    expect(e[0]).toEqual({ prepared_by: acc.id, approved_by: acc2.id });
    expect((await acc2.c.post(`${base}/vouchers/${id}/decision`, { approve: true })).body.error.code).toBe('NOT_AWAITING_APPROVAL');
  });

  it('turns a voucher down only with a reason; a turned-down voucher has nothing to void', async () => {
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-05', payee: 'Hotel', description: 'Lunch', account: '6410', amount: 600_000 });
    expect((await acc2.c.post(`${base}/vouchers/${r.body.id}/decision`, { approve: false })).body.error.code).toBe('REASON_REQUIRED');
    const no = await acc2.c.post(`${base}/vouchers/${r.body.id}/decision`, { approve: false, reason: 'Client lunches go on the card' });
    expect(no.body).toMatchObject({ status: 'rejected', rejectReason: 'Client lunches go on the card' });
    expect((await acc.c.post(`${base}/vouchers/${r.body.id}/void`, { reason: 'Mistake' })).body.error.code).toBe('VOUCHER_REJECTED');
  });

  it('changes the approval limit only through a co-signed change, never by one person on this page', async () => {
    // Since 23 Dec 2026 (AP-017, migration 0029a) the petty cash limit is one of the co-signed approval
    // limits. The route a holder of pettycash:admin used alone is gone, for the owner too.
    expect((await acc.c.put(`${base}/policy`, { approvalThreshold: 10_000_000 })).status).toBe(404);
    expect((await o.c.put(`${base}/policy`, { approvalThreshold: 100_000 })).status).toBe(404);
    const limits = `/v1/companies/${o.companyId}/approval-limits`;
    expect((await o.c.post(`${limits}/petty_cash/changes`, { amount: -1, reason: 'Tighter for a while' })).body.error.code).toBe('INVALID_AMOUNT');
    // The Accountant proposes (controls:edit); nothing changes until the owner co-signs.
    const proposed = await acc.c.post(`${limits}/petty_cash/changes`, { amount: 100_000, reason: 'Tighter for a while' });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body.pending).toMatchObject([{ key: 'petty_cash', from: 500_000, to: 100_000 }]);
    expect((await acc.c.get(base)).body.approvalThreshold).toBe(500_000);
    expect((await acc.c.post(`${limits}/changes/${proposed.body.pending[0].id}/decision`, { approve: true })).status).toBe(403);
    expect((await o.c.post(`${limits}/changes/${proposed.body.pending[0].id}/decision`, { approve: true })).status).toBe(200);
    expect((await acc.c.get(base)).body.approvalThreshold).toBe(100_000);
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-06', payee: 'Boda', description: 'Delivery', account: '6400', amount: 150_000 });
    expect(r.body.status).toBe('awaiting_approval');
    // The owner's own vouchers post at once, as the owner's journals do.
    const own = await o.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-06', payee: 'Boda', description: 'Delivery', account: '6400', amount: 150_000 });
    expect(own.body.status).toBe('posted');
    // Back to where it was: the Accountant proposes, the owner co-signs.
    const back = await acc.c.post(`${limits}/petty_cash/changes`, { amount: 500_000, reason: 'Back to the usual limit' });
    expect((await o.c.post(`${limits}/changes/${back.body.pending[0].id}/decision`, { approve: true })).status).toBe(200);
    expect((await acc.c.get(base)).body.approvalThreshold).toBe(500_000);
  });

  it('voids a paid voucher by reversing it; it is never deleted', async () => {
    const before = (await viewer.c.get(`${base}/boxes/${box}`)).body.balance;
    expect((await viewer.c.post(`${base}/vouchers/${firstVoucher}/void`, { reason: 'Paid twice' })).status).toBe(403);
    expect((await acc.c.post(`${base}/vouchers/${firstVoucher}/void`, { reason: '' })).body.error.code).toBe('REASON_REQUIRED');
    const r = await acc.c.post(`${base}/vouchers/${firstVoucher}/void`, { reason: 'Paid twice' });
    expect(r.body).toMatchObject({ status: 'void', voidReason: 'Paid twice' });
    expect((await viewer.c.get(`${base}/boxes/${box}`)).body.balance).toBe(before + 85_000);
    const { rows } = await pg.query<{ journal_entry_id: string; void_entry_id: string }>(`select journal_entry_id, void_entry_id from petty_cash_vouchers where id = $1`, [firstVoucher]);
    const { rows: rev } = await pg.query<{ reversal_of: string; source_type: string; entry_date: string }>(
      `select reversal_of, source_type, entry_date::text from journal_entries where id = $1`,
      [rows[0]!.void_entry_id],
    );
    expect(rev[0]).toEqual({ reversal_of: rows[0]!.journal_entry_id, source_type: 'reversal', entry_date: '2026-12-03' });
    expect(await entryLines(rows[0]!.void_entry_id)).toEqual([
      { account: '6040', debit: 0, credit: 85_000, person: null },
      { account: '1030', debit: 85_000, credit: 0, person: null },
    ]);
    expect((await acc.c.post(`${base}/vouchers/${firstVoucher}/void`, { reason: 'Again' })).body.error.code).toBe('ALREADY_VOID');
    // Nobody can delete a voucher, not even the tables' owner.
    await expect(pg.query(`delete from petty_cash_vouchers where id = $1`, [firstVoucher])).rejects.toThrow(/not allowed/);
    await expect(pg.query(`delete from petty_cash_movements where box_id = $1`, [box])).rejects.toThrow(/not allowed/);
  });

  it('withdraws a voucher still waiting for approval without touching the books', async () => {
    const r = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-07', payee: 'Printer shop', description: 'Toner', account: '6900', amount: 900_000 });
    const v = await acc.c.post(`${base}/vouchers/${r.body.id}/void`, { reason: 'Bought on account instead' });
    expect(v.body.status).toBe('void');
    const { rows } = await pg.query(`select journal_entry_id, void_entry_id from petty_cash_vouchers where id = $1`, [r.body.id]);
    expect(rows).toEqual([{ journal_entry_id: null, void_entry_id: null }]);
  });

  it('counts the cash: a match is recorded; a shortage needs a reason and someone else’s approval', async () => {
    const book = (await viewer.c.get(`${base}/boxes/${box}`)).body.balance as number;
    const match = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-09', counted: book });
    expect(match.body).toMatchObject({ status: 'balanced', difference: 0, book });
    expect((await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-09', counted: book - 5_000 })).body.error.code).toBe('REASON_REQUIRED');
    expect((await viewer.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-09', counted: book })).status).toBe(403);
    expect((await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-09', counted: -1 })).body.error.code).toBe('INVALID_AMOUNT');
    const short = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-09', counted: book - 5_000, reason: 'Coins missing after the weekend' });
    expect(short.body).toMatchObject({ status: 'awaiting_approval', difference: -5_000, book, counted: book - 5_000 });
    expect((await acc.c.post(`${base}/counts/${short.body.id}/decision`, { approve: true })).status).toBe(403);
    expect((await viewer.c.post(`${base}/counts/${short.body.id}/decision`, { approve: true })).status).toBe(403);
    const ok = await acc2.c.post(`${base}/counts/${short.body.id}/decision`, { approve: true });
    expect(ok.body).toMatchObject({ status: 'booked', approvedBy: 'wanjiru' });
    expect((await viewer.c.get(`${base}/boxes/${box}`)).body.balance).toBe(book - 5_000);
    const { rows } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from petty_cash_counts where id = $1`, [short.body.id]);
    expect(await entryLines(rows[0]!.journal_entry_id)).toEqual([
      { account: '6330', debit: 5_000, credit: 0, person: null },
      { account: '1030', debit: 0, credit: 5_000, person: null },
    ]);
  });

  it('books an overage the other way, and refuses a count the books have moved past', async () => {
    const book = (await viewer.c.get(`${base}/boxes/${box}`)).body.balance as number;
    const over = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-10', counted: book + 2_000, reason: 'Change not given back' });
    expect(over.body.difference).toBe(2_000);
    // A voucher dated on the count day moves the books: the count no longer stands.
    await o.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-10', payee: 'Water', description: 'Bottled water', account: '6040', amount: 10_000 });
    expect((await acc2.c.post(`${base}/counts/${over.body.id}/decision`, { approve: true })).body.error.code).toBe('COUNT_OUT_OF_DATE');
    const again = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-10', counted: book - 10_000 + 2_000, reason: 'Change not given back' });
    const ok = await acc2.c.post(`${base}/counts/${again.body.id}/decision`, { approve: true });
    expect(ok.body.status).toBe('booked');
    const { rows } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from petty_cash_counts where id = $1`, [again.body.id]);
    expect(await entryLines(rows[0]!.journal_entry_id)).toEqual([
      { account: '1030', debit: 2_000, credit: 0, person: null },
      { account: '6330', debit: 0, credit: 2_000, person: null },
    ]);
    // Turning a count down books nothing.
    const third = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-12-10', counted: 1, reason: 'Miscounted' });
    expect((await acc2.c.post(`${base}/counts/${third.body.id}/decision`, { approve: false })).body.status).toBe('rejected');
  });

  it('keeps every box together equal to account 1030 in the ledger', async () => {
    const boxes = (await viewer.c.get(base)).body.boxes as { balance: number }[];
    expect(boxes.reduce((t, b) => t + b.balance, 0)).toBe(await accountBalance(o.companyId, '1030'));
    // Every entry balances.
    const { rows } = await pg.query<{ n: number }>(
      `select count(*)::int as n from (select entry_id from journal_lines where company_id = $1 group by entry_id having sum(debit_minor) <> sum(credit_minor)) x`,
      [o.companyId],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('takes receipt photos as JPEGs only, within limits, and attaches each once', async () => {
    const rc = `/v1/companies/${o.companyId}/receipt-photos`;
    expect((await viewer.c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(403);
    expect((await acc.c.post(rc, { kind: 'other', dataUrl: jpeg() })).body.error.code).toBe('INVALID_RECEIPT');
    const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(200).fill(0)]).toString('base64')}`;
    expect((await acc.c.post(rc, { kind: 'voucher', dataUrl: png })).body.error.code).toBe('INVALID_RECEIPT');
    // Claims to be a JPEG but isn't one.
    expect((await acc.c.post(rc, { kind: 'voucher', dataUrl: `data:image/jpeg;base64,${Buffer.from('<script>alert(1)</script>'.repeat(10)).toString('base64')}` })).body.error.code).toBe('INVALID_RECEIPT');
    expect((await acc.c.post(rc, { kind: 'voucher', dataUrl: jpeg(50, 50) })).body.error.code).toBe('INVALID_RECEIPT');
    expect((await acc.c.post(rc, { kind: 'voucher', dataUrl: jpeg(800, 1200, 2 * 1024 * 1024) })).body.error.code).toBe('RECEIPT_TOO_LARGE');
    const up = await acc.c.post(rc, { kind: 'voucher', dataUrl: jpeg() });
    expect(up.status).toBe(201);
    const v = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-10', payee: 'Shop', description: 'Envelopes', account: '6900', amount: 5_000, receiptId: up.body.id });
    expect(v.body.receiptId).toBe(up.body.id);
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-10', payee: 'Shop', description: 'Envelopes', account: '6900', amount: 5_000, receiptId: up.body.id })).body.error.code).toBe('INVALID_RECEIPT');
    // Someone else's upload can't be attached either.
    const theirs = await acc2.c.post(rc, { kind: 'voucher', dataUrl: jpeg() });
    expect((await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-12-10', payee: 'Shop', description: 'Pens', account: '6900', amount: 5_000, receiptId: theirs.body.id })).body.error.code).toBe('INVALID_RECEIPT');
    const img = await viewer.c.get(`${rc}/${up.body.id}`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect((await staff.c.get(`${rc}/${up.body.id}`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/receipt-photos/${up.body.id}`)).status).toBe(404);
  });

  it('limits receipt uploads per session', async () => {
    const c = (await member(o.companyId, 'busy@cash.co.ke', 'Accountant')).c;
    const rc = `/v1/companies/${o.companyId}/receipt-photos`;
    for (let i = 0; i < RECEIPTS_PER_MINUTE; i++) expect((await c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(201);
    expect((await c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(429);
    // Others carry on; a minute later this session can too.
    expect((await acc.c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(201);
    nowMs += 61_000;
    expect((await c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(201);
    nowMs -= 61_000;
  });

  it('refuses an upload before reading it from someone not signed in', async () => {
    const anon = new Client();
    expect((await anon.post(`/v1/companies/${o.companyId}/receipt-photos`, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(401);
  });

  it('archives a box only once it is empty, and then takes nothing more', async () => {
    const b2 = await o.c.post(`${base}/boxes`, { name: 'Site', custodianId: acc2.id, float: 500_000 });
    await o.c.post(`${base}/boxes/${b2.body.id}/top-ups`, { date: '2026-12-10', channel: 'mpesa', amount: 10_000 });
    expect((await o.c.put(`${base}/boxes/${b2.body.id}`, { archived: true })).body.error.code).toBe('BOX_NOT_EMPTY');
    await o.c.post(`${base}/boxes/${b2.body.id}/vouchers`, { date: '2026-12-10', payee: 'Fuel', description: 'Generator', account: '6110', amount: 10_000 });
    expect((await viewer.c.put(`${base}/boxes/${b2.body.id}`, { archived: true })).status).toBe(403);
    expect((await acc.c.put(`${base}/boxes/${b2.body.id}`, { archived: true })).body.archived).toBe(true);
    expect((await o.c.post(`${base}/boxes/${b2.body.id}/top-ups`, { date: '2026-12-10', channel: 'bank', amount: 100 })).body.error.code).toBe('BOX_ARCHIVED');
  });
});

describe('locked periods', () => {
  it('refuses vouchers, top-ups, counts, voids and claim payments dated in locked books', async () => {
    const o = await onboard('owner@locked.co.ke', 'Locked Ltd');
    const acc = await member(o.companyId, 'acc@locked.co.ke', 'Accountant');
    const base = `/v1/companies/${o.companyId}/petty-cash`;
    const box = (await o.c.post(`${base}/boxes`, { name: 'Office', custodianId: o.userId, float: 1_000_000 })).body.id;
    await o.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-11-02', channel: 'bank', amount: 1_000_000 });
    const nov = await o.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-11-20', payee: 'Shop', description: 'Soap', account: '6500', amount: 20_000 });
    const pending = await acc.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-11-21', payee: 'Fundi', description: 'Plumbing', account: '6500', amount: 600_000 });
    const claim = await acc.c.post(`/v1/companies/${o.companyId}/claims`, { lines: [{ date: '2026-11-10', description: 'Taxi', account: '6400', amount: 150_000 }] });
    await o.c.post(`/v1/companies/${o.companyId}/claims/${claim.body.id}/decision`, { approve: true });
    const count = await acc.c.post(`${base}/boxes/${box}/counts`, { date: '2026-11-25', counted: 970_000, reason: 'Short' });
    expect((await o.c.post(`/v1/companies/${o.companyId}/books/lock`, { through: '2026-11-30' })).status).toBe(200);

    const locked = (r: { status: number; body: { error: { code: string } } }) => {
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PERIOD_LOCKED');
    };
    locked(await o.c.post(`${base}/boxes/${box}/vouchers`, { date: '2026-11-25', payee: 'Shop', description: 'Soap', account: '6500', amount: 1_000 }));
    locked(await o.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-11-25', channel: 'bank', amount: 1_000 }));
    locked(await o.c.post(`${base}/boxes/${box}/counts`, { date: '2026-11-30', counted: 1 }));
    locked(await o.c.post(`${base}/vouchers/${nov.body.id}/void`, { reason: 'Wrong box' }));
    locked(await o.c.post(`${base}/vouchers/${pending.body.id}/decision`, { approve: true }));
    locked(await o.c.post(`${base}/counts/${count.body.id}/decision`, { approve: true }));
    locked(await o.c.post(`/v1/companies/${o.companyId}/claims/${claim.body.id}/payment`, { date: '2026-11-28', channel: 'bank' }));
    // Nothing moved; the same things dated in December go through.
    expect((await o.c.get(`${base}/boxes/${box}`)).body.balance).toBe(980_000);
    expect((await o.c.post(`${base}/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: 1_000 })).status).toBe(201);
    expect((await o.c.post(`/v1/companies/${o.companyId}/claims/${claim.body.id}/payment`, { date: '2026-12-01', channel: 'bank' })).status).toBe(201);
  });
});

describe('staff expense claims', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let acc: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let staff: Awaited<ReturnType<typeof member>>;
  let staff2: Awaited<ReturnType<typeof member>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let claim: string;
  let box: string;

  beforeAll(async () => {
    o = await onboard('owner@claims.co.ke', 'Claims Ltd');
    acc = await member(o.companyId, 'faith@claims.co.ke', 'Accountant');
    viewer = await member(o.companyId, 'otieno@claims.co.ke', 'Viewer');
    staff = await member(o.companyId, 'amina@claims.co.ke', 'Staff');
    staff2 = await member(o.companyId, 'brian@claims.co.ke', 'Staff');
    other = await onboard('owner@otherclaims.co.ke', 'Other Claims Ltd');
    base = `/v1/companies/${o.companyId}/claims`;
    box = (await o.c.post(`/v1/companies/${o.companyId}/petty-cash/boxes`, { name: 'Office', custodianId: acc.id, float: 1_000_000 })).body.id;
    await o.c.post(`/v1/companies/${o.companyId}/petty-cash/boxes/${box}/top-ups`, { date: '2026-12-01', channel: 'bank', amount: 300_000 });
  });

  it('lets anyone in the company, even with no permissions, submit a claim and see their own', async () => {
    expect((await staff.c.get(`${base}/accounts`)).body.every((a: { code: string }) => /^[5-8]/.test(a.code))).toBe(true);
    const r = await staff.c.post(base, {
      title: 'Client visit, Thika',
      lines: [
        { date: '2026-12-02', description: 'Matatu fare', account: '5040', amount: 40_000 },
        { date: '2026-12-02', description: 'Lunch with client', account: '6410', amount: 120_000 },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ number: 'CLM-2026-0001', status: 'submitted', total: 160_000, claimant: 'amina', mine: true });
    claim = r.body.id;
    expect((await staff.c.get(base)).body.map((c: { id: string }) => c.id)).toEqual([claim]);
    expect((await staff.c.get(`${base}/${claim}`)).body.lines[1]).toMatchObject({ account: '6410', accountName: 'Entertainment', amount: 120_000 });
    // A second person's numbering carries on, though they can't see the first claim.
    const r2 = await staff2.c.post(base, { lines: [{ date: '2026-12-03', description: 'Airtime', account: '6120', amount: 10_000 }] });
    expect(r2.body).toMatchObject({ number: 'CLM-2026-0002', title: 'Airtime' });
  });

  it('refuses bad claims', async () => {
    const line = { date: '2026-12-02', description: 'Fare', account: '6400', amount: 10_000 };
    expect((await staff.c.post(base, { lines: [] })).body.error.code).toBe('INVALID_LINES');
    expect((await staff.c.post(base, { lines: 'x' })).body.error.code).toBe('INVALID_LINES');
    expect((await staff.c.post(base, { lines: Array(51).fill(line) })).body.error.code).toBe('INVALID_LINES');
    expect((await staff.c.post(base, { lines: [{ ...line, date: '2026-12-11' }] })).body.error.code).toBe('INVALID_DATE');
    expect((await staff.c.post(base, { lines: [{ ...line, account: '1010' }] })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await staff.c.post(base, { lines: [{ ...line, amount: 0 }] })).body.error.code).toBe('INVALID_AMOUNT');
    expect((await staff.c.post(base, { lines: [{ ...line, description: '' }] })).body.error.code).toBe('INVALID_LINES');
    expect((await staff.c.post(base, { title: 'x'.repeat(201), lines: [line] })).body.error.code).toBe('TOO_LONG');
    expect((await staff.c.post(base, { lines: [{ ...line, receiptId: 'nope' }] })).body.error.code).toBe('INVALID_RECEIPT');
  });

  it('keeps claims private to their owner and to people who may see or approve claims', async () => {
    expect((await staff2.c.get(`${base}/${claim}`)).status).toBe(404);
    expect((await staff2.c.get(`${base}?scope=all`)).status).toBe(403);
    expect((await staff2.c.get(`${base}?scope=waiting`)).status).toBe(403);
    expect((await staff2.c.get(`${base}?scope=bogus`)).body.error.code).toBe('INVALID_SCOPE');
    expect((await viewer.c.get(`${base}/${claim}`)).status).toBe(200);
    expect((await viewer.c.get(`${base}?scope=all`)).body).toHaveLength(2);
    expect((await viewer.c.get(`${base}?scope=waiting`)).status).toBe(403);
    expect((await acc.c.get(`${base}?scope=waiting`)).body).toHaveLength(2);
    expect((await other.c.get(`${base}/${claim}`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/claims/${claim}`)).status).toBe(404);
  });

  it('row-level security hides other people’s claims in the database too', async () => {
    const asUser = async (userId: string) => {
      await pg.exec('begin');
      try {
        await pg.query(`set local role axyon_app`);
        await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.companyId, userId]);
        const { rows } = await pg.query<{ number: string }>(`select number from expense_claims order by number`);
        return rows.map((r) => r.number);
      } finally {
        await pg.exec('rollback');
      }
    };
    expect(await asUser(staff.id)).toEqual(['CLM-2026-0001']);
    expect(await asUser(staff2.id)).toEqual(['CLM-2026-0002']);
    expect(await asUser(viewer.id)).toEqual(['CLM-2026-0001', 'CLM-2026-0002']);
    expect(await asUser(acc.id)).toEqual(['CLM-2026-0001', 'CLM-2026-0002']);
    // Nobody can submit a claim in someone else's name, or decide one without the right to approve.
    await pg.exec('begin');
    try {
      await pg.query(`set local role axyon_app`);
      await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.companyId, staff2.id]);
      await expect(pg.query(
        `insert into expense_claims (company_id, number, claimant_id, title, lines, total_minor) values ($1, 'CLM-2026-0999', $2, 'x', '[{}]', 1)`,
        [o.companyId, staff.id],
      )).rejects.toThrow(/row-level security/);
    } finally {
      await pg.exec('rollback');
    }
    await pg.exec('begin');
    try {
      await pg.query(`set local role axyon_app`);
      await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.companyId, viewer.id]);
      const { rows } = await pg.query(`update expense_claims set status = 'approved' where company_id = $1 returning id`, [o.companyId]);
      expect(rows).toEqual([]);
    } finally {
      await pg.exec('rollback');
    }
  });

  it('approves or turns down with a reason; never your own claim, never without the right', async () => {
    expect((await staff.c.post(`${base}/${claim}/decision`, { approve: true })).status).toBe(403);
    expect((await viewer.c.post(`${base}/${claim}/decision`, { approve: true })).status).toBe(403);
    const mine = await acc.c.post(base, { lines: [{ date: '2026-12-04', description: 'Parking', account: '6400', amount: 20_000 }] });
    expect((await acc.c.post(`${base}/${mine.body.id}/decision`, { approve: true })).status).toBe(403);
    expect((await acc.c.post(`${base}/${claim}/decision`, { approve: false })).body.error.code).toBe('REASON_REQUIRED');
    expect((await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'bank' })).body.error.code).toBe('NOT_APPROVED');
    const ok = await acc.c.post(`${base}/${claim}/decision`, { approve: true });
    expect(ok.body).toMatchObject({ status: 'approved', decidedBy: 'faith' });
    expect((await acc.c.post(`${base}/${claim}/decision`, { approve: true })).body.error.code).toBe('NOT_AWAITING_APPROVAL');
    const other2 = (await staff2.c.get(base)).body[0].id;
    const no = await acc.c.post(`${base}/${other2}/decision`, { approve: false, reason: 'Airtime is in the monthly allowance' });
    expect(no.body).toMatchObject({ status: 'rejected', rejectReason: 'Airtime is in the monthly allowance' });
    expect((await staff2.c.get(`${base}/${other2}`)).body.status).toBe('rejected');
  });

  it('pays an approved claim from petty cash: the expenses and the payment in one entry', async () => {
    expect((await staff.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'bank' })).status).toBe(403);
    expect((await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'cash' })).body.error.code).toBe('INVALID_CHANNEL');
    expect((await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-01', channel: 'bank' })).body.error.code).toBe('INVALID_DATE');
    expect((await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'petty_cash' })).status).toBe(404);
    // The box holds KES 3,000; the claim is KES 1,600.
    const r = await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'petty_cash', boxId: box });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'paid', paidFrom: 'petty_cash', box: 'Office', paidOn: '2026-12-05' });
    const { rows } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from expense_claims where id = $1`, [claim]);
    expect(await entryLines(rows[0]!.journal_entry_id)).toEqual([
      { account: '5040', debit: 40_000, credit: 0, person: 'amina' },
      { account: '6410', debit: 120_000, credit: 0, person: 'amina' },
      { account: '1030', debit: 0, credit: 160_000, person: 'amina' },
    ]);
    const b = (await acc.c.get(`/v1/companies/${o.companyId}/petty-cash/boxes/${box}`)).body;
    expect(b.balance).toBe(140_000);
    expect(b.movements.at(-1)).toMatchObject({ kind: 'claim', amount: -160_000 });
    expect((await acc.c.post(`${base}/${claim}/payment`, { date: '2026-12-05', channel: 'bank' })).body.error.code).toBe('ALREADY_PAID');
    expect((await staff.c.get(`${base}/${claim}`)).body.status).toBe('paid');
  });

  it('refuses to pay from a box that does not hold enough, and pays from the bank or M-Pesa', async () => {
    const big = await staff.c.post(base, { lines: [{ date: '2026-12-06', description: 'Conference fee', account: '6040', amount: 500_000 }] });
    await o.c.post(`${base}/${big.body.id}/decision`, { approve: true });
    const short = await acc.c.post(`${base}/${big.body.id}/payment`, { date: '2026-12-06', channel: 'petty_cash', boxId: box });
    expect(short.body.error.code).toBe('NOT_ENOUGH_CASH');
    const paid = await acc.c.post(`${base}/${big.body.id}/payment`, { date: '2026-12-06', channel: 'mpesa', reference: 'SKL0ABC123' });
    expect(paid.body).toMatchObject({ status: 'paid', paidFrom: 'mpesa', reference: 'SKL0ABC123' });
    const { rows } = await pg.query<{ approved_by: string; prepared_by: string }>(
      `select e.approved_by, e.prepared_by from journal_entries e join expense_claims c on c.journal_entry_id = e.id where c.id = $1`,
      [big.body.id],
    );
    expect(rows[0]).toEqual({ approved_by: o.userId, prepared_by: acc.id });
  });

  it('shows claim receipts to the claimant and to approvers, not to other staff', async () => {
    const rc = `/v1/companies/${o.companyId}/receipt-photos`;
    const up = await staff.c.post(rc, { kind: 'claim', dataUrl: jpeg() });
    expect(up.status).toBe(201);
    const c = await staff.c.post(base, { lines: [{ date: '2026-12-07', description: 'Taxi', account: '6400', amount: 80_000, receiptId: up.body.id }] });
    expect(c.body.lines[0].receiptId).toBe(up.body.id);
    expect((await staff.c.get(`${rc}/${up.body.id}`)).status).toBe(200);
    expect((await acc.c.get(`${rc}/${up.body.id}`)).status).toBe(200);
    expect((await staff2.c.get(`${rc}/${up.body.id}`)).status).toBe(404);
    // Staff can't add a voucher receipt.
    expect((await staff.c.post(rc, { kind: 'voucher', dataUrl: jpeg() })).status).toBe(403);
  });

  it('caps photos a person has added but not yet used', async () => {
    const rc = `/v1/companies/${o.companyId}/receipt-photos`;
    const img = Buffer.from(jpeg().split(',')[1]!, 'base64');
    const loose = (hoursAgo: number) => pg.query(
      `insert into expense_receipts (company_id, kind, image, width, height, uploaded_by, created_at)
       select $1, 'claim', $2, 800, 1200, $3, $4 from generate_series(1, $5::int)`,
      [o.companyId, img, staff2.id, new Date(nowMs - hoursAgo * 3_600_000).toISOString(), MAX_LOOSE_RECEIPTS],
    );
    // Older than a day: no longer counted.
    await loose(25);
    expect((await staff2.c.post(rc, { kind: 'claim', dataUrl: jpeg() })).status).toBe(201);
    await loose(1);
    expect((await staff2.c.post(rc, { kind: 'claim', dataUrl: jpeg() })).status).toBe(429);
    // Others are not held back.
    expect((await staff.c.post(rc, { kind: 'claim', dataUrl: jpeg() })).status).toBe(201);
  });
});

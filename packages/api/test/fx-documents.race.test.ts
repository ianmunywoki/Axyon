import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creditForeign, foreignLine, rulesFor } from '@axyon/ledger';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { totp } from '../src/security/totp.js';
import { kenyaDay } from './fx-kit.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';
import { registerForVat } from './vat-kit.js';

// Dollar documents (part FX-2) when two sessions work at the same moment, by SQL as the app's role, past the
// API's own company lock. Runs only against a real PostgreSQL.

describe.skipIf(!RACE_PG_URL)('dollar documents with two sessions at once, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let clientId: string;
  let n = 0;
  const TODAY = kenyaDay();

  beforeAll(async () => {
    db = await makeRaceDb();
    const app = buildApp(db.deps);
    await app.ready();
    let cookie = '';
    const req = async (path: string, body: unknown = {}) => {
      const res = await app.inject({ method: 'POST', url: path, payload: body as object, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      return res.json();
    };
    const s = await req('/v1/signup', { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@fxdocrace.co.ke', password: 'Nairobi rains in November' });
    await req('/v1/auth/login', { email: 'ian@fxdocrace.co.ke', password: 'Nairobi rains in November' });
    await req('/v1/auth/mfa/verify', { code: totp((await req('/v1/auth/mfa/setup')).secret, raceNowMs) });
    [companyId, owner] = [s.companyId, s.userId];
    await registerForVat(db.pool as never, companyId);
    await app.close();
    await alone(owner, (c) => c.query(`insert into company_currencies (company_id, currency) values ($1, 'USD')`, [companyId]));
    await alone(owner, (c) => rate(c, 129));
    clientId = (await db.pool.query<{ id: string }>(`insert into clients (company_id, code, joined_year, seq, name, country, tax_id, payment_terms_days, created_by) values ($1, 'CL-26-0001', 2026, 1, 'Harbour', 'UG', 'T1', 30, $2) returning id`, [companyId, owner])).rows[0]!.id;
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  async function session(userId: string): Promise<pg.PoolClient> {
    const c = await db.pool.connect();
    await c.query('begin');
    await c.query('set local role axyon_app');
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return c;
  }
  const settle = async (c: pg.PoolClient, work: Promise<unknown> = Promise.resolve()): Promise<string> => {
    try {
      await work;
      await c.query('commit');
      return 'done';
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      return (err as { code?: string }).code ?? String(err);
    } finally {
      c.release();
    }
  };
  async function alone(userId: string, fn: (c: pg.PoolClient) => Promise<unknown>) {
    const c = await session(userId);
    expect(await settle(c, fn(c))).toBe('done');
  }
  const held = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => undefined);
    return work;
  };
  /** Until one session really is waiting on the other's lock. */
  const waiting = async () => {
    for (let i = 0; i < 60; i++) {
      const { rows } = await db.pool.query<{ n: number }>(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows[0]!.n > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The second session never waited on the first');
  };
  const rate = (c: pg.PoolClient, value: number) =>
    c.query(`insert into fx_rates (company_id, currency, rate_date, rate, source, note) values ($1, 'USD', $2, $3, 'entered', 'By hand')`, [companyId, TODAY, value]);
  const pack = rulesFor(TODAY);
  const inForce = async () => (await db.pool.query<{ id: string; rate: string }>(`select id, rate::text as rate from fx_rates where company_id = $1 and rate_date = $2 order by version desc limit 1`, [companyId, TODAY])).rows[0]!;
  async function entry(c: pg.PoolClient, type: string, source: string, lines: [string, number, number, number?][], documentId: string | null = null) {
    const e = randomUUID();
    await c.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7)`, [e, companyId, TODAY, type, source, documentId, owner]);
    for (const [i, [account, debit, credit, dollars]] of lines.entries()) {
      await c.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, fx_currency, fx_amount_minor) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [companyId, e, i + 1, account, debit, credit, dollars === undefined ? null : 'USD', dollars ?? null]);
    }
    return e;
  }
  /** USD 1,000.00 and VAT, at the rate given: an invoice with its entry, all of it right for that rate. */
  async function issue(c: pg.PoolClient, r: { id: string; rate: string }, quoteId: string | null = null): Promise<string> {
    const id = randomUUID();
    const f = foreignLine(100_000, 'standard', r.rate, pack);
    const e = await entry(c, 'invoice', id, [['1100', f.net + f.vat, 0, 116_000], ['4010', 0, f.net], ['2100', 0, f.vat]]);
    await c.query(
      `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, client_details, issuer_details, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by, quote_id, currency, fx_rate_id, fx_net_minor, fx_vat_minor, fx_gross_minor)
       values ($1, $2, $3, $4, $4, 'Harbour', $5, '{}', '{}', $6, $7, $8, $9, $10, $11, $12, 'USD', $13, 100000, 16000, 116000)`,
      [id, companyId, `RACE-${++n}`, TODAY, clientId, JSON.stringify([{ description: 'Advice', net: f.net, vat: 'standard', revenueAccount: '4010', fx: { net: 100_000, vat: 16_000 } }]), f.net, f.vat, f.net + f.vat, e, owner, quoteId, r.id]);
    return id;
  }
  async function credit(c: pg.PoolClient, invoice: string, left: number, taken: number, at: string) {
    const id = randomUUID();
    const p = creditForeign(left, taken, 'standard', at, pack);
    const e = await entry(c, 'credit_note', id, [['4010', p.net, 0], ['2100', p.vat, 0], ['1100', 0, p.net + p.vat, p.fxNet + p.fxVat]], invoice);
    await c.query(
      `insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by, currency, fx_net_minor, fx_vat_minor, fx_gross_minor)
       values ($1, $2, $3, $4, $5, '{}', '{}', 'By hand', $6, $7, $8, $9, $10, $11, 'USD', $12, $13, $14)`,
      [id, companyId, `CN-RACE-${++n}`, TODAY, invoice, JSON.stringify([{ description: 'Advice', vat: 'standard', revenueAccount: '4010', sourceLine: 0, net: p.net, vatMinor: p.vat, fx: { net: p.fxNet, vat: p.fxVat } }]), p.net, p.vat, p.net + p.vat, e, owner, p.fxNet, p.fxVat, p.fxNet + p.fxVat]);
    await c.query(`update invoices set credited_minor = credited_minor + $2 where id = $1`, [invoice, p.net + p.vat]);
  }

  it('a rate corrected as an invoice is issued: the invoice waits, and is refused at the old one', async () => {
    const was = await inForce();
    const [a, b] = [await session(owner), await session(owner)];
    await rate(a, 129.5);
    const second = held(issue(b, was));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', 'P0079']);
    // The other way round: the correction waits, and the invoice keeps the rate it took.
    const now = await inForce();
    const [c, d] = [await session(owner), await session(owner)];
    const id = await issue(c, now);
    const next = held(rate(d, 129.9));
    await waiting();
    expect([await settle(c), await settle(d, next)]).toEqual(['done', 'done']);
    expect((await db.pool.query(`select fx_rate_used::text as r from invoices where id = $1`, [id])).rows).toEqual([{ r: '129.500000' }]);
  });

  it('two credit notes on one line at once: the second counts the first', async () => {
    const r = await inForce();
    let id = '';
    await alone(owner, async (c) => { id = await issue(c, r); });
    const [a, b] = [await session(owner), await session(owner)];
    await credit(a, id, 100_000, 60_000, r.rate);
    const second = held(credit(b, id, 100_000, 60_000, r.rate));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', 'P0079']);
    await alone(owner, (c) => credit(c, id, 40_000, 40_000, r.rate));
    expect((await db.pool.query(`select credited_minor = gross_minor as kes, fx_credited_minor = fx_gross_minor as usd from invoices where id = $1`, [id])).rows).toEqual([{ kes: true, usd: true }]);
  });

  it('dollars switched off as an invoice is issued, both ways round', async () => {
    const r = await inForce();
    const off = (c: pg.PoolClient) => c.query(`update company_currencies set disabled_at = now() where company_id = $1`, [companyId]);
    const [a, b] = [await session(owner), await session(owner)];
    await issue(a, r);
    const shut = held(off(b));
    await waiting();
    expect([await settle(a), await settle(b, shut)]).toEqual(['done', 'done']);
    await alone(owner, (c) => c.query(`update company_currencies set disabled_at = null where company_id = $1`, [companyId]));
    const [c, d] = [await session(owner), await session(owner)];
    await off(c);
    const late = held(issue(d, r));
    await waiting();
    expect([await settle(c), await settle(d, late)]).toEqual(['done', 'P0079']);
    await alone(owner, (x) => x.query(`update company_currencies set disabled_at = null where company_id = $1`, [companyId]));
  });

  it('one quote turned into two invoices at once: once', async () => {
    const r = await inForce();
    const f = foreignLine(100_000, 'standard', r.rate, pack);
    const quote = randomUUID();
    await alone(owner, (c) => c.query(
      `insert into quotes (id, company_id, number, issue_date, expiry_date, client_id, client_details, issuer_details, lines, net_minor, vat_minor, gross_minor, created_by, currency, fx_rate_id, fx_net_minor, fx_vat_minor, fx_gross_minor)
       values ($1, $2, 'QUO-RACE', $3, $3, $4, '{}', '{}', $5, $6, $7, $8, $9, 'USD', $10, 100000, 16000, 116000)`,
      [quote, companyId, TODAY, clientId, JSON.stringify([{ description: 'Advice', net: f.net, vat: 'standard', revenueAccount: '4010', fx: { net: 100_000, vat: 16_000 } }]), f.net, f.vat, f.net + f.vat, owner, r.id]));
    const convert = async (c: pg.PoolClient) => {
      const id = await issue(c, r, quote);
      const x = await c.query(`update quotes set status = 'converted', invoice_id = $2, responded_at = now(), responded_via = 'staff' where id = $1`, [quote, id]);
      if (x.rowCount !== 1) throw new Error('not converted');
    };
    const [a, b] = [await session(owner), await session(owner)];
    await convert(a);
    const second = held(convert(b));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', '42501']);
  });

  it('an online payment asked for as its invoice is issued finds an invoice in dollars', async () => {
    const r = await inForce();
    let id = '';
    await alone(owner, async (c) => { id = await issue(c, r); });
    const c = await session(owner);
    expect(await settle(c, c.query(`insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor) values ($1, $2, 'paystack', 'AXP-RACE-1', 100)`, [companyId, id]))).toBe('P0079');
  });
});

import { randomUUID } from 'node:crypto';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lookOver } from '../src/services/statement-links.js';
import { lineReference } from '../src/services/statement-payments.js';
import { asApp, makeKit, refusal, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, lineOn, team, type Co } from './inbox-kit.js';

// Each rule of a match (0068) as the app's own database role, with direct SQL: what the services never do,
// tried by somebody who can. And the functions 0068 wrote again say what they said, but for the named lines.

type Q = Parameters<Parameters<typeof asApp>[3]>[0];
type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let other: Co;
let matcher: Mem;
let confirmer: Mem;
let blind: Mem;
let bank: string;
let second: string;
let theirs: string;
const D = '2026-12-05';
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
/** What the database says to this, whole and committed; null if it let it in. */
const as = (who: string | null, run: (q: Q) => Promise<unknown>, companyId = co.companyId) => refusal(() => asApp(kit, companyId, who, async (q) => { await run(q); }));
const no = (code: string, words: string) => ({ code, message: expect.stringContaining(words) });
const line = async (amount: number, on = D, account = bank, o: Parameters<typeof lineOn>[5] = {}) => (await lineOn(kit, co.companyId, account, amount, on, o)).line;

async function entry(amount: number, o: { on?: string; ledger?: string; type?: string } = {}): Promise<string> {
  const id = randomUUID();
  await kit.pg.transaction(async (tx) => {
    await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1::uuid, $2, coalesce(max(seq), 0) + 1, $3, 'By hand', $5, $1::uuid::text, $4 from journal_entries where company_id = $2`, [id, co.companyId, o.on ?? D, co.userId, o.type ?? 'journal']);
    await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $4, $5), ($1, $2, 2, '3000', $5, $4)`, [co.companyId, id, o.ledger ?? '1010', Math.max(0, amount), Math.max(0, -amount)]);
  });
  return id;
}
interface Made { by?: string | null; door?: string; account?: string; lines: string[]; entries?: string[]; lineNo?: number; arrivals?: string[]; note?: string | null; companyId?: string }
/** A match, written straight in. */
async function make(q: Q, m: Made): Promise<string> {
  const id = randomUUID();
  const c = m.companyId ?? co.companyId;
  await q(`insert into statement_matches (id, company_id, money_account_id, door, made_by, note) values ($1, $2, $3, $4, $5, $6)`, [id, c, m.account ?? bank, m.door ?? 'person', m.by ?? null, m.note ?? null]);
  for (const l of m.lines) await q(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) values ($1, $2, $3, $4)`, [id, c, m.account ?? bank, l]);
  for (const e of m.entries ?? []) await q(`insert into statement_match_moves (match_id, company_id, money_account_id, journal_entry_id, line_no) values ($1, $2, $3, $4, $5)`, [id, c, m.account ?? bank, e, m.lineNo ?? 1]);
  for (const a of m.arrivals ?? []) {
    await q(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id) values ($1, $2, $3, $4)`, [id, c, m.account ?? bank, a]);
    for (const l of m.lines) await q(`insert into arrival_evidence (company_id, arrival_id, kind, rank, statement_line_id) values ($1, $2, 'statement', 2, $3)`, [c, a, l]);
  }
  return id;
}
const made = async (m: Made) => {
  let id = '';
  const r = await as(m.by === undefined ? matcher.id : m.by, async (q) => { id = await make(q, m); });
  expect(r).toBeNull();
  return id;
};
/** A waiting payment from a line, written straight in as `who`, with any references besides its own. */
async function waits(q: Q, o: { companyId: string; account: string; line: string; amount: number; on: string; who: string | null; extra?: [string, string][] }): Promise<string> {
  const id = randomUUID();
  await q(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, $4, $5, 'to_confirm', 'statement')`, [id, o.companyId, o.account, o.amount, o.on]);
  for (const [scope, reference] of [[`bank:${o.account}`, lineReference(o.line)] as [string, string], ...(o.extra ?? [])]) {
    await q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, $4, 'statement', $5)`, [o.companyId, id, scope, reference, o.who]);
  }
  await make(q, { by: o.who, companyId: o.companyId, account: o.account, door: 'arrived', lines: [o.line], arrivals: [id] });
  return id;
}
/** Money in that waits, with its line: as Axyon makes it. */
async function waiting(amount: number, on = D): Promise<{ line: string; arrival: string; match: string }> {
  const l = await line(amount, on);
  await lookOver(kit.deps, co.companyId, bank);
  const r = await one<{ arrival: string; match: string }>(`select m.arrival_id as arrival, m.match_id as match from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id where l.statement_line_id = $1 and l.live`, [l]);
  return { line: l, ...r };
}
/** A payment typed by hand and confirmed, written as the database lets the app write it. */
async function typed(amount: number, reference: string, more: object = {}): Promise<string> {
  const inv = await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 1_000_000, vat: 'standard', account: '4010' }] });
  const r = await co.c.post(`${co.base}/invoices/${inv.body.id}/receipts`, { date: D, channel: 'bank', amount, reference, requestKey: randomUUID(), ...more });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.arrivalId as string;
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@forge.co.ke', 'Forged Ltd');
  other = await company(kit, 'boss@forgeelse.co.ke', 'Else Ltd');
  await customRole(kit, co.companyId, 'Matches only', ['banking:edit', 'statements:view']);
  await customRole(kit, co.companyId, 'Confirms only', ['payments:view', 'payments:create']);
  await customRole(kit, co.companyId, 'Blind fixer', ['banking:edit', 'banking:view']);
  const join = team(kit, co, 'forge.co.ke');
  [matcher, confirmer, blind] = [await join('Matches only'), await join('Confirms only'), await join('Blind fixer')];
  const account = async (c: string) => (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [c])).id;
  [bank, theirs] = [await account(co.companyId), await account(other.companyId)];
  second = (await one<{ id: string }>(`with a as (insert into accounts (company_id, code, name, type, statement_line) values ($1, '1090', 'Second bank', 'asset', 'Cash and cash equivalents') returning code)
    insert into money_accounts (company_id, kind, name, ledger_account) select $1, 'bank', 'Second bank', code from a returning id`, [co.companyId])).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('who makes a match', () => {
  it('is somebody who may match and see lines, in their own name, in their own company', async () => {
    const [l, e] = [await line(-1_100), await entry(-1_100)];
    for (const who of [confirmer.id, blind.id]) expect(await as(who, (q) => make(q, { by: who, lines: [l], entries: [e] }))).toMatchObject(no('42501', 'does not allow matching'));
    // Axyon alone matches nothing to an entry, and ends nothing.
    expect(await as(null, (q) => make(q, { by: matcher.id, lines: [l], entries: [e] }))).toMatchObject(no('42501', 'a person matches'));
    // In another's name: it is written in one's own.
    const id = await made({ by: matcher.id, lines: [l], entries: [e] });
    expect(await one(`select made_by from statement_matches where id = $1`, [id])).toEqual({ made_by: matcher.id });
    expect(await as(null, (q) => q(`update statement_matches set ended_at = now(), end_note = 'Axyon says' where id = $1`, [id]))).toMatchObject(no('42501', 'a person ends'));
    expect((await as(confirmer.id, (q) => q(`update statement_matches set ended_at = now(), end_note = 'Not mine' where id = $1`, [id])))?.code ?? 'nothing').toMatch(/42501|nothing/);
    expect((await one<{ e: string | null }>(`select ended_at as e from statement_matches where id = $1`, [id])).e).toBeNull();
    // Another company's line, account or entry is not there.
    const far = (await lineOn(kit, other.companyId, theirs, -1_100, D)).line;
    expect(await as(matcher.id, (q) => make(q, { by: matcher.id, account: theirs, lines: [far], entries: [e] }))).not.toBeNull();
    expect(await as(matcher.id, (q) => make(q, { by: matcher.id, lines: [far], entries: [e] }))).not.toBeNull();
    expect(await as(matcher.id, (q) => make(q, { by: matcher.id, companyId: other.companyId, account: theirs, lines: [far], entries: [e] }))).toMatchObject({ code: '42501' });
    // An agent matches nothing.
    await kit.pg.query(`update users set is_agent = true where id = $1`, [matcher.id]);
    const [l2, e2] = [await line(-1_101), await entry(-1_101)];
    expect((await as(matcher.id, (q) => make(q, { by: matcher.id, lines: [l2], entries: [e2] })))?.code).toBe('42501');
    await kit.pg.query(`update users set is_agent = false where id = $1`, [matcher.id]);
  });

  it('and nobody without statements:view reads a match or a line of one; everybody may read what a payment has', async () => {
    const w = await waiting(1_201);
    for (const t of ['statement_matches', 'statement_match_lines']) {
      const n = await asApp(kit, co.companyId, confirmer.id, async (q) => (await q(`select 1 from ${t}`)).rows.length);
      expect(n, t).toBe(0);
    }
    const seen = await asApp(kit, co.companyId, confirmer.id, async (q) => (await q(`select * from statement_match_moves where arrival_id = $1`, [w.arrival])).rows);
    expect(seen).toHaveLength(1);
    expect(await asApp(kit, other.companyId, other.userId, async (q) => (await q(`select 1 from statement_match_moves where arrival_id = $1`, [w.arrival])).rows.length)).toBe(0);
  });
});

describe('what a match adds up to', () => {
  const tryIt = async (m: Omit<Made, 'by'>) => as(matcher.id, (q) => make(q, { by: matcher.id, ...m }));

  it('is the same to the cent, one way, one side single, and whole', async () => {
    const [l, l2, half] = [await line(2_000), await line(1_000), await line(-2_000)];
    const [e, e2, cent] = [await entry(2_000), await entry(1_000), await entry(1_999)];
    expect(await tryIt({ lines: [l], entries: [cent] })).toMatchObject(no('P0036', 'to the cent'));
    expect(await tryIt({ lines: [l, l2], entries: [e, e2] })).toMatchObject(no('P0036', 'never several against several'));
    expect(await tryIt({ lines: [l], entries: [] })).toMatchObject(no('P0036', 'stand together'));
    expect(await tryIt({ lines: [], entries: [e] })).toMatchObject(no('P0036', 'stand together'));
    // In and out that cancel to the right sum.
    const [more, back] = [await line(5_000), await line(-3_000)];
    expect(await tryIt({ lines: [more, back], entries: [e] })).toMatchObject(no('P0036', 'goes the same way'));
    expect(await tryIt({ lines: [half], entries: [e] })).toMatchObject(no('P0036', 'to the cent'));
    await made({ by: matcher.id, lines: [l], entries: [e] });
    // Each side once: a line, and a thing in the books.
    const again = await line(2_000);
    expect((await tryIt({ lines: [again], entries: [e] }))?.code).toBe('23505');
    expect((await tryIt({ lines: [l], entries: [await entry(2_000)] }))?.code).toMatch(/23505|P0036/);
    // Nor a line whose statement is withdrawn.
    const gone = await lineOn(kit, co.companyId, bank, 2_500, D);
    expect((await co.c.post(`${co.base}/statements/${gone.import}/withdraw`, { reason: 'The wrong file' })).status).toBe(200);
    expect(await tryIt({ lines: [gone.line], entries: [await entry(2_500)] })).toMatchObject(no('P0036', 'matched already, or gone'));
    // One more side added to it later.
    const id = (await one<{ m: string }>(`select match_id as m from statement_match_lines where statement_line_id = $1`, [l])).m;
    expect(await as(matcher.id, (q) => q(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) values ($1, $2, $3, $4)`, [id, co.companyId, bank, l2]))).toMatchObject(no('P0036', 'made whole'));
  });

  it('takes only what stands on the line’s own account', async () => {
    const l = await line(3_100);
    const e = await entry(3_100);
    expect(await tryIt({ lines: [l], entries: [e], lineNo: 2 })).toMatchObject(no('P0036', 'own account'));
    expect(await tryIt({ lines: [l], entries: [await entry(3_100, { ledger: '1090' })] })).toMatchObject(no('P0036', 'own account'));
    expect(await tryIt({ lines: [l], entries: [await entry(3_100, { type: 'opening' })] })).toMatchObject(no('P0036', 'own account'));
    expect((await tryIt({ account: second, lines: [l], entries: [await entry(3_100, { ledger: '1090' })] }))?.code).toBe('23503');
    // An entry that belongs to a payment: the payment is what is matched.
    const paid = await typed(3_100, 'FORGEPAID1');
    const its = (await one<{ e: string }>(`select journal_entry_id as e from arrival_allocations where arrival_id = $1`, [paid])).e;
    const no1 = (await one<{ n: number }>(`select line_no as n from journal_lines where entry_id = $1 and account_code = '1010'`, [its])).n;
    expect(await tryIt({ lines: [l], entries: [its], lineNo: no1 })).toMatchObject(no('P0036', 'belongs to a payment'));
    expect(await tryIt({ lines: [l], arrivals: [paid] })).toBeNull();
  });

  it('says why when it is far apart, and names the line that shows a payment', async () => {
    const [l, e] = [await line(4_100), await entry(4_100, { on: '2026-10-01' })];
    expect(await tryIt({ lines: [l], entries: [e] })).toMatchObject(no('P0036', 'says why'));
    expect(await tryIt({ lines: [l], entries: [e], note: 'A late cheque' })).toBeNull();
    const paid = await typed(4_200, 'FORGEPAID2');
    const l2 = await line(4_200);
    expect(await as(matcher.id, async (q) => {
      const id = await make(q, { by: matcher.id, lines: [l2] });
      await q(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id) values ($1, $2, $3, $4)`, [id, co.companyId, bank, paid]);
    })).toMatchObject(no('P0036', 'names the line'));
    // What a bank showed, with no match behind it, or for somebody who sees no lines.
    const show = (who: string | null) => as(who, (q) => q(`insert into arrival_evidence (company_id, arrival_id, kind, rank, statement_line_id) values ($1, $2, 'statement', 2, $3)`, [co.companyId, paid, l2]));
    expect(await show(matcher.id)).toMatchObject(no('P0036', 'only through a match'));
    expect(await show(null)).toMatchObject(no('P0036', 'only through a match'));
    expect((await show(confirmer.id))?.code).toBe('42501');
  });
});

describe('a match that is made', () => {
  it('stays as it was, and ends once, both sides together, by a person who says why', async () => {
    const [l, l2, e] = [await line(-5_100), await line(-5_100), await entry(-5_100)];
    const id = await made({ by: matcher.id, lines: [l], entries: [e] });
    const u = (sql: string, params: unknown[] = [id]) => as(matcher.id, (q) => q(sql, params));
    // Columns the app may not write at all, then the ones it may.
    for (const set of [`note = 'Another note'`, `made_by = '${co.userId}'`, `door = 'arrived'`, `money_account_id = money_account_id`]) expect((await u(`update statement_matches set ${set} where id = $1`))?.code, set).toBe('42501');
    expect((await u(`update statement_match_lines set statement_line_id = $2 where match_id = $1`, [id, l2]))?.code).toBe('42501');
    expect(await u(`update statement_match_lines set live = false, ended_at = now() where match_id = $1`)).toMatchObject(no('P0036', 'end with it'));
    expect(await u(`update statement_match_moves set live = false, ended_at = now() where match_id = $1`)).toMatchObject(no('P0036', 'end with it'));
    expect(await u(`update statement_match_moves set cleared = true where match_id = $1`)).toMatchObject(no('P0036', 'end with it'));
    expect(await u(`update statement_matches set cleared_at = now(), cleared_by = '${matcher.id}' where id = $1`)).toMatchObject({ code: 'P0036' });
    expect(await u(`update statement_matches set ended_at = now() where id = $1`)).toMatchObject(no('P0036', 'say why'));
    for (const t of ['statement_matches', 'statement_match_lines', 'statement_match_moves', 'statement_passes']) {
      expect((await u(`delete from ${t} where company_id = $1`, [co.companyId]))?.code, t).toBe('42501');
      expect(await refusal(() => kit.pg.query(`delete from ${t}`)), t).not.toBeNull();
      expect(await refusal(() => kit.pg.query(`truncate ${t} cascade`)), t).not.toBeNull();
    }
    // The line is held to its match.
    expect((await u(`update statement_lines set state = 'open' where id = $1`, [l]))?.code).toBe('P0036');
    expect((await u(`update statement_lines set state = 'withdrawn' where id = $1`, [l]))?.code).toBe('P0036');
    expect((await u(`update statement_lines set state = 'matched' where id = $1`, [l2]))?.code).toBe('P0036');
    // Over an insert that finds it there.
    expect((await as(matcher.id, (q) => q(`insert into statement_matches (id, company_id, money_account_id, door, made_by) values ($1, $2, $3, 'person', $4) on conflict (id) do update set ended_at = now()`, [id, co.companyId, bank, matcher.id])))?.code).toBe('P0036');

    expect(await u(`update statement_matches set ended_at = '2020-01-01', ended_by = '${co.userId}', end_note = 'The other one' where id = $1`)).toBeNull();
    expect(await one(`select ended_by, ended_at > now() - interval '1 hour' as lately from statement_matches where id = $1`, [id])).toEqual({ ended_by: matcher.id, lately: true });
    expect(await all(`select live from statement_match_lines where match_id = $1 union select live from statement_match_moves where match_id = $1`, [id])).toEqual([{ live: false }]);
    expect((await one<{ s: string }>(`select state as s from statement_lines where id = $1`, [l])).s).toBe('open');
    expect(await u(`update statement_matches set ended_at = null, ended_by = null, end_note = null where id = $1`)).toMatchObject(no('P0036', 'ends once'));
  });

  it('holds what it matched: no reversing entry, and no payment reversed or shrunk', async () => {
    const [l, e] = [await line(6_100), await entry(6_100)];
    const id = await made({ by: matcher.id, lines: [l], entries: [e] });
    const reverse = () => as(co.userId, async (q) => {
      const r = randomUUID();
      await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, reversal_of, prepared_by) select $1::uuid, $2, max(seq) + 1, $3, 'Back', 'journal', $1::uuid::text, $4, $5 from journal_entries where company_id = $2`, [r, co.companyId, D, e, co.userId]);
    });
    expect(await reverse()).toMatchObject(no('P0036', 'End the match first'));
    await as(matcher.id, (q) => q(`update statement_matches set ended_at = now(), end_note = 'Not that' where id = $1`, [id]));
    expect((await reverse())?.message ?? '').not.toContain('End the match first');
  });
});

describe('a payment from a statement', () => {
  it('is its line: that amount, that day, that account, one of each', async () => {
    const l = await line(7_100);
    const pay = async (q: Q, o: { amount?: number; on?: string; match?: boolean; reference?: string }) => {
      const id = randomUUID();
      await q(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, $4, $5, 'to_confirm', 'statement')`, [id, co.companyId, bank, o.amount ?? 7_100, o.on ?? D]);
      await q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, $4, 'statement')`, [co.companyId, id, `bank:${bank}`, o.reference ?? lineReference(l)]);
      if (o.match !== false) await make(q, { by: null, door: 'arrived', lines: [l], arrivals: [id] });
      return id;
    };
    expect(await as(null, (q) => pay(q, { match: false }))).toMatchObject(no('P0036', 'its line behind it'));
    expect((await as(null, (q) => pay(q, { amount: 7_101 })))?.code).toBe('P0036');
    expect(await as(null, (q) => pay(q, { on: '2026-12-06' }))).toMatchObject(no('P0036', 'is its line'));
    // Nobody types Axyon's own reference, and system work alone doesn't wave one through as cleared.
    const hand = await typed(7_200, 'FORGEPAID3');
    expect((await as(co.userId, (q) => q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, $4, 'typed', $5)`, [co.companyId, hand, `bank:${bank}`, lineReference(l), co.userId])))?.code).toBe('P0027');
    expect(await as(null, (q) => pay(q, {}))).toBeNull();
    expect((await as(null, (q) => pay(q, {})))?.code).toMatch(/23505|P0036/);
    // It is never what another line, or a person's match, answers with.
    const id = (await one<{ a: string }>(`select m.arrival_id as a from statement_match_lines x join statement_match_moves m on m.match_id = x.match_id where x.statement_line_id = $1 and x.live`, [l])).a;
    const l3 = await line(7_100);
    expect(await as(matcher.id, (q) => make(q, { by: matcher.id, lines: [l3], arrivals: [id] }))).toMatchObject(no('P0036', 'can\'t be matched'));
  });

  it('is not put in the books while they may hold it, whoever asks by SQL, until somebody who sees lines says', async () => {
    const w = await waiting(8_100);
    await entry(8_100, { on: '2026-12-07' });
    const park = () => as(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, words, decided_by) values ($1, $2, 'parked', 'Nobody knows', $3)`, [co.companyId, w.arrival, co.userId]);
    });
    expect(await park()).not.toBeNull();
    // Through the service, which says it in words; and the same with the service's check gone is the guard's (P0027).
    const plan = await confirmer.c.post(`${co.base}/arrivals/${w.arrival}/plan`, { outcome: 'park' });
    expect(plan.body.error.code).toBe('MAY_BE_RECORDED');
    expect((await as(confirmer.id, (q) => q(`update statement_match_moves set cleared = true where arrival_id = $1`, [w.arrival])))?.code).toBe('42501');
    expect((await as(null, (q) => q(`update statement_matches set cleared_at = now(), cleared_by = $2 where id = $1`, [w.match, co.userId])))?.code).toBe('42501');
    expect(await as(matcher.id, (q) => q(`update statement_matches set cleared_at = now(), cleared_by = $2 where id = $1`, [w.match, co.userId]))).toBeNull();
    // Whoever said it is whoever was signed in; and the side everybody reads says so.
    expect(await one(`select h.cleared_by, m.cleared from statement_matches h join statement_match_moves m on m.match_id = h.id where h.id = $1`, [w.match])).toEqual({ cleared_by: matcher.id, cleared: true });
    expect((await confirmer.c.post(`${co.base}/arrivals/${w.arrival}/plan`, { outcome: 'park' })).status).toBe(200);
  });

  it('lets its line go only with its statement, or for another match of that line, made in one go', async () => {
    const w = await waiting(9_100);
    const aside = (q: Q, reason: string | null, who: string) => q(`update arrivals set state = 'set_aside', set_aside_reason = $2, set_aside_by = $3, set_aside_at = now(), confirm_key = $4, confirm_digest = $5 where id = $1`, [w.arrival, reason, who, randomUUID(), Buffer.alloc(32, 3)]);
    const endIt = (q: Q) => q(`update statement_matches set ended_at = now(), end_note = 'Let go' where id = $1`, [w.match]);
    expect(await as(matcher.id, (q) => aside(q, 'matched_elsewhere', matcher.id))).toMatchObject({ code: 'P0036' });
    expect(await as(matcher.id, endIt)).toMatchObject(no('P0036', 'its line behind it'));
    for (const reason of ['matched_elsewhere', 'statement_withdrawn']) expect(await as(matcher.id, async (q) => { await endIt(q); await aside(q, reason, matcher.id); }), reason).toMatchObject(no('P0036', 'let go only'));
    // With no reason, or another's reason, a role that only matches may not touch it; nor somebody who sees no lines.
    for (const reason of [null, 'provider_says_not_paid', 'duplicate_of']) expect((await as(matcher.id, async (q) => { await endIt(q); await aside(q, reason, matcher.id); }))?.code, String(reason)).toMatch(/42501|23514|P0027/);
    expect((await as(blind.id, (q) => aside(q, 'matched_elsewhere', blind.id)))?.code).toBe('42501');
    expect((await as(confirmer.id, (q) => aside(q, 'matched_elsewhere', confirmer.id)))?.code).toBe('42501');
    expect((await as(matcher.id, (q) => q(`update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [w.arrival, matcher.id])))?.code).toMatch(/42501|P0027/);
    expect((await as(matcher.id, (q) => q(`update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [w.arrival, matcher.id])))?.code).toBe('42501');
    const e = await entry(9_100);
    expect(await as(matcher.id, async (q) => { await endIt(q); await make(q, { by: matcher.id, lines: [w.line], entries: [e] }); await aside(q, 'matched_elsewhere', matcher.id); })).toBeNull();
    // And never comes back.
    expect(await as(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select company_id, id, 'reopened', (standing_decision(a)).id, 'Bring it back', $2 from arrivals a where id = $1`, [w.arrival, co.userId]);
      await q(`update arrivals set state = 'to_confirm' where id = $1`, [w.arrival]);
    })).toMatchObject(no('P0027', 'its line is somewhere else now'));
  });

  it('that was in the books once lets its line go for the owner alone', async () => {
    const w = await waiting(9_400);
    const inv = await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 1_000_000, vat: 'standard', account: '4010' }] });
    expect((await confirm(confirmer.c, co.base, w.arrival, { outcome: 'invoices', invoiceIds: [inv.body.id] })).done.status).toBe(201);
    const plan = await co.c.post(`${co.base}/arrivals/${w.arrival}/undo/plan`);
    expect((await co.c.post(`${co.base}/arrivals/${w.arrival}/undo`, { reason: 'It was something else', stamp: plan.body.stamp })).status).toBeLessThan(300);
    const e = await entry(9_400);
    const go = (who: string) => as(who, async (q) => {
      await q(`update statement_matches set ended_at = now(), end_note = 'Let go' where id = $1`, [w.match]);
      await make(q, { by: who, lines: [w.line], entries: [e] });
      await q(`update arrivals set state = 'set_aside', set_aside_reason = 'matched_elsewhere', confirm_key = $2, confirm_digest = $3 where id = $1`, [w.arrival, randomUUID(), Buffer.alloc(32, 3)]);
    });
    expect(await go(matcher.id)).toMatchObject(no('42501', 'only the company owner takes its line away'));
    expect(await go(co.userId)).toBeNull();
  });

  it('shares its line with the payment it doubles: one receipt never answers for two lines', async () => {
    const w = await waiting(9_300, '2026-12-06');
    const paid = await typed(9_300, 'FORGEPAID4', { anotherPayment: true });
    const double = `update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`;
    expect(await as(co.userId, (q) => q(double, [w.arrival, paid]))).toBeNull();
    const l = await line(9_300);
    expect(await as(matcher.id, (q) => make(q, { by: matcher.id, lines: [l], arrivals: [paid] }))).toMatchObject(no('P0036', 'one payment answers for one match'));
  });

  it('is not made of money from before the opening balances, whoever asks by SQL', async () => {
    const mine = await company(kit, 'ian@opened.co.ke', 'Opened Ltd');
    const its = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [mine.companyId])).id;
    const batch = randomUUID();
    await kit.pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, 1, '2026-11-30', 'Opening', 'opening', 'x', $3)`, [batch, mine.companyId, mine.userId]);
    await kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [batch, mine.companyId, mine.userId]);
    for (const [who, on, code] of [[null, '2026-11-20', 'P0036'], [mine.userId, '2026-11-29', 'P0036'], [null, '2026-11-30', null]] as const) {
      const l = (await lineOn(kit, mine.companyId, its, 11_600, on)).line;
      const r = await as(who, (q) => waits(q, { companyId: mine.companyId, account: its, line: l, amount: 11_600, on, who }), mine.companyId);
      expect(r?.code ?? null, `${who} ${on}`).toBe(code);
      if (code) expect(r!.message).toContain('opening balances hold that money');
    }
  });

  it('holds no reference but its line’s own: not another payment’s M-Pesa code, by a person or none', async () => {
    const make = async (who: string | null, extra: [string, string][], o: Parameters<typeof lineOn>[5] = {}) => {
      const l = await line(12_100, D, bank, o);
      return as(who, (q) => waits(q, { companyId: co.companyId, account: bank, line: l, amount: 12_100, on: D, who, extra }));
    };
    for (const [who, occurrence] of [[matcher.id, 1], [null, 2]] as const) {
      expect(await make(who, [['mpesa', 'SLK4H7R2T0']])).toMatchObject(no('P0036', 'not the one on its statement line'));
      expect(await make(who, [[`bank:${bank}`, 'FTNOTMINE1']], { bankId: 'FTMINE0001', occurrence })).toMatchObject(no('P0036', 'not the one on its statement line'));
      expect(await make(who, [[`bank:${second}`, 'FTMINE0002']], { bankId: 'FTMINE0002', occurrence })).toMatchObject(no('P0036', 'not the one on its statement line'));
    }
    expect(await make(matcher.id, [[`bank:${bank}`, 'FTMINE0003']], { bankId: 'FTMINE0003' })).toBeNull();
    // So the real payment with that code is recorded.
    const inv = await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 1_000_000, vat: 'standard', account: '4010' }] });
    expect((await co.c.post(`${co.base}/invoices/${inv.body.id}/receipts`, { date: '2026-12-06', channel: 'mpesa', amount: 500_000, reference: 'SLK4H7R2T0', requestKey: randomUUID() })).status).toBe(201);
    // Nor is one said to be a statement's put on a payment typed by hand.
    const hand = await typed(12_300, 'FORGEPAID9');
    expect(await as(null, (q) => q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, 'mpesa', 'SLK4H7R2T1', 'statement')`, [co.companyId, hand]))).not.toBeNull();
  });

  it('is not typed in again beside itself, by SQL, unless whoever records it says it is another', async () => {
    await waiting(12_500);
    const type = (another: boolean, amount = 12_500, on = D) => as(confirmer.id, async (q) => {
      // Asked at once here, before the rule that every typed payment has its shares.
      await q(`set constraints arrivals_typed_once immediate`);
      await q(`insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by, another_payment) values ($1, $2, $3, $4, 'confirmed', 'hand', $5, $6, $6, $7)`,
        [co.companyId, bank, amount, on, co.clientId, confirmer.id, another]);
    });
    const once = 'a payment from a statement is here';
    expect(await type(false)).toMatchObject(no('P0027', once));
    expect(await type(false, 12_500, '2026-12-12')).toMatchObject(no('P0027', once));
    // Then only its own shares are missing, which is every typed payment's rule (0027).
    for (const r of [await type(true), await type(false, 12_501), await type(false, 12_500, '2026-12-13')]) expect(r!.message).toContain('allocated 0');
    const w = await waiting(12_600);
    expect((await as(co.userId, (q) => q(`update arrivals set another_payment = true where id = $1`, [w.arrival])))?.code).toMatch(/P0027|23514/);
    const hand = await typed(12_700, 'FORGEPAID8');
    expect(await as(co.userId, (q) => q(`update arrivals set another_payment = true where id = $1`, [hand]))).toMatchObject(no('P0027', 'stays as it was'));
  });

  it('keeps no word of the bank’s: neither its reason nor its reference can carry one', async () => {
    expect(await refusal(() => kit.pg.query(`update arrivals set payer_text = 'WANJIKU' where origin = 'statement'`))).not.toBeNull();
    for (const [ref, kept] of [['FT26001ABC', 'FT26001ABC'], ['ft26001abc', 'FT26001ABC'], ['SALARY WANJIKU 1', null], ['WANJIKU', null], ['0712345678', null], ['254712345678', null], ['+254712345678', null], ['12345', null], [null, null]]) {
      expect((await one<{ r: string | null }>(`select statement_reference($1) as r`, [ref])).r, String(ref)).toBe(kept);
    }
  });
});

describe('a payout on its way', () => {
  it('is asked by whoever works with payments, as a day, and read by no one more than before', async () => {
    await customRole(kit, co.companyId, 'Approves only', ['payments:approve']);
    await customRole(kit, co.companyId, 'Neither', ['clients:view']);
    const join = team(kit, co, 'forge.co.ke');
    const [approver, neither] = [await join('Approves only'), await join('Neither')];
    await kit.pg.exec('set session_replication_role = replica');
    await kit.pg.query(`insert into provider_settlements (company_id, origin, provider_id, state, settled_on, net_minor, payout_account_id) values ($1, 'provider', 'ONITSWAY1', 'pending', $3, 999100, $2)`, [co.companyId, bank, D]);
    await kit.pg.exec('set session_replication_role = origin');
    const ask = (who: string, companyId = co.companyId) => asApp(kit, companyId, who, async (q) => [(await q(`select payout_on_its_way($1, $2, 999100)::text as d`, [bank, D])).rows[0]!.d, (await q('select 1 from provider_settlements')).rows.length]);
    expect(await ask(approver.id)).toEqual([D, 0]);
    expect(await ask(neither.id)).toEqual([null, 0]);
    expect((await ask(other.userId, other.companyId))[0]).toBeNull();
  });
});

describe('looking over the lines', () => {
  it('is asked for by people who import or match, and said to be done by Axyon alone', async () => {
    const ask = `insert into statement_passes (company_id, money_account_id) values ($1, $2) on conflict (company_id, money_account_id) do update set wanted_at = now()`;
    expect((await as(confirmer.id, (q) => q(ask, [co.companyId, second])))?.code).toBe('42501');
    expect(await as(matcher.id, (q) => q(ask, [co.companyId, second]))).toBeNull();
    expect((await as(matcher.id, (q) => q(`update statement_passes set done_at = now() where money_account_id = $1`, [second])))?.code).toBe('42501');
    expect(await as(null, (q) => q(`update statement_passes set done_at = now() where money_account_id = $1`, [second]))).toBeNull();
    // Which accounts are due, over every company, is the worker's to ask.
    expect((await as(co.userId, (q) => q(`select * from due_statement_passes(now(), 10)`)))?.code).toBe('42501');
  });

  it('lets one that fails wait longer each time, behind the others, and forgets once it goes through', async () => {
    const due = async (minutes: number) => (await kit.pg.transaction(async (tx) => {
      await tx.query('set local role axyon_worker');
      return (await tx.query<{ a: string }>(`select money_account_id as a from due_statement_passes(now() + $1::int * interval '1 minute', 50)`, [minutes])).rows;
    })).map((r) => r.a);
    await kit.pg.query(`delete from statement_passes`).catch(() => undefined);
    await as(null, (q) => q(`insert into statement_passes (company_id, money_account_id, wanted_at) values ($1, $2, now() + interval '1 second'), ($1, $3, now() + interval '1 second') on conflict (company_id, money_account_id) do update set wanted_at = now() + interval '1 second', done_at = now(), failures = 0, failed_at = null`, [co.companyId, bank, second]));
    expect(new Set(await due(0))).toEqual(new Set([bank, second]));
    await as(null, (q) => q(`update statement_passes set failures = 3, failed_at = now() where money_account_id = $1`, [bank]));
    expect([await due(1), await due(7), await due(9)]).toEqual([[second], [second], [second, bank]]);
    expect((await as(matcher.id, (q) => q(`update statement_passes set failures = 0 where money_account_id = $1`, [bank])))?.code).toBe('42501');
    await lookOver(kit.deps, co.companyId, bank);
    expect(await one(`select failures, failed_at from statement_passes where money_account_id = $1`, [bank])).toEqual({ failures: 0, failed_at: null });
  });
});

describe('the functions 0068 wrote again', () => {
  /** The last text of a function up to a migration (null: before it), one trimmed line each. */
  const text = (name: string, upTo: (file: string) => boolean): string[] => {
    let found: string | null = null;
    for (const m of migrations().filter((x) => upTo(x.name))) {
      const at = [...m.sql.matchAll(new RegExp(`^create (or replace )?function ${name}\\(`, 'gm'))].pop()?.index;
      if (at === undefined) continue;
      const tag = /as (\$\w*\$)/.exec(m.sql.slice(at))!;
      const start = at + tag.index + tag[0].length;
      found = m.sql.slice(at, m.sql.indexOf(tag[1]!, start));
    }
    return found!.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--') && !l.startsWith('create'));
  };
  const mine = migrations().find((m) => m.name.endsWith('_statement_matches.sql'))!.name;
  // How many lines of each the part before had that are gone: every one was read, and is named in docs/DECISIONS.md.
  it.each([['guard_arrival', 12], ['record_arrival_decision', 2], ['check_arrival_confirmed', 2], ['guard_arrival_ref', 5], ['arrival_is_evidenced', 3], ['guard_arrival_evidence', 3], ['guard_statement_line', 2], ['guard_statement_lines_by', 1], ['statement_import_held', 3], ['assert_asked', 1]] as const)('%s keeps its other lines', (name, most) => {
    const [was, now] = [text(name, (f) => f < mine), text(name, (f) => f <= mine)];
    const left = [...now];
    const gone = was.filter((l) => { const at = left.indexOf(l); if (at < 0) return true; left.splice(at, 1); return false; });
    expect(gone.length, gone.join('\n')).toBeLessThanOrEqual(most);
    expect(now.length).toBeGreaterThanOrEqual(was.length - gone.length);
  });
});

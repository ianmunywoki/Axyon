import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { barsOf, STARTS, type BuiltReport } from '@/lib/builtReports';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { CATALOGUE, needsOf } from '../src/services/report-catalogue.js';
import { makeKit, member, SESSION, type Client, type Kit } from './gate2-kit.js';
import { holding, TODAY, trade, work } from './reports-kit.js';

/** Built reports through the API, on a small company whose every figure is worked out by hand below. */
let kit: Kit;
let A: Awaited<ReturnType<typeof trade>>;
let B: Awaited<ReturnType<typeof trade>>;
const people = new Map<string, Client>();
/** Each run a minute on, so the limit for a minute doesn't get in the way. */
const run = async (body: object, c: Client = A.c, base = A.base) => { kit.clock.ms += 2_100; return c.post(`${base}/built-reports/run`, body); };
const ask = (over: object = {}) => ({ dataset: 'invoices', groupBy: ['client'], measures: ['after_credits'], period: { preset: 'this_year' }, ...over });

beforeAll(async () => {
  // As in production: an ordinary role owns the schema.
  kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`), {}, { ordinaryOwner: true });
  A = await trade(kit, 'ian@alpha.co.ke', 'Alpha');
  B = await trade(kit, 'ann@beta.co.ke', 'Beta', 3);
  for (const r of SYSTEM_ROLES) if (r.name !== 'Owner') people.set(r.name, (await member(kit, A.companyId, `${r.name.toLowerCase().replace(/\W/g, '-')}@alpha.co.ke`, r.name)).c);
}, 180_000);
afterAll(async () => { await kit?.close(); });

describe('what a report says', () => {
  it('sales by client, less credits, with the whole beside it', async () => {
    const r = await run(ask({ measures: ['after_credits', 'count', 'net', 'vat', 'gross', ] }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ title: 'Sales, invoices, invoiced before VAT, VAT and invoiced with VAT by client', dates: { from: '2026-01-01', to: TODAY, compare: null }, groups: 2, others: null, filters: [] });
    expect(r.body.rows).toEqual([
      { keys: [A.clinic], labels: ['Alpha Clinic'], values: [17_000_000, 2, 18_000_000, 2_400_000, 20_400_000], before: null },
      { keys: [A.school], labels: ['Alpha School'], values: [2_000_000, 2, 4_000_000, 640_000, 4_640_000], before: null },
    ]);
    expect(r.body.total).toEqual({ values: [19_000_000, 4, 22_000_000, 3_040_000, 25_040_000], before: null });
  });
  it('what is owed and what was credited, by status, and only where', async () => {
    const r = (await run(ask({ groupBy: ['status'], measures: ['owed', 'credited'], sort: { by: 'status', direction: 'up' } }))).body;
    expect(r.rows.map((x: { labels: string[]; values: number[] }) => [x.labels[0], ...x.values])).toEqual([['Unpaid', 4_640_000, 0], ['Part paid', 8_800_000 - 4_000_000 - 1_160_000, 1_000_000]]);
    const one = (await run(ask({ groupBy: [], measures: ['after_credits'], filters: [{ field: 'client', op: 'is', value: A.clinic }, { field: 'status', op: 'is_not', value: 'paid' }, { field: 'earlier', op: 'is', value: 'no' }] }))).body;
    expect(one).toMatchObject({ title: 'Sales', groups: 1, rows: [], total: { values: [7_000_000], before: null }, filters: [{ words: 'Client is Alpha Clinic' }, { words: 'Status is not Paid' }, { words: 'From earlier books is Made in Axyon' }] });
  });
  it('by month beside the months before: each stands by its own month', async () => {
    const r = (await run(ask({ groupBy: ['month'], period: { from: '2026-11-01', to: '2026-12-31' }, compare: 'previous' }))).body;
    expect(r.dates.compare).toEqual({ from: '2026-09-01', to: '2026-10-31' });
    // October stands beside December, its place in the two months before.
    expect(r.rows).toEqual([{ keys: ['2026-11'], labels: ['2026-11'], values: [8_000_000], before: [0] }, { keys: ['2026-12'], labels: ['2026-12'], values: [1_000_000], before: [10_000_000] }]);
    expect(r.total).toEqual({ values: [9_000_000], before: [10_000_000] });
  });
  it('compares a period with one it overlaps: a day in both counts in both', async () => {
    const r = (await run(ask({ groupBy: ['month'], period: { from: '2025-06-01', to: '2026-12-31' }, compare: 'last_year' }))).body;
    expect(r.total).toEqual({ values: [19_000_000], before: [0] });
    const s = (await run(ask({ groupBy: [], period: { from: '2026-10-01', to: '2027-12-31' }, compare: 'last_year' }))).body;
    expect(s.total).toEqual({ values: [19_000_000], before: [19_000_000] });
  });
  it('money in, bills and the accounts', async () => {
    expect((await run({ dataset: 'money_in', groupBy: ['channel', 'account'], measures: ['amount', 'count', 'withheld'], period: { preset: 'all' } })).body).toMatchObject({ rows: [{ labels: ['Bank', expect.stringMatching(/\w/)], values: [15_100_000, 2, 500_000] }] });
    expect((await run({ dataset: 'bills', groupBy: ['supplier'], measures: ['net', 'owed'], period: { preset: 'this_year' } })).body.rows.map((r: { labels: string[]; values: number[] }) => [r.labels[0], ...r.values]))
      .toEqual([['Alpha Towers', 4_000_000, 4_640_000], ['Alpha Studio', 1_000_000, 1_110_000]]);
    const d = (await run({ dataset: 'ledger', groupBy: ['division'], measures: ['income', 'costs', 'profit'], period: { preset: 'this_year' }, sort: { by: 'division', direction: 'up' } })).body;
    // Two divisions on one invoice are told apart, once each; what carries none is said to.
    expect(d.rows.map((r: { labels: string[]; values: number[] }) => [r.labels[0], ...r.values])).toEqual([['Cybersecurity', 3_000_000, 0, 3_000_000], ['Digital', 4_000_000, 1_070_000, 2_930_000], ['None given', 12_000_000, 4_150_000, 7_850_000]]);
    expect(d.total.values).toEqual([19_000_000, 5_220_000, 13_780_000]);
  });
  it('the top, and what the rest come to; nothing is left off in silence', async () => {
    const all = (await run({ dataset: 'ledger', groupBy: ['account'], measures: ['debit', 'credit'], period: { preset: 'all' } })).body;
    const top = (await run({ dataset: 'ledger', groupBy: ['account'], measures: ['debit', 'credit'], period: { preset: 'all' }, top: 3 })).body;
    expect(top.rows).toEqual(all.rows.slice(0, 3));
    expect(top.total).toEqual(all.total);
    expect(all.total.values[0]).toBe(all.total.values[1]);
    expect(top.others).toEqual({ groups: all.groups - 3, values: [0, 1].map((i) => all.rows.slice(3).reduce((a: number, r: { values: number[] }) => a + r.values[i]!, 0)), before: null });
  });
  it('says nothing where there is nothing', async () => {
    const r = (await run(ask({ period: { from: '2020-01-01', to: '2020-12-31' }, compare: 'last_year' }))).body;
    expect(r).toMatchObject({ rows: [], groups: 0, others: null, total: { values: [0], before: [0] } });
  });
  it('shows 500 lines at most, whoever asks, with the whole total; past 5,000 it stops unless asked for the top', async () => {
    const big = await holding(kit, A.companyId, 'alpha.co.ke', 'Unused', ['reports:view']);
    void big;
    await kit.pg.exec(`set session_replication_role = replica`);
    // A division of its own on each line, in a month nothing else is in.
    await kit.pg.query(`with e as (insert into journal_entries (company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1, 100000 + g, '2024-03-05', 'x', 'journal', 'x' || g, $2 from generate_series(1, 5001) g returning id, seq)
      insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division) select id, $1, 1, '6120', 100, 0, 'D' || seq from e where seq <= 105000 or seq = 105001`, [A.companyId, A.userId]);
    await kit.pg.exec(`set session_replication_role = origin`);
    const q = { dataset: 'ledger', groupBy: ['division'], measures: ['debit'], period: { from: '2024-03-01', to: '2024-03-31' } };
    const over = await run(q);
    expect([over.status, over.body.error.code]).toEqual([422, 'TOO_MANY_ROWS']);
    expect((await run({ ...q, top: 500 })).body).toMatchObject({ groups: 5_001, total: { values: [500_100] }, others: { groups: 4_501, values: [450_100] } });
    await kit.pg.exec(`set session_replication_role = replica; delete from journal_lines where division = 'D105001'; set session_replication_role = origin`);
    const fits = (await run(q)).body;
    expect([fits.rows.length, fits.groups, fits.total.values[0], fits.others.groups]).toEqual([500, 5_000, 500_000, 4_500]);
    await kit.pg.exec(`set session_replication_role = replica; delete from journal_lines where division like 'D10%'; delete from journal_entries where seq > 100000; set session_replication_role = origin`);
  }, 60_000);
});

describe('the rest of a company’s work', () => {
  let w: Awaited<ReturnType<typeof work>>;
  beforeAll(async () => { w = await work(kit, A); }, 60_000);
  const all = { period: { preset: 'all' } };
  const lines = async (body: object) => { const r = await run({ ...all, ...body }); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body; };
  it('hours by person, requests, deals and pay', async () => {
    const time = await lines({ dataset: 'time', groupBy: ['person', 'billable'], measures: ['hours', 'billed'], sort: { by: 'person', direction: 'up' } });
    expect(time.rows.map((r: { labels: string[]; values: number[] }) => [...r.labels, ...r.values])).toEqual([['amina', 'Not billed', 1.25, 0], ['amina', 'Can be billed', 3, 0], [expect.any(String), 'Can be billed', 4.5, 2.5]]);
    expect(time.total.values).toEqual([8.75, 2.5]);
    const asked = await lines({ dataset: 'requests', groupBy: ['client'], measures: ['count', 'hours'], sort: { by: 'client', direction: 'up' } });
    expect(asked.rows.map((r: { labels: string[]; values: number[] }) => [...r.labels, ...r.values])).toEqual([['Alpha Clinic', 1, 1.5], ['Alpha School', 1, 0], ['None given', 1, 0]]);
    const deals = await lines({ dataset: 'deals', groupBy: ['outcome'], measures: ['value', 'count'] });
    expect(deals.rows.map((r: { labels: string[]; values: number[] }) => [...r.labels, ...r.values])).toEqual([['Open', 10_333_334, 2], ['Won', 1_000_000, 1]]);
    const pay = await lines({ dataset: 'payroll', groupBy: ['division'], measures: ['gross', 'deductions', 'net'] });
    expect(pay.rows.map((r: { labels: string[]; values: number[] }) => [r.labels[0], r.values[0]])).toEqual([['Digital', 16_000_050], ['None given', 9_000_075]]);
    for (const r of [...pay.rows.map((x: { values: number[] }) => x.values), pay.total.values]) expect(r[0] - r[1]).toBe(r[2]);
  });
  it('a quantity has a total for one item, and none over several: on the page and in the file', async () => {
    const q = { dataset: 'stock', groupBy: ['item'], measures: ['quantity', 'value'] };
    const r = await lines({ ...q, sort: { by: 'item', direction: 'up' } });
    expect(r.rows.map((x: { labels: string[]; values: number[] }) => [x.labels[0], x.values[0]])).toEqual([['Cable', 12.5], ['Router', 4]]);
    expect(r.total.values).toEqual([null, 125_000 + 2_800_000]);
    expect((await lines({ ...q, top: 1 })).others.values[0]).toBeNull();
    const one = await lines({ ...q, groupBy: ['location'], filters: [{ field: 'item', op: 'is', value: w.router }] });
    expect(one.total.values).toEqual([4, 2_800_000]);
    expect((await run({ ...all, ...q, groupBy: ['location'] })).status).toBe(400);
    const file = await kit.app.inject({ method: 'POST', url: `${A.base}/built-reports/export`, payload: { report: { ...all, ...q } }, headers: { cookie: `${SESSION}=${A.c.cookie}` } });
    expect(file.statusCode).toBe(200);
    expect(file.body.trim().split(/\r?\n/).at(-1)).toBe('"Total",,29250');
  });
  it('the page’s six first reports run, and every picture comes to its table’s total', async () => {
    for (const s of STARTS) { const r = await run(s.choices); expect(r.status, s.words).toBe(200); expect(r.body.rows.length, s.words).toBeGreaterThan(0); }
    let pictures = 0;
    for (const set of CATALOGUE.values()) {
      for (const g of set.fields.keys()) {
        for (const m of set.measures.values()) {
          const r = (await lines({ dataset: set.key, groupBy: m.within && m.within !== g ? [g, m.within] : [g], measures: [m.key], compare: 'none' })) as BuiltReport;
          const b = barsOf(r);
          if (!b) { expect(r.total.values[0] === null || !r.rows.length, `${set.key} ${g} ${m.key}`).toBe(true); continue; }
          pictures++;
          expect(Math.round((b.bars.reduce((a, x) => a + x.value, 0) + (b.rest?.value ?? 0)) * 1000) / 1000, `${set.key} ${g} ${m.key}`).toBe(r.total.values[0]);
        }
      }
    }
    expect(pictures).toBeGreaterThan(80);
  }, 60_000);
  it('what is behind a line leads to its own page', async () => {
    const at = async (dataset: string, groupBy: string, measure: string, key: string | null) => { kit.clock.ms += 2_100; return (await A.c.post(`${A.base}/built-reports/behind`, { report: { dataset, groupBy: [groupBy], measures: [measure], ...all }, keys: [key] })).body; };
    expect(await at('time', 'project', 'hours', w.audit)).toMatchObject({ count: 1, total: 3, items: [{ day: '2026-11-30', words: 'amina', amount: 3, link: { kind: 'project', id: w.audit } }] });
    expect(await at('requests', 'client', 'count', A.clinic)).toMatchObject({ count: 1, items: [{ words: 'Alpha Clinic', link: { kind: 'request', id: w.down } }] });
    expect(await at('deals', 'division', 'value', 'Digital')).toMatchObject({ count: 1, total: 1_000_000, items: [{ number: 'Won', words: 'Clinic website', link: { kind: 'deal' } }] });
    expect(await at('stock', 'item', 'quantity', w.router)).toMatchObject({ count: 3, total: 4, items: [{ number: 'RTR-1', words: 'Router' }, {}, {}] });
    expect(await at('payroll', 'division', 'gross', 'Digital')).toMatchObject({ count: 1, total: 16_000_050, items: [{ number: '2026-11', words: 'Digital', link: { kind: 'pay_run', id: w.payRun } }] });
  });
});

describe('who sees what', () => {
  const grantsOf = (role: string) => new Set(SYSTEM_ROLES.find((r) => r.name === role)!.grants.map((g) => g.join(':')));
  it('each standard role runs the sets it may, and gets exactly the owner’s figures; else it is refused', async () => {
    for (const set of CATALOGUE.values()) {
      const body = { dataset: set.key, groupBy: [set.start.groupBy], measures: [...set.measures.keys()].slice(0, 5), period: { preset: 'all' } };
      const own = await run(body);
      expect(own.status, set.key).toBe(200);
      for (const [role, c] of people) {
        const r = await run(body, c);
        const may = needsOf(set, body.measures.map((m) => set.measures.get(m)!)).every((n) => grantsOf(role).has(n));
        expect(r.status, `${role} ${set.key}`).toBe(may ? 200 : 403);
        if (may) expect(r.body, `${role} ${set.key}`).toEqual(own.body);
        else expect(Object.keys(r.body)).toEqual(['error']);
      }
    }
  }, 60_000);
  it('a column that needs more is refused wherever it is used, and isn’t offered', async () => {
    const reader = await holding(kit, A.companyId, 'alpha.co.ke', 'Reads the books', ['reports:view']);
    const q = (o: object) => ({ dataset: 'ledger', measures: ['net'], period: { preset: 'all' }, ...o });
    expect((await run(q({}), reader.c)).status).toBe(200);
    for (const o of [{ groupBy: ['claimed_by'] }, { filters: [{ field: 'claimed_by', op: 'is_empty' }] }, { filters: [{ field: 'claimed_by', op: 'is', value: 'amina' }] }]) expect((await run(q(o), reader.c)).status).toBe(403);
    const offered = (await reader.c.get(`${A.base}/built-reports/catalogue`)).body;
    expect(offered.sets.map((s: { key: string }) => s.key)).toEqual(['ledger']);
    expect(JSON.stringify(offered)).not.toContain('claimed_by');
    expect((await reader.c.get(`${A.base}/built-reports/choices?dataset=ledger&field=claimed_by`)).status).toBe(403);
    expect((await run(q({ groupBy: ['claimed_by'], filters: [{ field: 'claimed_by', op: 'is_not', value: 'nobody' }, { field: 'type', op: 'is', value: 'expense' }] }))).body.rows).toContainEqual({ keys: ['amina'], labels: ['amina'], values: [150_000], before: null });
  });
  it('another company’s ids find nothing, and say nothing', async () => {
    const theirs = (await run(ask({ filters: [{ field: 'client', op: 'is', value: B.clinic }] }))).body;
    const none = (await run(ask({ filters: [{ field: 'client', op: 'is', value: '00000000-0000-4000-8000-000000000000' }] }))).body;
    expect(theirs.total.values).toEqual([0]);
    expect(JSON.stringify(theirs).replaceAll(B.clinic, 'x')).toBe(JSON.stringify(none).replaceAll('00000000-0000-4000-8000-000000000000', 'x'));
    expect((await run(ask(), A.c, B.base)).status).toBe(404);
    expect((await run(ask({ measures: ['after_credits'] }), B.c, B.base)).body.total.values).toEqual([57_000_000]);
  });
  it('a grant taken away between the two looks is a refusal, never an empty report', async () => {
    const p = await holding(kit, A.companyId, 'alpha.co.ke', 'Loses it', ['reports:view', 'bills:view']);
    const real = kit.deps.db.run;
    try {
      kit.deps.db.run = async (role, ctx, fn) => {
        if (role === 'axyon_reports') await kit.pg.query(`delete from role_permissions where module = 'bills' and role_id = (select role_id from memberships where user_id = $1)`, [p.id]);
        return real(role, ctx, fn);
      };
      const r = await run({ dataset: 'bills', groupBy: ['supplier'], measures: ['net'], period: { preset: 'all' } }, p.c);
      expect([r.status, r.body]).toEqual([403, { error: { code: 'FORBIDDEN', message: 'Your role no longer shows you this. Ask your company admin.' } }]);
    } finally { kit.deps.db.run = real; }
  });
});

describe('choosing something to look for', () => {
  const get = async (q: string, c: Client = A.c) => { kit.clock.ms += 2_000; return c.get(`${A.base}/built-reports/choices?${q}`); };
  it('gives names of this company, found by part of one, with % and _ as plain letters', async () => {
    expect((await get('dataset=invoices&field=client')).body).toEqual({ items: [{ value: A.clinic, label: 'Alpha Clinic' }, { value: A.school, label: 'Alpha School' }], more: false });
    expect((await get('dataset=invoices&field=client&q=cLiN')).body.items).toHaveLength(1);
    for (const q of ['%25', '_', '%5C', '%25%27', 'Beta']) expect((await get(`dataset=invoices&field=client&q=${q}`)).body.items, q).toEqual([]);
    expect((await get('dataset=invoices&field=status&q=paid')).body.items).toEqual([{ value: 'issued', label: 'Unpaid' }, { value: 'part_paid', label: 'Part paid' }, { value: 'paid', label: 'Paid' }]);
  });
  it('is for a column on the list, and whoever may see it', async () => {
    for (const q of ['', 'dataset=invoices', 'dataset=invoices&field=month', 'dataset=invoices&field=net', 'dataset=x&field=client', 'dataset=invoices&field=constructor', 'dataset=invoices&field=client&field=status']) expect((await get(q)).status, q).toBe(400);
    expect((await get('dataset=invoices&field=client', people.get('Sales')!)).status).toBe(403);
    expect((await get('dataset=invoices&field=client&q=%00')).status).toBe(400);
  });
});

describe('what is refused, and in what words', () => {
  it('the permission comes first, then the report; an error never says what was sent', async () => {
    const bad = { dataset: 'invoices; drop', measures: ['x'], period: {} };
    expect((await run(bad, people.get('Employee')!)).status).toBe(403);
    const r = await run(bad);
    expect([r.status, r.body.error.code, JSON.stringify(r.body).includes('drop')]).toEqual([400, 'NOT_IN_CATALOGUE', false]);
    expect((await run({ ...ask(), pad: 'x'.repeat(17_000) })).status).toBe(413);
  });
  it('one that takes too long, and one whose figures are too large, in plain words', async () => {
    const real = kit.deps.db.run;
    const fails = async (code: string) => {
      kit.deps.db.run = async (role, ctx, fn) => { if (role === 'axyon_reports') throw Object.assign(new Error('canceling statement: select secret'), { code }); return real(role, ctx, fn); };
      try { return await run(ask()); } finally { kit.deps.db.run = real; }
    };
    for (const code of ['57014', '25P04', '25P03', '55P03']) {
      const r = await fails(code);
      expect([r.status, r.body.error.code, JSON.stringify(r.body).includes('secret')]).toEqual([422, 'REPORT_TOO_SLOW', false]);
    }
    expect((await fails('XX000')).status).toBe(500);
  });
  it('more than 30 a minute, each person by themselves', async () => {
    const c = people.get('Viewer')!;
    kit.clock.ms += 120_000;
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push((await c.post(`${A.base}/built-reports/run`, ask({ groupBy: [] }))).status);
    expect(codes.filter((x) => x === 200)).toHaveLength(30);
    expect(codes.slice(30)).toEqual([429, 429]);
    expect((await run(ask())).status).toBe(200);
  });
});

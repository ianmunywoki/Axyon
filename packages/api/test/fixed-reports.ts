import type { Deps } from '../src/deps.js';
import { runReport } from '../src/services/built-reports.js';
import { agedReceivables, balanceSheet, cashFlow, profitAndLossReport, trialBalance } from '../src/services/reports.js';
import { pipeline } from '../src/services/crm.js';
import { listRequests } from '../src/services/desk.js';
import { getPayRun, listPayRuns } from '../src/services/payroll.js';
import { TIME_BY_PERSON_DAYS, timeByPerson } from '../src/services/projects.js';
import { listStockItems } from '../src/services/stock.js';
import { listInvoices, invoiceSummary } from '../src/services/invoicing.js';
import { listPayments } from '../src/services/money-in.js';
import { spendSummary } from '../src/services/bills.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { readReport } from '../src/services/report-compiler.js';
import { reportSlots } from '../src/services/report-slots.js';
import { kenyaDate } from '../src/services/validate.js';
import type { Sql } from '../src/db.js';

/**
 * Every figure a built report can give, beside the page that gives it today. Answers what differs, in words;
 * nothing when all agree to the cent. Used on the embedded database (built-equals-fixed.test.ts) and on
 * PostgreSQL (built-equals-fixed.race.test.ts).
 */
type Per = { from: string; to: string };
/** To three places: hours and quantities have decimals. */
const sum = (xs: (number | null)[]) => Math.round(xs.reduce<number>((a, b) => a + b!, 0) * 1000) / 1000;
const tidy = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0).sort(([a], [b]) => (a < b ? -1 : 1)));

export async function builtAgainstFixed(deps: Deps, companyId: string, userId: string, periods: Per[], documents = true): Promise<{ differ: string[]; checked: number }> {
  const fixed = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const actor = await fixed(async (_s, a) => a);
  const goods = actor.can('inventory', 'view');
  const slots = reportSlots(1);
  const run = (d: object) => runReport({ deps, slots, actor }, readReport({ compare: 'none', ...d }), 5_000);
  const differ: string[] = [];
  let checked = 0;
  const same = (what: string, built: unknown, page: unknown) => { checked++; const [a, b] = [JSON.stringify(built), JSON.stringify(page)]; if (a !== b) differ.push(`${what}\n  built ${a.slice(0, 900)}\n  page  ${b.slice(0, 900)}`); };
  const by = async (d: object, value = 0) => { const r = await run(d); return tidy(new Map(r.rows.map((x) => [x.keys.map((k) => k ?? '-').join(' '), x.values[value]!]))); };
  const today = kenyaDate(deps.now());

  for (const p of periods) {
    const at = `${p.from} to ${p.to}`;
    // The books, account by account: the trial balance.
    const tb = await fixed((s, a) => trialBalance(s, deps, a, p));
    const l = await run({ dataset: 'ledger', groupBy: ['account'], measures: ['debit', 'credit', 'net'], period: p, sort: { by: 'account', direction: 'up' } });
    same(`${at}: trial balance`, l.rows.map((r) => [r.keys[0], r.labels[0], r.values[0], r.values[1]]), tb.lines.filter((x) => x.debit || x.credit).map((x) => [x.code, `${x.code} ${x.name}`, x.debit, x.credit]));
    same(`${at}: debits and credits`, l.total.values, [tb.totals.periodDebit, tb.totals.periodCredit, 0]);
    // Profit and loss, whole, by division, and against both comparisons.
    const signed = (k: string) => (k === 'revenue' || k === 'otherIncome' ? 1 : -1);
    const plOf = async (division: string | null | undefined, compare: 'none' | 'previous' | 'last_year') => fixed((s, a) => profitAndLossReport(s, deps, a, { ...p, compare, ...(division ? { division } : {}) }));
    const divisions = (await run({ dataset: 'ledger', groupBy: ['division'], measures: ['debit', 'credit'], period: { preset: 'all' } })).rows.map((r) => r.keys[0]).filter((d) => d !== null);
    for (const compare of ['none', 'previous', 'last_year'] as const) {
      for (const division of [undefined, ...(compare === 'none' ? divisions : [])]) {
        const pl = await plOf(division, compare);
        const r = await run({ dataset: 'ledger', groupBy: ['section', 'account'], measures: ['profit'], period: p, compare, filters: [{ field: 'type', op: 'one_of', value: ['revenue', 'expense'] }, ...(division ? [{ field: 'division', op: 'is', value: division }] : [])] });
        const now = new Map<string, number>(); const before = new Map<string, number>();
        for (const s of pl.sections) for (const a of s.accounts) { now.set(`${s.key} ${a.code}`, signed(s.key) * a.amount); if (pl.compare) before.set(`${s.key} ${a.code}`, signed(s.key) * (a.compare ?? 0)); }
        same(`${at}: profit and loss, ${division ?? 'whole'}, ${compare}`, tidy(new Map(r.rows.map((x) => [x.keys.join(' '), x.values[0]!]))), tidy(now));
        same(`${at}: profit, ${division ?? 'whole'}, ${compare}`, [r.total.values[0], r.total.before?.[0] ?? null], [pl.totals.profitAfterTax, pl.compareTotals?.profitAfterTax ?? null]);
        if (pl.compare) { same(`${at}: what it is compared with`, r.dates.compare, pl.compare); same(`${at}: compared, ${compare}`, tidy(new Map(r.rows.map((x) => [x.keys.join(' '), x.before![0]!]))), tidy(before)); }
      }
    }
    // Income by division as the page's own table has it.
    const pl = await plOf(undefined, 'none');
    same(`${at}: income by division`, await by({ dataset: 'ledger', groupBy: ['division'], measures: ['profit'], period: p, filters: [{ field: 'section', op: 'is', value: 'revenue' }, { field: 'division', op: 'one_of', value: divisions.length ? divisions : ['-'] }] }), tidy(new Map(pl.byDivision.map((d) => [d.key, d.revenue]))));
    // The balance sheet: everything up to a day, line by line.
    const bs = await fixed((s, a) => balanceSheet(s, deps, a, { asOf: p.to }));
    const lines = new Map<string, number>();
    for (const [g, sign] of [[bs.assets, 1], [bs.liabilities, -1], [bs.equity, -1]] as const) for (const x of g) if (x.accounts.length) lines.set(x.line, (lines.get(x.line) ?? 0) + sign * x.total);
    const upTo = { from: `${Number(p.to.slice(0, 4)) - 4}-12-31`, to: p.to };
    const own = ['asset', 'liability', 'equity'];
    same(`${at}: balance sheet`, await by({ dataset: 'ledger', groupBy: ['statement_line'], measures: ['net'], period: upTo, filters: [{ field: 'type', op: 'one_of', value: own }] }), tidy(lines));
    // Money held, month by month.
    const cf = await fixed((s, a) => cashFlow(s, deps, a, p));
    const codes = cf.accounts.map((a) => a.code);
    same(`${at}: cash flow`, await by({ dataset: 'ledger', groupBy: ['month'], measures: ['net'], period: p, filters: [{ field: 'account', op: 'one_of', value: codes }] }), tidy(new Map(cf.months.map((m) => [m.month, m.net]))));
    // Sales after credit notes are the books' income from invoices and credit notes, each month.
    if (documents) same(`${at}: sales and the books`, await by({ dataset: 'invoices', groupBy: ['month'], measures: ['after_credits'], period: p }), await by({ dataset: 'ledger', groupBy: ['month'], measures: ['income'], period: p, filters: [{ field: 'source', op: 'one_of', value: ['invoice', 'credit_note'] }] }));

    // Hours by person, as the projects page adds them up.
    if (documents && (Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 < TIME_BY_PERSON_DAYS) {
      const people = await fixed((s, a) => timeByPerson(s, a, p));
      same(`${at}: time by person`, await by({ dataset: 'time', groupBy: ['person'], measures: ['hours'], period: p }), tidy(new Map(people.map((x) => [x.userId, x.hours]))));
      same(`${at}: time to bill, by person`, await by({ dataset: 'time', groupBy: ['person'], measures: ['hours'], period: p, filters: [{ field: 'billable', op: 'is', value: 'yes' }] }), tidy(new Map(people.map((x) => [x.userId, x.billableHours]))));
    }

    // A report agrees with itself.
    for (const [set, m] of [['ledger', 'debit'], ...(documents ? [['invoices', 'gross'], ['money_in', 'amount'], ['bills', 'gross'], ['time', 'hours'], ['requests', 'hours'], ['deals', 'value'], ...(goods ? [['stock', 'value']] : []), ['payroll', 'gross']] : [])] as [string, string][]) {
      const d = { dataset: set, measures: [m], period: p };
      const field = { ledger: 'source', invoices: 'client', money_in: 'channel', bills: 'supplier', time: 'person', requests: 'client', deals: 'stage', stock: 'item', payroll: 'division' }[set]!;
      const whole = (await run({ ...d, groupBy: [] })).total.values[0]!;
      const one = await run({ ...d, groupBy: [field] });
      const two = await run({ ...d, groupBy: [field, 'month'] });
      const top = await run({ ...d, groupBy: [field, 'month'], top: 2 });
      same(`${at}: ${set}, one whole however it is grouped`, [sum(one.rows.map((r) => r.values[0]!)), one.total.values[0], sum(two.rows.map((r) => r.values[0]!)), sum([...top.rows.map((r) => r.values[0]!), top.others?.values[0] ?? 0])], [whole, whole, whole, whole]);
      if (one.rows[0]?.keys[0]) {
        const v = one.rows[0].keys[0];
        const part = async (op: string) => (await run({ ...d, groupBy: [], filters: [{ field, op, value: v }] })).total.values[0]!;
        same(`${at}: ${set}, is and is not`, sum([await part('is'), await part('is_not')]), whole);
      }
      if (p.from < p.to) {
        const mid = new Date((Date.parse(p.from) + Date.parse(p.to)) / 2).toISOString().slice(0, 10);
        const next = new Date(Date.parse(mid) + 86_400_000).toISOString().slice(0, 10);
        const half = async (x: Per) => (x.from > x.to ? 0 : (await run({ ...d, groupBy: [], period: x })).total.values[0]!);
        same(`${at}: ${set}, two halves`, sum([await half({ from: p.from, to: mid }), await half({ from: next, to: p.to })]), whole);
      }
    }
  }
  if (!documents) return { differ, checked };

  const all = { period: { preset: 'all' } };
  const [aged, inv, list] = await fixed(async (s, a) => [await agedReceivables(s, deps, a), await invoiceSummary(s, deps, a), await listInvoices(s, deps, a, { status: 'open', limit: 2_000 })] as const);
  const owed = await run({ dataset: 'invoices', groupBy: ['client'], measures: ['owed', 'count'], ...all });
  same('owed, and the invoice list', [owed.total.values, tidy(new Map(owed.rows.map((r) => [r.keys[0]!, r.values[0]!])))], [[inv.owed, inv.invoices], tidy(list.reduce((m, i) => m.set(i.clientId ?? i.client, (m.get(i.clientId ?? i.client) ?? 0) + i.outstanding), new Map<string, number>()))]);
  same('owed, and money owed by age', [owed.total.values[0], tidy(new Map(owed.rows.map((r) => [r.keys[0]!, r.values[0]!])))], [aged.total, tidy(new Map(aged.clients.map((c) => [c.clientId ?? c.name, c.total])))]);
  const pay = await fixed((s, a) => listPayments(s, deps, a));
  const month = { from: new Date(Date.parse(today) - 29 * 86_400_000).toISOString().slice(0, 10), to: today };
  same('money in, the last 30 days', (await run({ dataset: 'money_in', measures: ['amount'], period: month })).total.values[0], pay.last30);
  if (!pay.truncated) {
    const live = pay.items.filter((i) => !i.reversed);
    same('money in, every payment', (await run({ dataset: 'money_in', measures: ['amount', 'count', 'withheld'], ...all })).total.values, [sum(live.map((i) => i.amount)), live.length, sum(live.map((i) => i.withheld))]);
    same('money in, by how it was paid', await by({ dataset: 'money_in', groupBy: ['channel'], measures: ['amount'], ...all }), tidy(live.reduce((m, i) => m.set(i.channel, (m.get(i.channel) ?? 0) + i.amount), new Map<string, number>())));
  }
  const spend = await fixed((s, a) => spendSummary(s, deps, a));
  same('bills still to pay', [(await run({ dataset: 'bills', measures: ['owed'], ...all })).total.values[0], (await run({ dataset: 'bills', measures: ['gross', 'count'], filters: [{ field: 'status', op: 'is', value: 'unpaid' }], ...all })).total.values], [spend.owed, [spend.owedGross, spend.unpaid]]);

  const pipe = await fixed((s, a) => pipeline(s, deps, a));
  const deals = await run({ dataset: 'deals', groupBy: ['stage'], measures: ['value', 'count', 'likely'], ...all });
  const stages = [...pipe.totals].filter((t) => t.count).map((t) => [t.stageId, t.value, t.count, t.weighted]).sort();
  same('deals, and the pipeline', deals.rows.map((r) => [r.keys[0]!, ...r.values]).sort(), stages);
  const asked = await fixed(async (s, a) => {
    const lists = [...(await listRequests(s, a, { show: 'open' })).requests, ...(await listRequests(s, a, { show: 'closed' })).requests];
    const merged = new Set((await s.query<{ id: string }>(`select id from tickets where merged_into is not null`)).rows.map((r) => r.id));
    return lists.filter((r) => !merged.has(r.id));
  });
  same('requests, and their list', (await run({ dataset: 'requests', measures: ['count', 'late_reply', 'late_end'], ...all })).total.values, [asked.length, asked.filter((r) => r.missed.firstReply).length, asked.filter((r) => r.missed.resolution).length]);
  same('requests, by client', await by({ dataset: 'requests', groupBy: ['client'], measures: ['count'], ...all }), tidy(asked.reduce((m, r) => m.set(r.client?.id ?? '-', (m.get(r.client?.id ?? '-') ?? 0) + 1), new Map<string, number>())));
  if (goods) {
    const { items } = await fixed((s, a) => listStockItems(s, deps, a, { all: true }));
    same('stock, item by item: how many', await by({ dataset: 'stock', groupBy: ['item'], measures: ['quantity'], ...all }), tidy(new Map(items.map((i) => [i.id, i.onHand]))));
    same('stock, item by item: what it is worth', await by({ dataset: 'stock', groupBy: ['item'], measures: ['value'], ...all }), tidy(new Map(items.map((i) => [i.id, (i as { value?: number | null }).value ?? 0]))));
  }
  const runs = (await fixed((s, a) => listPayRuns(s, deps, a))).runs.filter((r) => r.status === 'approved');
  const paid = await run({ dataset: 'payroll', groupBy: ['month'], measures: ['gross', 'deductions', 'net', 'employer'], ...all });
  const pages: unknown[] = [];
  for (const r of [...runs].sort((a, b) => (a.period < b.period ? -1 : 1))) {
    const t = (await fixed((s, a) => getPayRun(s, deps, a, r.id))).totals;
    pages.push([r.period, t.gross, t.gross - t.netPay, t.netPay, t.nssfEmployer + t.housingLevyEmployer + t.nita]);
  }
  same('pay runs, month by month', paid.rows.map((r) => [r.keys[0], ...r.values]), pages);
  return { differ, checked };
}

/** A month, a part of one, a quarter, a year, over two years, an empty month, one day, and long. */
export const NINE: Per[] = [
  { from: '2026-11-01', to: '2026-11-30' }, { from: '2026-10-05', to: '2026-11-17' }, { from: '2026-07-01', to: '2026-09-30' }, { from: '2026-01-01', to: '2026-12-31' }, { from: '2025-06-15', to: '2026-10-20' },
  { from: '2020-02-01', to: '2020-02-29' }, { from: '2026-10-20', to: '2026-10-20' }, { from: '2026-12-01', to: '2026-12-10' }, { from: '2022-12-20', to: '2027-12-19' },
];

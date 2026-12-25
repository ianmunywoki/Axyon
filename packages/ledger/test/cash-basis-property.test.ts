import { describe, expect, it } from 'vitest';
import { cashPeriod, cashPosition } from '../src/cash-basis.js';
import { Ledger } from '../src/ledger.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import type { PostedEntry } from '../src/types.js';
import { random, MONEY, BANKS, PAYROLL, NON_CASH, isPaper, day, LAST, History } from './histories.js';

// The cash-basis rule over made-up histories (AP-026): invoices, part payments, tax withheld, too much
// paid, credits given and used, credit notes, refunds, bills, suppliers' credits and refunds, pay runs
// and what is owed from them (in several parts), petty cash, claims, journals, loans, transfers, opening
// balances and invoices brought forward, assets bought, made from a bill, depreciated and sold, stock
// received, billed, counted and sold, prepayments and their release, bad debts, and reversals of any of
// them, in any order.
//
// What must hold: (1) no document's line counts below nothing or past the whole of it, on any day;
// (2) periods add up; (3) once everything is settled, cash equals accrual, account by account and
// division by division, to the cent; (4) with every entry reversed, nothing is left; (5) accrual is
// the plain sum of the lines, as it always was.
//
// What is owed is worked out here from the bare journal, never from the code being tested.

const END = day(400);
type Totals = Record<string, number>;
const add = (t: Totals, k: string, v: number) => { t[k] = (t[k] ?? 0) + v; if (t[k] === 0) delete t[k]; };
/** The plain sum of the income and cost lines, by account and division. */
function accrual(l: Ledger, to = END, all = false): Totals {
  const t: Totals = {};
  for (const e of l.journal) if (e.date <= to && (all || !(isPaper(e) || (e.reversalOf && isPaper(l.entry(e.reversalOf)))))) for (const x of e.lines) if (x.account >= '4000' && (all || !NON_CASH.includes(x.account))) add(t, `${x.account} ${x.dimensions.division ?? ''}`, x.debit - x.credit);
  return t;
}
function cash(l: Ledger, to = END): Totals {
  const t: Totals = {};
  for (const x of cashPosition(l, to, MONEY).lines) add(t, `${x.account} ${x.dimensions.division ?? ''}`, x.net);
  return t;
}
/** Money that met an account with no document to name, straight from the journal. */
function looseMoney(l: Ledger, to = END, met = ['1100', '2000', '2010', '2150', '2030', '1130']): number {
  const isLoose = (e: PostedEntry) => e.source.type === 'journal' && !e.source.documentId && e.lines.length === 2 && e.lines.some((x) => met.includes(x.account));
  let v = 0;
  const standing = (e: PostedEntry) => !e.reversalOf && e.date <= to && !l.journal.some((x) => x.reversalOf === e.id && x.date <= to);
  for (const e of l.journal) if (isLoose(e) && standing(e)) for (const x of e.lines) if (BANKS.includes(x.account)) v += x.debit - x.credit;
  return v;
}

/**
 * (1) No line of a document counts below nothing or past the whole of it. An invoice undone while its
 * credit note stands is the one document that comes to less than nothing: it counts back at most what
 * the note credits.
 */
function assertNothingTwice(h: History, to: string) {
  const whole = new Map<string, number>();
  const credited = new Map<string, number>();
  const undone = new Set<string>();
  const put = (m: Map<string, number>, of: string, e: PostedEntry) => { for (const x of e.lines) if (x.account >= '4000') { const k = `${of} ${x.account} ${x.dimensions.division ?? ''}`; m.set(k, (m.get(k) ?? 0) + x.debit - x.credit); } };
  for (const e of h.l.journal) {
    const s = e.source;
    if (s.type === 'invoice' || s.type === 'bill' || (s.type === 'payroll' && !s.documentId)) put(whole, s.id, e);
    if ((s.type === 'credit_note' || s.type === 'journal') && s.documentId && !e.lines.some((x) => x.account === '6800')) put(credited, s.documentId, e);
    if (e.reversalOf && e.date <= to) undone.add(h.l.entry(e.reversalOf).source.id);
  }
  const ids = new Set(h.docs.map((d) => d.id));
  const counted = new Map<string, number>();
  for (const x of cashPosition(h.l, to, MONEY).lines) if (ids.has(x.of)) { const k = `${x.of} ${x.account} ${x.dimensions.division ?? ''}`; counted.set(k, (counted.get(k) ?? 0) + x.net); }
  for (const [k, v] of counted) {
    const most = undone.has(k.split(' ')[0]!) ? credited.get(k) ?? 0 : whole.get(k) ?? 0;
    if (v !== 0 && (Math.sign(v) !== Math.sign(most) || Math.abs(v) > Math.abs(most))) throw new Error(`${k} counts ${v} of ${most} on ${to}`);
  }
}

/**
 * (6) On any day, what a document counts is what was paid of it: to the cent when all of it is income or
 * cost (a pay run always is), and otherwise its proportion, give or take a cent a line. So is what was
 * paid on it for stock, and for a prepayment. What was paid beyond it, before it was made or after it was
 * undone, is money that can't be traced. Returns what the documents add to each, and how close it must be.
 */
function assertWhatWasPaid(h: History, to: string) {
  const back = new Map<string, string>();
  for (const e of h.l.journal) if (e.reversalOf) back.set(e.reversalOf, e.date);
  const noteOf = new Map<string, string>();
  for (const e of h.l.journal) if (e.source.type === 'credit_note') noteOf.set(e.source.id, e.source.documentId!);
  const naming = new Map<string, PostedEntry[]>();
  for (const e of h.l.journal) {
    if (e.reversalOf || e.date > to || (back.get(e.id) ?? '9') <= to || e.source.type === 'stock' || e.lines.some((x) => x.account === '6800')) continue;
    const s = e.source;
    const of = s.documentId ? noteOf.get(s.documentId) ?? s.documentId : s.id;
    naming.set(of, [...(naming.get(of) ?? []), e]);
  }
  const counted = new Map<string, number>();
  for (const x of cashPosition(h.l, to, MONEY).lines) counted.set(x.of, (counted.get(x.of) ?? 0) + x.net);
  const add = { loose: 0, stock: 0, within: 0 };
  for (const d of h.docs) {
    const side = d.kind === 'invoice' ? 1 : -1;
    const control = (c: string) => (d.kind === 'payroll' ? PAYROLL.includes(c) || c === '1120' : c === (side > 0 ? '1100' : '2000'));
    const part = (e: PostedEntry, of: (c: string) => boolean) => e.lines.reduce((a, x) => a + (of(x.account) ? x.debit - x.credit : 0), 0);
    let [gross, credited, settled, other, lines] = [0, 0, 0, 0, 0];
    const kinds = { income: (c: string) => c >= '4000', stock: (c: string) => c === '1200' || c === '2005', prepaid: (c: string) => c === '1130' };
    const says = { income: 0, stock: 0, prepaid: 0 };
    const takes = { income: 0, stock: 0, prepaid: 0 };
    for (const e of naming.get(d.id) ?? []) {
      const t = e.source.type;
      const v = side * part(e, control);
      const paper = t === 'invoice' || t === 'bill' || t === 'credit_note' || t === 'journal' || t === 'asset' || (t === 'payroll' && !e.source.documentId);
      if (!paper) { settled -= v; continue; }
      if (t === 'payroll') { gross += -part(e, control); settled += -part(e, (c) => c === '1120'); }
      else if (v >= 0) gross += v;
      else credited -= v;
      for (const k of ['income', 'stock', 'prepaid'] as const) {
        const x = part(e, kinds[k]);
        if (v >= 0) says[k] += x;
        else takes[k] -= x;
      }
      lines += e.lines.length;
      other += e.lines.filter((x) => x.account < '4000' && !control(x.account)).length;
    }
    const asked = gross - credited;
    const paid = Math.max(Math.min(0, asked), Math.min(settled, Math.max(gross, 0)));
    const due = (k: 'income' | 'stock' | 'prepaid') => {
      const all = says[k] - takes[k];
      if ((asked > 0 && paid <= asked) || (asked < 0 && paid < 0)) return (paid / asked) * all;
      return (asked > 0 ? all : 0) + (credited ? ((paid - Math.max(asked, 0)) / credited) * takes[k] : 0);
    };
    const got = counted.get(d.id) ?? 0;
    if (other === 0 ? got !== -side * paid && got + side * paid !== 0 : Math.abs(got - due('income')) > lines) {
      throw new Error(`${d.kind} ${d.id} counts ${got} of ${paid} paid on ${to}`);
    }
    add.loose += side * (settled - paid) - due('prepaid');
    add.stock += due('stock');
    if (other) add.within += lines;
  }
  return add;
}

describe('the cash-basis rule, over made-up histories', () => {
  const RUNS = Number(process.env.AXYON_CASH_RUNS ?? 300);
  it(`holds for ${RUNS} of them`, () => {
    const seen = new Map<string, number>();
    let [parts, mixed] = [0, 0];
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed);
      const h = new History(r);
      const steps = r.int(5, 70);
      for (let i = 0; i < steps; i++) h.step();
      const say = `seed ${seed}`;
      for (const e of h.l.journal) seen.set(e.source.type, (seen.get(e.source.type) ?? 0) + 1);

      // The cases the independent review found missing do turn up: a pay run paid in three parts or
      // more, and a credit note with VAT on an invoice that mixes rates.
      for (const d of h.docs) if (d.kind === 'payroll' && h.l.journal.filter((e) => e.source.type === 'payroll' && e.source.documentId === d.id).length >= 3) parts++;
      for (const e of h.l.journal) if (e.source.type === 'credit_note' && e.lines.some((x) => x.account === '2100')) {
        const rates = [...h.vatOf].filter(([k]) => k.startsWith(`${e.source.documentId}:`)).map(([, v]) => v);
        if (rates.includes('standard') && rates.some((v) => v !== 'standard')) mixed++;
      }

      // (1) and (2), part of the way through.
      const cuts = [day(-1), day(r.int(0, 100)), day(r.int(101, 200)), day(r.int(201, 300)), END];
      const pieces: Totals = {};
      for (let i = 1; i < cuts.length; i++) {
        assertNothingTwice(h, cuts[i]!);
        const paid = assertWhatWasPaid(h, cuts[i]!);
        const at = cashPosition(h.l, cuts[i]!, MONEY);
        const loose = at.untraced.reduce((a, u) => a + (u.side === 'in' ? u.amount : -u.amount), 0);
        expect(Math.abs(loose - paid.loose - looseMoney(h.l, cuts[i]!)), say).toBeLessThanOrEqual(paid.within);
        expect(Math.abs(at.stock - paid.stock + looseMoney(h.l, cuts[i]!, ['1200'])), say).toBeLessThanOrEqual(paid.within);
        const from = new Date(Date.parse(cuts[i - 1]!) + 86_400_000).toISOString().slice(0, 10);
        for (const x of cashPeriod(h.l, from, cuts[i]!, MONEY).lines) add(pieces, `${x.account} ${x.dimensions.division ?? ''}`, x.net);
      }
      expect(pieces, say).toEqual(cash(h.l));

      // (3) everything settled.
      h.settle();
      assertNothingTwice(h, END);
      expect(cash(h.l), say).toEqual(accrual(h.l));
      const u = cashPeriod(h.l, day(0), END, MONEY).untraced;
      const onBills = (codes: string[]) => h.l.journal.filter((e) => e.source.type === 'bill' || (e.reversalOf && h.l.entry(e.reversalOf).source.type === 'bill')).reduce((a, e) => a + e.lines.reduce((x, l) => x + (codes.includes(l.account) ? l.debit - l.credit : 0), 0), 0);
      expect(u.in - u.out - looseMoney(h.l) + onBills(['1130']) === 0, say).toBe(true);
      expect(u.entries.reduce((a, x) => a + (x.side === 'in' ? x.amount : 0), 0) === u.in, say).toBe(true);
      expect(cashPosition(h.l, END, MONEY).stock - onBills(['1200', '2005']) + looseMoney(h.l, END, ['1200']) === 0, say).toBe(true);

      // The report itself: the same totals and divisions, and (5) accrual as the plain sum.
      const all = { from: day(0), to: END };
      const p = profitAndLoss(h.l, { ...all, basis: 'cash', cashAccounts: MONEY });
      const sum = (t: Totals) => -Object.values(t).reduce((a, v) => a + v, 0);
      expect(p.profitAfterTax, say).toBe(sum(accrual(h.l)) + 0);
      expect(profitAndLoss(h.l, all).profitAfterTax, say).toBe(sum(accrual(h.l, END, true)) + 0);
      const revenue = (basis: 'cash' | 'accrual') => profitabilityBy(h.l, 'division', { ...all, basis, cashAccounts: MONEY }).map((d) => [d.key, d.margin] as const).sort();
      expect(revenue('cash'), say).toEqual(revenue('accrual'));

      // (4) everything undone.
      for (const e of [...h.l.journal]) if (!e.reversalOf && !h.l.isReversed(e.id)) h.undo(e, day(LAST + 10));
      const nothing = cashPosition(h.l, END, MONEY);
      expect([nothing.lines, nothing.untraced, nothing.stock === 0], say).toEqual([[], [], true]);
      expect(cash(h.l, day(LAST)), say).toEqual(cash(h.l, day(LAST + 9)));
    }
    expect([parts > RUNS / 20, mixed > RUNS / 10]).toEqual([true, true]);
    // Every kind of entry turned up, often.
    for (const t of ['invoice', 'receipt', 'bill', 'bill_payment', 'payroll', 'credit_note', 'refund', 'credit_applied', 'petty_cash', 'expense_claim', 'journal', 'transfer', 'settlement', 'opening', 'other_receipt', 'depreciation', 'asset', 'stock', 'reversal']) {
      expect(seen.get(t) ?? 0, t).toBeGreaterThan(RUNS / 10);
    }
  }, 120_000);
});

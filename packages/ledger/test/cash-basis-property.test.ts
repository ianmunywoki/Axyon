import { describe, expect, it } from 'vitest';
import { cashPeriod, cashPosition } from '../src/cash-basis.js';
import { KENYA_SERVICES_CHART } from '../src/chart/kenya-services.js';
import { Ledger } from '../src/ledger.js';
import { expenseClaimPaymentEntry, pettyCashTopUpEntry, pettyCashVoucherEntry } from '../src/petty-cash.js';
import { billEntry, creditNoteEntry, invoiceEntry, paystackSettlementEntry } from '../src/posting.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import { payrollEntry } from '../src/rules/kenya-payroll.js';
import type { Account, LineInput, PostedEntry, SourceType } from '../src/types.js';

// The cash-basis rule over made-up histories (AP-026): invoices, part payments, tax withheld, too much
// paid, credits given and used, credit notes, refunds, bills, suppliers' credits and refunds, pay runs
// and what is owed from them, petty cash, claims, journals, loans, transfers, opening balances, and
// reversals of any of them, in any order.
//
// What must hold: (1) no document's line counts below nothing or past the whole of it, on any day;
// (2) periods add up; (3) once everything is settled, cash equals accrual, account by account and
// division by division, to the cent; (4) with every entry reversed, nothing is left; (5) accrual is
// the plain sum of the lines, as it always was.
//
// What is owed is worked out here from the bare journal, never from the code being tested.

/** The same numbers every time for one seed. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { int, pick: <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!, chance: (p: number) => next() < p };
}
type R = ReturnType<typeof random>;

const CHART: Account[] = [...KENYA_SERVICES_CHART, { code: '1011', name: 'Second bank', type: 'asset', statementLine: 'Cash and cash equivalents' }];
const MONEY = new Set(['1011']);
const BANKS = ['1010', '1011', '1020', '1035'];
const INCOME = ['4000', '4010', '4020'];
const COSTS = ['5010', '6100', '6120', '6300', '6310'];
const DIVISIONS = ['Digital', 'Technology', 'Support'];
const PAYROLL = ['2010', '2120', '2125', '2127', '2130', '2135', '2140', '2145', '2150'];
/** Never on the cash basis, so left out of the accrual it is compared with. */
const NON_CASH = ['6700', '6800', '4520', '7020', '8000'];
const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
const LAST = 330;

class History {
  l = new Ledger({ companyId: 'c1', accounts: CHART });
  docs: { id: string; kind: 'invoice' | 'bill' | 'payroll' }[] = [];
  noted = new Map<string, number>();
  /** Money moved with no document to name, by the account it met: what the report must show apart. */
  loose = new Map<string, number>();
  n = 0;
  constructor(private r: R) {}
  id = () => `s${++this.n}`;
  /** In any order: a payment can be typed in before, or dated before, something it follows. */
  date = () => day(this.r.int(0, LAST - 30));
  /** A document is changed on its own day or later, as Axyon has it. */
  after = (e: PostedEntry) => { const d = this.date(); return d < e.date ? e.date : d; };
  post(type: SourceType, lines: LineInput[], documentId?: string, date = this.date()) {
    return this.l.post({ date, memo: type, preparedBy: 'u1', approvedBy: 'u2', source: { type, id: this.id(), ...(documentId ? { documentId } : {}) }, lines });
  }
  move(type: SourceType, debit: string, credit: string, amount: number, documentId?: string, date?: string) {
    return this.post(type, [{ account: debit, debit: amount }, { account: credit, credit: amount }], documentId, date);
  }
  /** What the bare journal says is still owed on a document (above zero), or has been paid too much. */
  owed(d: { id: string; kind: string }, account = d.kind === 'invoice' ? '1100' : '2000') {
    let v = 0;
    for (const e of this.l.journal) if (e.source.id === d.id || e.source.documentId === d.id) for (const x of e.lines) if (x.account === account) v += x.debit - x.credit;
    return d.kind === 'invoice' ? v : -v;
  }
  held() { return -this.l.balance('2025'); }

  step() {
    const { r } = this;
    const bank = () => r.pick(BANKS);
    const amount = () => r.int(1, 50_000_00);
    const doc = (kind: string) => { const of = this.docs.filter((d) => d.kind === kind); return of.length ? r.pick(of) : null; };
    const part = (of: number) => (r.chance(0.3) ? of : r.int(1, of));
    switch (r.int(0, 23)) {
      case 0: case 1: case 2: {
        const id = this.id();
        const lines = Array.from({ length: r.int(1, 4) }, () => ({ description: 'Work', net: amount(), vat: r.pick(['standard', 'standard', 'exempt', 'zero'] as const), revenueAccount: r.pick(INCOME), dimensions: { division: r.pick(DIVISIONS) } }));
        this.l.post(invoiceEntry({ id, number: id, date: this.date(), client: 'C1', preparedBy: 'u1', lines }));
        this.docs.push({ id, kind: 'invoice' });
        return;
      }
      case 3: case 4: {
        const id = this.id();
        const lines = Array.from({ length: r.int(1, 3) }, () => ({ description: 'Cost', net: amount(), vat: r.pick(['standard', 'exempt'] as const), expenseAccount: r.pick([...COSTS, '1500']), dimensions: { division: r.pick(DIVISIONS) } }));
        // Without KRA's number the VAT is part of the cost.
        this.l.post(billEntry({ id, date: this.date(), supplier: 'S', ...(r.chance(0.7) ? { supplierPin: 'P051234567B', etimsInvoiceNumber: 'K1' } : {}), supplierResident: true, wht: 'none', preparedBy: 'u1', lines }).entry);
        this.docs.push({ id, kind: 'bill' });
        return;
      }
      case 5: {
        const id = this.id();
        const [gross, paye, nssf, shif, levy, nita, helb, net] = [0, ...Array.from({ length: 7 }, () => r.int(0, 900_00))] as [number, number, number, number, number, number, number, number];
        const advances = r.chance(0.4) ? r.int(1, 500_00) : 0;
        void gross;
        this.l.post(payrollEntry({ id, period: '2026-03', date: this.date(), preparedBy: 'u1', totals: { gross: paye + nssf + shif + levy + helb + advances + net + 100, paye, nssfEmployee: nssf, nssfEmployer: nssf, nssfToScheme: r.int(0, nssf), shif, housingLevyEmployee: levy, housingLevyEmployer: levy, nita, helb, advances, otherDeductions: 0, netPay: net + 100 } }));
        if (advances) this.move('journal', '1120', bank(), advances);
        this.docs.push({ id, kind: 'payroll' });
        return;
      }
      case 6: case 7: case 8: {
        // A payment: part, whole, less tax withheld, or too much.
        const d = doc('invoice');
        const owed = d ? this.owed(d) : 0;
        if (!d || owed <= 0) return;
        const p = part(owed);
        const wht = r.chance(0.3) ? r.int(0, Math.floor(p / 20)) : 0;
        const excess = p === owed && r.chance(0.3) ? r.int(1, 5_000_00) : 0;
        this.post('receipt', [{ account: bank(), debit: p - wht + excess }, ...(wht ? [{ account: '1145', debit: wht }] : []), { account: '1100', credit: p }, ...(excess ? [{ account: '2025', credit: excess }] : [])], d.id);
        return;
      }
      case 9: case 10: {
        const d = doc('bill');
        const owed = d ? this.owed(d) : 0;
        if (!d || owed <= 0) return;
        const p = part(owed);
        const wht = r.chance(0.3) ? r.int(0, Math.floor(p / 20)) : 0;
        this.post('bill_payment', [{ account: '2000', debit: p }, { account: bank(), credit: p - wht }, ...(wht ? [{ account: '2110', credit: wht }] : [])], d.id);
        return;
      }
      case 11: {
        const d = doc('payroll');
        const account = r.pick(PAYROLL);
        const owed = d ? this.owed(d, account) : 0;
        if (d && owed > 0) this.move('payroll', account, bank(), part(owed), d.id);
        return;
      }
      case 12: case 13: {
        // A credit note for part of one line of an invoice, paid or not.
        const d = doc('invoice');
        const e = d && this.l.journal.find((x) => x.source.type === 'invoice' && x.source.id === d.id);
        if (!d || !e || this.l.isReversed(e.id)) return;
        const lines = e.lines.map((x, i) => ({ x, i, left: x.credit - (this.noted.get(`${d.id}:${i}`) ?? 0) })).filter(({ x, left }) => x.account >= '4000' && left > 0);
        if (!lines.length) return;
        const { x, i, left } = r.pick(lines);
        const net = part(left);
        const gross = e.lines.filter((y) => y.account === '1100').reduce((a, y) => a + y.debit, 0);
        const vat = e.lines.filter((y) => y.account === '2100').reduce((a, y) => a + y.credit, 0);
        this.noted.set(`${d.id}:${i}`, (this.noted.get(`${d.id}:${i}`) ?? 0) + net);
        // VAT at the invoice's own mix is beside the point: standard only when every line had it.
        const whole = Math.round(((gross - vat) * 16) / 100);
        this.l.post(creditNoteEntry({ id: this.id(), number: 'CN', date: this.after(e), client: 'C1', invoiceId: d.id, preparedBy: 'u1', lines: [{ description: 'Credit', net, vat: Math.abs(vat - whole) <= 4 && net < left ? 'standard' : 'exempt', revenueAccount: x.account, dimensions: x.dimensions }] }));
        return;
      }
      case 14: case 15: {
        // Money given back: named by the invoice, or by one of its credit notes; sometimes with nothing owed.
        const d = doc('invoice');
        if (!d) return;
        const paid = -this.owed(d);
        const a = paid > 0 ? part(paid) : r.chance(0.2) ? r.int(1, 1_000_00) : 0;
        const cn = this.l.journal.filter((e) => e.source.type === 'credit_note' && e.source.documentId === d.id);
        if (a > 0 && r.chance(0.2)) this.move('credit_applied', '1100', '2025', a, d.id);
        else if (a > 0 && cn.length && r.chance(0.4)) { const e = this.move('refund', '1100', bank(), a, r.pick(cn).source.id); this.byNote.set(e.id, d.id); }
        else if (a > 0) this.move('refund', '1100', bank(), a, d.id);
        return;
      }
      case 16: {
        // A client's credit: given back, or used on an invoice.
        const held = this.held();
        if (held <= 0) return;
        const d = doc('invoice');
        const owed = d ? this.owed(d) : 0;
        if (d && owed > 0 && r.chance(0.5)) this.move('credit_applied', '2025', '1100', Math.min(owed, part(held)), d.id);
        else this.move('refund', '2025', bank(), part(held));
        return;
      }
      case 17: {
        // A supplier's credit, or money back from one.
        const d = doc('bill');
        const e = d && this.l.journal.find((x) => x.source.type === 'bill' && x.source.id === d.id);
        if (!d || !e || this.l.isReversed(e.id)) return;
        const paid = -this.owed(d);
        if (paid > 0) this.move('refund', bank(), '2000', part(paid), d.id);
        else {
          const cost = e.lines.find((x) => COSTS.includes(x.account));
          const done = this.noted.get(d.id) ?? 0;
          if (!cost || cost.debit - done <= 0) return;
          const a = part(cost.debit - done);
          this.noted.set(d.id, done + a);
          this.post('journal', [{ account: '2000', debit: a }, { account: cost.account, credit: a, dimensions: cost.dimensions }], d.id, this.after(e));
        }
        return;
      }
      case 18: {
        const [i, a, cost] = [this.id(), amount(), r.pick(COSTS)];
        if (r.chance(0.5)) this.l.post(pettyCashVoucherEntry({ id: i, number: i, date: this.date(), box: 'B', payee: 'P', description: 'D', expenseAccount: cost, amount: a + 1_000, vat: r.int(0, 100), etimsInvoiceNumber: 'K', supplierPin: 'P051234567A', preparedBy: 'u1' }));
        else this.l.post(expenseClaimPaymentEntry({ id: i, number: i, date: this.date(), claimant: 'A', from: r.pick(['bank', 'mpesa', 'petty_cash'] as const), lines: [{ description: 'x', account: cost, amount: a }, { description: 'y', account: '6400', amount: amount() }], preparedBy: 'u1' }));
        return;
      }
      case 19: {
        const [b, a] = [bank(), amount()];
        const side = r.pick(DIVISIONS);
        if (r.chance(0.5)) this.post('journal', [{ account: r.pick(COSTS), debit: a, dimensions: { division: side } }, { account: b, credit: a }]);
        else this.post('other_receipt', [{ account: b, debit: a + 10 }, { account: '4590', credit: a }, { account: '2100', credit: 10 }]);
        return;
      }
      case 20: {
        // Never income or cost.
        const a = amount();
        const [debit, credit] = r.pick([['1010', '1011'], ['1010', '2300'], ['2300', '1010'], ['1010', '3000'], ['2400', '1020'], ['1500', '1010'], ['2105', '1010'], ['2110', '1010'], ['8000', '1010'], ['6700', '1505'], ['6800', '1105']] as const);
        this.move(debit === '6700' ? 'depreciation' : 'journal', debit, credit, a);
        return;
      }
      case 21: {
        if (r.chance(0.5)) this.l.post(pettyCashTopUpEntry({ id: this.id(), date: this.date(), box: 'B', from: 'bank', amount: amount(), preparedBy: 'u1' }));
        else if (r.chance(0.5)) this.l.post(paystackSettlementEntry({ id: this.id(), date: this.date(), gross: 1_000_00, fee: 29_00, net: 971_00, preparedBy: 'u1' }));
        else {
          const a = amount();
          this.post('opening', [{ account: '1010', debit: a }, { account: '1100', debit: 500 }, { account: '2000', credit: a - 1 }, { account: '3400', credit: 501 }].filter((x) => (x.debit ?? x.credit ?? 0) > 0));
        }
        return;
      }
      case 22: {
        // With no document to name.
        const [account, b, a] = [r.pick(['1100', '2000', '2010', '2150', '2030', '1130', '1200']), bank(), amount()];
        this.move('journal', ...((r.chance(0.5) ? [account, b] : [b, account]) as [string, string]), a);
        return;
      }
      default: {
        // Any entry undone, its document included.
        const open = this.l.journal.filter((e) => !e.reversalOf && !this.l.isReversed(e.id));
        // Never before the day of the entry itself: Axyon dates a reversal the same day or later.
        if (open.length) { const e = r.pick(open); this.undo(e, this.after(e)); }
      }
    }
  }
  byNote = new Map<string, string>();
  undo(e: PostedEntry, date: string) { this.l.reverse(e.id, { date, by: 'u1', reason: 'Undone' }); }

  /** Pay, or pay back, whatever the journal says is outstanding on every document. */
  settle() {
    for (const d of this.docs) {
      for (const account of d.kind === 'invoice' ? ['1100'] : d.kind === 'bill' ? ['2000'] : PAYROLL) {
        let owed = this.owed(d, account);
        // Refunds and their reversals that named a credit note are the invoice's too.
        if (d.kind === 'invoice') for (const e of this.l.journal) if (this.l.journal.some((c) => c.source.type === 'credit_note' && c.source.id === e.source.documentId && c.source.documentId === d.id)) for (const x of e.lines) if (x.account === '1100') owed += x.debit - x.credit;
        if (owed === 0) continue;
        const out = (d.kind === 'invoice') === (owed < 0);
        this.move(d.kind === 'invoice' ? (out ? 'refund' : 'receipt') : d.kind === 'bill' ? (out ? 'bill_payment' : 'refund') : 'payroll', out ? account : '1010', out ? '1010' : account, Math.abs(owed), d.id, day(LAST));
      }
    }
  }
}

const END = day(400);
type Totals = Record<string, number>;
const add = (t: Totals, k: string, v: number) => { t[k] = (t[k] ?? 0) + v; if (t[k] === 0) delete t[k]; };
/** The plain sum of the income and cost lines, by account and division. */
function accrual(l: Ledger, to = END, all = false): Totals {
  const t: Totals = {};
  for (const e of l.journal) if (e.date <= to) for (const x of e.lines) if (x.account >= '4000' && (all || !NON_CASH.includes(x.account))) add(t, `${x.account} ${x.dimensions.division ?? ''}`, x.debit - x.credit);
  return t;
}
function cash(l: Ledger, to = END): Totals {
  const t: Totals = {};
  for (const x of cashPosition(l, to, MONEY).lines) add(t, `${x.account} ${x.dimensions.division ?? ''}`, x.net);
  return t;
}
/** Money that met an account with no document to name, straight from the journal. */
function looseMoney(l: Ledger, to = END): number {
  const isLoose = (e: PostedEntry) => e.source.type === 'journal' && !e.source.documentId && e.lines.length === 2 && e.lines.some((x) => ['1100', '2000', '2010', '2150', '2030', '1130', '1200'].includes(x.account));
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
    if ((s.type === 'credit_note' || s.type === 'journal') && s.documentId) put(credited, s.documentId, e);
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
 * cost, and otherwise its proportion, give or take a cent a line. What was paid beyond it, before it
 * was made or after it was undone, is money that can't be traced.
 */
function assertWhatWasPaid(h: History, to: string) {
  const back = new Map<string, string>();
  for (const e of h.l.journal) if (e.reversalOf) back.set(e.reversalOf, e.date);
  const noteOf = new Map<string, string>();
  for (const e of h.l.journal) if (e.source.type === 'credit_note') noteOf.set(e.source.id, e.source.documentId!);
  const position = cashPosition(h.l, to, MONEY);
  const counted = new Map<string, number>();
  for (const x of position.lines) counted.set(x.of, (counted.get(x.of) ?? 0) + x.net);
  let beyond = 0;
  for (const d of h.docs) {
    if (d.kind === 'payroll') continue;
    const side = d.kind === 'invoice' ? 1 : -1;
    let [gross, credited, settled, other, lines, says, takes] = [0, 0, 0, 0, 0, 0, 0];
    for (const e of h.l.journal) {
      if (e.reversalOf || e.date > to || (back.get(e.id) ?? '9') <= to) continue;
      const s = e.source;
      const names = s.documentId ? noteOf.get(s.documentId) ?? s.documentId : s.id;
      if (names !== d.id) continue;
      const v = side * e.lines.reduce((a, x) => a + (x.account === (side > 0 ? '1100' : '2000') ? x.debit - x.credit : 0), 0);
      const paper = s.type === 'invoice' || s.type === 'bill' || s.type === 'credit_note' || s.type === 'journal';
      if (!paper) settled -= v;
      else if (v > 0) gross += v;
      else credited -= v;
      const income = -side * e.lines.reduce((a, x) => a + (x.account >= '4000' ? x.debit - x.credit : 0), 0);
      if (paper) { if (v > 0) says += income; else takes -= income; lines += e.lines.length; other += e.lines.filter((x) => x.account < '4000' && x.account !== '1100' && x.account !== '2000').length; }
    }
    const paid = Math.max(Math.min(0, gross - credited), Math.min(settled, Math.max(gross, 0)));
    beyond += side * (settled - paid);
    const got = -side * (counted.get(d.id) ?? 0);
    const asked = gross - credited;
    const due = asked > 0 && paid <= asked ? (paid / asked) * (says - takes) : asked < 0 && paid < 0 ? (paid / asked) * (says - takes) : (asked > 0 ? says - takes : 0) + (credited ? ((paid - Math.max(asked, 0)) / credited) * takes : 0);
    if (other === 0 ? got !== paid : Math.abs(got - due) > lines) {
      throw new Error(`${d.id} counts ${got} of ${paid} paid on ${to}`);
    }
  }
  return beyond;
}

describe('the cash-basis rule, over made-up histories', () => {
  const RUNS = Number(process.env.AXYON_CASH_RUNS ?? 300);
  it(`holds for ${RUNS} of them`, () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed);
      const h = new History(r);
      const steps = r.int(5, 70);
      for (let i = 0; i < steps; i++) h.step();
      const say = `seed ${seed}`;
      for (const e of h.l.journal) seen.set(e.source.type, (seen.get(e.source.type) ?? 0) + 1);

      // (1) and (2), part of the way through.
      const cuts = [day(-1), day(r.int(0, 100)), day(r.int(101, 200)), day(r.int(201, 300)), END];
      const pieces: Totals = {};
      for (let i = 1; i < cuts.length; i++) {
        assertNothingTwice(h, cuts[i]!);
        // Pay runs apart: what is paid on one before it is dated is not in this sum.
        const run = h.l.journal.some((e) => e.source.type === 'payroll' && e.source.documentId);
        const loose = -[...cashPosition(h.l, cuts[i]!, MONEY).untraced.values()].reduce((a, v) => a + v, 0);
        const beyond = assertWhatWasPaid(h, cuts[i]!);
        if (!run) expect(loose - beyond - looseMoney(h.l, cuts[i]!) === 0, say).toBe(true);
        const from = new Date(Date.parse(cuts[i - 1]!) + 86_400_000).toISOString().slice(0, 10);
        for (const x of cashPeriod(h.l, from, cuts[i]!, MONEY).lines) add(pieces, `${x.account} ${x.dimensions.division ?? ''}`, x.net);
      }
      expect(pieces, say).toEqual(cash(h.l));

      // (3) everything settled.
      h.settle();
      assertNothingTwice(h, END);
      expect(cash(h.l), say).toEqual(accrual(h.l));
      const u = cashPeriod(h.l, day(0), END, MONEY).untraced;
      expect(u.in - u.out, say).toBe(looseMoney(h.l));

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
      expect([nothing.lines, [...nothing.untraced.values()].filter(Boolean)], say).toEqual([[], []]);
      expect(cash(h.l, day(LAST)), say).toEqual(cash(h.l, day(LAST + 9)));
    }
    // Every kind of entry turned up, often.
    for (const t of ['invoice', 'receipt', 'bill', 'bill_payment', 'payroll', 'credit_note', 'refund', 'credit_applied', 'petty_cash', 'expense_claim', 'journal', 'transfer', 'settlement', 'opening', 'other_receipt', 'depreciation', 'reversal']) {
      expect(seen.get(t) ?? 0, t).toBeGreaterThan(RUNS / 10);
    }
  }, 120_000);
});

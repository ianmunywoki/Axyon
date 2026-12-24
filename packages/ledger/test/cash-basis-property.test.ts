import { describe, expect, it } from 'vitest';
import { cashPeriod, cashPosition } from '../src/cash-basis.js';
import { KENYA_SERVICES_CHART } from '../src/chart/kenya-services.js';
import { Ledger } from '../src/ledger.js';
import { expenseClaimPaymentEntry, pettyCashTopUpEntry, pettyCashVoucherEntry } from '../src/petty-cash.js';
import { billEntry, creditNoteEntry, invoiceEntry, paystackSettlementEntry } from '../src/posting.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import { payrollEntry } from '../src/rules/kenya-payroll.js';
import { capitaliseEntry, depreciationEntry, disposalEntry, openingAssetEntry } from '../src/assets.js';
import type { Account, LineInput, PostedEntry, SourceType } from '../src/types.js';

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
/** What a bill's line can go to that is no cost: an asset, goods received, goods, a prepayment. */
const NOT_COSTS = ['1500', '2005', '1200', '1130'];
const COSTS = ['5010', '6100', '6120', '6300', '6310'];
const DIVISIONS = ['Digital', 'Technology', 'Support'];
const PAYROLL = ['2010', '2120', '2125', '2127', '2130', '2135', '2140', '2145', '2150'];
/** Never on the cash basis, so left out of the accrual it is compared with. */
const NON_CASH = ['6700', '6800', '4520', '7020', '8000'];
const AST = { asset: '1500', accumulated: '1505', expense: '6700' };
/** Entries that move no money and stand for none later: the cost of goods, and a prepayment used up. */
const isPaper = (e: PostedEntry) => e.source.type === 'stock' || e.memo === 'release';
const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
const LAST = 330;

class History {
  l = new Ledger({ companyId: 'c1', accounts: CHART });
  docs: { id: string; kind: 'invoice' | 'bill' | 'payroll' }[] = [];
  noted = new Map<string, number>();
  /** Each invoice line's own VAT, which its credit note carries too. */
  vatOf = new Map<string, 'standard' | 'exempt' | 'zero'>();
  capitalised = new Set<string>();
  old: string[] = [];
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
    // A bad debt changes what the books expect, not what the client owes.
    for (const e of this.l.journal) if (!e.lines.some((x) => x.account === '6800') && (e.source.id === d.id || e.source.documentId === d.id)) for (const x of e.lines) if (x.account === account) v += x.debit - x.credit;
    return d.kind === 'invoice' ? v : -v;
  }
  held() { return -this.l.balance('2025'); }

  step() {
    const { r } = this;
    const bank = () => r.pick(BANKS);
    const amount = () => r.int(1, 50_000_00);
    const doc = (kind: string) => { const of = this.docs.filter((d) => d.kind === kind); return of.length ? r.pick(of) : null; };
    const part = (of: number) => (r.chance(0.3) ? of : r.int(1, of));
    switch (r.int(0, 33)) {
      case 0: case 1: case 2: {
        const id = this.id();
        const lines = Array.from({ length: r.int(1, 4) }, () => ({ description: 'Work', net: amount(), vat: r.pick(['standard', 'standard', 'exempt', 'zero'] as const), revenueAccount: r.pick(INCOME), dimensions: { division: r.pick(DIVISIONS) } }));
        this.l.post(invoiceEntry({ id, number: id, date: this.date(), client: 'C1', preparedBy: 'u1', lines }));
        lines.forEach((x, i) => this.vatOf.set(`${id}:${i}`, x.vat));
        this.docs.push({ id, kind: 'invoice' });
        return;
      }
      case 3: case 4: {
        const id = this.id();
        const lines = Array.from({ length: r.int(1, 3) }, () => ({ description: 'Cost', net: amount(), vat: r.pick(['standard', 'exempt'] as const), expenseAccount: r.pick([...COSTS, ...COSTS, ...NOT_COSTS]), dimensions: { division: r.pick(DIVISIONS) } }));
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
      case 23: case 24: {
        // One pay run paid in several parts, a few of its amounts at a time.
        const d = doc('payroll');
        if (!d) return;
        for (let i = r.int(2, 6); i > 0; i--) {
          const account = r.pick(PAYROLL);
          const owed = this.owed(d, account);
          if (owed > 0) this.move('payroll', account, bank(), r.int(1, owed), d.id);
        }
        return;
      }
      case 25: {
        // The asset register: a bill's line made an asset, one from before, depreciation, a sale.
        const d = doc('bill');
        const e = d && this.l.journal.find((x) => x.source.type === 'bill' && x.source.id === d.id);
        const cost = e?.lines.find((x) => COSTS.includes(x.account));
        const a = amount() + 100;
        const pick = r.int(0, 3);
        if (pick === 0 && d && e && cost && !this.l.isReversed(e.id) && !this.capitalised.has(d.id) && !this.noted.has(d.id)) {
          this.capitalised.add(d.id);
          const c = capitaliseEntry({ id: this.id(), date: this.after(e), name: 'Asset', amount: cost.debit, toAccount: '1510', fromAccount: cost.account, billId: d.id, preparedBy: 'u1' });
          this.l.post({ ...c, lines: c.lines.map((x) => (x.account === cost.account ? { ...x, dimensions: cost.dimensions } : x)) });
        } else if (pick === 1) this.l.post(openingAssetEntry({ id: this.id(), date: this.date(), name: 'Old van', cost: a, accumulated: r.int(0, a), accounts: AST, preparedBy: 'u1' }));
        else if (pick === 2) this.l.post(depreciationEntry({ id: this.id(), month: '2026-03', charges: [{ accounts: AST, amount: a }], preparedBy: 'u1' })!);
        else { const used = r.int(0, a); this.l.post(disposalEntry({ id: this.id(), date: this.date(), name: 'Van', cost: a, accumulated: used, catchUp: r.int(0, a - used), accounts: AST, proceeds: r.chance(0.8) ? amount() : 0, vat: 'standard', channel: 'bank', preparedBy: 'u1' }).entry); }
        return;
      }
      case 26: case 27: {
        // Goods: received, sold, counted, a price difference; and paid for straight from the bank, or paid back.
        const [debit, credit, type] = r.pick([['1200', '2005', 'stock'], ['5050', '1200', 'stock'], ['1200', '5050', 'stock'], ['5060', '1200', 'stock'], ['5050', '2005', 'stock'], ['1200', '1010', 'journal'], ['1010', '1200', 'journal']] as const);
        // The cost of what an invoice sold may name it. It is still no part of what the client pays.
        this.move(type, debit, credit, amount(), type === 'stock' && r.chance(0.5) ? doc('invoice')?.id : undefined);
        return;
      }
      case 28: {
        // A prepayment used up: a cost with no money, whose money went out before.
        this.l.post({ date: this.date(), memo: 'release', preparedBy: 'u1', approvedBy: 'u2', source: { type: 'journal', id: this.id() }, lines: [{ account: r.pick(COSTS), debit: 1_000 }, { account: '1130', credit: 1_000 }] });
        return;
      }
      case 29: {
        // An invoice from before these books, and what is paid on it.
        if (!this.old.length || r.chance(0.4)) {
          const id = this.id();
          this.l.post({ date: this.date(), memo: 'Brought forward', preparedBy: 'u1', source: { type: 'opening', id, documentId: id }, lines: [{ account: '1100', debit: 50_000_00 }, { account: '3400', credit: 50_000_00 }] });
          this.old.push(id);
        } else this.move('receipt', bank(), '1100', r.int(1, 1_000_00), r.pick(this.old));
        return;
      }
      case 30: {
        // A bad debt given up on, naming its invoice. It may still be paid.
        const d = doc('invoice');
        const owed = d ? this.owed(d) : 0;
        if (d && owed > 0) this.move('journal', '6800', '1100', part(owed), d.id);
        return;
      }
      case 12: case 13: {
        // A credit note for part of one line of an invoice, paid or not.
        const d = doc('invoice');
        const e = d && this.l.journal.find((x) => x.source.type === 'invoice' && x.source.id === d.id);
        if (!d || !e || this.l.isReversed(e.id)) return;
        const lines = e.lines.filter((x) => x.account >= '4000').map((x, i) => ({ x, i, left: x.credit - (this.noted.get(`${d.id}:${i}`) ?? 0) })).filter(({ left }) => left > 0);
        if (!lines.length) return;
        const { x, i, left } = r.pick(lines);
        const net = part(left);
        this.noted.set(`${d.id}:${i}`, (this.noted.get(`${d.id}:${i}`) ?? 0) + net);
        this.l.post(creditNoteEntry({ id: this.id(), number: 'CN', date: this.after(e), client: 'C1', invoiceId: d.id, preparedBy: 'u1', lines: [{ description: 'Credit', net, vat: this.vatOf.get(`${d.id}:${i}`)!, revenueAccount: x.account, dimensions: x.dimensions }] }));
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
          if (!cost || cost.debit - done <= 0 || this.capitalised.has(d.id)) return;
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
        const [account, b, a] = [r.pick(['1100', '2000', '2010', '2150', '2030', '1130']), bank(), amount()];
        this.move('journal', ...((r.chance(0.5) ? [account, b] : [b, account]) as [string, string]), a);
        return;
      }
      default: {
        // Any entry undone, its document included.
        // A bill whose line has become an asset stays while the asset does.
        const held = (e: PostedEntry) => e.source.type === 'bill' && this.capitalised.has(e.source.id);
        const open = this.l.journal.filter((e) => !e.reversalOf && !this.l.isReversed(e.id) && !held(e));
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

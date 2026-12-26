import { LedgerError, nthKenyanWorkingDay } from '@axyon/ledger';
import { payrollDueByDate } from './payroll.js';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { NOT_BROUGHT_FORWARD } from './books.js';
import type { Actor } from './permissions.js';
import { crmFollowUpsDue } from './crm.js';
import { lateRequests } from './desk-plans.js';
import { recentEvents } from './events.js';
import { vatNotRegistered } from './vat.js';
import { rolesReviewDue } from './roles.js';
import { limitChangesWaiting } from './limits.js';
import { etimsAttention } from './etims.js';
import { purchasingWaiting } from './purchasing.js';
import { countsWaiting } from './stock.js';
import { dollarsOwed, inDollars, listDollars, type ListDollars } from './fx-documents.js';
import { readyDraftsSummary } from './recurring.js';
import { assetAttention } from './assets.js';
import { payoutAttention } from './settlements.js';
import { unreadNotices } from './notices.js';
import { waitingCount } from './inbox.js';
import { askedAndParked } from './inbox-other.js';

/**
 * Everything the Home page shows, in one request, cut to what this person may see.
 * Amounts are cents. Dates are Kenyan (UTC+3).
 */

const DAY = 86_400_000;
export const kenyaToday = (now: Date) => new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
const monthStart = (iso: string) => `${iso.slice(0, 7)}-01`;
const prevMonthStart = (iso: string) => {
  const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
};
const nextMonthStart = (iso: string) => {
  const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
};

export interface OpenInvoice {
  id: string;
  number: string;
  client: string;
  dueDate: string;
  outstanding: number;
  /** Negative: days overdue. */
  daysToDue: number;
  status: string;
  /** On one in dollars: what it says, and what is still owed on it. The shillings above are at its own rate. */
  currency?: 'USD';
  foreign?: { gross: number; owed: number };
}

export interface Deadline {
  date: string;
  days: number;
  title: string;
  kind: 'payroll_tax' | 'housing_levy' | 'vat' | 'instalment_tax';
  /** Still owed from approved pay runs on this date. Only sent to people who may see payroll. */
  amount?: number;
}

/**
 * The day the housing levy for the month before `ym` is due: the ninth working day, counting neither
 * weekends nor Kenyan public holidays (Affordable Housing Act 2024; the list in the ledger's
 * kenya-holidays.ts). For a year the holiday list does not cover yet, the 9th: always early enough.
 */
export function housingLevyDueIn(ym: string): string {
  try {
    return nthKenyanWorkingDay(ym, 9);
  } catch (err) {
    if (err instanceof LedgerError) return `${ym}-09`;
    throw err;
  }
}

/** Kenyan statutory dates in the next `horizon` days (December year end assumed for instalment tax). */
export function taxCalendar(today: string, vatRegistered: boolean, horizon = 45): Deadline[] {
  const out: Deadline[] = [];
  let m = monthStart(today);
  for (let i = 0; i < 3; i++) {
    const ym = m.slice(0, 7);
    const month = Number(ym.slice(5, 7));
    const candidates: Deadline[] = [
      { date: `${ym}-09`, days: 0, title: 'PAYE, SHIF, NSSF and NITA', kind: 'payroll_tax' },
      { date: housingLevyDueIn(ym), days: 0, title: 'Housing levy (ninth working day)', kind: 'housing_levy' },
    ];
    if (vatRegistered) candidates.push({ date: `${ym}-20`, days: 0, title: 'VAT return and payment', kind: 'vat' });
    if ([4, 6, 9, 12].includes(month)) candidates.push({ date: `${ym}-20`, days: 0, title: 'Instalment tax', kind: 'instalment_tax' });
    for (const c of candidates) {
      const d = daysBetween(today, c.date);
      if (d >= 0 && d <= horizon) out.push({ ...c, days: d });
    }
    m = nextMonthStart(m);
  }
  return out.sort((a, b) => a.days - b.days);
}

/** Put what approved pay runs still owe on the day it is due, for people who may see payroll. */
async function calendarWithPayroll(sql: Sql, actor: Actor, calendar: Deadline[]): Promise<Deadline[]> {
  const due = await payrollDueByDate(sql, actor);
  return calendar.map((d) => {
    const amount = d.kind === 'payroll_tax' ? due.payrollTax.get(d.date) : d.kind === 'housing_levy' ? due.housingLevy.get(d.date) : undefined;
    return amount ? { ...d, amount } : d;
  });
}

export async function homeSummary(sql: Sql, deps: Deps, actor: Actor) {
  const today = kenyaToday(deps.now());
  const canInvoices = actor.can('invoices', 'view');
  const canReports = actor.can('reports', 'view');
  const thisMonth = monthStart(today);
  const lastMonth = prevMonthStart(today);
  const nextMonth = nextMonthStart(today);

  const company = (
    await sql.query<{ legal_name: string; vat_registered: boolean; kra_pin: string | null; has_logo: boolean; invoices: number; receipts: number; members: number }>(
      `select c.legal_name, c.vat_registered, c.kra_pin,
              exists (select 1 from company_branding b where b.logo is not null) as has_logo,
              (select count(*)::int from invoices) as invoices,
              (select count(*)::int from receipts where reversed_at is null) as receipts,
              (select count(*)::int from memberships where status = 'active') as members
         from companies c`,
    )
  ).rows[0]!;

  let receivables = null;
  let attention: Record<string, unknown>[] = [];
  if (canInvoices) {
    const { rows } = await sql.query<{ id: string; number: string; client: string; due_date: string; status: string; outstanding: string } & ListDollars>(
      `select ${listDollars('i')}, i.id, i.number, i.client, i.due_date::text as due_date, i.status,
              (i.gross_minor - i.credited_minor - coalesce(sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor), 0))::text as outstanding
         from invoices i left join receipts r on r.invoice_id = i.id and r.reversed_at is null
        where i.status in ('issued', 'part_paid')
        group by i.id
        order by i.due_date, i.number`,
    );
    const open: OpenInvoice[] = rows
      .map((r) => ({ id: r.id, number: r.number, client: r.client, dueDate: r.due_date, outstanding: Number(r.outstanding), daysToDue: daysBetween(today, r.due_date), status: r.status, ...inDollars(r) }))
      .filter((r) => r.outstanding > 0);
    const sum = (xs: OpenInvoice[]) => xs.reduce((t, x) => t + x.outstanding, 0);
    const overdue = open.filter((i) => i.daysToDue < 0);
    const soon = open.filter((i) => i.daysToDue >= 0 && i.daysToDue <= 14);
    const later = open.filter((i) => i.daysToDue > 14);
    receivables = { total: sum(open), overdue: sum(overdue), next14: sum(soon), later: sum(later), count: open.length, invoices: open.slice(0, 60), ...dollarsOwed(open) };

    if (overdue.length) {
      attention.push({ kind: 'overdue', tone: 'critical', count: overdue.length, amount: sum(overdue), invoices: overdue.slice(0, 5).map((i) => ({ id: i.id, number: i.number, client: i.client, days: -i.daysToDue, outstanding: i.outstanding })) });
    }
    if (actor.can('invoices', 'create')) {
      const drafts = await readyDraftsSummary(sql);
      if (drafts.count > 0) attention.push({ kind: 'recurring_drafts', tone: 'warning', count: drafts.count, amount: drafts.amount, ...(drafts.foreignAmount ? { foreignAmount: drafts.foreignAmount } : {}) });
    }
    const dueSoon = open.filter((i) => i.daysToDue >= 0 && i.daysToDue <= 3);
    if (dueSoon.length) {
      attention.push({ kind: 'due_soon', tone: 'warning', count: dueSoon.length, amount: sum(dueSoon), invoices: dueSoon.slice(0, 5).map((i) => ({ id: i.id, number: i.number, client: i.client, days: i.daysToDue, outstanding: i.outstanding })) });
    }
  }

  let cash = null;
  let flow = null;
  let divisions = null;
  if (canReports) {
    const bal = async (where: string, params: unknown[]) =>
      Number(
        (
          await sql.query<{ v: string }>(
            `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as v
               from journal_lines l join journal_entries e on e.id = l.entry_id join accounts a on a.code = l.account_code
              where ${where}`,
            params,
          )
        ).rows[0]!.v,
      );
    const cashToday = await bal(`a.statement_line = 'Cash and cash equivalents' and e.entry_date <= $1::date`, [today]);
    const whtPending = await bal(`a.code = '1145'`, []);
    // This month's VAT: balances brought forward from earlier records are not part of it.
    const outputVat = -(await bal(`a.code = '2100' and e.entry_date >= $1::date and e.entry_date < $2::date and ${NOT_BROUGHT_FORWARD}`, [thisMonth, nextMonth]));
    const inputVat = await bal(`a.code = '1160' and e.entry_date >= $1::date and e.entry_date < $2::date and ${NOT_BROUGHT_FORWARD}`, [thisMonth, nextMonth]);
    const vatWithheld = await bal(`a.code = '1150' and e.entry_date >= $1::date and e.entry_date < $2::date and ${NOT_BROUGHT_FORWARD}`, [thisMonth, nextMonth]);
    const vatEstimate = Math.max(0, outputVat - inputVat - vatWithheld);

    if (whtPending > 0) {
      const { rows } = await sql.query<{ n: number }>(`select count(distinct coalesce(i.client_id::text, i.client))::int as n from receipts r join invoices i on i.id = r.invoice_id where r.withheld_income_tax_minor > 0 and r.reversed_at is null`);
      attention.push({ kind: 'wht_certificates', tone: 'warning', count: rows[0]!.n, amount: whtPending });
    }
    if (company.vat_registered || vatEstimate > 0) {
      const due = `${nextMonth.slice(0, 7)}-20`;
      attention.push({ kind: 'vat_return', tone: 'warning', amount: vatEstimate, dueDate: due, days: daysBetween(today, due), month: thisMonth.slice(0, 7) });
    }

    // Cash ahead: today's balance plus invoices as they fall due. Overdue invoices are left out
    // until paid. Pay runs, payroll taxes and VAT are left out, and the page says so.
    const inflows = new Map<string, number>();
    for (const i of receivables?.invoices ?? []) if (i.daysToDue >= 0 && i.daysToDue <= 30) inflows.set(i.dueDate, (inflows.get(i.dueDate) ?? 0) + i.outstanding);
    // Bills going out on their due dates (overdue ones today), net of the withholding tax kept back.
    let billsIncluded = false;
    if (actor.can('bills', 'view')) {
      billsIncluded = true;
      const { rows: due } = await sql.query<{ d: string; v: string }>(
        `select greatest(due_date, $1::date)::text as d, sum(gross_minor - wht_minor)::text as v from bills
          where status = 'unpaid' and due_date <= $1::date + 30 group by 1`,
        [today],
      );
      for (const b of due) inflows.set(b.d, (inflows.get(b.d) ?? 0) - Number(b.v));
    }
    let running = cashToday;
    const points = [];
    for (let d = 0; d <= 30; d++) {
      const date = addDays(today, d);
      running += inflows.get(date) ?? 0;
      points.push({ date, balance: running });
    }
    cash = { today: cashToday, forecast: points, basis: billsIncluded ? 'invoices_and_bills' : 'invoices_only' };

    const settled = Number(
      (
        await sql.query<{ v: string }>(
          `select coalesce(sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor), 0)::text as v from receipts where receipt_date >= $1::date and receipt_date < $2::date and reversed_at is null`,
          [thisMonth, nextMonth],
        )
      ).rows[0]!.v,
    );
    const invoiced = Number(
      // Invoiced in Axyon: invoices brought in from earlier records are owed, but were sales of the old books.
      (await sql.query<{ v: string }>(`select coalesce(sum(gross_minor), 0)::text as v from invoices where issue_date >= $1::date and issue_date < $2::date and import_batch_id is null`, [thisMonth, nextMonth])).rows[0]!.v,
    );
    // Quotes the client said yes to this month (accepted, or already invoiced).
    const quotesWon = Number(
      (await sql.query<{ v: string }>(
        `select coalesce(sum(gross_minor), 0)::text as v from quotes where status in ('accepted', 'converted') and responded_at >= $1::date and responded_at < $2::date`,
        [thisMonth, nextMonth],
      )).rows[0]!.v,
    );
    flow = { month: thisMonth.slice(0, 7), quotesWon, invoiced, paid: settled, owed: receivables?.total ?? 0, overdue: receivables?.overdue ?? 0 };

    const { rows: div } = await sql.query<{ division: string; month: string; v: string }>(
      `select coalesce(l.division, '') as division, to_char(e.entry_date, 'YYYY-MM') as month, sum(l.credit_minor - l.debit_minor)::text as v
         from journal_lines l join journal_entries e on e.id = l.entry_id join accounts a on a.code = l.account_code
        where a.type = 'revenue' and e.entry_date >= $1::date and e.entry_date < $2::date
        group by 1, 2`,
      [lastMonth, nextMonth],
    );
    const byDiv = new Map<string, { now: number; before: number }>();
    for (const r of div) {
      const e = byDiv.get(r.division) ?? { now: 0, before: 0 };
      if (r.month === thisMonth.slice(0, 7)) e.now += Number(r.v);
      else e.before += Number(r.v);
      byDiv.set(r.division, e);
    }
    const divRows = [...byDiv.entries()]
      .map(([name, v]) => ({ name: name || 'No division', amount: v.now, lastMonth: v.before }))
      .filter((r) => r.amount !== 0 || r.lastMonth !== 0)
      .sort((a, b) => b.amount - a.amount);
    divisions = { month: thisMonth.slice(0, 7), total: divRows.reduce((t, r) => t + r.amount, 0), rows: divRows };
  }

  // Only news of areas this person may view, with only what the page draws (events.ts).
  const recent = await recentEvents(sql, actor);

  // Follow-ups on leads and deals due today or earlier, for the person they belong to.
  const followUps = await crmFollowUpsDue(sql, actor, today);
  if (followUps) attention.push(followUps);
  // Help desk requests past their target: all of them for whoever runs the desk, else one's own.
  const late = await lateRequests(sql, actor);
  if (late) attention.push(late);

  const setup = {
    logo: company.has_logo,
    kraPin: Boolean(company.kra_pin),
    firstInvoice: company.invoices > 0,
    firstPayment: company.receipts > 0,
    team: company.members > 1,
  };

  // Everyone's own tasks, whatever their role: due today or overdue.
  {
    const { rows } = await sql.query<{ n: number; overdue: number }>(
      `select count(*)::int as n, count(*) filter (where due_date < $1::date)::int as overdue
         from tasks where assignee_id = $2::uuid and status <> 'done' and due_date <= $1::date`,
      [today, actor.userId],
    );
    if (rows[0]!.n > 0) attention.push({ kind: 'my_tasks', tone: rows[0]!.overdue ? 'critical' : 'warning', count: rows[0]!.n, overdue: rows[0]!.overdue });
  }

  // From every other module, each only for the people its permission names.
  attention.push(...(await moduleAttention(sql, actor, today)));
  // VAT charged, or about to be, by a company whose details say it isn't registered.
  const vat = await vatNotRegistered(sql, actor);
  if (vat) attention.push({ kind: 'vat_not_registered', tone: 'critical', count: vat.invoices, amount: vat.amount, repeating: vat.repeating, quotes: vat.quotes, drafts: vat.drafts, assets: vat.assets });
  // The owner looks over who can do what at least every 90 days (an access review).
  const review = await rolesReviewDue(sql, deps, actor);
  if (review) attention.push({ kind: 'roles_review', tone: 'warning', lastAt: review.lastAt });
  // A change to an approval limit waiting for this person's co-signature.
  const limitChanges = await limitChangesWaiting(sql, actor);
  if (limitChanges > 0) attention.push({ kind: 'limit_change_waiting', tone: 'warning', count: limitChanges });
  // Paystack: payments a client's bank disputes, payouts that wait for a person, and for the owner one recorded by hand that Paystack hasn't shown.
  attention.push(...(await payoutAttention(sql, deps, actor)));
  // Invoices and credit notes that haven't reached KRA through eTIMS.
  attention.push(...(await etimsAttention(sql, deps, actor)));
  // Stock and purchase orders (0028), for a company that holds goods: what waits for this person, never their own.
  if (actor.can('purchasing', 'approve')) {
    const waits = await purchasingWaiting(sql, actor);
    if (waits.orders > 0) attention.push({ kind: 'orders_to_approve', tone: 'warning', count: waits.orders });
    if (waits.bills > 0) attention.push({ kind: 'bills_to_match', tone: 'warning', count: waits.bills });
  }
  const counts = await countsWaiting(sql, actor);
  if (counts > 0) attention.push({ kind: 'stock_counts_waiting', tone: 'warning', count: counts });
  // Insurance, inspection, service and warranty dates coming up, and disposals waiting for approval (Assets).
  attention.push(...(await assetAttention(sql, actor, today)));

  return {
    today,
    company: company.legal_name,
    canEditSettings: actor.can('settings', 'edit'),
    receivables,
    attention: orderAttention(attention),
    // "For you": this member's own unread notices, newest first, at most ten.
    forYou: await unreadNotices(sql, actor.userId),
    cash,
    flow,
    divisions,
    calendar: await calendarWithPayroll(sql, actor, taxCalendar(today, company.vat_registered)),
    recent,
    setup,
  };
}

/**
 * The order Needs attention reads in: anything red first, then amber; within each, money that is
 * late or unexplained, then your own late work, then what waits for your decision, then what is coming.
 */
export const ATTENTION_ORDER = [
  'payment_disputed', 'arrivals_to_confirm', 'overdue', 'bills_due', 'requests_late', 'my_tasks', 'crm_followups',
  'pay_run_waiting', 'claims_waiting', 'petty_cash_waiting', 'leave_waiting', 'journals_waiting', 'limit_change_waiting', 'asset_disposals_waiting', 'asset_additions_waiting',
  'orders_to_approve', 'bills_to_match', 'stock_counts_waiting', 'money_in_waiting_approval', 'payouts_to_approve', 'settlement_held', 'payout_unseen', 'money_parked',
  'asset_renewals', 'due_soon', 'quotes_accepted', 'recurring_drafts', 'depreciation_ready', 'claims_to_pay', 'vat_return', 'wht_certificates', 'roles_review',
] as const;

/** One item per kind (the first wins), red before amber, then in ATTENTION_ORDER. */
export function orderAttention<T extends Record<string, unknown>>(items: T[]): T[] {
  const seen = new Set<unknown>();
  const rank = (k: unknown) => {
    const i = (ATTENTION_ORDER as readonly unknown[]).indexOf(k);
    return i === -1 ? ATTENTION_ORDER.length : i;
  };
  return items
    .filter((a) => (seen.has(a.kind) ? false : (seen.add(a.kind), true)))
    .map((a, i) => ({ a, i }))
    .sort((x, y) => Number(x.a.tone !== 'critical') - Number(y.a.tone !== 'critical') || rank(x.a.kind) - rank(y.a.kind) || x.i - y.i)
    .map((x) => x.a);
}

/**
 * Needs attention from the modules beyond sales and the books: what waits for this person's decision
 * (never their own, which someone else decides), and money due out or in. Every count runs under the
 * company's row-level security as well as the permission named here.
 */
async function moduleAttention(sql: Sql, actor: Actor, today: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const one = async (text: string, params: unknown[]) => {
    const { rows } = await sql.query<{ n: number; v: string | null }>(text, params);
    return { n: Number(rows[0]?.n ?? 0), v: Number(rows[0]?.v ?? 0) };
  };

  // Money that arrived and waits for a person (To confirm).
  if (actor.can('payments', 'view')) {
    const w = await waitingCount(sql);
    if (w.count > 0) out.push({ kind: 'arrivals_to_confirm', tone: 'critical', count: w.count, amount: w.amount });
  }

  // Money in that somebody else asked about, and money parked for over a month.
  if (actor.can('payments', 'approve') || actor.can('payments', 'create')) {
    const w = await askedAndParked(sql, actor);
    if (w.asks > 0) out.push({ kind: 'money_in_waiting_approval', tone: 'warning', count: w.asks, amount: w.asked });
    if (w.parked > 0) out.push({ kind: 'money_parked', tone: 'warning', count: w.parked, amount: w.amount });
  }

  // Supplier bills due within a week, or overdue (Spend).
  if (actor.can('bills', 'view')) {
    const { rows } = await sql.query<{ n: number; v: string; overdue: number }>(
      `select count(*)::int as n, coalesce(sum(gross_minor - wht_minor), 0)::text as v, count(*) filter (where due_date < $1::date)::int as overdue
         from bills where status = 'unpaid' and due_date <= $1::date + 7`,
      [today],
    );
    if (rows[0]!.n > 0) out.push({ kind: 'bills_due', tone: rows[0]!.overdue ? 'critical' : 'warning', count: rows[0]!.n, overdue: rows[0]!.overdue, amount: Number(rows[0]!.v) });
  }

  // Quotes the client accepted that aren't invoiced yet (Sales).
  if (actor.can('invoices', 'create')) {
    const r = await one(`select count(*)::int as n, coalesce(sum(gross_minor), 0)::text as v from quotes where status = 'accepted'`, []);
    if (r.n > 0) out.push({ kind: 'quotes_accepted', tone: 'warning', count: r.n, amount: r.v });
  }

  // A pay run whose pay date is three days away or past, still a draft (People › Payroll).
  if (actor.can('payroll', 'approve')) {
    const { rows } = await sql.query<{ period: string; pay_date: string }>(
      `select period, pay_date::text as pay_date from pay_runs
        where status = 'draft' and pay_date <= $1::date + 3 and (prepared_by <> $2::uuid or $3::boolean)
        order by period limit 1`,
      [today, actor.userId, actor.isOwner],
    );
    if (rows[0]) out.push({ kind: 'pay_run_waiting', tone: rows[0].pay_date < today ? 'critical' : 'warning', count: 1, month: rows[0].period, payDate: rows[0].pay_date });
  }

  // Claims waiting for a decision, and approved claims still to pay (Claims). Never your own to decide.
  if (actor.can('claims', 'approve')) {
    const waiting = await one(
      `select count(*)::int as n, coalesce(sum(total_minor), 0)::text as v from expense_claims where status = 'submitted' and (claimant_id <> $1::uuid or $2::boolean)`,
      [actor.userId, actor.isOwner],
    );
    if (waiting.n > 0) out.push({ kind: 'claims_waiting', tone: 'warning', count: waiting.n, amount: waiting.v });
    const toPay = await one(`select count(*)::int as n, coalesce(sum(total_minor), 0)::text as v from expense_claims where status = 'approved'`, []);
    if (toPay.n > 0) out.push({ kind: 'claims_to_pay', tone: 'warning', count: toPay.n, amount: toPay.v });
  }

  // Petty cash vouchers over the limit and cash counts with a difference, waiting for someone else.
  if (actor.can('pettycash', 'approve')) {
    const r = await one(
      `select (select count(*) from petty_cash_vouchers where status = 'awaiting_approval' and created_by <> $1::uuid)::int
            + (select count(*) from petty_cash_counts where status = 'awaiting_approval' and created_by <> $1::uuid)::int as n,
              null::text as v`,
      [actor.userId],
    );
    if (r.n > 0) out.push({ kind: 'petty_cash_waiting', tone: 'warning', count: r.n });
  }

  // Leave requests waiting (People › Leave). Never your own, unless you are the owner.
  if (actor.can('hr', 'approve')) {
    const r = await one(
      `select count(*)::int as n, null::text as v from leave_requests l join employees e on e.id = l.employee_id
        where l.status = 'pending' and (e.user_id is distinct from $1::uuid or $2::boolean)`,
      [actor.userId, actor.isOwner],
    );
    if (r.n > 0) out.push({ kind: 'leave_waiting', tone: 'warning', count: r.n });
  }

  // Journals waiting for a second person (Reports › Journals).
  if (actor.can('journals', 'approve')) {
    const r = await one(
      `select count(*)::int as n, coalesce(sum(total_minor), 0)::text as v from journal_requests where status = 'pending' and prepared_by <> $1::uuid`,
      [actor.userId],
    );
    if (r.n > 0) out.push({ kind: 'journals_waiting', tone: 'warning', count: r.n, amount: r.v });
  }
  return out;
}

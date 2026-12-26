'use client';

import { Armchair, Check, ChevronDown, ChevronUp, FileText, TrendingDown, Undo2, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { ForYou } from '@/components/ForYou';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import type { Attention, HomeData, OpenInvoice } from '@/lib/api';
import { renewalWords } from '@/lib/assets';
import { formatDate, formatMoney } from '@/lib/money';
import { hasNews, newsLine, type NewsIcon, type NewsLine } from '@/lib/news';
import { useApi } from '@/lib/useApi';
import { useMedia, useWidth } from '@/lib/useWidth';
import { textWidth } from '@/lib/viz/format';
import { collide, fitLabels, placeDots, readableDots } from '@/lib/viz/spacing';

/** Whole shillings unless there are cents: 412,000 or 34,800.50. */
export function amount(cents: number): string {
  const sign = cents < 0 ? '−' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString('en-KE');
  return abs % 100 ? `${sign}${whole}.${String(abs % 100).padStart(2, '0')}` : `${sign}${whole}`;
}
const Kes = ({ cents, className }: { cents: number; className?: string }) => (
  <span className={`figure ${className ?? ''}`}><span className="cur">KES</span>{amount(cents)}</span>
);
const shortKes = (cents: number) => {
  const v = cents / 100;
  return v >= 1_000_000 ? `KES\u00a0${(v / 1_000_000).toFixed(2)}M` : v >= 10_000 ? `KES\u00a0${Math.round(v / 1000)}K` : `KES\u00a0${amount(cents)}`;
};
const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const listNames = (names: string[]) => (names.length <= 2 ? names.join(' and ') : `${names[0]}, ${names[1]} and ${names.length - 2} more`);

interface Todo {
  id: string;
  tone: 'critical' | 'warning' | 'action';
  title: string;
  detail: string;
  verb: string;
  href: string;
  ai?: boolean;
}

/** "Two claims", "One leave request": a count in words up to nine, then digits. */
const counted = (n: number, one: string, many = `${one}s`) => `${words[n] ?? n} ${n === 1 ? one : many}`;
const isAre = (n: number) => (n === 1 ? 'is' : 'are');

/**
 * Needs attention, from every module, in the order the API sends it (red first, then by what is most
 * pressing; one item per kind). Wording follows one pattern: the title says what and how many, the
 * detail says how much or what else, and the button says what you'll do ("See …", "Check", "Approve").
 */
function buildTodos(h: HomeData, base: string, can: (perm: string) => boolean): Todo[] {
  const out: Todo[] = [];
  const canEdit = can('settings:edit');
  const canBrand = can('brand:edit');
  const monthName = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
  for (const a of h.attention as Attention[]) {
    if (a.kind === 'overdue') {
      const names = [...new Set(a.invoices!.map((i) => i.client))];
      const one = a.invoices!.length === 1 ? a.invoices![0]! : null;
      out.push({
        id: 'overdue',
        tone: 'critical',
        title: `${listNames(names)} ${names.length === 1 ? 'is' : 'are'} overdue`,
        detail: `${a.invoices!.map((i) => `${i.number} · ${i.days} day${i.days === 1 ? '' : 's'}`).join(' · ')} · KES\u00a0${amount(a.amount)}`,
        verb: one ? 'Open invoice' : 'See invoices',
        href: one ? `${base}/invoices/${one.id}` : `${base}/invoices?status=issued`,
      });
    }
    if (a.kind === 'due_soon') {
      out.push({
        id: 'due_soon',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} invoice${a.count === 1 ? '' : 's'} due in the next 3 days`,
        detail: `${a.invoices!.map((i) => i.client).join(', ')} · KES\u00a0${amount(a.amount)}`,
        verb: 'See invoices',
        href: `${base}/invoices?status=issued`,
      });
    }
    if (a.kind === 'arrivals_to_confirm') {
      out.push({
        id: 'arrivals_to_confirm',
        tone: 'critical',
        title: `${words[a.count!] ?? a.count} payment${a.count === 1 ? '' : 's'} to check`,
        detail: `${a.amount ? `KES\u00a0${amount(a.amount)}` : 'Money'} arrived and Axyon couldn’t record it by itself. Say what it was for.`,
        verb: 'Check',
        href: `${base}/invoices`,
      });
    }
    if (a.kind === 'payment_disputed') {
      const by = a.dueAt ? new Date(a.dueAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' }) : null;
      out.push({
        id: 'payment_disputed',
        tone: 'critical',
        title: a.count === 1 ? 'A client’s bank is disputing a payment' : `${words[a.count!] ?? a.count} payments are being disputed`,
        detail: `KES\u00a0${amount(a.amount)} paid through Paystack · ${by ? `answer in Paystack by ${by}` : 'answer in Paystack today'}`,
        verb: 'See it',
        href: `${base}/money-in/payouts`,
      });
    }
    if (a.kind === 'settlement_held') {
      out.push({
        id: 'settlement_held',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} Paystack payout${a.count === 1 ? '' : 's'} to look at`,
        detail: `${a.amount > 0 ? `KES\u00a0${amount(a.amount)}, where ` : ''}what Paystack says and the books don’t agree`,
        verb: 'See why',
        href: `${base}/money-in/payouts`,
      });
    }
    if (a.kind === 'payouts_to_approve') {
      out.push({
        id: 'payouts_to_approve',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} Paystack payout${a.count === 1 ? '' : 's'} to approve`,
        detail: `KES\u00a0${amount(a.amount)} recorded by hand, not in the books until you approve ${a.count === 1 ? 'it' : 'them'}`,
        verb: 'Check it',
        href: `${base}/money-in/payouts`,
      });
    }
    if (a.kind === 'money_in_waiting_approval') {
      out.push({
        id: 'money_in_waiting_approval',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} payment${a.count === 1 ? '' : 's'} received to approve`,
        detail: `KES\u00a0${amount(a.amount)}, not in the books until you approve what ${a.count === 1 ? 'it was' : 'they were'} for`,
        verb: 'Check it',
        href: `${base}/money-in`,
      });
    }
    if (a.kind === 'refunds_to_approve') {
      out.push({
        id: 'refunds_to_approve',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} refund${a.count === 1 ? '' : 's'} to approve`,
        detail: `KES\u00a0${amount(a.amount)} of clients’ credit to pay back`,
        verb: 'Check it',
        href: `${base}/money-in`,
      });
    }
    if (a.kind === 'refunds_to_pay') {
      out.push({
        id: 'refunds_to_pay',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} refund${a.count === 1 ? '' : 's'} to pay`,
        detail: `KES\u00a0${amount(a.amount)} approved. Pay the client, then record it`,
        verb: 'See it',
        href: `${base}/money-in`,
      });
    }
    if (a.kind === 'refund_taken_back') {
      out.push({
        id: 'refund_taken_back',
        tone: 'warning',
        title: a.count === 1 ? 'A refund you approved was undone' : `${words[a.count!] ?? a.count} refunds you approved were undone`,
        detail: `KES\u00a0${amount(a.amount)} is the client’s credit again`,
        verb: 'See why',
        href: `${base}/money-in`,
      });
    }
    if (a.kind === 'money_parked') {
      out.push({
        id: 'money_parked',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} payment${a.count === 1 ? '' : 's'} still not identified`,
        detail: `KES\u00a0${amount(a.amount)} parked for over a month. Say what ${a.count === 1 ? 'it was' : 'they were'} for`,
        verb: 'Identify',
        href: `${base}/money-in`,
      });
    }
    if (a.kind === 'payout_unseen') {
      out.push({
        id: 'payout_unseen',
        tone: 'warning',
        title: `Paystack hasn’t shown ${a.count === 1 ? 'a payout' : `${words[a.count!]?.toLowerCase() ?? a.count} payouts`} recorded by hand`,
        detail: `KES\u00a0${amount(a.amount)}, more than five working days on. The money may not have come`,
        verb: 'See it',
        href: `${base}/money-in/payouts`,
      });
    }
    if (a.kind === 'bills_due') {
      out.push({
        id: 'bills_due',
        tone: a.tone,
        title: a.overdue ? `${counted(a.overdue, 'supplier bill')} ${isAre(a.overdue)} overdue` : `${counted(a.count!, 'supplier bill')} due this week`,
        detail: a.overdue && a.count! > a.overdue
          ? `And ${a.count! - a.overdue} due this week · KES\u00a0${amount(a.amount)} to pay, after withholding tax`
          : `KES\u00a0${amount(a.amount)} to pay, after withholding tax`,
        verb: 'See bills',
        href: `${base}/spend`,
      });
    }
    if (a.kind === 'my_tasks') {
      const today = a.count! - (a.overdue ?? 0);
      out.push({
        id: 'my_tasks',
        tone: a.tone,
        title: a.overdue
          ? `${words[a.overdue] ?? a.overdue} of your tasks ${isAre(a.overdue)} late`
          : `${words[a.count!] ?? a.count} of your tasks ${isAre(a.count!)} due today`,
        detail: a.overdue && today > 0 ? `And ${today} due today` : 'Assigned to you',
        verb: 'See my tasks',
        href: `${base}/tasks`,
      });
    }
    if (a.kind === 'recurring_drafts') {
      out.push({
        id: 'recurring_drafts',
        tone: 'warning',
        title: `${words[a.count!] ?? a.count} repeating invoice${a.count === 1 ? '' : 's'} ready to check`,
        detail: `KES\u00a0${amount(a.amount)} in drafts · nothing is issued until you say so`,
        verb: 'Check',
        href: `${base}/recurring`,
      });
    }
    if (a.kind === 'wht_certificates') {
      out.push({
        id: 'wht',
        tone: 'warning',
        title: `Collect withholding tax certificate${a.count === 1 ? '' : 's'} from ${words[a.count!]?.toLowerCase() ?? a.count} client${a.count === 1 ? '' : 's'}`,
        detail: `KES\u00a0${amount(a.amount)} of tax credits waiting · claim them on iTax once received`,
        verb: 'Track certificates',
        href: `${base}/reports/withholding`,
      });
    }
    if (a.kind === 'crm_followups') {
      out.push({
        id: 'crm_followups',
        tone: a.tone,
        title: a.overdue
          ? `${words[a.overdue] ?? a.overdue} of your follow-ups ${isAre(a.overdue)} late`
          : `${words[a.count!] ?? a.count} of your follow-ups ${isAre(a.count!)} due today`,
        detail: a.overdue && a.count! > a.overdue ? `And ${a.count! - a.overdue} for today, on your leads and deals` : 'On your leads and deals',
        verb: 'See follow-ups',
        href: `${base}/pipeline/leads?due=1`,
      });
    }
    if (a.kind === 'quotes_accepted') {
      out.push({
        id: 'quotes_accepted',
        tone: 'warning',
        title: `${counted(a.count!, 'accepted quote')} to invoice`,
        detail: `KES\u00a0${amount(a.amount)} the client said yes to · turn each into an invoice`,
        verb: 'See quotes',
        href: `${base}/quotes`,
      });
    }
    if (a.kind === 'pay_run_waiting') {
      out.push({
        id: 'pay_run_waiting',
        tone: a.tone,
        title: `${monthName(a.month!)} payroll is waiting for your approval`,
        detail: `Pay date ${formatDate(a.payDate!).replace(/ \d{4}$/, '')} · nothing is paid or posted until you approve`,
        verb: 'Check',
        href: `${base}/people/payroll`,
      });
    }
    if (a.kind === 'claims_waiting') {
      out.push({
        id: 'claims_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'expense claim')} waiting for approval`,
        detail: `KES\u00a0${amount(a.amount)} claimed by your team`,
        verb: 'Check',
        href: `${base}/claims?scope=waiting`,
      });
    }
    if (a.kind === 'claims_to_pay') {
      out.push({
        id: 'claims_to_pay',
        tone: 'warning',
        title: `${counted(a.count!, 'approved claim')} to pay`,
        detail: `KES\u00a0${amount(a.amount)} owed to your team`,
        verb: 'See claims',
        href: `${base}/claims?scope=waiting`,
      });
    }
    if (a.kind === 'petty_cash_waiting') {
      out.push({
        id: 'petty_cash_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'petty cash item')} waiting for approval`,
        detail: 'Vouchers over the limit or cash counts that didn’t match · nothing posts until approved',
        verb: 'Check',
        href: `${base}/spend/petty-cash`,
      });
    }
    if (a.kind === 'leave_waiting') {
      out.push({
        id: 'leave_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'leave request')} waiting for a decision`,
        detail: 'Approve or decline before the dates come',
        verb: 'See leave',
        href: `${base}/people/leave`,
      });
    }
    if (a.kind === 'requests_late') {
      out.push({
        id: 'requests_late',
        tone: 'critical',
        title: `${counted(a.count!, a.mine ? 'request of yours' : 'request', a.mine ? 'requests of yours' : 'requests')} past ${a.count === 1 ? 'its' : 'their'} target`,
        detail: a.count === 1 ? a.request!.number : `${a.request!.number} the longest · the clients are waiting`,
        verb: a.count === 1 ? 'Open it' : 'See requests',
        href: a.count === 1 ? `${base}/help-desk/${a.request!.id}` : `${base}/help-desk`,
      });
    }
    if (a.kind === 'limit_change_waiting') {
      out.push({
        id: 'limit_change_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'approval limit change')} waiting for your co-signature`,
        detail: 'Proposed by someone else · it takes effect only once a second person agrees',
        verb: 'Review',
        href: `${base}/settings/limits`,
      });
    }
    if (a.kind === 'etims_waiting') {
      out.push({
        id: 'etims_waiting',
        tone: a.tone,
        title: a.failed ? `${counted(a.failed, 'document')} couldn’t reach KRA` : `${counted(a.count!, 'document')} waiting to go to KRA`,
        detail: `${a.failed && a.count! > a.failed ? `And ${a.count! - a.failed} waiting · ` : ''}eTIMS · ${a.sentToday ? `${a.sentToday} sent today` : 'none sent today'}`,
        verb: a.failed ? 'See why' : 'Send now',
        href: `${base}/invoices/etims`,
      });
    }
    if (a.kind === 'orders_to_approve') {
      out.push({
        id: 'orders_to_approve', tone: 'warning',
        title: `${counted(a.count!, 'purchase order')} waiting for your approval`,
        detail: 'Raised by someone else · nothing goes to the supplier until it is approved',
        verb: 'See orders', href: `${base}/spend/orders`,
      });
    }
    if (a.kind === 'bills_to_match') {
      out.push({
        id: 'bills_to_match', tone: 'warning',
        title: a.count === 1 ? 'A bill doesn’t match its purchase order' : `${counted(a.count!, 'bill')} don’t match their purchase orders`,
        detail: 'A price or quantity differs · it can’t be paid until someone approves it',
        verb: 'See orders', href: `${base}/spend/orders`,
      });
    }
    if (a.kind === 'stock_counts_waiting') {
      out.push({
        id: 'stock_counts_waiting', tone: 'warning',
        title: `${counted(a.count!, 'stock count')} waiting for approval`,
        detail: 'Stock changes only once the differences are approved',
        verb: 'See counts', href: `${base}/stock/counts`,
      });
    }
    if (a.kind === 'asset_renewals') {
      const first = a.renewals?.[0];
      out.push({
        id: 'asset_renewals',
        tone: a.tone,
        title: a.overdue ? `${counted(a.overdue, 'asset renewal')} overdue` : `${counted(a.count!, 'asset renewal')} due within 30 days`,
        detail: first ? `${first.tag} ${first.name}: ${renewalWords(first).toLowerCase()}${a.count! > 1 ? ` · and ${a.count! - 1} more` : ''}` : 'Insurance, inspection, service or warranty',
        verb: 'See assets',
        href: first && a.count === 1 ? `${base}/assets/${first.assetId}` : `${base}/assets`,
      });
    }
    if (a.kind === 'asset_disposals_waiting') {
      out.push({
        id: 'asset_disposals_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'asset disposal')} waiting for approval`,
        detail: 'Asked for by someone else · the asset stays in the books until a second person approves',
        verb: 'Review',
        href: `${base}/assets`,
      });
    }
    if (a.kind === 'asset_additions_waiting') {
      out.push({
        id: 'asset_additions_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'asset')} with no bill waiting for approval`,
        detail: 'Asked for by someone else · nothing is in the books until a second person approves',
        verb: 'Review',
        href: `${base}/assets`,
      });
    }
    if (a.kind === 'depreciation_ready') {
      const month = new Date(`${a.month!}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      out.push({
        id: 'depreciation_ready',
        tone: 'warning',
        title: `Depreciation for ${month} is ready to run`,
        detail: a.count! > 1 ? `${a.count} months are waiting, oldest first · one journal a month, posted when you run it` : 'One journal for the month · nothing is posted until you run it',
        verb: 'See it',
        href: `${base}/assets/depreciation`,
      });
    }
    if (a.kind === 'vat_not_registered') {
      const what = [a.count && counted(a.count, 'invoice'), a.repeating && counted(a.repeating, 'repeating invoice'), a.drafts && counted(a.drafts, 'waiting draft'), a.quotes && counted(a.quotes, 'quote'), a.assets && counted(a.assets, 'asset sold', 'assets sold')].filter(Boolean) as string[];
      out.push({
        id: 'vat_not_registered',
        tone: 'critical',
        title: 'VAT is charged, but Company details say you aren’t registered',
        detail: `${what.join(', ').replace(/^./, (c) => c.toUpperCase())}${a.amount ? ` · KES\u00a0${amount(a.amount)} of VAT` : ''}. Until you answer, Axyon issues nothing with VAT. If you are registered, say so in Company details. If not, ask your accountant how to put it right.`,
        verb: 'Check',
        href: `${base}/settings/company`,
      });
    }
    if (a.kind === 'roles_review') {
      out.push({
        id: 'roles_review',
        tone: 'warning',
        title: 'Review who can do what',
        detail: a.lastAt ? `Last reviewed ${formatDate(a.lastAt.slice(0, 10))} · look over each role and who holds it every 90 days` : 'Not reviewed yet · look over each role and who holds it every 90 days',
        verb: 'Review',
        href: `${base}/settings/roles`,
      });
    }
    if (a.kind === 'journals_waiting') {
      out.push({
        id: 'journals_waiting',
        tone: 'warning',
        title: `${counted(a.count!, 'journal')} waiting for approval`,
        detail: `KES\u00a0${amount(a.amount)} · posted by someone else, so a second person checks it`,
        verb: 'Check',
        href: `${base}/reports/journals`,
      });
    }
    if (a.kind === 'vat_return') {
      out.push({
        id: 'vat',
        tone: 'warning',
        title: `VAT return for ${monthName(a.month!)} due ${formatDate(a.dueDate!).replace(/ \d{4}$/, '')}`,
        detail: `Estimated KES\u00a0${amount(a.amount)} so far · ${a.days} days left`,
        verb: 'Review',
        href: `${base}/reports/vat`,
      });
    }
  }
  if (canBrand && !h.setup.logo) out.push({ id: 'setup-look', tone: 'action', title: 'Add your logo and brand colours', detail: 'Axyon, your invoices and your sign-in page will carry them', verb: 'Set up', href: `${base}/settings/look` });
  if (canEdit && !h.setup.kraPin) out.push({ id: 'setup-pin', tone: 'action', title: 'Add your KRA PIN and VAT status', detail: 'Printed on every invoice, and needed for eTIMS later', verb: 'Add', href: `${base}/settings/company` });
  if (!h.setup.firstInvoice && can('invoices:create')) out.push({ id: 'setup-invoice', tone: 'action', title: 'Issue your first invoice', detail: 'Axyon works out the VAT and posts it to your books', verb: 'New invoice', href: `${base}/invoices/new` });
  return out;
}

const SNOOZE_KEY = 'axyon.snoozed';
function loadSnoozed(today: string): Record<string, true> {
  try {
    const raw = JSON.parse(localStorage.getItem(SNOOZE_KEY) ?? '{}') as { day?: string; ids?: Record<string, true> };
    return raw.day === today ? raw.ids ?? {} : {};
  } catch {
    return {};
  }
}
function saveSnoozed(today: string, ids: Record<string, true>) {
  try {
    localStorage.setItem(SNOOZE_KEY, JSON.stringify({ day: today, ids }));
  } catch {
    /* private browsing: snoozes last for this visit only */
  }
}

export default function HomePage() {
  const { companyId, me, companyName, can, look } = useCompany();
  const base = `/c/${companyId}`;
  const { data: h, error, reload } = useApi<HomeData>(`/v1/companies/${companyId}/home`);
  const [snoozed, setSnoozed] = useState<Record<string, true>>({});
  // Wide screens show every widget at once; narrower ones keep the flip-through stack.
  const wide = useMedia('(min-width: 1280px)');

  useEffect(() => {
    if (h) setSnoozed(loadSnoozed(h.today));
  }, [h]);

  const todos = useMemo(() => (h ? buildTodos(h, base, can) : []), [h, base, can]);
  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!h) return <PageSkeleton />;

  const open = todos.filter((t) => !snoozed[t.id]);
  const hour = new Date(Date.now() + 3 * 3_600_000).getUTCHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const first = me.name.split(' ')[0];
  const r = h.receivables;
  // Wide screens: a long list on the left is matched by the other widgets on the right, so neither half stands empty.
  const news = hasNews(can);
  const long = todos.length > 5;
  const widgets = [
    h.flow && <section key="flow" aria-labelledby="w-flow" className="widget-card"><h2 id="w-flow" className="heading widget-title">Money flow this month</h2><Flow f={h.flow} /></section>,
    h.cash && <section key="cash" aria-labelledby="w-cash" className="widget-card"><h2 id="w-cash" className="heading widget-title">Cash ahead</h2><CashAhead c={h.cash} /></section>,
    h.divisions && <section key="div" aria-labelledby="w-div" className="widget-card"><h2 id="w-div" className="heading widget-title">Revenue by division</h2><Divisions d={h.divisions} /></section>,
  ].filter(Boolean) as React.ReactNode[];
  const recentRight = wide && news && (!r || (long && todos.length > 9));
  const right = [...(long ? widgets : []), ...(recentRight ? [<div key="recent" style={{ padding: '4px 4px 0' }}><Recent h={h} base={base} size={18} /></div>] : [])];
  const below = long ? [] : widgets;
  const left = { recent: wide && news && !recentRight };
  const toggle = (id: string, on: boolean) => {
    const next = { ...snoozed };
    if (on) next[id] = true;
    else delete next[id];
    setSnoozed(next);
    saveSnoozed(h.today, next);
  };

  return (
    <main className="page">
      <header className="row-between" style={{ alignItems: 'flex-start', position: 'relative' }}>
        <div style={{ flex: '1 1 560px', maxWidth: 780 }}>
          <div className="eyebrow">{new Date(`${h.today}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })} · {companyName}</div>
          <h1 className="display" style={{ marginTop: 10 }}>{greeting}, {first}.</h1>
          <p className="lead" style={{ marginTop: 14, fontSize: 21, lineHeight: '31px' }}>
            {open.length === 0 ? 'You’re all caught up.' : `${words[open.length] ?? open.length} thing${open.length === 1 ? '' : 's'} need${open.length === 1 ? 's' : ''} you today.`}
            {r && r.total > 0 && (
              <>
                {' '}Clients owe {companyName.replace(/ (Ltd|Limited)\.?$/i, '')} <b className="figure" style={{ color: 'var(--ink)' }}>KES&nbsp;{amount(r.total)}</b>
                {r.overdue > 0 ? <>, and <b className="figure" style={{ color: 'var(--critical)' }}>KES&nbsp;{amount(r.overdue)}</b> of it is overdue.</> : ', none of it overdue.'}
              </>
            )}
          </p>
        </div>
        <Kpis h={h} />
      </header>

      <div className="grid-12" style={{ position: 'relative' }}>
        <section aria-labelledby="na" className={`${wide ? (r || right.length ? 'span-5' : 'span-12') : r || h.flow || h.cash || h.divisions ? 'span-7' : 'span-12'} stack`} style={{ gap: 14, alignContent: 'start' }}>
          <div className="row">
            <Ring done={todos.length - open.length} total={todos.length} />
            <h2 id="na" className="heading" style={{ fontSize: 18 }}>Needs attention</h2>
            <span className="muted small">{open.length === 0 ? 'All clear' : `${open.length} of ${todos.length} left`}</span>
          </div>
          <div className="card" style={{ padding: '6px 22px', borderRadius: 22 }}>
            {todos.length === 0 && (
              <div className="todo"><span className="muted">Nothing needs you right now. Late payments, approvals, your tasks and tax dates show up here.</span></div>
            )}
            {todos.map((t) =>
              snoozed[t.id] ? (
                <div key={t.id} className="todo settle">
                  <span style={{ width: 22, height: 22, borderRadius: 999, background: 'var(--success)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}><Check size={14} strokeWidth={2.6} aria-hidden /></span>
                  <span style={{ flex: 1, color: 'var(--ink-soft)' }}>{t.title} · hidden until tomorrow</span>
                  <button className="btn btn-ghost btn-sm" onClick={() => toggle(t.id, false)}>Undo</button>
                </div>
              ) : (
                <div key={t.id} className="todo">
                  <span className="todo-dot" style={{ background: t.tone === 'critical' ? 'var(--critical)' : t.tone === 'warning' ? 'var(--warning-dot)' : 'var(--axis)', boxShadow: `0 0 0 4px ${t.tone === 'critical' ? 'var(--critical-soft)' : t.tone === 'warning' ? 'var(--warning-soft)' : 'var(--axis-soft)'}` }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 15 }}>{t.title}</div>
                    <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>{t.detail}</div>
                  </div>
                  <div className="todo-actions">
                    <button className="btn btn-ghost btn-sm muted" onClick={() => toggle(t.id, true)} title="Hide until tomorrow">Later</button>
                    <Link className="btn btn-sm" href={t.href}>{t.verb}</Link>
                  </div>
                </div>
              ),
            )}
          </div>
          <ForYou companyId={companyId} notices={h.forYou} onChanged={reload} />
          {left.recent && <div style={{ marginTop: 10 }}><Recent h={h} base={base} /></div>}
        </section>

        {wide ? (
          (h.receivables || right.length > 0) && (
            <div className="span-7 stack" style={{ gap: 28, alignContent: 'start' }}>
              {h.receivables && (
                <section aria-labelledby="mi" className="stack" style={{ gap: 14 }}>
                  <div className="row"><h2 id="mi" className="heading" style={{ fontSize: 18, flex: 1 }}>Money coming in</h2><Link className="small" href={`${base}/invoices?status=issued`}>All unpaid invoices</Link></div>
                  <div className="widget-card"><MoneyIn r={h.receivables} base={base} anyIssued={h.setup.firstInvoice} tall /></div>
                </section>
              )}
              {right.length > 0 && <div className="widget-row widget-row-2">{right}</div>}
            </div>
          )
        ) : h.receivables || h.flow || h.cash || h.divisions ? (
          <section aria-label="Your business at a glance" className="span-5">
            <WidgetStack h={h} base={base} />
          </section>
        ) : null}
      </div>

      {wide && below.length > 0 && <div className="widget-row" style={{ position: 'relative' }}>{below}</div>}

      <div className="grid-12" style={{ position: 'relative', alignItems: 'start' }}>
        <section aria-labelledby="tc" className={`${wide || !news ? 'span-12' : 'span-7'} card`} style={{ background: 'color-mix(in srgb, var(--surface-raised) 72%, transparent)' }}>
          <div className="row-between"><h2 id="tc" className="heading" style={{ fontSize: 16 }}>Tax and payroll calendar</h2><span className="small muted">Kenya · next 6 weeks</span></div>
          <Calendar items={h.calendar} />
        </section>
        {!wide && news && <div className="span-5" style={{ padding: '20px 4px' }}><Recent h={h} base={base} /></div>}
      </div>
    </main>
  );
}

/** The four numbers an owner checks first, along the top on wide screens. */
function Kpis({ h }: { h: HomeData }) {
  const items = [
    h.receivables && { label: 'Owed to you', value: h.receivables.total, tone: 'ink' },
    h.receivables && { label: 'Overdue', value: h.receivables.overdue, tone: h.receivables.overdue > 0 ? 'critical' : 'ink' },
    h.cash && { label: 'In the bank', value: h.cash.today, tone: 'ink' },
    h.flow && { label: 'Invoiced this month', value: h.flow.invoiced, tone: 'ink' },
  ].filter(Boolean) as { label: string; value: number; tone: string }[];
  if (!items.length) return null;
  return (
    <dl className="kpis" aria-label="Key figures">
      {items.map((k) => (
        <div key={k.label} className="kpi">
          <dt>{k.label}</dt>
          <dd className="figure" style={k.tone === 'critical' ? { color: 'var(--critical)' } : undefined}><span className="cur">KES</span>{shortKes(k.value).replace(/KES\s/, '')}</dd>
        </div>
      ))}
    </dl>
  );
}

function Ring({ done, total }: { done: number; total: number }) {
  const c = 94.2;
  const v = total ? (c * done) / total : c;
  return (
    <svg viewBox="0 0 36 36" aria-hidden style={{ width: 30, height: 30, transform: 'rotate(-90deg)' }}>
      <circle cx="18" cy="18" r="15" fill="none" stroke="var(--line)" strokeWidth="4" />
      <circle cx="18" cy="18" r="15" fill="none" stroke="var(--axis)" strokeWidth="4" strokeLinecap="round" strokeDasharray={`${v.toFixed(1)} ${c}`} style={{ transition: 'stroke-dasharray .4s' }} />
    </svg>
  );
}

const NEWS_ICONS: Record<NewsIcon, typeof FileText> = { invoice: FileText, money: Wallet, reversed: Undo2, asset: Armchair, depreciation: TrendingDown };

/** The latest five things that happened, of the kinds this person may see. */
function Recent({ h, base, size = 16 }: { h: HomeData; base: string; size?: number }) {
  const lines = h.recent.flatMap((e) => { const line = newsLine(e); return line ? [{ line, at: e.at, id: `${e.type}${e.subjectId}${e.at}` }] : []; }).slice(0, 5);
  return (
    <section aria-labelledby="ra" className="stack" style={{ gap: 12, alignContent: 'start' }}>
      <h2 id="ra" className="heading" style={{ fontSize: size }}>Recent</h2>
      {lines.length === 0 && <p className="muted small">What happens in your part of Axyon will appear here.</p>}
      {lines.map((l) => <RecentLine key={l.id} line={l.line} at={l.at} base={base} />)}
    </section>
  );
}

function RecentLine({ line, at, base }: { line: NewsLine; at: string; base: string }) {
  const when = (() => {
    const d = new Date(at);
    const today = new Date();
    return d.toDateString() === today.toDateString() ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  })();
  const Icon = NEWS_ICONS[line.icon];
  const paid = line.icon === 'money';
  return (
    <div className="row" style={{ gap: 10, fontSize: 13 }}>
      <span aria-hidden style={{ width: 28, height: 28, borderRadius: 999, background: paid ? 'var(--success-soft)' : 'var(--surface)', color: paid ? 'var(--success)' : 'var(--ink-soft)', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}><Icon size={14} strokeWidth={1.8} /></span>
      <span style={{ flex: 1, minWidth: 0 }}>{line.path ? <Link href={`${base}${line.path}`} style={{ color: 'inherit' }}>{line.text}</Link> : line.text}</span>
      <span className="muted small" style={{ whiteSpace: 'nowrap' }}>{when}</span>
    </div>
  );
}

function Calendar({ items }: { items: HomeData['calendar'] }) {
  const [box, W] = useWidth<HTMLDivElement>(700);
  const span = 45;
  const x = (d: number) => 14 + (Math.min(d, span) / span) * (W - 40);
  const byDate = new Map<string, { date: string; days: number; titles: string[]; amount?: number }>();
  for (const i of items) {
    const e = byDate.get(i.date) ?? { date: i.date, days: i.days, titles: [] };
    e.titles.push(i.kind === 'vat' ? 'VAT' : i.kind === 'instalment_tax' ? (e.titles.length ? 'instalment tax' : 'Instalment tax') : i.kind === 'housing_levy' ? (e.titles.length ? 'housing levy' : 'Housing levy') : 'PAYE, SHIF, NSSF, NITA');
    // What approved pay runs still owe on that day (only sent to people who may see payroll).
    if (i.amount) e.amount = (e.amount ?? 0) + i.amount;
    byDate.set(i.date, e);
  }
  const day = (m: { date: string; days: number }) => `${formatDate(m.date).replace(/ \d{4}$/, '')} · ${m.days === 0 ? 'today' : m.days === 1 ? 'tomorrow' : `${m.days} days`}`;
  const marks = [...byDate.values()].map((m, i) => ({
    ...m,
    title: m.titles.join(' and '),
    detail: `${day(m)}${m.amount ? ` · ${formatMoney(m.amount).replace(/\.00$/, '')} to pay` : ''}`,
    x: x(m.days), under: i % 2 === 1, anchor: x(m.days) > W - 120 ? 'end' as const : 'middle' as const,
  }));
  // Every word on the line, by the height it is written at. Where two would touch, the dates are a list instead.
  const written = [
    { y: 28, x: 14, width: textWidth('Today', 12, 600), anchor: 'start' as const },
    ...marks.flatMap((m) => [
      { y: m.under ? 80 : 28, x: m.x, width: textWidth(m.title, 12, 600), anchor: m.anchor },
      { y: m.under ? 94 : 80, x: m.x, width: textWidth(m.detail, 11.5), anchor: m.anchor },
    ]),
  ];
  const crowded = [28, 80, 94].some((y) => collide(written.filter((w) => w.y === y)));
  const colour = (m: { days: number }) => (m.days <= 3 ? 'var(--critical)' : 'var(--warning-dot)');
  return (
    <div ref={box}>
      {crowded ? (
        <ul className="home-dates">
          {marks.map((m) => (
            <li key={m.date}>
              <span className="dot" aria-hidden style={{ background: colour(m) }} />
              <span><b>{m.title}</b><span className="small muted">{m.detail}</span></span>
            </li>
          ))}
        </ul>
      ) : (
        <svg width={W} height={96} viewBox={`0 0 ${W} 96`} role="img" aria-label={items.map((i) => `${i.title} on ${formatDate(i.date)}`).join('; ') || 'No deadlines in the next six weeks'} style={{ width: '100%', height: 96, display: 'block', marginTop: 10 }}>
          <line x1="14" y1="48" x2={W - 14} y2="48" stroke="var(--line)" strokeWidth="2" strokeLinecap="round" />
          <circle cx="14" cy="48" r="6" fill="var(--axis)" />
          <text x="14" y="28" fontSize="12" fontWeight="600" fill="var(--ink)">Today</text>
          {marks.map((m) => (
            <g key={m.date}>
              <circle cx={m.x} cy="48" r="5" fill="var(--surface-raised)" stroke={colour(m)} strokeWidth="2" />
              <text x={m.x} y={m.under ? 80 : 28} textAnchor={m.anchor} fontSize="12" fontWeight="600" fill="var(--ink)">{m.title}</text>
              <text x={m.x} y={m.under ? 94 : 80} textAnchor={m.anchor} fontSize="11.5" fill="var(--ink-muted)">{m.detail}</text>
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- widget stack

function WidgetStack({ h, base }: { h: HomeData; base: string }) {
  const cards = [
    h.receivables && { key: 'in', title: 'Money coming in', body: <MoneyIn r={h.receivables} base={base} anyIssued={h.setup.firstInvoice} /> },
    h.flow && { key: 'flow', title: 'Money flow this month', body: <Flow f={h.flow} /> },
    h.cash && { key: 'cash', title: 'Cash ahead', body: <CashAhead c={h.cash} /> },
    h.divisions && { key: 'div', title: 'Revenue by division', body: <Divisions d={h.divisions} /> },
  ].filter(Boolean) as { key: string; title: string; body: React.ReactNode }[];
  const [i, setI] = useState(0);
  const last = useRef(0);
  if (cards.length === 0) return null;
  const go = (n: number) => setI(((n % cards.length) + cards.length) % cards.length);
  const card = cards[i]!;

  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="row">
        <h2 className="heading" style={{ fontSize: 18, flex: 1 }} aria-live="polite">{card.title}</h2>
        <span className="small muted figure">{i + 1} of {cards.length}</span>
        <button className="nav-btn" aria-label="Previous widget" onClick={() => go(i - 1)}><ChevronUp size={15} /></button>
        <button className="nav-btn" aria-label="Next widget" onClick={() => go(i + 1)}><ChevronDown size={15} /></button>
      </div>
      <div
        className="stack-wrap"
        onWheel={(e) => {
          const now = Date.now();
          if (Math.abs(e.deltaY) < 8 || now - last.current < 500) return;
          last.current = now;
          go(i + (e.deltaY > 0 ? 1 : -1));
        }}
      >
        <div className="stack-peek" aria-hidden style={{ left: '7%', right: '7%', opacity: 0.5 }} />
        <div className="stack-peek" aria-hidden style={{ left: '3.5%', right: '3.5%', bottom: 9, opacity: 0.8 }} />
        <div className="stack-card">
          <div key={card.key} className="enter" style={{ flex: 1, minWidth: 0 }}>{card.body}</div>
          <div role="tablist" aria-label="Widgets" style={{ display: 'flex', flexDirection: 'column', gap: 6, justifyContent: 'center' }}>
            {cards.map((c, n) => (
              <button key={c.key} role="tab" aria-selected={n === i} aria-label={c.title} className="pdot" onClick={() => go(n)} style={{ height: n === i ? 22 : 6, background: n === i ? 'var(--axis)' : 'var(--line-strong)' }} />
            ))}
          </div>
        </div>
      </div>
      <p className="small muted" style={{ textAlign: 'center' }}>Scroll on the stack, or use the arrows, to flip between widgets</p>
    </div>
  );
}

function MoneyIn({ r, base, anyIssued, tall }: { r: NonNullable<HomeData['receivables']>; base: string; anyIssued: boolean; tall?: boolean }) {
  const [box, W] = useWidth<HTMLDivElement>(440);
  const [sel, setSel] = useState<OpenInvoice | null>(r.invoices.find((i) => i.daysToDue < 0) ?? r.invoices[0] ?? null);
  if (r.count === 0)
    return anyIssued ? (
      <Empty title="Nothing waiting to be paid" text="Every invoice you’ve issued is paid. New ones will appear here by due date." />
    ) : (
      <Empty title="No invoices yet" text="Each unpaid invoice will appear here as a dot on its due date, so you can see at a glance what’s late and what’s coming." />
    );
  const H = tall ? 260 : 168;
  // Stretch back far enough to show the oldest overdue invoice (up to 12 weeks), so no dot sits off the edge.
  const oldest = Math.min(0, ...r.invoices.map((i) => i.daysToDue));
  const lo = Math.max(-84, Math.min(-21, Math.floor((oldest - 4) / 7) * 7));
  const hi = 45;
  const pad = tall ? 26 : 18;
  const x = (d: number) => pad + ((Math.max(lo, Math.min(hi, d)) - lo) / (hi - lo)) * (W - pad * 2);
  const ticks = [-84, -56, -28, -14].filter((t) => t >= lo + 3);
  const max = Math.max(...r.invoices.map((i) => i.outstanding));
  const rad = (v: number) => (tall ? 7 : 6) + (tall ? 16 : 12) * Math.sqrt(v / max);
  // Each dot finds a free height in the band, and shows its figure only where the figure can be read.
  const at = r.invoices.map((i) => ({ x: x(i.daysToDue), r: rad(i.outstanding) }));
  const ys = placeDots(at, 22, H - 30);
  const figures = readableDots(at.map((d, n) => ({ ...d, y: ys[n]! })), 28);
  const tx = x(0);
  const weeks = fitLabels([
    { key: 0, text: 'Today', x: tx, fill: 'var(--ink)', weight: 600 },
    ...ticks.map((t) => ({ key: t, text: `${-t / 7} weeks ago`, x: x(t), fill: 'var(--critical)', weight: 400 })),
    ...[28, 14, 42].map((t) => ({ key: t, text: `+${t / 7} weeks`, x: x(t), fill: 'var(--ink-muted)', weight: 400 })),
  ].map((l) => ({ ...l, width: textWidth(l.text, 11, l.weight) })), W);
  return (
    <div ref={box}>
      <div className="row" style={{ alignItems: 'baseline', gap: 10 }}><Kes cents={r.total} className="big-figure" /><span className="small muted">from {r.count} invoice{r.count === 1 ? '' : 's'}</span></div>
      <div style={{ display: 'flex', gap: 6, marginTop: 12, height: 6 }}>
        {r.overdue > 0 && <span style={{ flex: r.overdue, background: 'var(--critical)', borderRadius: 999 }} />}
        {r.next14 > 0 && <span style={{ flex: r.next14, background: 'var(--axis)', borderRadius: 999 }} />}
        {r.later > 0 && <span style={{ flex: r.later, background: 'color-mix(in srgb, var(--axis) 35%, var(--surface-raised))', borderRadius: 999 }} />}
      </div>
      <div className="grid-3 money-split" style={{ gap: 8, marginTop: 8, fontSize: 12, lineHeight: '16px' }}>
        <div><div style={{ color: 'var(--critical)', fontWeight: 600 }}>Overdue</div><div className="figure">{amount(r.overdue)}</div></div>
        <div><div style={{ fontWeight: 600, color: 'var(--ink-soft)' }}>Next 2 weeks</div><div className="figure">{amount(r.next14)}</div></div>
        <div><div style={{ fontWeight: 600, color: 'var(--ink-soft)' }}>Later</div><div className="figure">{amount(r.later)}</div></div>
      </div>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Unpaid invoices placed by due date. Choose a dot for its details." style={{ width: '100%', height: H, display: 'block', marginTop: 10 }}>
        <rect x="6" y="18" width={Math.max(0, tx - 6)} height={H - 44} rx="12" fill="var(--critical-soft)" />
        <line x1="6" y1={H - 26} x2={W - 6} y2={H - 26} stroke="var(--line)" />
        {[7, 14, 21, 28, 35, 42].map((d) => <line key={d} x1={x(d)} y1="18" x2={x(d)} y2={H - 26} stroke="var(--line)" strokeDasharray="1 5" />)}
        <line x1={tx} y1="10" x2={tx} y2={H - 20} stroke="var(--ink)" strokeWidth="1.2" strokeDasharray="2 3" />
        {r.invoices.map((inv, n) => {
          const over = inv.daysToDue < 0;
          const cx = x(inv.daysToDue);
          const cy = ys[n]!;
          const on = sel?.id === inv.id;
          return (
            <g key={inv.id} role="button" tabIndex={0} aria-label={`${inv.client}, ${inv.number}, KES\u00a0${amount(inv.outstanding)}`} style={{ cursor: 'pointer', outline: 'none' }} onClick={() => setSel(inv)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setSel(inv)}>
              {on && <circle cx={cx} cy={cy} r={rad(inv.outstanding) + 5} fill="none" stroke={over ? 'var(--critical)' : 'var(--axis)'} strokeOpacity=".4" strokeWidth="2" />}
              <circle cx={cx} cy={cy} r={rad(inv.outstanding)} fill={over ? 'var(--critical)' : 'var(--axis)'} fillOpacity={over ? 0.85 : Math.max(0.3, 0.92 - inv.daysToDue / 60)} />
              {tall && figures[n] && <text x={cx} y={cy + 4} textAnchor="middle" fontSize="10.5" fontWeight="600" fill="#fff" style={{ pointerEvents: 'none' }}>{shortKes(inv.outstanding).replace(/KES\s/, '')}</text>}
            </g>
          );
        })}
        {weeks.map((l) => <text key={l.key} x={l.x} y={H - 6} textAnchor="middle" fontSize="11" fontWeight={l.weight} fill={l.fill}>{l.text}</text>)}
      </svg>
      {sel && (
        <div className="soft-box row" style={{ marginTop: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{sel.client} <span className="figure muted" style={{ fontWeight: 400 }}>· {sel.number}</span></div>
            <div className="figure small" style={{ color: sel.daysToDue < 0 ? 'var(--critical)' : 'var(--ink-muted)' }}>
              KES&nbsp;{amount(sel.outstanding)} · {sel.daysToDue < 0 ? `${-sel.daysToDue} days overdue` : sel.daysToDue === 0 ? 'due today' : `due in ${sel.daysToDue} days`}
            </div>
          </div>
          <Link className="btn btn-sm" href={`${base}/invoices/${sel.id}`}>Open</Link>
        </div>
      )}
    </div>
  );
}

function Flow({ f }: { f: NonNullable<HomeData['flow']> }) {
  if (f.invoiced === 0 && f.paid === 0) return <Empty title="Nothing invoiced this month yet" text="Once you invoice and get paid, you’ll see the money move from invoiced to received here." />;
  const month = new Date(`${f.month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
  const [box, W] = useWidth<HTMLDivElement>(420);
  const top = Math.max(f.invoiced, f.paid, 1);
  const H = 150;
  const R = W - 24;
  const hi = (v: number) => Math.max(4, (v / top) * H);
  const a = hi(f.invoiced);
  const p = hi(Math.min(f.paid, f.invoiced || f.paid));
  const gap = Math.max(0, a - p);
  return (
    <div ref={box}>
      <div className="small muted">{month}, from invoiced to received</div>
      <div className="grid-2" style={{ gap: 8, marginTop: 12 }}>
        <div><div className="small muted">Invoiced</div><Kes cents={f.invoiced} className="heading" /></div>
        <div><div className="small muted">Received</div><Kes cents={f.paid} className="heading" /></div>
      </div>
      <svg width={W} height={200} viewBox={`0 0 ${W} 200`} role="img" aria-label={`${month}: KES\u00a0${amount(f.invoiced)} invoiced, KES\u00a0${amount(f.paid)} received`} style={{ width: '100%', height: 200, display: 'block', marginTop: 12 }}>
        <path d={`M12 20 C ${R / 2} 20, ${R / 2} 30, ${R} 30 L ${R} ${30 + p} C ${R / 2} ${30 + p}, ${R / 2} ${20 + p}, 12 ${20 + p} Z`} fill="var(--axis)" fillOpacity=".3" />
        {gap > 0 && <path d={`M12 ${20 + p} C ${R / 2} ${20 + p}, ${R / 2} ${48 + p}, ${R} ${48 + p} L ${R} ${48 + p + gap} C ${R / 2} ${48 + p + gap}, ${R / 2} ${20 + a}, 12 ${20 + a} Z`} fill="var(--axis)" fillOpacity=".1" />}
        <rect x="0" y="20" width="12" height={a} rx="3" fill="var(--axis)" />
        <rect x={R} y="30" width="12" height={p} rx="3" fill="var(--axis)" />
        {gap > 0 && <rect x={R} y={48 + p} width="6" height={gap} rx="2" fill="var(--axis)" fillOpacity=".4" />}
      </svg>
      <div className="grid-2" style={{ gap: 12, marginTop: 10, fontSize: 12, lineHeight: '17px' }}>
        <div className="soft-box"><div style={{ fontWeight: 600, fontSize: 13 }}>Still owed, all months</div><div className="figure muted">KES&nbsp;{amount(f.owed)}</div></div>
        <div className="soft-box"><div style={{ fontWeight: 600, fontSize: 13 }}>Overdue</div><div className="figure" style={{ color: f.overdue ? 'var(--critical)' : 'var(--ink-muted)', fontWeight: f.overdue ? 600 : 400 }}>KES&nbsp;{amount(f.overdue)}</div></div>
      </div>
      {f.quotesWon !== null && <p className="small muted" style={{ marginTop: 8 }}>Quotes won this month: <b className="figure" style={{ color: 'var(--ink)' }}>KES&nbsp;{amount(f.quotesWon)}</b></p>}
    </div>
  );
}

function CashAhead({ c }: { c: NonNullable<HomeData['cash']> }) {
  const pts = c.forecast;
  const vals = pts.map((p) => p.balance);
  const min = Math.min(...vals, 0);
  const max = Math.max(...vals, 1);
  const [box, W] = useWidth<HTMLDivElement>(440);
  const H = 170;
  const xs = (n: number) => (n / (pts.length - 1)) * W;
  const ys = (v: number) => 14 + (1 - (v - min) / (max - min || 1)) * (H - 28);
  const line = pts.map((p, n) => `${n ? 'L' : 'M'}${xs(n).toFixed(1)} ${ys(p.balance).toFixed(1)}`).join(' ');
  const end = pts[pts.length - 1]!;
  return (
    <div ref={box}>
      <div className="row" style={{ alignItems: 'baseline', gap: 10 }}><Kes cents={c.today} className="big-figure" /><span className="small muted">in the bank today</span></div>
      <p style={{ fontSize: 13, color: 'var(--ink-soft)', marginTop: 6 }}>
        Expected <b className="figure" style={{ color: 'var(--ink)' }}>KES&nbsp;{amount(end.balance)}</b> by {formatDate(end.date).replace(/ \d{4}$/, '')} as invoices fall due.
      </p>
      <svg width={W} height={H + 24} viewBox={`0 0 ${W} ${H + 24}`} role="img" aria-label={`Cash from KES\u00a0${amount(c.today)} today to KES\u00a0${amount(end.balance)} in 30 days`} style={{ width: '100%', height: H + 24, display: 'block', marginTop: 14 }}>
        <line x1="0" y1={H} x2={W} y2={H} stroke="var(--line)" />
        <path d={`${line} L ${W} ${H} L 0 ${H} Z`} fill="var(--axis)" fillOpacity=".09" />
        <path d={line} fill="none" stroke="var(--axis)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" strokeDasharray="5 5" />
        <circle cx="0" cy={ys(c.today)} r="5" fill="var(--surface-raised)" stroke="var(--axis)" strokeWidth="2.2" transform="translate(5 0)" />
        <text x="0" y={H + 18} fontSize="11" fontWeight="600" fill="var(--ink)">Today</text>
        <text x={W} y={H + 18} textAnchor="end" fontSize="11" fill="var(--ink-muted)">{formatDate(end.date).replace(/ \d{4}$/, '')}</text>
      </svg>
      <p className="small muted" style={{ marginTop: 6 }}>{c.basis === 'invoices_and_bills' ? 'Estimate from invoices and supplier bills as they fall due. It leaves out pay and payroll taxes, VAT, overdue invoices and new sales.' : 'Estimate from invoices as they fall due. It leaves out supplier bills, pay and payroll taxes, VAT, overdue invoices and new sales.'}</p>
    </div>
  );
}

function Divisions({ d }: { d: NonNullable<HomeData['divisions']> }) {
  const month = new Date(`${d.month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
  if (d.rows.length === 0) return <Empty title={`No revenue booked in ${month} yet`} text="Tag invoice lines with a division to see where your revenue comes from." />;
  const shades = [100, 74, 52, 34, 18, 10];
  const rows = d.rows.filter((r) => r.amount > 0);
  return (
    <div>
      <div className="row" style={{ alignItems: 'baseline', gap: 10 }}><Kes cents={d.total} className="big-figure" /><span className="small muted">invoiced in {month}</span></div>
      <div style={{ display: 'flex', height: 16, borderRadius: 999, overflow: 'hidden', gap: 3, marginTop: 18 }}>
        {rows.map((r, n) => <span key={r.name} title={r.name} style={{ flex: r.amount, background: `color-mix(in srgb, var(--axis) ${shades[n] ?? 10}%, var(--surface-raised))` }} />)}
      </div>
      <div style={{ marginTop: 14 }}>
        {d.rows.map((r, n) => {
          const change = r.lastMonth ? Math.round(((r.amount - r.lastMonth) / Math.abs(r.lastMonth)) * 100) : null;
          return (
            <div key={r.name} style={{ display: 'grid', gridTemplateColumns: '14px minmax(0,1fr) 96px 64px', gap: 10, alignItems: 'center', padding: '9px 0', borderBottom: n < d.rows.length - 1 ? '1px solid var(--line)' : 0 }}>
              <span style={{ width: 10, height: 10, borderRadius: 3, background: `color-mix(in srgb, var(--axis) ${shades[n] ?? 10}%, var(--surface-raised))` }} />
              <span>{r.name}</span>
              <span className="figure num">{amount(r.amount)}</span>
              <span className="figure num small" style={{ color: change === null ? 'var(--ink-muted)' : change >= 0 ? 'var(--success)' : 'var(--critical)' }}>{change === null ? 'new' : `${change > 0 ? '+' : change < 0 ? '−' : ''}${Math.abs(change)}%`}</span>
            </div>
          );
        })}
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>Change against last month</p>
    </div>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: 360, textAlign: 'center', gap: 6, padding: 20 }}>
      <div>
        <div className="heading">{title}</div>
        <p className="muted" style={{ marginTop: 6, maxWidth: 320 }}>{text}</p>
      </div>
    </div>
  );
}

import type { HomeData } from './api';
import { CHANNELS } from './labels';
import { kes } from './moneyIn';

// Home's "Recent" list in plain words: one line for every event code the API can send
// (packages/api/src/services/events.ts). A test fails when a code there has no words here, and a
// code without words is left out rather than shown as a code.

export type NewsItem = HomeData['recent'][number];
export type NewsIcon = 'invoice' | 'money' | 'reversed' | 'asset' | 'depreciation';
export interface NewsLine {
  text: string;
  /** Address under the company; null when there is nothing to open. */
  path: string | null;
  icon: NewsIcon;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const month = (v: unknown) => {
  const ym = str(v);
  return ym && /^\d{4}-\d{2}$/.test(ym) ? new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : null;
};
const PAID_BY: Record<string, string> = { ...CHANNELS, bank: 'bank transfer' };
const amount = (v: unknown) => (typeof v === 'number' ? ` · ${kes(v)}` : '');

export const NEWS: Record<string, (e: NewsItem) => NewsLine> = {
  'invoice.issued': (e) => ({
    text: `Invoice ${str(e.number) ?? ''} issued to ${str(e.client) ?? 'a client'}`.replace(/ {2}/, ' '), path: `/invoices/${e.subjectId}`, icon: 'invoice',
  }),
  'payment.received': (e) => ({
    text: `${str(e.client) ?? 'A client'} paid ${str(e.invoice) ?? 'an invoice'}${PAID_BY[String(e.channel)] ? ` by ${PAID_BY[String(e.channel)]}` : ''}${amount(e.amount)}`,
    path: e.receipt ? `/money-in/${e.subjectId}` : null, icon: 'money',
  }),
  'payment.reversed': (e) => ({
    text: `Payment for ${str(e.invoice) ?? 'an invoice'} reversed${amount(e.amount)}`, path: `/money-in/${e.subjectId}`, icon: 'reversed',
  }),
  'asset.added': (e) => {
    const many = Number(e.count) > 1;
    const name = [str(e.tag), str(e.name)].filter(Boolean).join(' ');
    return { text: many ? `${Number(e.count)} assets added, from ${str(e.tag) ?? 'a bill'}` : `${name || 'An asset'} added to the asset register`, path: str(e.name) ? `/assets/${e.subjectId}` : '/assets', icon: 'asset' };
  },
  'asset.depreciated': (e) => ({ text: month(e.month) ? `Depreciation for ${month(e.month)} posted` : 'Depreciation posted', path: '/assets/depreciation', icon: 'depreciation' }),
  'asset.disposed': (e) => ({ text: `${str(e.tag) ?? 'An asset'} ${e.kind === 'sale' ? 'sold' : 'written off'}`, path: `/assets/${e.subjectId}`, icon: 'asset' }),
};

export const newsLine = (e: NewsItem): NewsLine | null => (Object.hasOwn(NEWS, e.type) ? NEWS[e.type]!(e) : null);

/** Whether any news can ever reach this person: without one of these, Home has no Recent list to show. */
export const hasNews = (can: (perm: string) => boolean) => can('invoices:view') || can('payments:view') || can('assets:view');

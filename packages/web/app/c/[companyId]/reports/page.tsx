'use client';

import { Banknote, BookCheck, CalendarCheck, Certificate, ChartColumn, Hourglass, Landmark, NotebookPen, Rows3, Scale, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useCompany } from '@/components/Shell';
import { api, type JournalRequest, type ReportGlimpse } from '@/lib/api';
import type { SavedReport } from '@/lib/builtReports';
import { useApi } from '@/lib/useApi';
import '@/app/built-reports.css';

type Glimpse = { label: string; figure: ReactNode; critical?: boolean };
type Tile = { title: string; about: string; href: string; icon: LucideIcon; glimpse: Glimpse | null };

/** Whole shillings: a glimpse is a pointer to the report, which has the exact figure. */
function Kes({ cents, suffix }: { cents: number; suffix?: string }) {
  return (
    <>
      {cents < 0 ? '−' : ''}<span className="cur">KES</span>{Math.round(Math.abs(cents) / 100).toLocaleString('en-KE')}{suffix}
    </>
  );
}

const dayMonth = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Reports, grouped by the question they answer. Each tile carries one live figure from its report. */
export default function ReportsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const canJournals = can('journals:view');
  const base = `/c/${companyId}/reports`;
  const { data: g, error } = useApi<ReportGlimpse>(`/v1/companies/${companyId}/reports/glimpse`);
  const { data: saved } = useApi<SavedReport[]>(`/v1/companies/${companyId}/built-reports`);

  // If the figures cannot load, still say how many journals are waiting, as this page always has.
  const [waitingFallback, setWaitingFallback] = useState<number | null>(null);
  useEffect(() => {
    if (!error || !canJournals) return;
    api<JournalRequest[]>(`/v1/companies/${companyId}/journals/requests`).then((r) => setWaitingFallback(r.filter((j) => j.status === 'pending').length)).catch(() => undefined);
  }, [error, canJournals, companyId]);
  const waiting = g?.journals?.waiting ?? waitingFallback;

  const profit: Glimpse | null = g?.profit ? { label: g.profit.amount < 0 ? 'Loss this month' : 'Profit this month', figure: <Kes cents={Math.abs(g.profit.amount)} /> } : null;
  const cash: Glimpse | null = g?.cash ? { label: 'Cash today', figure: <Kes cents={g.cash.amount} /> } : null;
  const overdue: Glimpse | null = g?.overdue
    ? g.overdue.amount > 0
      ? { label: `${plural(g.overdue.invoices, 'invoice', 'invoices')} overdue`, figure: <Kes cents={g.overdue.amount} />, critical: true }
      : { label: 'Overdue', figure: 'None' }
    : null;
  const vat: Glimpse | null = g?.vat
    ? {
        // A month not yet over is still adding up: say so, so it isn't read as the return itself.
        label: g.vat.soFar ? `So far · return due ${dayMonth(g.vat.dueDate)}` : `Return due ${dayMonth(g.vat.dueDate)}`,
        figure: g.vat.payable > 0 ? <Kes cents={g.vat.payable} /> : g.vat.payable < 0 ? <Kes cents={-g.vat.payable} suffix=" credit" /> : 'Nothing to pay',
      }
    : null;
  const withholding: Glimpse | null = g?.withholding ? { label: 'Certificates', figure: g.withholding.count ? `${g.withholding.count} to collect` : 'All in' } : null;
  const netAssets: Glimpse | null = g?.netAssets ? { label: 'Net assets', figure: <Kes cents={g.netAssets.amount} /> } : null;
  const trial: Glimpse | null = g?.trialBalance
    ? { label: 'Debits and credits', figure: g.trialBalance.balanced ? 'Balanced' : <>Out by <Kes cents={Math.abs(g.trialBalance.difference)} /></> }
    : null;
  const journals: Glimpse | null = waiting === null || waiting === undefined ? null : { label: 'For approval', figure: waiting ? `${waiting} waiting` : 'None waiting' };

  const groups: { title: string; about: string; tiles: Tile[] }[] = [
    {
      title: 'Everyday',
      about: 'How the business is doing right now.',
      tiles: [
        { title: 'Profit and loss', about: 'What you earned, what it cost and what was left, for any period or division.', href: `${base}/profit-and-loss`, icon: ChartColumn, glimpse: profit },
        { title: 'Cash flow', about: 'What came in and went out of bank, M-Pesa and Paystack, month by month.', href: `${base}/cash-flow`, icon: Banknote, glimpse: cash },
        { title: 'Money owed by age', about: 'Who owes you and how late they are, so you know who to call first.', href: `${base}/aged-receivables`, icon: Hourglass, glimpse: overdue },
      ],
    },
    {
      title: 'Tax',
      about: 'What KRA expects and when.',
      tiles: [
        { title: 'VAT summary', about: 'VAT charged and paid each month, ready for your iTax return by the 20th.', href: `${base}/vat`, icon: Landmark, glimpse: vat },
        { title: 'Withholding certificates', about: 'Tax your clients held back, and the certificates still to collect.', href: `${base}/withholding`, icon: Certificate, glimpse: withholding },
      ],
    },
    {
      title: 'For your accountant',
      about: 'The formal books.',
      tiles: [
        { title: 'Balance sheet', about: 'What the company owns and owes on any date, and what is left for its owners.', href: `${base}/balance-sheet`, icon: Scale, glimpse: netAssets },
        { title: 'Trial balance', about: 'Every account’s balance for the month. Review each one, then lock the books.', href: `${base}/trial-balance`, icon: BookCheck, glimpse: trial },
        { title: 'Month-end close', about: 'A checklist for the month, step by step, then close it so nothing more can be posted.', href: `${base}/month-end`, icon: CalendarCheck, glimpse: null },
        ...(canJournals ? [{ title: 'Journals', about: 'Post manual adjustments, and approve the ones waiting on a second person.', href: `${base}/journals`, icon: NotebookPen, glimpse: journals }] : []),
      ],
    },
  ];

  return (
    <main className="page reports-hub">
      <div>
        <h1 className="title">Reports</h1>
        <p className="lead" style={{ marginTop: 8 }}>Straight from your books, always up to date.</p>
      </div>
      <div className="hub-groups">
        {groups.map((group) => (
          <Group key={group.title} {...group} />
        ))}
        <Group title="Your own" about="Ask your own question, and keep the answer up to date."
          tiles={[{ title: 'Build a report', about: 'Sales by client, costs by month, hours by person: choose what to add up and how to split it.', href: `${base}/build`, icon: Rows3, glimpse: null }]}>
          {saved && saved.length > 0 && (
            <ul className="rb-mine" aria-label="Saved reports">
              {saved.map((r) => (
                <li key={r.id}><Link href={`${base}/saved/${r.id}`}><b>{r.name}</b><span>{r.closed ? 'Can’t be opened now' : r.mine ? (r.shared ? 'Yours, shared' : 'Yours') : `Shared by ${r.by}`}</span></Link></li>
              ))}
            </ul>
          )}
        </Group>
      </div>
    </main>
  );
}

function Group({ title, about, tiles, children }: { title: string; about: string; tiles: Tile[]; children?: ReactNode }) {
  const id = useId();
  return (
    <section className="hub-group" aria-labelledby={id}>
      <div className="hub-group-head">
        <h2 className="heading" id={id}>{title}</h2>
        <p className="muted">{about}</p>
      </div>
      <div className="hub-tiles">
        {tiles.map((t) => (
          <ReportTile key={t.href} tile={t} />
        ))}
        {children}
      </div>
    </section>
  );
}

function ReportTile({ tile }: { tile: Tile }) {
  const id = useId();
  const { glimpse } = tile;
  return (
    <Link
      href={tile.href}
      className="hub-tile"
      aria-labelledby={`${id}-name`}
      aria-describedby={glimpse ? `${id}-glimpse ${id}-about` : `${id}-about`}
    >
      <span className="hub-tile-top">
        <span className="hub-plate" aria-hidden>
          <PlateIcon icon={tile.icon} />
        </span>
        {glimpse && (
          <span className="hub-glimpse" id={`${id}-glimpse`} data-critical={glimpse.critical || undefined}>
            <span className="small muted hub-glimpse-label">{glimpse.label}</span>
            <span className="hub-glimpse-figure">{glimpse.figure}</span>
          </span>
        )}
      </span>
      <span className="hub-tile-text">
        <span className="hub-tile-name" id={`${id}-name`}>{tile.title}</span>
        <span className="hub-tile-about" id={`${id}-about`}>{tile.about}</span>
      </span>
    </Link>
  );
}

/**
 * Every stroke in the icon is told it measures 1, so a single dash rule in the CSS can redraw
 * any Lucide icon on hover, whatever its real path lengths.
 */
function PlateIcon({ icon: Icon }: { icon: LucideIcon }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    svg.querySelectorAll('path, circle, rect, line, polyline, polygon, ellipse').forEach((el) => el.setAttribute('pathLength', '1'));
    svg.dataset.draw = '';
  }, []);
  return <Icon ref={ref} size={36} strokeWidth={1.5} aria-hidden />;
}

'use client';

import { ArrowRight, BookCheck, ChartColumn, Clock, FileStack, Scale, Stamp } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useCompany } from '@/components/Shell';
import { api, type JournalRequest } from '@/lib/api';

type Item = { title: string; about: string; href?: string; icon: typeof Scale; badge?: string };

/** Reports, grouped by the question they answer rather than by accounting jargon. */
export default function ReportsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const [pending, setPending] = useState(0);
  const base = `/c/${companyId}/reports`;
  useEffect(() => {
    if (!can('journals:view')) return;
    api<JournalRequest[]>(`/v1/companies/${companyId}/journals/requests`).then((r) => setPending(r.filter((j) => j.status === 'pending').length)).catch(() => undefined);
  }, [companyId, can]);

  const groups: { title: string; items: Item[] }[] = [
    {
      title: 'How the business is doing',
      items: [
        { title: 'Profit and loss', about: 'Income, costs and profit for any period, on accrual or cash basis, by division.', href: `${base}/profit-and-loss`, icon: ChartColumn },
        { title: 'Balance sheet', about: 'What the company owns and owes on a date.', href: `${base}/balance-sheet`, icon: Scale },
        { title: 'Cash flow', about: 'Money in and out of bank, M-Pesa and Paystack, month by month.', href: `${base}/cash-flow`, icon: FileStack },
      ],
    },
    {
      title: 'Who owes what',
      items: [{ title: 'Money owed by age', about: 'What each client owes, by how late it is.', href: `${base}/aged-receivables`, icon: Clock }],
    },
    {
      title: 'Tax',
      items: [
        { title: 'VAT summary', about: 'VAT month by month for your iTax return, with the date it’s due.', href: `${base}/vat`, icon: Stamp },
        { title: 'Withholding certificates', about: 'Tax clients withheld, and the certificates still to collect.', href: `${base}/withholding`, icon: Stamp },
      ],
    },
    {
      title: 'For your accountant',
      items: [
        { title: 'Trial balance', about: 'Every account’s balance, with opening, movement and adjustments. Review and lock the month.', href: `${base}/trial-balance`, icon: BookCheck },
        ...(can('journals:view') ? [{ title: 'Journals', about: 'Manual journals and the ones waiting for approval.', href: `${base}/journals`, icon: FileStack, ...(pending ? { badge: `${pending} waiting` } : {}) }] : []),
      ],
    },
  ];

  return (
    <main className="page page-narrow">
      <div>
        <h1 className="title">Reports</h1>
        <p className="lead" style={{ marginTop: 8 }}>Straight from your books, always up to date.</p>
      </div>
      {groups.map((g) => (
        <section key={g.title} className="stack" style={{ gap: 10 }}>
          <h2 className="eyebrow">{g.title}</h2>
          <div className="report-grid">
            {g.items.map((i) => {
              const Icon = i.icon;
              const body = (
                <>
                  <span className="report-icon" aria-hidden><Icon size={18} strokeWidth={1.8} /></span>
                  <span style={{ minWidth: 0 }}>
                    <span className="report-title">{i.title} {i.badge && <span className="tag tag-warning">{i.badge}</span>}{!i.href && <span className="tag">Soon</span>}</span>
                    <span className="small muted" style={{ display: 'block', marginTop: 2 }}>{i.about}</span>
                  </span>
                  {i.href && <ArrowRight size={16} aria-hidden className="report-arrow" />}
                </>
              );
              return i.href ? (
                <Link key={i.title} href={i.href} className="report-card">{body}</Link>
              ) : (
                <div key={i.title} className="report-card is-soon" aria-disabled>{body}</div>
              );
            })}
          </div>
        </section>
      ))}
    </main>
  );
}

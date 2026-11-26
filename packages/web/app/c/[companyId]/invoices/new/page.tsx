'use client';

import { applyRate, rulesFor, vatRate, type VatCode } from '@axyon/ledger';
import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, signInRedirect, type InvoiceDetail } from '@/lib/api';
import { DIVISIONS, REVENUE_ACCOUNTS, VAT_OPTIONS } from '@/lib/labels';
import { addDaysIso, formatMoney, parseMoney, todayIso } from '@/lib/money';

interface Line {
  key: number;
  description: string;
  amount: string;
  vat: VatCode;
  account: string;
  division: string;
}

let nextKey = 1;
const blankLine = (): Line => ({ key: nextKey++, description: '', amount: '', vat: 'standard', account: '4000', division: '' });

export default function NewInvoicePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const [client, setClient] = useState('');
  const [issueDate, setIssueDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState(addDaysIso(todayIso(), 30));
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const update = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  // The same VAT maths and rule pack the server uses, so the preview matches what gets posted.
  const totals = useMemo(() => {
    let pack;
    try {
      pack = rulesFor(issueDate);
    } catch {
      return null;
    }
    let net = 0;
    let vat = 0;
    for (const l of lines) {
      const cents = parseMoney(l.amount);
      if (cents === null) continue;
      net += cents;
      vat += applyRate(cents, vatRate(pack, l.vat));
    }
    return { net, vat, gross: net + vat };
  }, [lines, issueDate]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const bad = lines.findIndex((l) => !l.description.trim() || parseMoney(l.amount) === null);
    if (bad >= 0) return setError(`Line ${bad + 1} needs a description and an amount, for example 120,000.`);
    setBusy(true);
    setError(null);
    try {
      const invoice = await api<InvoiceDetail>(`/v1/companies/${companyId}/invoices`, {
        method: 'POST',
        body: {
          client,
          issueDate,
          dueDate,
          lines: lines.map((l) => ({
            description: l.description.trim(),
            net: parseMoney(l.amount),
            vat: l.vat,
            account: l.account,
            ...(l.division ? { division: l.division } : {}),
          })),
        },
      });
      router.push(`/c/${companyId}/invoices/${invoice.id}`);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError ? err.message : 'The invoice could not be issued.');
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <Link href={`/c/${companyId}/invoices`} className="small">← Invoices</Link>
        <h1 className="title">New invoice</h1>
      </div>

      <form className="stack" onSubmit={onSubmit} style={{ gap: 'var(--space-6)' }}>
        <ErrorNote message={error} />

        <section className="card grid-3">
          <div className="field">
            <label htmlFor="client">Client</label>
            <input id="client" className="input" value={client} onChange={(e) => setClient(e.target.value)} required maxLength={200} autoFocus />
          </div>
          <div className="field">
            <label htmlFor="issueDate">Issue date</label>
            <input id="issueDate" type="date" className="input" value={issueDate} required
              onChange={(e) => { setIssueDate(e.target.value); setDueDate(addDaysIso(e.target.value, 30)); }} />
          </div>
          <div className="field">
            <label htmlFor="dueDate">Due date</label>
            <input id="dueDate" type="date" className="input" value={dueDate} min={issueDate} required onChange={(e) => setDueDate(e.target.value)} />
            <span className="hint">30 days unless you change it.</span>
          </div>
        </section>

        <section className="card stack">
          <h2 className="heading">Lines</h2>
          <datalist id="divisions">{DIVISIONS.map((d) => <option key={d} value={d} />)}</datalist>
          <div className="lines">
            {lines.map((l, i) => (
              <div className="line-row" key={l.key}>
                <div className="field">
                  <label htmlFor={`desc-${l.key}`}>{i === 0 ? 'Description' : <span className="sr-only">Description</span>}</label>
                  <input id={`desc-${l.key}`} className="input" value={l.description} onChange={(e) => update(l.key, { description: e.target.value })} maxLength={500} required />
                </div>
                <div className="field">
                  <label htmlFor={`acct-${l.key}`}>{i === 0 ? 'Revenue type' : <span className="sr-only">Revenue type</span>}</label>
                  <select id={`acct-${l.key}`} className="select" value={l.account} onChange={(e) => update(l.key, { account: e.target.value })}>
                    {REVENUE_ACCOUNTS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor={`div-${l.key}`}>{i === 0 ? 'Division' : <span className="sr-only">Division</span>}</label>
                  <input id={`div-${l.key}`} className="input" list="divisions" value={l.division} onChange={(e) => update(l.key, { division: e.target.value })} maxLength={100} />
                </div>
                <div className="field">
                  <label htmlFor={`vat-${l.key}`}>{i === 0 ? 'VAT' : <span className="sr-only">VAT</span>}</label>
                  <select id={`vat-${l.key}`} className="select" value={l.vat} onChange={(e) => update(l.key, { vat: e.target.value as VatCode })}>
                    {VAT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor={`amt-${l.key}`}>{i === 0 ? 'Amount (KES)' : <span className="sr-only">Amount</span>}</label>
                  <input id={`amt-${l.key}`} className="input mono num" inputMode="decimal" placeholder="0.00" value={l.amount}
                    aria-invalid={l.amount !== '' && parseMoney(l.amount) === null}
                    onChange={(e) => update(l.key, { amount: e.target.value })} required />
                </div>
                <button type="button" className="btn btn-ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1}
                  onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>
          <div>
            <button type="button" className="btn" onClick={() => setLines((ls) => [...ls, blankLine()])}>
              <Plus size={16} aria-hidden /> Add line
            </button>
          </div>

          {totals ? (
            <div className="totals">
              <div><span className="muted">Subtotal</span><span className="figure">{formatMoney(totals.net)}</span></div>
              <div><span className="muted">VAT</span><span className="figure">{formatMoney(totals.vat)}</span></div>
              <div className="grand"><span>Total</span><span className="figure">{formatMoney(totals.gross)}</span></div>
            </div>
          ) : (
            <p className="muted">No Kenyan tax rules cover this date yet, so the invoice can’t be issued for it.</p>
          )}
        </section>

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Link className="btn" href={`/c/${companyId}/invoices`}>Cancel</Link>
          <button className="btn btn-primary" disabled={busy || !totals || !client.trim()}>
            {busy ? 'Issuing…' : 'Issue invoice'}
          </button>
        </div>
        <p className="small muted" style={{ textAlign: 'right' }}>Issuing posts the invoice to your books. Once issued it can’t be edited.</p>
      </form>
    </main>
  );
}

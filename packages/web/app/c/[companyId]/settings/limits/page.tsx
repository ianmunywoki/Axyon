'use client';

import { PenLine, ShieldCheck, UserCheck } from 'lucide-react';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError, type LimitChange, type LimitsData } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const kes = (cents: number) => formatMoney(cents).replace(/\.00$/, '');
/** Each limit in plain words. A limit the company has no use for is never sent. */
const LIMITS: Record<string, { title: string; short: string; words: (amount: string) => string }> = {
  journal: {
    title: 'Manual journals', short: 'journal',
    words: (a) => `A journal of ${a} or more waits for a second person, unless the owner posts it. So does any journal touching bank, M-Pesa, money owed in or out, VAT or withholding tax, whatever its size.`,
  },
  stock_adjustment: {
    title: 'Stock counts and adjustments', short: 'stock adjustment',
    words: (a) => `Every stock count and adjustment is approved before it changes stock. When its differences come to more than ${a} at cost, someone other than the person who counted approves it, unless the owner does.`,
  },
  asset_capitalisation: {
    title: 'Assets and small items', short: 'asset',
    words: (a) => `Equipment costing more than ${a} is an asset and is depreciated; ${a} or less is a small item.`,
  },
};

const STATUS = { pending: 'Waiting for a second person', applied: 'In effect', declined: 'Declined', withdrawn: 'Withdrawn' } as const;

/**
 * Settings › Approval limits: the amounts above which a second person must check a transaction.
 * A change is proposed by one person and takes effect only when someone else co-signs it; everyone
 * who works with journals can see the limit and its history (services/limits.ts, migration 0024).
 */
export default function LimitsPage() {
  const { companyId } = useCompany();
  const { data, error, reload } = useApi<LimitsData>(`/v1/companies/${companyId}/approval-limits`);
  const [key, setKey] = useState('journal');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const base = `/v1/companies/${companyId}/approval-limits`;

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const current = data.limits.find((l) => l.key === key) ?? data.limits[0]!;
  const waiting = data.pending.find((c) => c.key === current.key);
  const several = data.limits.length > 1;

  async function propose(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setActionError(null);
    setDone(null);
    const cents = Math.round(Number(amount.replace(/[,\s]/g, '')) * 100);
    try {
      const r = await api<LimitsData>(`${base}/${current.key}/changes`, { method: 'POST', body: { amount: cents, reason: reason.trim() } });
      const applied = r.history[0]?.soleSigner && r.history[0].to === cents && !r.pending.length;
      setDone(applied ? 'Changed. Nobody else can co-sign yet, so it is recorded as made by you alone.' : 'Proposed. It takes effect once a second person co-signs it.');
      setAmount('');
      setReason('');
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The change could not be proposed.');
    } finally {
      setBusy(false);
    }
  }

  async function act(c: LimitChange, what: 'cosign' | 'decline' | 'withdraw') {
    setActionError(null);
    setDone(null);
    try {
      if (what === 'withdraw') await api(`${base}/changes/${c.id}/withdraw`, { method: 'POST' });
      else await api(`${base}/changes/${c.id}/decision`, { method: 'POST', body: { approve: what === 'cosign' } });
      setDone(what === 'cosign' ? `Co-signed. The limit is now ${kes(c.to)}.` : what === 'decline' ? 'Declined. The limit stays as it was.' : 'Withdrawn.');
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'That could not be done.');
    }
  }

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · Company</div>
        <h1 className="title" style={{ marginTop: 8 }}>Approval limits</h1>
        <p className="lead" style={{ marginTop: 8 }}>When a second person must check a transaction before it reaches the books. Changing a limit needs two people too: one proposes, another co-signs.</p>
      </header>
      <ErrorNote message={actionError} />
      {done && <div className="alert alert-success" role="status"><ShieldCheck size={16} aria-hidden /><span>{done}</span></div>}

      {data.limits.map((l) => (
        <section className="card stack" style={{ gap: 10 }} key={l.key} aria-label={LIMITS[l.key]?.title ?? l.key}>
          <div className="row-between" style={{ alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
            <h2 className="heading" style={{ fontSize: 15 }}>{LIMITS[l.key]?.title ?? l.key}</h2>
            <span className="figure" style={{ fontSize: 22, fontWeight: 600 }}>{kes(l.amount)}</span>
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {LIMITS[l.key]?.words(kes(l.amount))}
            {l.amount !== l.recommended && <> Axyon’s starting limit is {kes(l.recommended)}.</>}
          </p>
          {data.pending.filter((c) => c.key === l.key && l.key !== current.key).map((c) => (
            <button key={c.id} type="button" className="link-btn small" style={{ justifySelf: 'start' }} onClick={() => setKey(l.key)}>A change to {kes(c.to)} is waiting: show it</button>
          ))}
        </section>
      ))}

      {waiting && (
        <section className="card stack" style={{ gap: 10, borderLeft: '3px solid var(--warning-dot)', borderRadius: 0 }} aria-label="Change waiting">
          <div className="row" style={{ gap: 8 }}><UserCheck size={16} aria-hidden /><b>Change waiting{several ? ` to the ${LIMITS[current.key]?.short ?? current.key} limit` : ''}: {kes(waiting.from)} → {kes(waiting.to)}</b></div>
          <p className="small" style={{ margin: 0 }}>Proposed by {waiting.mine ? 'you' : waiting.proposedBy} on {formatDate(waiting.proposedAt.slice(0, 10))}: “{waiting.reason}”</p>
          <div className="row" style={{ gap: 8 }}>
            {waiting.canDecide && <button className="btn btn-primary btn-sm" onClick={() => act(waiting, 'cosign')}>Co-sign</button>}
            {waiting.canDecide && <button className="btn btn-sm" onClick={() => act(waiting, 'decline')}>Decline</button>}
            {waiting.canWithdraw && <button className="btn btn-sm" onClick={() => act(waiting, 'withdraw')}>Withdraw</button>}
            {!waiting.canDecide && !waiting.canWithdraw && <span className="small muted">Someone allowed to co-sign decides it.</span>}
            {waiting.mine && <span className="small muted">Someone else must co-sign it.</span>}
          </div>
        </section>
      )}

      {data.canPropose && !waiting && (
        <form className="card stack" style={{ gap: 12 }} onSubmit={propose} aria-labelledby="p-h">
          <h2 className="heading" id="p-h" style={{ fontSize: 15 }}><PenLine size={15} aria-hidden style={{ verticalAlign: -2 }} /> Propose a new {several ? 'limit' : 'journal limit'}</h2>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            {several && (
              <label className="field" style={{ width: 240 }}>
                <span className="label">Which limit</span>
                <select className="select" value={current.key} onChange={(e) => setKey(e.target.value)}>
                  {data.limits.map((l) => <option key={l.key} value={l.key}>{LIMITS[l.key]?.title ?? l.key}</option>)}
                </select>
              </label>
            )}
            <label className="field" style={{ width: 200 }}>
              <span className="label">New limit (KES)</span>
              <input className="input figure" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="250,000" />
            </label>
            <label className="field" style={{ flex: 1, minWidth: 240 }}>
              <span className="label">Why</span>
              <input className="input" required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Year-end accruals are larger this year" />
            </label>
          </div>
          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            <span className="small muted">It takes effect only once someone else allowed to co-sign agrees. Both names are kept.</span>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Proposing…' : 'Propose'}</button>
          </div>
        </form>
      )}

      {data.history.length > 0 && (
        <section className="stack" style={{ gap: 10 }} aria-labelledby="h-h">
          <h2 className="heading" id="h-h">Changes</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Proposed</th>{several && <th>Limit</th>}<th className="figure">From</th><th className="figure">To</th><th>By</th><th>Decided</th><th>Status</th></tr></thead>
              <tbody>
                {data.history.map((c) => (
                  <tr key={c.id}>
                    <td className="small">{formatDate(c.proposedAt.slice(0, 10))}</td>
                    {several && <td className="small">{LIMITS[c.key]?.title ?? c.key}</td>}
                    <td className="figure small">{kes(c.from)}</td>
                    <td className="figure small">{kes(c.to)}</td>
                    <td className="small">{c.proposedBy}<div className="muted">“{c.reason}”</div></td>
                    <td className="small">{c.soleSigner ? 'One person: nobody else could co-sign' : c.decidedBy ? `${c.decidedBy}${c.decidedAt ? `, ${formatDate(c.decidedAt.slice(0, 10))}` : ''}` : ''}</td>
                    <td className="small">{c.soleSigner ? <span className="tag tag-warning">In effect, one signer</span> : <span className={`tag ${c.status === 'applied' ? 'tag-success' : ''}`}>{STATUS[c.status]}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p className="small muted">Who may propose and who may co-sign is set in Settings › Roles (“Approval limits”). By default the Accountant proposes and the owner co-signs.</p>
    </main>
  );
}

'use client';

import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type LimitsData } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { initials } from '@/lib/brand';
import { formatMoney, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

// Same rules as the server (services/reports.ts): these need a second person unless the owner posts.
const CONTROL = new Set(['1010', '1015', '1020', '1025', '1030', '1100', '1140', '1145', '1150', '1160', '2000', '2100', '2105', '2110', '2115']);
/** Axyon's starting journal limit, used until the company's own has loaded (Settings › Approval limits). */
const DEFAULT_LIMIT = 25_000_000;

interface Row { key: number; account: string; debit: string; credit: string; division: string }
let k = 1;
const blank = (): Row => ({ key: k++, account: '', debit: '', credit: '', division: '' });

/** A manual journal: debits equal credits, a reason, and a second person when it touches money or is large. */
export default function NewJournalPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { me } = useCompany();
  const { data: chart } = useApi<{ code: string; name: string; type: string; control: boolean }[]>(`/v1/companies/${companyId}/accounts`);
  const { data: limits } = useApi<LimitsData>(`/v1/companies/${companyId}/approval-limits`);
  const LIMIT = limits?.limits.find((l) => l.key === 'journal')?.amount ?? DEFAULT_LIMIT;
  const [date, setDate] = useState(todayIso());
  const [memo, setMemo] = useState('');
  const [rows, setRows] = useState<Row[]>([blank(), blank()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const accounts = chart ?? [];
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const sums = useMemo(() => {
    let dr = 0;
    let cr = 0;
    let bad = false;
    for (const r of rows) {
      const d = r.debit.trim() ? parseMoney(r.debit) : 0;
      const c = r.credit.trim() ? parseMoney(r.credit) : 0;
      if (d === null || c === null) bad = true;
      dr += d ?? 0;
      cr += c ?? 0;
    }
    return { dr, cr, bad, diff: dr - cr };
  }, [rows]);
  const control = rows.some((r) => CONTROL.has(r.account));
  const big = sums.dr >= LIMIT;
  const needsApproval = control || big;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const lines = rows.filter((r) => r.account && (r.debit.trim() || r.credit.trim()));
    if (memo.trim().length < 3) return setError('Say what this journal is for. It stays with the entry for good.');
    if (lines.length < 2) return setError('A journal needs at least two lines.');
    if (sums.bad) return setError('Check the amounts: use numbers like 12,500.');
    if (sums.diff !== 0) return setError(`Debits and credits must be equal. They are out by ${formatMoney(Math.abs(sums.diff))}.`);
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ status: 'pending' | 'posted' }>(`/v1/companies/${companyId}/journals`, {
        method: 'POST',
        body: {
          date,
          memo: memo.trim(),
          lines: lines.map((l) => ({ account: l.account, ...(l.debit.trim() ? { debit: parseMoney(l.debit) } : {}), ...(l.credit.trim() ? { credit: parseMoney(l.credit) } : {}), ...(l.division ? { division: l.division } : {}) })),
        },
      });
      router.push(`/c/${companyId}/reports/journals?${r.status === 'pending' ? 'sent=1' : 'posted=1'}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The journal could not be saved.');
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports/journals`} className="small">← Journals</Link>
        <h1 className="title">New journal</h1>
        <p className="muted">For adjustments the documents don’t cover: depreciation, accruals, corrections. Every journal is marked as an adjustment on the trial balance.</p>
      </div>
      <ErrorNote message={error} />
      <form className="stack" style={{ gap: 18 }} onSubmit={submit}>
        <div className="jtop">
          <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
          <label className="field"><span className="label">What it’s for</span><input className="input" value={memo} maxLength={300} onChange={(e) => setMemo(e.target.value)} placeholder="For example: November depreciation, office laptops" required /></label>
        </div>

        <div className="card" style={{ padding: '8px 18px 14px' }}>
          <div className="jrow jhead" aria-hidden><span>Account</span><span className="num">Debit</span><span className="num">Credit</span><span>Division</span><span /></div>
          {rows.map((r, i) => (
            <div key={r.key} className="jrow">
              <label className="jfield"><span className="label">Account</span><select className="select" aria-label={`Line ${i + 1} account`} value={r.account} onChange={(e) => set(r.key, { account: e.target.value })}>
                <option value="">Choose an account</option>
                {(['asset', 'liability', 'equity', 'revenue', 'expense'] as const).map((t) => (
                  <optgroup key={t} label={t[0]!.toUpperCase() + t.slice(1) + (t === 'expense' ? 's' : t === 'equity' ? '' : 's')}>
                    {accounts.filter((a) => a.type === t).map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}{CONTROL.has(a.code) ? ' ●' : ''}</option>)}
                  </optgroup>
                ))}
              </select></label>
              <label className="jfield"><span className="label">Debit</span><input className="input mono num" inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} debit`} value={r.debit} onChange={(e) => set(r.key, { debit: e.target.value, ...(e.target.value ? { credit: '' } : {}) })} /></label>
              <label className="jfield"><span className="label">Credit</span><input className="input mono num" inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} credit`} value={r.credit} onChange={(e) => set(r.key, { credit: e.target.value, ...(e.target.value ? { debit: '' } : {}) })} /></label>
              <label className="jfield"><span className="label">Division</span><select className="select" aria-label={`Line ${i + 1} division`} value={r.division} onChange={(e) => set(r.key, { division: e.target.value })}>
                <option value="">–</option>
                {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select></label>
              <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove line ${i + 1}`} disabled={rows.length <= 2} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 size={16} /></button>
            </div>
          ))}
          <div className="jrow jfoot">
            <button type="button" className="btn btn-sm" onClick={() => setRows((rs) => [...rs, blank()])}><Plus size={15} aria-hidden /> Add line</button>
            <span className="num figure"><span className="label">Debits</span>{formatMoney(sums.dr)}</span>
            <span className="num figure"><span className="label">Credits</span>{formatMoney(sums.cr)}</span>
            <span>{sums.dr === 0 ? null : sums.diff === 0 ? <span className="tag tag-success">Balanced</span> : <span className="tag tag-critical">Out by {formatMoney(Math.abs(sums.diff))}</span>}</span>
            <span />
          </div>
        </div>

        <div className={`seal ${needsApproval ? 'seal-on' : ''}`}>
          <div className="seal-sig"><span className="person-avatar">{initials(me.name)}</span><span><b>Prepared</b><span className="small muted">{me.name}</span></span></div>
          <div className="seal-sig"><span className={`person-avatar ${needsApproval ? 'seal-empty' : 'seal-skip'}`}>?</span><span><b>Approved</b><span className="small muted">{needsApproval ? 'A second person' : 'Not needed'}</span></span></div>
          <p className="small" style={{ flex: 1, minWidth: 220, margin: 0, color: 'var(--ink-soft)' }}>
            {needsApproval
              ? <>This journal {control ? 'touches bank, receivables, payables or tax accounts (marked ●)' : ''}{control && big ? ' and ' : ''}{big ? `is ${formatMoney(LIMIT).replace(/\.00$/, '')} or more` : ''}, so it waits for a second person before it reaches the books, unless you are the owner.</>
              : 'Posts straight to the books when you save it.'}
          </p>
        </div>

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Link className="btn" href={`/c/${companyId}/reports/journals`}>Cancel</Link>
          <button className="btn btn-primary" disabled={busy || sums.diff !== 0 || sums.dr === 0}>{busy ? 'Saving…' : needsApproval ? 'Send for approval' : 'Post journal'}</button>
        </div>
      </form>
    </main>
  );
}

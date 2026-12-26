'use client';

import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import '@/app/currencies.css';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type LimitsData } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { initials } from '@/lib/brand';
import { atRate, impliedRate, kesAt, type RateRow, showRate } from '@/lib/currencies';
import { addDaysIso, formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

/** Axyon's starting journal limit, used until the company's own has loaded (Settings › Approval limits). */
const DEFAULT_LIMIT = 25_000_000;

interface Row { key: number; account: string; debit: string; credit: string; division: string; /** On a dollar account: its dollars. */ dollars: string }
let k = 1;
const blank = (): Row => ({ key: k++, account: '', debit: '', credit: '', division: '', dollars: '' });

/** A manual journal: debits equal credits, a reason, and a second person when it touches money or is large. */
export default function NewJournalPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { me, can } = useCompany();
  // The owner alone posts dollars at a value of their own. For anyone else the shillings are the dollars at the day's rate.
  const owner = can('roles:edit');
  const { data: chart } = useApi<{ code: string; name: string; type: string; control: boolean; currency?: string; archived?: boolean }[]>(`/v1/companies/${companyId}/accounts`);
  const { data: limits } = useApi<LimitsData>(`/v1/companies/${companyId}/approval-limits`);
  const LIMIT = limits?.limits.find((l) => l.key === 'journal')?.amount ?? DEFAULT_LIMIT;
  const [date, setDate] = useState(todayIso());
  const [memo, setMemo] = useState('');
  const [rows, setRows] = useState<Row[]>([blank(), blank()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Nothing can go through an archived money account, so it isn't offered.
  const accounts = (chart ?? []).filter((a) => !a.archived);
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
  // The server says which accounts need a second person (services/reports.ts), unless the owner posts.
  const marked = useMemo(() => new Set((chart ?? []).filter((a) => a.control).map((a) => a.code)), [chart]);
  const control = rows.some((r) => marked.has(r.account));
  // Dollar accounts, and the rate in force on the journal's day. A company with none asks for nothing and shows nothing.
  const foreign = useMemo(() => new Set((chart ?? []).filter((a) => a.currency).map((a) => a.code)), [chart]);
  const { data: rates } = useApi<{ items: RateRow[]; more: boolean }>(foreign.size ? `/v1/companies/${companyId}/currencies/USD/rates` : null);
  const rate = rates?.items.find((r) => r.current && r.date <= date && r.date >= addDaysIso(date, -5));
  // Only the latest rates are fetched: for an older day the server alone knows.
  const older = !rates || (rates.more && date < rates.items.at(-1)!.date);
  const dollarsOf = (r: Row) => (foreign.has(r.account) ? parseMoney(r.dollars.replace(/^\s*(USD|US\$|\$)\s*/i, '')) : null);
  const kesOf = (r: Row) => parseMoney(r.debit || r.credit) ?? 0;
  const [reason, setReason] = useState('');
  const off = (r: Row) => { const d = dollarsOf(r); return !!rate && d !== null && kesOf(r) > 0 && !atRate(kesOf(r), d, rate.rate); };
  const big = sums.dr >= LIMIT;
  const needsApproval = control || big;

  // The owner, with dollars not at the day's rate, or on a day with none, says why. The server decides whether it is needed.
  const ownValue = owner && rows.some((r) => dollarsOf(r) !== null && kesOf(r) > 0 && (!rate || off(r)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const lines = rows.filter((r) => r.account && (r.debit.trim() || r.credit.trim()));
    if (memo.trim().length < 3) return setError('Say what this journal is for. It stays with the entry for good.');
    if (lines.length < 2) return setError('A journal needs at least two lines.');
    if (sums.bad) return setError('Check the amounts: use numbers like 12,500.');
    if (sums.diff !== 0) return setError(`Debits and credits must be equal. They are out by ${formatMoney(Math.abs(sums.diff))}.`);
    for (const r of lines) {
      const at = rows.indexOf(r) + 1;
      if (foreign.has(r.account) && dollarsOf(r) === null) return setError(`Line ${at} is on a dollar account. Say how many dollars it moves.`);
      if (!owner && off(r)) return setError(`Line ${at}: its shillings are not its dollars at the day’s rate. Only the company’s owner posts dollars at another value.`);
    }
    if (ownValue && !older && reason.trim().length < 10) return setError('These dollars are not at the day’s rate. Say why, in at least 10 characters.');
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ status: 'pending' | 'posted' }>(`/v1/companies/${companyId}/journals`, {
        method: 'POST',
        body: {
          date,
          memo: memo.trim(),
          ...(ownValue ? { valueReason: reason.trim() } : {}),
          lines: lines.map((l) => ({ account: l.account, ...(l.debit.trim() ? { debit: parseMoney(l.debit) } : {}), ...(l.credit.trim() ? { credit: parseMoney(l.credit) } : {}), ...(l.division ? { division: l.division } : {}), ...(foreign.has(l.account) ? { foreign: { currency: 'USD', amount: dollarsOf(l) } } : {}) })),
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
                    {accounts.filter((a) => a.type === t).map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}{a.control ? ' ●' : ''}</option>)}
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
              {foreign.has(r.account) && <Dollars n={i + 1} row={r} rate={rate} older={older} dollars={dollarsOf(r)} off={off(r)} owner={owner} set={(patch) => set(r.key, patch)} />}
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

        {ownValue && (
          <div className="field">
            <label htmlFor="own-value">Why these dollars are not at the day’s rate</label>
            <input id="own-value" className="input" minLength={10} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: bought at 131.20 in March, before we used Axyon" />
            <span className="hint">Only for dollars you already held, against opening balance equity (3400) or one of your shilling accounts. The reason stays with the entry for good.</span>
          </div>
        )}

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

/** The dollars on a dollar account's line, with the shillings they come to at the day's rate. */
function Dollars({ n, row, rate, older, dollars, off, owner, set }: { n: number; row: Row; rate: RateRow | undefined; older: boolean; dollars: number | null; off: boolean; owner: boolean; set: (patch: Partial<Row>) => void }) {
  const kes = dollars !== null && rate ? kesAt(dollars, rate.rate) : null;
  const typed = parseMoney(row.debit || row.credit);
  const use = (side: 'debit' | 'credit') => {
    const v = (kes! / 100).toFixed(2);
    set({ debit: side === 'debit' ? v : '', credit: side === 'credit' ? v : '' });
  };
  return (
    <div className="jfx">
      <label className="field"><span className="label">US dollars</span><input className="input mono num" inputMode="decimal" placeholder="0.00" aria-label={`Line ${n} US dollars`} value={row.dollars} onChange={(e) => set({ dollars: e.target.value })} /></label>
      {!rate && !older && <span className="small muted">There is no rate for this day. Enter it in Settings › Currencies.</span>}
      {rate && dollars === null && <span className="small muted">{showRate(rate.rate)} to the dollar, {formatDate(rate.date)}</span>}
      {kes !== null && (typed === null || off) && (
        <span className="small">{formatMoney(kes)} at {showRate(rate!.rate)}. <button type="button" className="link-btn" onClick={() => use('debit')}>Use as debit</button> or <button type="button" className="link-btn" onClick={() => use('credit')}>credit</button></span>
      )}
      {dollars !== null && typed !== null && <span className="small muted">That is {impliedRate(typed, dollars)} to the dollar{rate ? `. The day’s rate is ${showRate(rate.rate)}` : ''}.</span>}
      {off && !owner && <span className="small">Only the company’s owner posts dollars at another value.</span>}
    </div>
  );
}

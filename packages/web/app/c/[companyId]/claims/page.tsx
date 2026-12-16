'use client';

import { HandCoins, Plus, Trash2, X } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { PickChip } from '@/components/viz/VizFrame';
import { CLAIM_PICKS, claimMatchesPick, claimPickLabel, WaitingLine } from '@/components/viz/WaitingLine';
import { api, ApiError } from '@/lib/api';
import { type Pick, pickMatches, useCheckedPick, useLinked } from '@/lib/linked';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { type Claim, CLAIM_STATUS, PAID_FROM, type PettyBox, receiptUrl, uploadReceipt } from '@/lib/pettycash';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

type Scope = 'mine' | 'waiting' | 'all';

const COLS: Record<'number' | 'date' | 'who' | 'what' | 'total' | 'status', Column<Claim>> = {
  number: { value: (c) => c.number, first: 'desc' },
  date: { value: (c) => c.submittedAt, first: 'desc' },
  who: { value: (c) => c.claimant },
  what: { value: (c) => c.title },
  total: { value: (c) => c.total, first: 'desc' },
  status: { value: (c) => ['submitted', 'approved', 'rejected', 'paid'].indexOf(c.status) },
};

/** Your own expense claims; for approvers, the ones waiting and everyone's. */
export default function ClaimsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const approver = can('claims:approve');
  const seesAll = approver || can('claims:view');
  const [scope, setScope] = useState<Scope>('mine');
  const { data, error, loading, reload } = useApi<Claim[]>(`/v1/companies/${companyId}/claims?scope=${scope}`);
  const waiting = useApi<Claim[]>(approver ? `/v1/companies/${companyId}/claims?scope=waiting` : null);
  const [open, setOpen] = useState<Claim | null>(null);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  // The Waiting Line and the table share one pick: a claim, or a lane (to approve, to pay). A pick
  // always shows the waiting list; choosing another list lets it go.
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const pick = linked.pick && (CLAIM_PICKS as readonly string[]).includes(linked.pick.kind) ? linked.pick : null;
  useCheckedPick(linked, !approver || waiting.data !== undefined || !!waiting.error, (p) => approver && pickMatches(p, CLAIM_PICKS, waiting.data ?? [], claimMatchesPick));
  useEffect(() => {
    if (pick && approver && scope !== 'waiting') setScope('waiting');
  }, [pick, approver, scope]);
  const pickFromLine = (p: Pick | null) => {
    if (p) setScope('waiting');
    setPick(p);
  };
  const chooseScope = (next: Scope) => {
    if (next !== 'waiting' && linked.pick) setPick(null);
    setScope(next);
  };
  const rows = useMemo(() => (pick && data ? data.filter((c) => claimMatchesPick(pick, c)) : data), [pick, data]);
  const { sorted, sort, toggle } = useSort(`claims-${scope}`, rows, COLS, { key: 'date', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((c) => c.id).join());

  // From Home or the command bar: ?scope=waiting opens the claims waiting, ?new=1 a new claim.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('new') === '1') setAdding(true);
    const s = q.get('scope');
    if ((s === 'waiting' && approver) || (s === 'all' && seesAll)) setScope(s);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const done = (message: string) => {
    setOpen(null);
    setAdding(false);
    setNote(message);
    reload();
    waiting.reload();
  };
  const toApprove = (waiting.data ?? []).filter((c) => c.status === 'submitted').length;
  const owedToMe = (scope === 'mine' ? data ?? [] : []).filter((c) => c.status === 'approved' || c.status === 'submitted').reduce((t, c) => t + c.total, 0);

  return (
    <main className="page page-narrow">
      <div className="row-between">
        <h1 className="title">{scope === 'mine' ? 'My claims' : scope === 'waiting' ? 'Claims waiting' : 'Everyone’s claims'}</h1>
        <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={18} aria-hidden /> New claim</button>
      </div>
      {seesAll && (
        <div className="segmented" role="group" aria-label="Which claims">
          <button type="button" aria-pressed={scope === 'mine'} onClick={() => chooseScope('mine')}>Mine</button>
          {approver && <button type="button" aria-pressed={scope === 'waiting'} onClick={() => chooseScope('waiting')}>Waiting for approval {toApprove > 0 && <span className="count">{toApprove}</span>}</button>}
          <button type="button" aria-pressed={scope === 'all'} onClick={() => chooseScope('all')}>Everyone</button>
        </div>
      )}
      <p className="lead">
        {scope === 'mine'
          ? owedToMe > 0 ? <>The company owes you <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(owedToMe)}</b> on claims not yet paid.</> : 'Claim back what you paid for the company. Add a photo of each receipt.'
          : scope === 'waiting' ? 'Approve or turn down each claim, then pay the approved ones.' : 'Every claim in the company.'}
      </p>
      {approver && waiting.data && !waiting.error && (
        <WaitingLine claims={waiting.data} today={todayIso()} linked={linked} onPick={pickFromLine} onOpen={setOpen} />
      )}
      <ErrorNote message={error} />
      {note && <div className="alert alert-success" role="status"><span>{note}</span></div>}
      {pick && <PickChip pick={pick} label={claimPickLabel(pick, waiting.data)} onClear={() => setPick(null)} />}

      {data && data.length === 0 && !loading ? (
        <div className="card empty"><HandCoins size={24} aria-hidden className="muted" /><p className="heading">{scope === 'waiting' ? 'Nothing waiting' : 'No claims yet'}</p>{scope === 'mine' && <p className="muted">Paid for a taxi, lunch with a client or printing yourself? Claim it back here.</p>}</div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="number" sort={sort} onSort={toggle}>Claim</SortTh>
                <SortTh k="date" sort={sort} onSort={toggle}>Sent</SortTh>
                {scope !== 'mine' && <SortTh k="who" sort={sort} onSort={toggle}>Who</SortTh>}
                <SortTh k="what" sort={sort} onSort={toggle}>For</SortTh>
                <SortTh k="total" sort={sort} onSort={toggle} num>Total</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((c) => (
                <tr key={c.id} data-key={c.id} className="link" onClick={() => setOpen(c)} data-hot={hover === c.id || hover === `lane:${c.status}` || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(c.id); }} onPointerLeave={() => setHover(null)}>
                  <td className="mono small"><button className="link-btn" onClick={(e) => { e.stopPropagation(); setOpen(c); }}>{c.number}</button></td>
                  <td className="small">{formatDate(c.submittedAt.slice(0, 10))}</td>
                  {scope !== 'mine' && <td>{c.claimant}</td>}
                  <td>{c.title}<span className="small muted" style={{ display: 'block' }}>{c.lines.length} line{c.lines.length === 1 ? '' : 's'}</span></td>
                  <td className="num figure">{formatMoney(c.total)}</td>
                  <td><span className={`chip tone-${CLAIM_STATUS[c.status].tone}`}><span className="dot" aria-hidden />{CLAIM_STATUS[c.status].label}</span></td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={scope !== 'mine' ? 4 : 3}>{sorted.length} claim{sorted.length === 1 ? '' : 's'}</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, c) => t + c.total, 0))}</td>
                  <td />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {adding && <NewClaim companyId={companyId} onClose={() => setAdding(false)} onDone={(c) => done(`${c.number} is sent for approval.`)} />}
      {open && <ClaimView companyId={companyId} claimId={open.id} onClose={() => setOpen(null)} onDone={done} />}
    </main>
  );
}

function Dialog({ title, onClose, onSubmit, children }: { title: string; onClose: () => void; onSubmit: (e: React.FormEvent) => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="cl-t" style={{ maxWidth: 720, width: 'calc(100vw - 32px)' }}>
      <form className="dialog-body" onSubmit={onSubmit}>
        <div className="row-between"><h2 className="heading" id="cl-t">{title}</h2><button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        {children}
      </form>
    </dialog>
  );
}

interface Row { key: number; date: string; description: string; account: string; amount: string; file: File | null }
let k = 1;
const blank = (): Row => ({ key: k++, date: todayIso(), description: '', account: '', amount: '', file: null });

function NewClaim({ companyId, onClose, onDone }: { companyId: string; onClose: () => void; onDone: (c: Claim) => void }) {
  const { data: accounts } = useApi<{ code: string; name: string }[]>(`/v1/companies/${companyId}/claims/accounts`);
  const [title, setTitle] = useState('');
  const [rows, setRows] = useState<Row[]>([blank()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: number, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const total = rows.reduce((t, r) => t + (parseMoney(r.amount) ?? 0), 0);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    for (const [i, r] of rows.entries()) {
      if (!r.description.trim()) return setError(`Line ${i + 1}: say what it was for.`);
      if (!r.account) return setError(`Line ${i + 1}: choose an account.`);
      if (!parseMoney(r.amount)) return setError(`Line ${i + 1}: enter the amount.`);
    }
    setBusy(true);
    setError(null);
    try {
      const lines = [];
      for (const r of rows) {
        const receiptId = r.file ? await uploadReceipt(companyId, 'claim', r.file) : null;
        lines.push({ date: r.date, description: r.description.trim(), account: r.account, amount: parseMoney(r.amount), receiptId });
      }
      onDone(await api<Claim>(`/v1/companies/${companyId}/claims`, { method: 'POST', body: { title: title.trim() || null, lines } }));
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'The claim could not be sent.');
      setBusy(false);
    }
  }

  return (
    <Dialog title="New claim" onClose={onClose} onSubmit={submit}>
      <ErrorNote message={error} />
      <label className="field"><span className="label">Title <span className="muted">(optional)</span></span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Client visit, Thika" /></label>
      {rows.map((r, i) => (
        <fieldset key={r.key} className="soft-box stack" style={{ gap: 10, border: 0, margin: 0 }}>
          <legend className="small muted" style={{ padding: 0 }}>Line {i + 1}</legend>
          <div className="grid-2">
            <label className="field"><span className="label">Date</span><input className="input" type="date" value={r.date} max={todayIso()} onChange={(e) => set(r.key, { date: e.target.value })} required /></label>
            <label className="field"><span className="label">Amount</span><input className="input mono" inputMode="decimal" value={r.amount} onChange={(e) => set(r.key, { amount: e.target.value })} required /></label>
          </div>
          <label className="field"><span className="label">For</span><input className="input" value={r.description} onChange={(e) => set(r.key, { description: e.target.value })} maxLength={300} placeholder="Taxi to the client" required /></label>
          <div className="grid-2">
            <label className="field"><span className="label">Account</span>
              <select className="select" value={r.account} onChange={(e) => set(r.key, { account: e.target.value })} required>
                <option value="">Choose</option>
                {(accounts ?? []).map((a) => <option key={a.code} value={a.code}>{a.name}</option>)}
              </select>
            </label>
            <label className="field"><span className="label">Receipt photo <span className="muted">(optional)</span></span><input className="input" type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => set(r.key, { file: e.target.files?.[0] ?? null })} /></label>
          </div>
          {rows.length > 1 && <button type="button" className="link-btn" style={{ justifySelf: 'start' }} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 size={14} aria-hidden /> Remove line</button>}
        </fieldset>
      ))}
      {rows.length < 50 && <button type="button" className="btn" style={{ justifySelf: 'start' }} onClick={() => setRows((rs) => [...rs, blank()])}><Plus size={16} aria-hidden /> Add a line</button>}
      <div className="row-between">
        <span>Total <b className="figure">{formatMoney(total)}</b></span>
        <span className="row">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send for approval'}</button>
        </span>
      </div>
    </Dialog>
  );
}

function ClaimView({ companyId, claimId, onClose, onDone }: { companyId: string; claimId: string; onClose: () => void; onDone: (message: string) => void }) {
  const { can } = useCompany();
  const { data: c, error: loadError } = useApi<Claim & { lines: (Claim['lines'][number] & { accountName: string })[] }>(`/v1/companies/${companyId}/claims/${claimId}`);
  const boxes = useApi<{ boxes: PettyBox[] }>(can('pettycash:view') ? `/v1/companies/${companyId}/petty-cash` : null);
  const [mode, setMode] = useState<null | 'reject' | 'pay'>(null);
  const [reason, setReason] = useState('');
  const [channel, setChannel] = useState<'bank' | 'mpesa' | 'petty_cash'>('bank');
  const [boxId, setBoxId] = useState('');
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const approver = can('claims:approve');
  const openBoxes = (boxes.data?.boxes ?? []).filter((b) => !b.archived);

  async function act(path: string, body: unknown, message: string) {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/claims/${claimId}/${path}`, { method: 'POST', body });
      onDone(message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
      setBusy(false);
    }
  }

  return (
    <Dialog title={c ? `${c.number} · ${c.claimant}` : 'Claim'} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      if (!c) return;
      if (mode === 'reject') void act('decision', { approve: false, reason: reason.trim() }, `${c.number} was turned down.`);
      if (mode === 'pay') void act('payment', { date, channel, boxId: channel === 'petty_cash' ? boxId : undefined, reference: reference.trim() || null }, `${c.number} is paid.`);
    }}>
      <ErrorNote message={loadError ?? error} />
      {c && (
        <>
          <p style={{ margin: 0 }}>{c.title} <span className={`chip tone-${CLAIM_STATUS[c.status].tone}`}><span className="dot" aria-hidden />{CLAIM_STATUS[c.status].label}</span></p>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Date</th><th>For</th><th>Account</th><th className="num">Amount</th><th>Receipt</th></tr></thead>
              <tbody>
                {c.lines.map((l, i) => (
                  <tr key={i}>
                    <td className="small">{formatDate(l.date)}</td>
                    <td>{l.description}</td>
                    <td className="small">{l.accountName}</td>
                    <td className="num figure">{formatMoney(l.amount)}</td>
                    <td className="small">{l.receiptId ? <a href={receiptUrl(companyId, l.receiptId)} target="_blank" rel="noreferrer">Photo</a> : <span className="muted">None</span>}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td colSpan={3}>Total</td><td className="num figure">{formatMoney(c.total)}</td><td /></tr></tfoot>
            </table>
          </div>
          {c.decidedBy && <p className="small muted" style={{ margin: 0 }}>{c.status === 'rejected' ? `Turned down by ${c.decidedBy}: ${c.rejectReason}` : `Approved by ${c.decidedBy}.`}</p>}
          {c.status === 'paid' && c.paidFrom && <p className="small muted" style={{ margin: 0 }}>Paid {c.paidOn && formatDate(c.paidOn)} from {c.paidFrom === 'petty_cash' ? c.box : PAID_FROM[c.paidFrom]}{c.reference && ` (${c.reference})`}.</p>}

          {approver && c.status === 'submitted' && mode === null && (
            !c.canDecide
              ? <p className="small muted" style={{ margin: 0 }}>Someone else approves your own claim.</p>
              : <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="btn" onClick={() => setMode('reject')}>Turn down</button>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act('decision', { approve: true }, `${c.number} is approved. Pay it when the money goes out.`)}>Approve</button>
                </div>
          )}
          {mode === 'reject' && (
            <>
              <label className="field"><span className="label">Why</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={300} required /><span className="hint">{c.claimant} will see this.</span></label>
              <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={() => setMode(null)}>Back</button><button className="btn btn-danger" disabled={busy}>Turn down</button></div>
            </>
          )}
          {approver && c.status === 'approved' && mode === null && (
            <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-primary" onClick={() => setMode('pay')}>Record payment</button></div>
          )}
          {mode === 'pay' && (
            <>
              <p className="small muted" style={{ margin: 0 }}>Record a payment you have made. It books each expense and the money out together.</p>
              <div className="segmented" role="group" aria-label="Paid from">
                <button type="button" aria-pressed={channel === 'bank'} onClick={() => setChannel('bank')}>Bank</button>
                <button type="button" aria-pressed={channel === 'mpesa'} onClick={() => setChannel('mpesa')}>M-Pesa</button>
                {openBoxes.length > 0 && <button type="button" aria-pressed={channel === 'petty_cash'} onClick={() => setChannel('petty_cash')}>Petty cash</button>}
              </div>
              <div className="grid-2">
                <label className="field"><span className="label">Date paid</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
                {channel === 'petty_cash' ? (
                  <label className="field"><span className="label">Box</span>
                    <select className="select" value={boxId} onChange={(e) => setBoxId(e.target.value)} required>
                      <option value="">Choose a box</option>
                      {openBoxes.map((b) => <option key={b.id} value={b.id}>{b.name} · holds {formatMoney(b.balance)}</option>)}
                    </select>
                  </label>
                ) : (
                  <label className="field"><span className="label">{channel === 'mpesa' ? 'M-Pesa code' : 'Bank reference'} <span className="muted">(optional)</span></span><input className="input mono" value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={80} /></label>
                )}
              </div>
              <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={() => setMode(null)}>Back</button><button className="btn btn-primary" disabled={busy}>{busy ? 'Recording…' : `Record ${formatMoney(c.total)} paid`}</button></div>
            </>
          )}
        </>
      )}
    </Dialog>
  );
}

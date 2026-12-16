'use client';

import { Coins, Plus, X } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { SpendTabs } from '@/components/SpendTabs';
import { FLOAT_PICKS, FloatLine, movementMatchesPick, voucherMatchesPick } from '@/components/viz/FloatLine';
import { PickChip } from '@/components/viz/VizFrame';
import { api, ApiError } from '@/lib/api';
import { useLinked } from '@/lib/linked';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { type BoxDetail, type CashCount, type Movement, type PettyBox, receiptUrl, uploadReceipt, type Voucher, VOUCHER_STATUS } from '@/lib/pettycash';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';

const VOUCHER_COLS: Record<'number' | 'date' | 'payee' | 'what' | 'amount' | 'status', Column<Voucher>> = {
  number: { value: (v) => v.number, first: 'desc' },
  date: { value: (v) => v.date, first: 'desc' },
  payee: { value: (v) => v.payee },
  what: { value: (v) => v.description },
  amount: { value: (v) => v.amount, first: 'desc' },
  status: { value: (v) => ['awaiting_approval', 'posted', 'rejected', 'void'].indexOf(v.status) },
};

const MOVE_COLS: Record<'date' | 'what' | 'in' | 'out' | 'balance', Column<Movement>> = {
  date: { value: (m) => `${m.date}#${m.id.padStart(12, '0')}`, first: 'desc' },
  what: { value: (m) => m.memo },
  in: { value: (m) => (m.amount > 0 ? m.amount : null), first: 'desc' },
  out: { value: (m) => (m.amount < 0 ? -m.amount : null), first: 'desc' },
  balance: { value: (m) => m.balance, first: 'desc' },
};

type Sheet = null | 'voucher' | 'topup' | 'count' | 'box' | { voucher: Voucher } | { reject: Voucher };

/** Petty cash: one box at a time, what it holds, every voucher, and the running record. */
export default function PettyCashPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can, me } = useCompany();
  const list = useApi<{ boxes: PettyBox[]; approvalThreshold: number }>(can('pettycash:view') ? `/v1/companies/${companyId}/petty-cash` : null);
  const boxes = (list.data?.boxes ?? []).filter((b) => !b.archived);
  const [boxId, setBoxId] = useState<string | null>(null);
  const current = boxes.find((b) => b.id === boxId) ?? boxes[0] ?? null;
  const detail = useApi<BoxDetail>(current ? `/v1/companies/${companyId}/petty-cash/boxes/${current.id}` : null);
  const box = detail.data && detail.data.id === current?.id ? detail.data : null;
  const [sheet, setSheet] = useState<Sheet>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The Float Line and the two tables share one pick: a movement, or a day.
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const picked = usePickFilter(linked, {
    kinds: FLOAT_PICKS,
    rows: box?.movements,
    matches: movementMatchesPick,
    label: (p) => (p.kind === 'move' ? box?.movements.find((m) => m.id === p.id)?.memo ?? null : p.kind === 'day' ? formatDate(p.id) : null),
    depends: box?.id,
  });
  const pick = picked.pick;
  const shownVouchers = useMemo(
    () => (box && pick ? box.vouchers.filter((v) => voucherMatchesPick(pick, v, box.movements)) : box?.vouchers),
    [box, pick],
  );
  // Another box: a movement or day picked in the last one means nothing here.
  const lastBox = useRef<string | null>(null);
  useEffect(() => {
    if (!box) return;
    if (lastBox.current && lastBox.current !== box.id && linked.pick) setPick(null);
    lastBox.current = box.id;
  }, [box, linked.pick, setPick]);
  /** Whether a movement is in focus: hovered (a mark, a row) or on a hovered day. */
  const moveHot = (m: Movement) => hover === `m:${m.id}` || hover === `day:${m.date}`;
  const voucherHot = (v: Voucher) =>
    (v.status === 'awaiting_approval' && hover === 'wait') || hover === `day:${v.date}` || !!box?.movements.some((m) => m.sourceId === v.id && m.kind === 'voucher' && hover === `m:${m.id}`);
  const hoverVoucher = (v: Voucher | null) => {
    if (!v) return setHover(null);
    if (v.status === 'awaiting_approval') return setHover('wait');
    const m = box?.movements.find((x) => x.sourceId === v.id && x.kind === 'voucher');
    setHover(m ? `m:${m.id}` : null);
  };

  const vouchers = useSort('petty-vouchers', shownVouchers, VOUCHER_COLS, { key: 'date', dir: 'desc' });
  const moves = useSort('petty-moves', picked.rows, MOVE_COLS, { key: 'date', dir: 'desc' });
  const vBody = useRef<HTMLTableSectionElement>(null);
  const mBody = useRef<HTMLTableSectionElement>(null);
  useRowMotion(vBody, vouchers.sorted.map((v) => v.id).join());
  useRowMotion(mBody, moves.sorted.map((m) => m.id).join());

  const refresh = (message?: string) => {
    setSheet(null);
    setNote(message ?? null);
    list.reload();
    detail.reload();
  };

  const waiting = (box?.vouchers ?? []).filter((v) => v.status === 'awaiting_approval');
  const countsWaiting = (box?.counts ?? []).filter((c) => c.status === 'awaiting_approval');
  const lastCount = (box?.counts ?? [])[0];
  const approver = can('pettycash:approve');

  async function decideCount(c: CashCount, approve: boolean) {
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/petty-cash/counts/${c.id}/decision`, { method: 'POST', body: { approve } });
      refresh(approve ? `The count of ${formatDate(c.date)} is booked.` : 'The count was turned down. Count the box again.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
    }
  }

  async function approveVoucher(v: Voucher) {
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/petty-cash/vouchers/${v.id}/decision`, { method: 'POST', body: { approve: true } });
      refresh(`${v.number} is approved and paid out.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
    }
  }

  if (!can('pettycash:view')) {
    return <main className="page page-narrow"><SpendTabs companyId={companyId} /><p className="muted">Your role doesn’t include petty cash. Ask your company admin.</p></main>;
  }

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Petty cash</h1>
        {box && can('pettycash:create') && (
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => setSheet('count')}>Count cash</button>
            <button className="btn" onClick={() => setSheet('topup')}>Top up</button>
            <button className="btn btn-primary" onClick={() => setSheet('voucher')}><Plus size={18} aria-hidden /> New voucher</button>
          </div>
        )}
      </div>

      {boxes.length > 1 && (
        <div className="segmented" role="group" aria-label="Box">
          {boxes.map((b) => <button key={b.id} type="button" aria-pressed={b.id === current?.id} onClick={() => setBoxId(b.id)}>{b.name}</button>)}
          {can('pettycash:create') && <button type="button" onClick={() => setSheet('box')}><Plus size={14} aria-hidden /> Box</button>}
        </div>
      )}

      <ErrorNote message={list.error ?? detail.error ?? error} />
      {note && <div className="alert alert-success" role="status"><span>{note}</span></div>}

      {list.data && boxes.length === 0 && (
        <div className="card empty">
          <Coins size={24} aria-hidden className="muted" />
          <p className="heading">No petty cash box yet</p>
          <p className="muted">A box is the cash kept in the office for small things: tea, fares, a quick repair. Give it a keeper and a float.</p>
          {can('pettycash:create') && <button className="btn btn-primary" onClick={() => setSheet('box')}><Plus size={18} aria-hidden /> Set up a box</button>}
        </div>
      )}

      {box && (
        <>
          <p className="lead">
            {box.name} holds <b className="figure" style={{ color: box.balance < 0 ? 'var(--critical)' : 'var(--ink)' }}>{formatMoney(box.balance)}</b>. {box.custodian} keeps it.
            {' '}The float is <span className="figure">{formatMoney(box.float)}</span>
            {box.toTopUp > 0 ? <>, so a top-up of <span className="figure">{formatMoney(box.toTopUp)}</span> fills it again.</> : '.'}
            {lastCount && <> Last counted {formatDate(lastCount.date)}: {lastCount.difference === 0 ? 'it matched the books' : `${formatMoney(Math.abs(lastCount.difference))} ${lastCount.difference < 0 ? 'short' : 'over'}`}.</>}
          </p>
          <p className="small muted">Vouchers above {formatMoney(box.approvalThreshold)} need someone else’s approval.{boxes.length === 1 && can('pettycash:create') && <> <button className="link-btn" onClick={() => setSheet('box')}>Add another box</button></>}</p>

          <FloatLine box={box} today={todayIso()} linked={linked} onPick={setPick} onShowVoucher={(v) => setSheet({ voucher: v })}
            topUp={can('pettycash:create') ? () => setSheet('topup') : null} />

          {(waiting.length > 0 || countsWaiting.length > 0) && (
            <section className="card stack" aria-labelledby="pc-wait">
              <h2 className="heading" id="pc-wait" style={{ fontSize: 15 }}>Waiting for approval</h2>
              {waiting.map((v) => (
                <div key={v.id} className="row-between" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
                  <span><b>{v.payee}</b> · {v.description} <span className="figure">{formatMoney(v.amount)}</span> <span className="small muted">{v.number}, by {v.preparedBy}</span></span>
                  {approver && v.preparedById !== me.id
                    ? <span className="row"><button className="btn" onClick={() => setSheet({ reject: v })}>Turn down</button><button className="btn btn-primary" onClick={() => approveVoucher(v)}>Approve</button></span>
                    : <span className="small muted">{v.preparedById === me.id ? 'Someone else approves your own' : 'For an approver'}</span>}
                </div>
              ))}
              {countsWaiting.map((c) => (
                <div key={c.id} className="row-between" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
                  <span>Count of {formatDate(c.date)}: <b className="figure">{formatMoney(Math.abs(c.difference))} {c.difference < 0 ? 'short' : 'over'}</b>. “{c.reason}” <span className="small muted">by {c.countedBy}</span></span>
                  {approver && c.countedById !== me.id
                    ? <span className="row"><button className="btn" onClick={() => decideCount(c, false)}>Turn down</button><button className="btn btn-primary" onClick={() => decideCount(c, true)}>Book it</button></span>
                    : <span className="small muted">{c.countedById === me.id ? 'Someone else approves your own' : 'For an approver'}</span>}
                </div>
              ))}
            </section>
          )}

          <div className="row-between">
            <h2 className="heading" style={{ fontSize: 15 }}>Vouchers</h2>
            <PickChip pick={pick} label={picked.chipLabel} onClear={() => setPick(null)} />
          </div>
          {box.vouchers.length === 0 ? (
            <div className="card empty"><p className="muted">No money paid out of {box.name} yet.</p></div>
          ) : (
            <div className="table-wrap">
              <table className="table" aria-busy={detail.loading}>
                <thead>
                  <tr>
                    <SortTh k="number" sort={vouchers.sort} onSort={vouchers.toggle}>Voucher</SortTh>
                    <SortTh k="date" sort={vouchers.sort} onSort={vouchers.toggle}>Date</SortTh>
                    <SortTh k="payee" sort={vouchers.sort} onSort={vouchers.toggle}>Paid to</SortTh>
                    <SortTh k="what" sort={vouchers.sort} onSort={vouchers.toggle}>For</SortTh>
                    <SortTh k="amount" sort={vouchers.sort} onSort={vouchers.toggle} num>Amount</SortTh>
                    <SortTh k="status" sort={vouchers.sort} onSort={vouchers.toggle}>Status</SortTh>
                  </tr>
                </thead>
                <tbody ref={vBody}>
                  {vouchers.sorted.map((v) => (
                    <tr key={v.id} data-key={v.id} className="link" onClick={() => setSheet({ voucher: v })} data-hot={voucherHot(v) || undefined}
                      onPointerEnter={(e) => { if (e.pointerType !== 'touch') hoverVoucher(v); }} onPointerLeave={() => hoverVoucher(null)}>
                      <td className="mono small"><button className="link-btn" onClick={(e) => { e.stopPropagation(); setSheet({ voucher: v }); }}>{v.number}</button></td>
                      <td className="small">{formatDate(v.date)}</td>
                      <td>{v.payee}</td>
                      <td>{v.description}<span className="small muted" style={{ display: 'block' }}>{v.accountName}</span></td>
                      <td className="num figure" style={{ textDecoration: v.status === 'void' || v.status === 'rejected' ? 'line-through' : undefined }}>{formatMoney(v.amount)}</td>
                      <td><span className={`chip tone-${VOUCHER_STATUS[v.status].tone}`}><span className="dot" aria-hidden />{VOUCHER_STATUS[v.status].label}</span></td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={4}>{vouchers.sorted.length} voucher{vouchers.sorted.length === 1 ? '' : 's'}</td>
                    <td className="num figure">{formatMoney(vouchers.sorted.filter((v) => v.status === 'posted').reduce((t, v) => t + v.amount, 0))}</td>
                    <td className="small muted">paid out</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}

          <h2 className="heading" style={{ fontSize: 15 }}>Running balance</h2>
          {box.movements.length === 0 ? (
            <div className="card empty"><p className="muted">Nothing in or out yet. Top the box up to start.</p></div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <SortTh k="date" sort={moves.sort} onSort={moves.toggle}>Date</SortTh>
                    <SortTh k="what" sort={moves.sort} onSort={moves.toggle}>What</SortTh>
                    <SortTh k="in" sort={moves.sort} onSort={moves.toggle} num>In</SortTh>
                    <SortTh k="out" sort={moves.sort} onSort={moves.toggle} num>Out</SortTh>
                    <SortTh k="balance" sort={moves.sort} onSort={moves.toggle} num>Balance</SortTh>
                  </tr>
                </thead>
                <tbody ref={mBody}>
                  {moves.sorted.map((m) => (
                    <tr key={m.id} data-key={m.id} data-hot={moveHot(m) || undefined}
                      onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`m:${m.id}`); }} onPointerLeave={() => setHover(null)}>
                      <td className="small">{formatDate(m.date)}</td>
                      <td>{m.memo}</td>
                      <td className="num figure">{m.amount > 0 ? formatMoney(m.amount) : ''}</td>
                      <td className="num figure">{m.amount < 0 ? formatMoney(-m.amount) : ''}</td>
                      <td className="num figure">{formatMoney(m.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {can('pettycash:admin') && <ThresholdForm companyId={companyId} value={box.approvalThreshold} onSaved={(t) => refresh(`Vouchers above ${formatMoney(t)} now need approval.`)} />}
        </>
      )}

      {sheet === 'box' && <BoxSheet companyId={companyId} onClose={() => setSheet(null)} onDone={(b) => { setBoxId(b.id); refresh(`${b.name} is set up. Top it up to put cash in.`); }} />}
      {sheet === 'voucher' && box && <VoucherSheet companyId={companyId} box={box} onClose={() => setSheet(null)} onDone={(v) => refresh(v.status === 'posted' ? `${v.number} paid out: ${formatMoney(v.amount)} to ${v.payee}.` : `${v.number} is waiting for approval. Nothing leaves the box until then.`)} />}
      {sheet === 'topup' && box && <TopUpSheet companyId={companyId} box={box} onClose={() => setSheet(null)} onDone={() => refresh('Top-up recorded.')} />}
      {sheet === 'count' && box && <CountSheet companyId={companyId} box={box} onClose={() => setSheet(null)} onDone={(c) => refresh(c.difference === 0 ? 'The count matches the books.' : c.status === 'booked' ? 'The difference is booked.' : 'The difference is waiting for someone else to approve it.')} />}
      {sheet && typeof sheet === 'object' && 'voucher' in sheet && <VoucherView companyId={companyId} voucher={sheet.voucher} canVoid={can('pettycash:edit')} onClose={() => setSheet(null)} onDone={(m) => refresh(m)} />}
      {sheet && typeof sheet === 'object' && 'reject' in sheet && <RejectSheet companyId={companyId} voucher={sheet.reject} onClose={() => setSheet(null)} onDone={() => refresh(`${sheet.reject.number} was turned down.`)} />}
    </main>
  );
}

/** A dialog shell: opens as a modal, closes on Escape, keeps the form inside. */
function Sheet({ title, onClose, onSubmit, children }: { title: string; onClose: () => void; onSubmit: (e: React.FormEvent) => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="pc-sheet-t">
      <form className="dialog-body" onSubmit={onSubmit}>
        <div className="row-between"><h2 className="heading" id="pc-sheet-t">{title}</h2><button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        {children}
      </form>
    </dialog>
  );
}

function useSubmit() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'That did not work. Try again.');
      setBusy(false);
    }
  };
  return { error, setError, busy, run };
}

function Buttons({ busy, label, onClose }: { busy: boolean; label: string; onClose: () => void }) {
  return (
    <div className="row" style={{ justifyContent: 'flex-end' }}>
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : label}</button>
    </div>
  );
}

function BoxSheet({ companyId, onClose, onDone }: { companyId: string; onClose: () => void; onDone: (b: PettyBox) => void }) {
  const { data: people } = useApi<{ id: string; name: string }[]>(`/v1/companies/${companyId}/petty-cash/custodians`);
  const [name, setName] = useState('Office');
  const [custodianId, setCustodianId] = useState('');
  const [float, setFloat] = useState('');
  const s = useSubmit();
  return (
    <Sheet title="Set up a petty cash box" onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      const f = parseMoney(float);
      if (!f) return s.setError('Enter the float: the amount the box is filled to.');
      void s.run(async () => onDone(await api<PettyBox>(`/v1/companies/${companyId}/petty-cash/boxes`, { method: 'POST', body: { name: name.trim(), custodianId, float: f } })));
    }}>
      <ErrorNote message={s.error} />
      <label className="field"><span className="label">Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required /></label>
      <label className="field"><span className="label">Kept by</span>
        <select className="select" value={custodianId} onChange={(e) => setCustodianId(e.target.value)} required>
          <option value="">Choose a person</option>
          {(people ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      <label className="field"><span className="label">Float</span><input className="input mono" inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} placeholder="20,000" required /><span className="hint">What the box is topped up to. Cash goes in with a top-up.</span></label>
      <Buttons busy={s.busy} label="Set up box" onClose={onClose} />
    </Sheet>
  );
}

function VoucherSheet({ companyId, box, onClose, onDone }: { companyId: string; box: BoxDetail; onClose: () => void; onDone: (v: Voucher) => void }) {
  const { data: accounts } = useApi<{ code: string; name: string }[]>(`/v1/companies/${companyId}/claims/accounts`);
  const [date, setDate] = useState(todayIso());
  const [payee, setPayee] = useState('');
  const [description, setDescription] = useState('');
  const [account, setAccount] = useState('');
  const [amount, setAmount] = useState('');
  const [hasEtims, setHasEtims] = useState(false);
  const [etims, setEtims] = useState('');
  const [pin, setPin] = useState('');
  const [vat, setVat] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const s = useSubmit();
  const cents = parseMoney(amount);
  const over = cents !== null && cents > box.approvalThreshold;
  return (
    <Sheet title={`Pay out of ${box.name}`} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      if (!cents) return s.setError('Enter the amount paid.');
      const vatCents = hasEtims && vat.trim() ? parseMoney(vat) : 0;
      if (vatCents === null) return s.setError('Enter the VAT as shown on the receipt, or leave it empty.');
      void s.run(async () => {
        const receiptId = file ? await uploadReceipt(companyId, 'voucher', file) : null;
        onDone(await api<Voucher>(`/v1/companies/${companyId}/petty-cash/boxes/${box.id}/vouchers`, {
          method: 'POST',
          body: { date, payee: payee.trim(), description: description.trim(), account, amount: cents, vat: vatCents, receiptId,
            etimsInvoiceNumber: hasEtims ? etims.trim() || null : null, supplierPin: hasEtims ? pin.trim() || null : null },
        }));
      });
    }}>
      <ErrorNote message={s.error} />
      <div className="grid-2">
        <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
        <label className="field"><span className="label">Amount paid</span><input className="input mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="850" required /></label>
      </div>
      <label className="field"><span className="label">Paid to</span><input className="input" value={payee} onChange={(e) => setPayee(e.target.value)} maxLength={200} required /></label>
      <label className="field"><span className="label">For</span><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} placeholder="Tea and milk for the office" required /></label>
      <label className="field"><span className="label">Account</span>
        <select className="select" value={account} onChange={(e) => setAccount(e.target.value)} required>
          <option value="">Choose what it was for</option>
          {(accounts ?? []).map((a) => <option key={a.code} value={a.code}>{a.name} · {a.code}</option>)}
        </select>
      </label>
      <div className="segmented" role="group" aria-label="eTIMS receipt">
        <button type="button" aria-pressed={!hasEtims} onClick={() => setHasEtims(false)}>No eTIMS receipt</button>
        <button type="button" aria-pressed={hasEtims} onClick={() => setHasEtims(true)}>eTIMS receipt</button>
      </div>
      {hasEtims && (
        <div className="grid-2">
          <label className="field"><span className="label">eTIMS number</span><input className="input mono" value={etims} onChange={(e) => setEtims(e.target.value.toUpperCase())} maxLength={80} /></label>
          <label className="field"><span className="label">Seller’s KRA PIN</span><input className="input mono" value={pin} onChange={(e) => setPin(e.target.value.toUpperCase())} maxLength={11} placeholder="P051234567A" /></label>
          <label className="field"><span className="label">VAT on the receipt</span><input className="input mono" inputMode="decimal" value={vat} onChange={(e) => setVat(e.target.value)} placeholder="0" /><span className="hint">Claimed only with both the eTIMS number and the PIN.</span></label>
        </div>
      )}
      <label className="field"><span className="label">Receipt photo <span className="muted">(optional)</span></span><input className="input" type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      {over && <p className="small muted">Above {formatMoney(box.approvalThreshold)}: it waits for someone else to approve it before it leaves the box.</p>}
      <Buttons busy={s.busy} label={over ? 'Send for approval' : 'Pay out'} onClose={onClose} />
    </Sheet>
  );
}

function TopUpSheet({ companyId, box, onClose, onDone }: { companyId: string; box: BoxDetail; onClose: () => void; onDone: () => void }) {
  const [date, setDate] = useState(todayIso());
  const [channel, setChannel] = useState<'bank' | 'mpesa'>('bank');
  const [amount, setAmount] = useState(box.toTopUp > 0 ? (box.toTopUp / 100).toFixed(2) : '');
  const [reference, setReference] = useState('');
  const s = useSubmit();
  return (
    <Sheet title={`Top up ${box.name}`} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      const cents = parseMoney(amount);
      if (!cents) return s.setError('Enter the amount put in the box.');
      void s.run(async () => {
        await api(`/v1/companies/${companyId}/petty-cash/boxes/${box.id}/top-ups`, { method: 'POST', body: { date, channel, amount: cents, reference: reference.trim() || null } });
        onDone();
      });
    }}>
      <p className="small muted">Record cash taken from the bank or M-Pesa and put in the box. Axyon doesn’t move money.</p>
      <ErrorNote message={s.error} />
      <div className="segmented" role="group" aria-label="From">
        <button type="button" aria-pressed={channel === 'bank'} onClick={() => setChannel('bank')}>Bank</button>
        <button type="button" aria-pressed={channel === 'mpesa'} onClick={() => setChannel('mpesa')}>M-Pesa</button>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
        <label className="field"><span className="label">Amount</span><input className="input mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required /></label>
      </div>
      <label className="field"><span className="label">{channel === 'mpesa' ? 'M-Pesa code' : 'Cheque or bank reference'} <span className="muted">(optional)</span></span><input className="input mono" value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={80} /></label>
      <Buttons busy={s.busy} label="Record top-up" onClose={onClose} />
    </Sheet>
  );
}

function CountSheet({ companyId, box, onClose, onDone }: { companyId: string; box: BoxDetail; onClose: () => void; onDone: (c: CashCount) => void }) {
  const [date, setDate] = useState(todayIso());
  const [counted, setCounted] = useState('');
  const [reason, setReason] = useState('');
  const s = useSubmit();
  // The books on the chosen date, from the running record.
  const book = useMemo(() => {
    const upTo = box.movements.filter((m) => m.date <= date);
    return upTo.length ? upTo[upTo.length - 1]!.balance : 0;
  }, [box.movements, date]);
  const cents = counted.trim() === '0' ? 0 : parseMoney(counted);
  const diff = cents === null ? null : cents - book;
  return (
    <Sheet title={`Count ${box.name}`} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      if (cents === null) return s.setError('Enter the cash you counted.');
      void s.run(async () => onDone(await api<CashCount>(`/v1/companies/${companyId}/petty-cash/boxes/${box.id}/counts`, { method: 'POST', body: { date, counted: cents, reason: reason.trim() || null } })));
    }}>
      <ErrorNote message={s.error} />
      <div className="grid-2">
        <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
        <label className="field"><span className="label">Cash counted</span><input className="input mono" inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} required /></label>
      </div>
      <div className="soft-box" style={{ fontSize: 14 }}>
        The books say <b className="figure">{formatMoney(book)}</b>.
        {diff !== null && (diff === 0
          ? <> It matches.</>
          : <> The box is <b className="figure" style={{ color: 'var(--critical)' }}>{formatMoney(Math.abs(diff))} {diff < 0 ? 'short' : 'over'}</b>.</>)}
      </div>
      {diff !== null && diff !== 0 && (
        <label className="field"><span className="label">Why</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} required placeholder="What you think happened" /><span className="hint">Someone else with approval rights books the difference.</span></label>
      )}
      <Buttons busy={s.busy} label="Record count" onClose={onClose} />
    </Sheet>
  );
}

function VoucherView({ companyId, voucher: v, canVoid, onClose, onDone }: { companyId: string; voucher: Voucher; canVoid: boolean; onClose: () => void; onDone: (message: string) => void }) {
  const [reason, setReason] = useState('');
  const [voiding, setVoiding] = useState(false);
  const s = useSubmit();
  const open = v.status === 'posted' || v.status === 'awaiting_approval';
  return (
    <Sheet title={`${v.number} · ${v.payee}`} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      void s.run(async () => {
        await api(`/v1/companies/${companyId}/petty-cash/vouchers/${v.id}/void`, { method: 'POST', body: { reason: reason.trim() } });
        onDone(`${v.number} is void.${v.status === 'posted' ? ' The cash is back in the box.' : ''}`);
      });
    }}>
      <ErrorNote message={s.error} />
      <dl className="stack" style={{ gap: 6, fontSize: 14, margin: 0 }}>
        <div className="row-between"><dt className="muted">Date</dt><dd>{formatDate(v.date)}</dd></div>
        <div className="row-between"><dt className="muted">For</dt><dd>{v.description}</dd></div>
        <div className="row-between"><dt className="muted">Account</dt><dd>{v.accountName} · {v.account}</dd></div>
        <div className="row-between"><dt className="muted">Amount</dt><dd className="figure">{formatMoney(v.amount)}</dd></div>
        {v.vat > 0 && <div className="row-between"><dt className="muted">VAT claimed</dt><dd className="figure">{formatMoney(v.vat)} · eTIMS {v.etimsInvoiceNumber} · {v.supplierPin}</dd></div>}
        <div className="row-between"><dt className="muted">Written by</dt><dd>{v.preparedBy}{v.approvedBy && `, approved by ${v.approvedBy}`}</dd></div>
        <div className="row-between"><dt className="muted">Status</dt><dd><span className={`chip tone-${VOUCHER_STATUS[v.status].tone}`}><span className="dot" aria-hidden />{VOUCHER_STATUS[v.status].label}</span></dd></div>
        {v.rejectReason && <div className="row-between"><dt className="muted">Why not</dt><dd>{v.rejectReason}</dd></div>}
        {v.voidReason && <div className="row-between"><dt className="muted">Why void</dt><dd>{v.voidReason}</dd></div>}
      </dl>
      {v.receiptId && <a href={receiptUrl(companyId, v.receiptId)} target="_blank" rel="noreferrer">See the receipt photo</a>}
      {open && canVoid && !voiding && <button type="button" className="link-btn" style={{ justifySelf: 'start', color: 'var(--critical)' }} onClick={() => setVoiding(true)}>Void this voucher</button>}
      {voiding && (
        <>
          <p className="small muted">{v.status === 'posted' ? 'Voiding reverses it in the books on its own date and puts the cash back in the box. It stays on the list as void.' : 'It is withdrawn before anything is paid out.'}</p>
          <label className="field"><span className="label">Why</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} minLength={3} required /></label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setVoiding(false)}>Keep it</button>
            <button className="btn btn-danger" disabled={s.busy}>{s.busy ? 'Voiding…' : 'Void voucher'}</button>
          </div>
        </>
      )}
    </Sheet>
  );
}

function RejectSheet({ companyId, voucher, onClose, onDone }: { companyId: string; voucher: Voucher; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const s = useSubmit();
  return (
    <Sheet title={`Turn down ${voucher.number}`} onClose={onClose} onSubmit={(e) => {
      e.preventDefault();
      void s.run(async () => {
        await api(`/v1/companies/${companyId}/petty-cash/vouchers/${voucher.id}/decision`, { method: 'POST', body: { approve: false, reason: reason.trim() } });
        onDone();
      });
    }}>
      <ErrorNote message={s.error} />
      <p className="small muted">{voucher.payee} · {voucher.description} · {formatMoney(voucher.amount)}. {voucher.preparedBy} will see why.</p>
      <label className="field"><span className="label">Why</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} minLength={3} required /></label>
      <Buttons busy={s.busy} label="Turn down" onClose={onClose} />
    </Sheet>
  );
}

function ThresholdForm({ companyId, value, onSaved }: { companyId: string; value: number; onSaved: (t: number) => void }) {
  const [amount, setAmount] = useState((value / 100).toFixed(0));
  const s = useSubmit();
  return (
    <form className="card row" style={{ flexWrap: 'wrap' }} onSubmit={(e) => {
      e.preventDefault();
      const cents = amount.trim() === '0' ? 0 : parseMoney(amount);
      if (cents === null) return s.setError('Enter an amount.');
      void s.run(async () => {
        const r = await api<{ approvalThreshold: number }>(`/v1/companies/${companyId}/petty-cash/policy`, { method: 'PUT', body: { approvalThreshold: cents } });
        onSaved(r.approvalThreshold);
      });
    }}>
      <label className="row" style={{ flex: 1, minWidth: 260 }}>
        <span className="small">Vouchers above KES</span>
        <input className="input mono" style={{ width: 120 }} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Approval limit in KES" />
        <span className="small">need someone else’s approval.</span>
      </label>
      <button className="btn" disabled={s.busy}>Save</button>
      <ErrorNote message={s.error} />
    </form>
  );
}

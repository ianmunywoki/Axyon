'use client';

import { Check, ExternalLink, Globe, Landmark, Lock, Plus } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/currencies.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { CBK_RATES, type Currency, type ForeignBalance, isRate, isWeekend, type RateRow, rateDay, showRate } from '@/lib/currencies';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const wentWrong = (err: unknown) => (err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');

/**
 * Settings › Currencies: US dollars on or off, the day's rate, and the accounts that hold them. The
 * company's owner changes them; those who issue invoices or record payments type the day's rate.
 */
export default function CurrenciesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const path = `/v1/companies/${companyId}/currencies`;
  const { data, error, setData } = useApi<{ items: Currency[] }>(path);
  const usd = data?.items[0];
  const { data: rates, reload: reloadRates } = useApi<{ items: RateRow[]; more: boolean }>(usd?.used ? `${path}/USD/rates` : null);
  const { data: held, reload: reloadHeld } = useApi<{ items: ForeignBalance[] }>(usd?.used && usd.can.balances ? `${path}/USD/balances` : null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!usd) return <PageSkeleton narrow />;

  async function change(call: () => Promise<{ items: Currency[] }>, words: string) {
    setProblem(null);
    setDone(null);
    setBusy(true);
    try {
      setData(await call());
      setDone(words);
    } catch (err) {
      setProblem(wentWrong(err));
    }
    setBusy(false);
    setAsking(false);
  }
  const put = (body: object, words: string) => change(() => api(`${path}/USD`, { method: 'PUT', body }), words);
  const refresh = async (words: string) => {
    setDone(words);
    setProblem(null);
    setData(await api(path));
    reloadRates();
    reloadHeld();
  };

  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div>
        <div className="eyebrow">Settings · Money</div>
        <h1 className="title" style={{ marginTop: 8 }}>Currencies</h1>
        <p className="lead" style={{ marginTop: 8 }}>Your books are kept in Kenya shillings. Switch on US dollars to hold them in accounts of their own, with the shillings they are worth beside them.</p>
      </div>
      <ErrorNote message={problem} />
      {done && <div className="alert alert-success" role="status"><Check size={16} aria-hidden /><span>{done}</span></div>}

      <section className="card stack" aria-labelledby="cur-usd">
        <div className="row-between">
          <div>
            <h2 className="heading" id="cur-usd" style={{ fontSize: 16 }}>US dollars</h2>
            <span className="small muted">{usd.on ? `On since ${formatDate(usd.since!.slice(0, 10))}.` : usd.used ? 'Off. What is recorded stays, and can still be read and reversed.' : 'Off.'}</span>
          </div>
          {usd.can.change
            ? usd.on
              ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setAsking(true)}>Switch off</button>
              : <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => put({ on: true }, 'US dollars are on. Next, enter today’s rate.')}>Switch on US dollars</button>
            : <span className={`tag ${usd.on ? 'tag-success' : ''}`}>{usd.on ? 'On' : 'Off'}</span>}
        </div>
        {!usd.on && !usd.can.change && <p className="small muted" style={{ margin: 0 }}>Only the company’s owner switches a currency on.</p>}
      </section>

      {usd.used && (
        <section className="card stack" aria-labelledby="cur-day">
          <h2 className="heading" id="cur-day" style={{ fontSize: 16 }}>The day’s rate</h2>
          <div className="cur-rate">
            {usd.rate
              ? <><b>{showRate(usd.rate.rate)}</b><span className="muted">shillings to the dollar, {rateDay(usd.rate, todayIso())}</span></>
              : <span className="muted">No rate for today, or the five days before it.</span>}
          </div>
          {usd.on && usd.can.type && <RateForm key={usd.rate?.id ?? 'none'} path={`${path}/USD/rates`} usd={usd} rates={rates?.items ?? []} onSaved={refresh} />}
          {rates && rates.items.length > 0 && (
            <div className="table-wrap">
              <table className="table cur-rates">
                <thead><tr><th>Day</th><th className="num">Rate</th><th>From</th><th>Entered by</th></tr></thead>
                <tbody>
                  {rates.items.map((r) => (
                    <tr key={r.id} className={r.current ? undefined : 'cur-old'}>
                      <td>{formatDate(r.date)}{!r.current && <span className="small cur-by">Corrected since</span>}</td>
                      <td className="num figure">{showRate(r.rate)}</td>
                      <td>{r.source === 'cbk' ? 'Central Bank' : r.note}</td>
                      <td>{r.by}<span className="small muted cur-by">{formatDate(r.at.slice(0, 10))}{r.source === 'cbk' && r.note ? ` · ${r.note}` : ''}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rates?.more && <p className="small muted" style={{ margin: 0 }}>The latest 100 are shown.</p>}
        </section>
      )}

      {usd.used && usd.can.balances && held && (
        <Accounts companyId={companyId} usd={usd} items={held.items} busy={busy} onAdded={refresh} onDefault={(id, name) => put({ defaultAccountId: id }, id ? `${name} receives US dollars.` : 'No account is named to receive US dollars.')} />
      )}

      {usd.on && usd.paymentInstructions !== undefined && (
        <HowToPay key={usd.paymentInstructions ?? ''} text={usd.paymentInstructions} canEdit={usd.can.change} busy={busy} onSave={(t) => put({ paymentInstructions: t }, 'Saved. Clients will see it on US dollar invoices, which come in a later step.')} />
      )}

      <p className="small muted row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>A rate is never changed: a correction is kept beside it, with who and why. The shillings beside your dollars are what they were recorded at. Axyon doesn’t restate them at a month’s end yet.</span>
      </p>

      {asking && (
        <ConfirmDialog
          title="Switch off US dollars?"
          body="No new rate, dollar account or dollar journal is taken while it’s off. What is recorded stays in the books, can be read, and can be reversed. You can switch it on again."
          confirm="Switch off"
          onCancel={() => setAsking(false)}
          onConfirm={() => change(() => api(`${path}/USD/off`, { method: 'POST', body: {} }), 'US dollars are off.')}
        />
      )}
    </main>
  );
}

function RateForm({ path, usd, rates, onSaved }: { path: string; usd: Currency; rates: RateRow[]; onSaved: (words: string) => Promise<void> }) {
  const today = todayIso();
  const [date, setDate] = useState(today);
  const [rate, setRate] = useState('');
  const [again, setAgain] = useState('');
  const [source, setSource] = useState<'cbk' | 'entered'>(isWeekend(today) ? 'entered' : 'cbk');
  const [note, setNote] = useState('');
  const [twice, setTwice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = rates.find((r) => r.date === date && r.current);
  const correcting = !!now || date < today;
  const weekend = isWeekend(date);
  const needsNote = correcting || source === 'entered';

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!isRate(rate)) return setError('Type the rate as shillings for one dollar, like 129.45.');
    setBusy(true);
    try {
      const r = await api<{ entered: boolean }>(path, { method: 'POST', body: { rate: rate.trim(), date, source, note: note.trim() || null, seenVersion: now?.version ?? 0, ...(twice ? { rateAgain: again.trim() } : {}) } });
      await onSaved(r.entered ? `${rate.trim()} is the rate for ${formatDate(date)}.` : `${rate.trim()} was the rate for ${formatDate(date)} already.`);
      setRate('');
      setAgain('');
      setNote('');
      setTwice(null);
    } catch (err) {
      // Far from the last one: ask for it a second time, and say what it was compared with.
      if (err instanceof ApiError && err.code === 'TYPE_IT_AGAIN') setTwice(err.message);
      else setError(wentWrong(err));
    }
    setBusy(false);
  }

  const blocked = correcting && !usd.can.correct;
  return (
    <form className="stack" style={{ gap: 14 }} onSubmit={submit}>
      <ErrorNote message={error} />
      <div className="cur-form">
        <div className="field"><label htmlFor="cur-date">Day</label><input id="cur-date" className="input" type="date" max={today} required value={date} onChange={(e) => { setDate(e.target.value); setTwice(null); if (isWeekend(e.target.value)) setSource('entered'); }} /></div>
        {!blocked && <div className="field"><label htmlFor="cur-new">Shillings for one dollar</label><input id="cur-new" className="input figure" inputMode="decimal" autoComplete="off" required maxLength={10} placeholder={usd.rate ? showRate(usd.rate.rate) : '129.45'} value={rate} onChange={(e) => { setRate(e.target.value); setTwice(null); setAgain(''); }} /></div>}
        {!blocked && <div className="field wide">
          <span className="label" id="cur-src">Where it comes from</span>
          <div className="segmented" role="group" aria-labelledby="cur-src" style={{ justifySelf: 'start' }}>
            <button type="button" aria-pressed={source === 'cbk'} disabled={weekend} onClick={() => setSource('cbk')}>Central Bank</button>
            <button type="button" aria-pressed={source === 'entered'} onClick={() => setSource('entered')}>Somewhere else</button>
          </div>
          <span className="hint">{weekend ? 'The Central Bank publishes none on a weekend. Axyon uses Friday’s by itself.' : <a href={CBK_RATES} target="_blank" rel="noopener noreferrer">See the Central Bank’s rates <ExternalLink size={12} aria-hidden style={{ verticalAlign: -1 }} /></a>}</span>
        </div>}
        {!blocked && needsNote && <div className="field wide"><label htmlFor="cur-note">{correcting ? 'Why it is being corrected' : 'Which rate it is'}</label><input id="cur-note" className="input" required minLength={3} maxLength={100} placeholder={correcting ? 'For example: typed 129.45 for 129.54' : 'For example: Equity Bank, selling'} value={note} onChange={(e) => setNote(e.target.value)} /></div>}
        {twice && (
          <div className="field wide" role="alert">
            <label htmlFor="cur-again">Type the rate again</label>
            <input id="cur-again" className="input figure" style={{ maxWidth: 220 }} inputMode="decimal" autoComplete="off" autoFocus required maxLength={10} value={again} onPaste={(e) => e.preventDefault()} onChange={(e) => setAgain(e.target.value)} />
            <span className="hint">{twice}</span>
          </div>
        )}
      </div>
      <div className="row-between">
        <span className="small muted">{blocked ? (now ? 'That day has a rate. The owner, or someone who may approve journals, corrects it.' : 'You can enter today’s rate. An earlier day’s is entered by the owner, or someone who may approve journals.') : now ? `${showRate(now.rate)} now. Yours will take its place, and both are kept.` : ''}</span>
        {!blocked && <button className="btn btn-primary" disabled={busy || !rate.trim()}>{busy ? 'Saving…' : now ? 'Correct the rate' : 'Enter the rate'}</button>}
      </div>
    </form>
  );
}

function Accounts({ companyId, usd, items, busy, onAdded, onDefault }: { companyId: string; usd: Currency; items: ForeignBalance[]; busy: boolean; onAdded: (words: string) => Promise<void>; onDefault: (id: string | null, name: string) => void }) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="card stack" aria-labelledby="cur-acc">
      <div className="row-between">
        <h2 className="heading" id="cur-acc" style={{ fontSize: 16 }}>Dollar accounts</h2>
        {usd.can.change && usd.on && <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}><Plus size={15} aria-hidden /> Add a dollar account</button>}
      </div>
      {items.length === 0 && <p className="muted" style={{ margin: 0 }}>None yet.{usd.can.change && usd.on ? ' Add the bank or Wise account that holds your dollars.' : ''}</p>}
      {items.length > 0 && (
        <ul className="cur-list">
          {items.map((a) => (
            <li key={a.id}>
              <div>
                <b>{a.name}</b>{a.lastFour && <span className="figure muted"> ·· {a.lastFour}</span>}
                <span className="small muted cur-by">{a.kind === 'bank' ? <Landmark size={13} aria-hidden /> : <Globe size={13} aria-hidden />} {a.kind === 'bank' ? 'Bank' : 'Wise'}, account {a.code}{a.archived ? '. Archived' : ''}{a.id === usd.defaultAccountId ? '. Receives dollars' : ''}</span>
              </div>
              <div className="cur-sum"><b className="figure">{formatMoney(a.foreign, 'USD')}</b><span className="small muted figure">{formatMoney(a.kes)}</span></div>
              {a.uneven && <div className="alert alert-warning cur-note"><span>Its dollars and its shillings don’t fit each other: one is nil or below zero and the other isn’t. Check the journals on account {a.code}.</span></div>}
            </li>
          ))}
        </ul>
      )}
      {usd.can.change && usd.on && items.some((a) => !a.archived) && (
        <div className="field" style={{ maxWidth: 340 }}>
          <label htmlFor="cur-def">Dollars from clients go to</label>
          <select id="cur-def" className="select" disabled={busy} value={usd.defaultAccountId ?? ''} onChange={(e) => onDefault(e.target.value || null, items.find((a) => a.id === e.target.value)?.name ?? '')}>
            <option value="">Not chosen</option>
            {items.filter((a) => !a.archived).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
      )}
      <p className="small muted" style={{ margin: 0 }}>To bring in dollars you already hold, post a journal to the account with its dollar amount.</p>
      {adding && <AddAccount companyId={companyId} onClose={() => setAdding(false)} onAdded={async (w) => { setAdding(false); await onAdded(w); }} />}
    </section>
  );
}

function AddAccount({ companyId, onClose, onAdded }: { companyId: string; onClose: () => void; onAdded: (words: string) => Promise<void> }) {
  const [kind, setKind] = useState<'bank' | 'wise'>('bank');
  const [name, setName] = useState('');
  const [lastFour, setLastFour] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const a = await api<{ name: string }>(`/v1/companies/${companyId}/money-accounts`, { method: 'POST', body: { kind, name: name.trim(), lastFour: lastFour || null, currency: 'USD' } });
      await onAdded(`${a.name} is added.`);
    } catch (err) {
      setError(wentWrong(err));
      setBusy(false);
    }
  }
  return (
    <Modal title="Add a dollar account" onClose={onClose} labelId="cur-add">
      <form className="stack" onSubmit={submit} style={{ gap: 16 }}>
        <ErrorNote message={error} />
        <div className="stack" style={{ gap: 8 }}>
          <span className="label" id="cur-kind">What it is</span>
          <div className="segmented" role="group" aria-labelledby="cur-kind" style={{ alignSelf: 'start' }}>
            {(['bank', 'wise'] as const).map((k) => <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{k === 'bank' ? 'Bank' : 'Wise'}</button>)}
          </div>
        </div>
        <div className="field"><label htmlFor="cur-name">Name</label><input id="cur-name" className="input" autoFocus required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'bank' ? 'Equity dollars' : 'Wise dollars'} /></div>
        <div className="field">
          <label htmlFor="cur-four">Last four digits (optional)</label>
          <input id="cur-four" className="input figure" style={{ maxWidth: 120 }} inputMode="numeric" autoComplete="off" maxLength={4} pattern="[0-9]{4}" title="Four digits" value={lastFour} onChange={(e) => setLastFour(e.target.value.replace(/\D/g, ''))} />
          <span className="hint">Never type the whole number. The account holds dollars for good: it can’t be changed to shillings later.</span>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim() || (lastFour !== '' && lastFour.length !== 4)}>{busy ? 'Saving…' : 'Add account'}</button>
        </div>
      </form>
    </Modal>
  );
}

function HowToPay({ text, canEdit, busy, onSave }: { text: string | null; canEdit: boolean; busy: boolean; onSave: (t: string | null) => void }) {
  const [value, setValue] = useState(text ?? '');
  return (
    <section className="card stack" aria-labelledby="cur-pay">
      <h2 className="heading" id="cur-pay" style={{ fontSize: 16 }}>How to pay in dollars</h2>
      {canEdit ? (
        <form className="stack" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); onSave(value.trim() || null); }}>
          <div className="field">
            <label htmlFor="cur-how">What clients see on a US dollar invoice</label>
            <textarea id="cur-how" className="input textarea" rows={4} maxLength={500} value={value} onChange={(e) => setValue(e.target.value)} placeholder={'Bank, branch and SWIFT code\nAccount name and number'} />
            <span className="hint">Check it twice: it tells clients where to send money. The audit log keeps every version.</span>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={busy || value.trim() === (text ?? '')}>Save</button></div>
        </form>
      ) : text ? <p className="cur-pay">{text}</p> : <p className="muted" style={{ margin: 0 }}>Nothing yet. The company’s owner writes it.</p>}
    </section>
  );
}

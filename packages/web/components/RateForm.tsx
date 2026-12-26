'use client';

import { ExternalLink } from 'lucide-react';
import { useState } from 'react';
import '@/app/currencies.css';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { CBK_RATES, type Currency, isRate, isWeekend, type RateRow, showRate } from '@/lib/currencies';
import { formatDate, todayIso } from '@/lib/money';

const wentWrong = (err: unknown) => (err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');

/** Type a day's rate, or correct it: on Settings › Currencies, and in the editor when a dollar document's day has none. */
export function RateForm({ path, usd, rates, onSaved, day }: { path: string; usd: Currency; rates: RateRow[]; onSaved: (words: string) => Promise<void>; day?: string }) {
  const today = todayIso();
  const [date, setDate] = useState(day ?? today);
  const [rate, setRate] = useState('');
  const [again, setAgain] = useState('');
  const [source, setSource] = useState<'cbk' | 'entered'>(isWeekend(day ?? today) ? 'entered' : 'cbk');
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

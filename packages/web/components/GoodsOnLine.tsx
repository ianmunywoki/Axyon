'use client';

import { useState } from 'react';
import type { GoodsInfo } from '@/lib/goods';
import '@/app/goods.css';

/**
 * Under an invoice line that sells stocked goods: where they leave from and, for an item kept by
 * serial number, which ones. The place starts at the main location.
 */
export function GoodsOnLine({ n, info, place, serials, quantity, onChange }: {
  n: number;
  info: GoodsInfo;
  place: string;
  serials: string[];
  /** Units on the line; null while the quantity can't be read. */
  quantity: number | null;
  onChange: (patch: { place?: string; serials?: string[] }) => void;
}) {
  const [find, setFind] = useState('');
  const here = info.places.find((p) => p.id === place) ?? info.places[0];
  if (!here) return null;
  const want = quantity !== null && Number.isInteger(quantity) ? quantity : null;
  const short = quantity !== null && quantity > here.onHand;
  const q = find.trim().toLowerCase();
  const shown = here.serials.filter((s) => !q || s.toLowerCase().includes(q));
  const toggle = (s: string) => onChange({ serials: serials.includes(s) ? serials.filter((x) => x !== s) : [...serials, s] });

  return (
    <div className="goods-line">
      <div className="line-sub">
        <span className="small muted" id={`goods-${n}`}>Leaves from</span>
        <select className="select select-sm" aria-labelledby={`goods-${n}`} value={here.id} onChange={(e) => onChange({ place: e.target.value, serials: [] })}>
          {info.places.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.onHand.toLocaleString('en-KE')} there)</option>)}
        </select>
        {short && <span className="small" role="status" style={{ color: 'var(--warning-ink)' }}>Only {here.onHand.toLocaleString('en-KE')} there</span>}
      </div>
      {info.trackSerials && (
        <fieldset className="serials">
          <legend className="small">
            Serial numbers: <b className="figure">{serials.length}</b>{want !== null && <> of <span className="figure">{want}</span></>} chosen
          </legend>
          {here.serials.length === 0 ? <p className="small muted" style={{ margin: 0 }}>None there.</p> : (
            <>
              <div className="line-sub">
                {here.serials.length > 8 && <input className="input serial-find" aria-label={`Line ${n}: find a serial number`} placeholder="Find a serial number" value={find} onChange={(e) => setFind(e.target.value)} />}
                {want !== null && want > 0 && want <= here.serials.length && serials.length !== want && (
                  <button type="button" className="link-btn small" onClick={() => onChange({ serials: here.serials.slice(0, want) })}>Take the oldest {want === 1 ? 'one' : want}</button>
                )}
                {serials.length > 0 && <button type="button" className="link-btn small" onClick={() => onChange({ serials: [] })}>Clear</button>}
              </div>
              <div className="serial-list">
                {shown.map((s) => (
                  <label key={s} className="serial" data-on={serials.includes(s) || undefined}>
                    <input type="checkbox" checked={serials.includes(s)} onChange={() => toggle(s)} />
                    <span className="mono">{s}</span>
                  </label>
                ))}
                {shown.length === 0 && <span className="small muted">Nothing matches “{find}”.</span>}
              </div>
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}

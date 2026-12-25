'use client';

import { Car, Plus } from 'lucide-react';
import { useState } from 'react';
import { kmText, type TripLine } from '@/lib/goods';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/goods.css';

/**
 * A client's billable trips not on an invoice yet, offered in the invoice editor: a line for each
 * vehicle, project and rate. Nothing shows when there are none, or for someone who doesn't see vehicles.
 */
export function MileageToBill({ companyId, clientId, used, onAdd }: { companyId: string; clientId: string; used: ReadonlySet<string>; onAdd: (line: TripLine) => void }) {
  const { data } = useApi<{ lines: TripLine[] }>(`/v1/companies/${companyId}/invoices/trips-to-bill?client=${clientId}`);
  const [open, setOpen] = useState<number | null>(null);
  const lines = (data?.lines ?? []).filter((l) => !l.trips.some((t) => used.has(t.id)));
  if (lines.length === 0) return null;
  return (
    <section className="soft-box mileage" aria-label="Mileage to bill">
      <span className="row small" style={{ gap: 8 }}><Car size={16} aria-hidden /> <b>Mileage to bill for this client</b></span>
      <ul>
        {lines.map((l, i) => (
          <li key={`${l.vehicle}.${l.projectId}.${l.rate}.${l.from}`}>
            <span className="small">
              {l.vehicle}, {l.project}
              <span className="muted" style={{ display: 'block' }}>
                <span className="figure">{kmText(l.km)}</span> at {formatMoney(l.rate)} a km, <b className="figure">{formatMoney(l.amount)}</b> ·{' '}
                <button type="button" className="link-btn small" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>{l.trips.length} {l.trips.length === 1 ? 'trip' : 'trips'}</button>
              </span>
            </span>
            <button type="button" className="btn btn-sm" onClick={() => { setOpen(null); onAdd(l); }}><Plus size={15} aria-hidden /> Add to the invoice</button>
            {open === i && (
              <ol className="small muted">
                {l.trips.map((t) => <li key={t.id}><span>{formatDate(t.date)} · {t.purpose}</span><span className="figure">{kmText(t.km)}</span></li>)}
              </ol>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

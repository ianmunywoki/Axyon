'use client';

import type { SeatPerson } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { keyOf, parseKey } from '@/lib/viz/pick';
import { seatMarks, seatsInWords } from '@/lib/viz/seats';
import { VizFrame } from './VizFrame';
import '@/app/plan.css';

/**
 * One mark for each seat on the plan: filled where someone sits, dashed where an invitation holds it, hollow
 * where it is free. A mark lights that person's row in the table under it, and the other way round. Full is
 * not an error, so nothing turns red.
 */
export function Seats({ used, limit, people, linked, onPick, peopleHref }: {
  used: number; limit: number | null; people: SeatPerson[] | null; linked: Linked; onPick: (p: Pick | null) => void; peopleHref: string | null;
}) {
  const marks = seatMarks(used, limit, people);
  const key = parseKey(linked.hover) ?? (linked.pick ? { kind: linked.pick.kind, id: linked.pick.id } : null);
  const lit = key?.kind === 'person' ? people?.find((p) => p.id === key.id) : undefined;
  return (
    <VizFrame
      label={`Seats: ${seatsInWords(used, limit)}`}
      total={seatsInWords(used, limit)}
      readout={lit
        ? { title: lit.name, detail: `${lit.role} · ${lit.why === 'seat' ? (lit.invited ? 'their invitation holds a seat' : 'takes a seat') : lit.why === 'view_only' ? 'only views, so free' : 'only their own records, so free'}` }
        : { title: limit === null ? 'No limit today' : used >= limit ? 'Every seat is taken' : `${limit - used} free`, detail: 'A seat is someone whose role lets them see or do something in the company. People with only their own records are free, and so is one person who only views.', action: peopleHref ? { label: 'See people', href: peopleHref } : null }}
    >
      <ul className="seat-row" onPointerLeave={() => linked.setHover(null)}>
        {marks.map((m, i) => (
          <li key={m.person?.id ?? `m${i}`}>
            {m.person ? (
              <button type="button" className="seat" data-kind={m.kind} data-hot={lit?.id === m.person.id || undefined}
                aria-pressed={linked.pick?.id === m.person.id} aria-label={`${m.person.name}, ${m.person.role}${m.kind === 'invited' ? ', invited' : ''}`}
                onPointerEnter={() => linked.setHover(keyOf('person', m.person!.id))} onFocus={() => linked.setHover(keyOf('person', m.person!.id))} onBlur={() => linked.setHover(null)}
                onClick={() => onPick({ kind: 'person', id: m.person!.id, label: m.person!.name })} />
            ) : <span className="seat" data-kind={m.kind} aria-hidden />}
          </li>
        ))}
      </ul>
      <div className="seat-key small muted" aria-hidden>
        <span><i className="seat seat-sw" data-kind="taken" /> in use</span>
        {marks.some((m) => m.kind === 'invited') && <span><i className="seat seat-sw" data-kind="invited" /> invited</span>}
        {marks.some((m) => m.kind === 'free') && <span><i className="seat seat-sw" data-kind="free" /> free</span>}
      </div>
    </VizFrame>
  );
}

'use client';

import { X } from 'lucide-react';
import Link from 'next/link';
import type { Pick } from '@/lib/linked';

// The shared frame for every page's signature visual: the total and count printed top-left
// (always equal to the table below), the visual itself, and a readout strip that names the
// item in focus and offers one action.

export interface ReadoutAction {
  label: string;
  href?: string;
  onClick?: () => void;
}

export function VizFrame({ label, total, aside, children, readout }: {
  /** One sentence for screen readers: what the visual shows. */
  label: string;
  /** "KES 1,622,840 on 12 invoices": equal to the table's total. */
  total: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
  readout: { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };
}) {
  return (
    <section className="card viz-card" aria-label={label}>
      <div className="viz-head">
        <div className="viz-total">{total}</div>
        {aside && <div className="viz-aside">{aside}</div>}
      </div>
      {children}
      <Readout {...readout} />
    </section>
  );
}

export function Readout({ title, detail, action }: { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null }) {
  return (
    <div className="viz-readout soft-box" aria-live="polite">
      <div className="viz-readout-text">
        <span className="viz-readout-title">{title}</span>
        {detail && <span className="viz-readout-detail">{detail}</span>}
      </div>
      {action && (action.href ? (
        <Link className="btn btn-sm" href={action.href}>{action.label}</Link>
      ) : (
        <button type="button" className="btn btn-sm" onClick={action.onClick}>{action.label}</button>
      ))}
    </div>
  );
}

/** "Showing: Mto Water Services ✕" above a table filtered by a pick. */
export function PickChip({ pick, onClear, label }: { pick: Pick | null; onClear: () => void; label?: string | null }) {
  if (!pick) return null;
  // After a reload the pick has no label (it is never read from the address): the page passes
  // one worked out from its own data, or the chip says what kind of thing is picked.
  const name = label || pick.label || 'your selection';
  return (
    <div className="pick-chip chip-land" role="status">
      <span className="muted">Showing:</span> <b>{name}</b>
      <button type="button" aria-label={`Show everything again (clear ${name})`} onClick={onClear}><X size={14} aria-hidden /></button>
    </div>
  );
}

'use client';

import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCameFrom, useTrailName } from '@/lib/trail';
import '@/app/connections.css';

/**
 * Records joined across modules, shown on a record's own page: a short list for each kind, with a
 * link to the full list filtered to this record. Each card is an opaque surface, legible on any
 * company background.
 */
export function LinkedCard({ id, title, summary, more, empty, children }: {
  id: string;
  title: string;
  /** One plain line under the title: how many, how much. */
  summary?: React.ReactNode;
  /** The full list, filtered to this record. */
  more?: { href: string; label: string } | null;
  /** Shown instead of the list when there is nothing yet. */
  empty?: string;
  children?: React.ReactNode;
}) {
  const hasRows = Array.isArray(children) ? children.some(Boolean) : Boolean(children);
  return (
    <section className="card linked-card" aria-labelledby={id}>
      <div className="linked-head">
        <h2 id={id} className="heading linked-title">{title}</h2>
        {summary && <p className="small muted linked-summary">{summary}</p>}
      </div>
      {hasRows ? <ul className="linked-list">{children}</ul> : <p className="small muted linked-empty">{empty ?? 'Nothing yet.'}</p>}
      {more && (
        <Link className="linked-more small" href={more.href}>
          {more.label} <ArrowRight size={14} aria-hidden />
        </Link>
      )}
    </section>
  );
}

/** One record in a LinkedCard. Without an address (the person may not open it), it is plain text. */
export function LinkedRow({ href, title, meta, right, status }: {
  href?: string | null;
  title: React.ReactNode;
  meta?: React.ReactNode;
  right?: React.ReactNode;
  status?: { label: string; tone: string } | null;
}) {
  const body = (
    <>
      <span className="linked-main">
        <span className="linked-name">{title}</span>
        {meta && <span className="small muted linked-meta">{meta}</span>}
      </span>
      {status && <span className={`chip tone-${status.tone}`}><span className="dot" aria-hidden />{status.label}</span>}
      {right !== undefined && <span className="figure linked-right">{right}</span>}
    </>
  );
  return <li>{href ? <Link className="linked-row" href={href}>{body}</Link> : <div className="linked-row linked-row-plain">{body}</div>}</li>;
}

/**
 * The back link at the top of a detail page. It goes to the record you came from when you came
 * from one ("← Pwani Hotels"), otherwise to this page's own list ("← Invoices"). `name` is what this
 * page is called on the trail, for the page you go to next.
 */
export function BackLink({ fallback, name }: { fallback: { href: string; label: string }; name?: string | null }) {
  const path = usePathname();
  useTrailName(path, name);
  const from = useCameFrom(path);
  const to = from ?? { path: fallback.href, label: fallback.label };
  return (
    <Link href={to.path} className="small back-link">
      <ArrowLeft size={14} aria-hidden /> {to.label}
    </Link>
  );
}

/** Above a list filtered to one client (lib/clientFilter.ts): who, and a way back to everyone. */
export function ClientFilterChip({ filter }: { filter: { clientId: string | null; name: string | null; clear: () => void } }) {
  if (!filter.clientId) return null;
  return (
    <div className="client-filter" role="status">
      <span>Only <b>{filter.name ?? 'this client'}</b></span>
      <button type="button" onClick={filter.clear} aria-label="Show every client" title="Show every client"><X size={14} aria-hidden /></button>
    </div>
  );
}

'use client';

import { startingVat } from '@axyon/ledger';
import { CircleCheck, FileUp, History, LayoutTemplate, Lock, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { InvoiceDocument, type DocData } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type BrandControl, type CompanyDetails, type LetterheadInfo, type Margins } from '@/lib/api';
import { letterheadFromFile } from '@/lib/letterheadImage';
import { addDaysIso, todayIso } from '@/lib/money';
import { shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';

const MM = 96 / 25.4;
const DEFAULT = { first: { top: 45, right: 18, bottom: 30, left: 18 }, next: { top: 30, right: 18, bottom: 25, left: 18 } };
type Page = 'first' | 'next';
type Side = keyof Margins;

const sample = (vatRegistered: boolean): DocData => ({
  number: 'INV-2026-0021',
  issueDate: todayIso(),
  dueDate: addDaysIso(todayIso(), 30),
  termsDays: 30,
  poNumber: 'LPO-7781',
  client: { code: 'CL-26-0001', name: 'Sample Client Ltd', country: 'KE', kraPin: 'P051234567A', taxId: null, email: 'accounts@client.co.ke', address: null, contactName: null },
  lines: [
    { description: 'Website redesign, milestone 2', quantity: 1, rate: 2_000_000, net: 2_000_000, vat: startingVat(vatRegistered) },
    { description: 'Managed IT support, per user', quantity: 12, rate: 450_000, net: 5_400_000, vat: startingVat(vatRegistered) },
    { description: 'Security review', quantity: 1, rate: 1_500_000, net: 1_500_000, vat: startingVat(vatRegistered) },
  ],
  net: 8_900_000,
  vat: vatRegistered ? 1_424_000 : 0,
  gross: vatRegistered ? 10_324_000 : 8_900_000,
  notes: null,
});

export default function LetterheadPage() {
  const { companyId, look, logoUrl, can, refreshLook } = useCompany();
  const canBrand = can('brand:edit');
  const { data: saved, reload, setData } = useApi<{ active: LetterheadInfo | null; history: LetterheadInfo[] }>(`/v1/companies/${companyId}/settings/letterhead`);
  const { data: company } = useApi<CompanyDetails>(`/v1/companies/${companyId}/settings/company`);
  const { data: control } = useApi<BrandControl>(`/v1/companies/${companyId}/settings/brand`);

  // What is being edited: new images (data URLs) if uploaded, else the saved version's images.
  const [first, setFirst] = useState<string | null>(null);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [sourceName, setSourceName] = useState<string | null>(null);
  const [margins, setMargins] = useState(DEFAULT);
  const [page, setPage] = useState<Page>('first');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);

  const active = saved?.active ?? null;
  useEffect(() => {
    if (active) setMargins(active.margins);
  }, [active]);

  const imgUrl = (p: Page) => {
    if (p === 'first' && first) return first;
    if (p === 'next' && next) return next;
    if (p === 'next' && next === null) return first ?? (active ? `/v1/companies/${companyId}/letterheads/${active.id}/first` : null);
    if (!active) return p === 'next' ? first : null;
    return `/v1/companies/${companyId}/letterheads/${active.id}/${p}`;
  };
  const hasLetterhead = Boolean(first || active);
  const dirty = Boolean(first) || next !== undefined || (active ? JSON.stringify(active.margins) !== JSON.stringify(margins) : false);

  async function readFile(f: File, target: Page) {
    setError(null);
    setNotice(null);
    setReading(true);
    try {
      const pages = await letterheadFromFile(f);
      if (target === 'first') {
        setFirst(pages.first);
        setSourceName(f.name.slice(0, 200));
        if (pages.next) setNext(pages.next);
        if (!active) setMargins(DEFAULT);
        setNotice(
          [
            pages.refitted && 'Your file wasn’t A4 in shape, so it has been placed on an A4 page. Check it looks right.',
            pages.next && 'Page 2 of your PDF will be used for pages 2 onwards.',
            'Now drag the dashed box so the invoice sits clear of your header and footer.',
          ].filter(Boolean).join(' '),
        );
      } else {
        setNext(pages.first);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That file could not be read.');
    } finally {
      setReading(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = {
        ...(first ? { first } : {}),
        ...(next !== undefined ? { next } : {}),
        margins,
        ...(sourceName ? { sourceName } : {}),
      };
      const result = await api<{ active: LetterheadInfo | null; history: LetterheadInfo[] }>(`/v1/companies/${companyId}/settings/letterhead`, { method: 'PUT', body });
      setData(result);
      setFirst(null);
      setNext(undefined);
      await refreshLook();
      setNotice(`Saved as version ${result.active?.version}. New invoices go out on it; invoices already issued keep the one they went out on.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the letterhead.');
    } finally {
      setBusy(false);
    }
  }

  async function setStyle(style: 'axyon' | 'letterhead') {
    setError(null);
    try {
      if (style === 'axyon' && active) {
        await api(`/v1/companies/${companyId}/settings/look`, { method: 'PUT', body: { documentStyle: 'axyon' } });
      } else {
        await api(`/v1/companies/${companyId}/settings/look`, { method: 'PUT', body: { documentStyle: style } });
      }
      await refreshLook();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not change the design.');
    }
  }

  async function remove() {
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/settings/letterhead`, { method: 'DELETE' });
      setFirst(null);
      setNext(undefined);
      reload();
      await refreshLook();
      setNotice('Letterhead removed. Documents use the Axyon design with your logo. Issued invoices keep theirs.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove it.');
    }
  }

  const usingLetterhead = look.documentStyle === 'letterhead' && Boolean(active);

  return (
    <main className="page">
      <header className="row-between" style={{ alignItems: 'flex-end' }}>
        <div style={{ flex: '1 1 480px' }}>
          <div className="eyebrow">Settings · Documents</div>
          <h1 className="title" style={{ marginTop: 8 }}>Letterhead</h1>
          <p className="lead" style={{ marginTop: 8 }}>Send invoices on your own letterhead, so clients know them at a glance. What you see here is exactly how they go out.</p>
        </div>
        {canBrand && hasLetterhead && (
          <button className="btn btn-primary" style={{ minHeight: 42 }} disabled={!dirty || busy} onClick={save}>{busy ? 'Saving…' : dirty ? 'Save letterhead' : 'Saved'}</button>
        )}
      </header>

      <ErrorNote message={error} />
      {notice && <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{notice}</span></div>}
      {!canBrand && control && (
        <div className="note note-info"><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /> Only {control.owner?.name ?? 'the owner'}{control.brandManager ? ` or ${control.brandManager.name}` : ' or the brand manager they appoint'} can change the letterhead.</div>
      )}

      <div className="grid-12" style={{ alignItems: 'start' }}>
        <div className="span-5 stack" style={{ gap: 16 }}>
          <section className="card stack" style={{ gap: 10 }} aria-labelledby="ds">
            <h2 id="ds" className="heading" style={{ fontSize: 15 }}>Documents use</h2>
            <button className="option" aria-pressed={!usingLetterhead} disabled={!canBrand} onClick={() => setStyle('axyon')}>
              <LayoutTemplate size={20} aria-hidden />
              <span><b>Axyon design</b><span className="small muted" style={{ display: 'block' }}>Your logo, colours and footer from Company look</span></span>
            </button>
            <button className="option" aria-pressed={usingLetterhead} disabled={!canBrand || !active} onClick={() => setStyle('letterhead')}>
              <FileUp size={20} aria-hidden />
              <span>
                <b>Your letterhead</b>
                <span className="small muted" style={{ display: 'block' }}>
                  {active ? `${active.sourceName ?? 'Uploaded'} · version ${active.version} · ${shortDate(active.createdAt.slice(0, 10))}` : 'Upload it below first'}
                </span>
              </span>
            </button>
          </section>

          {canBrand && (
            <section
              className={`card dropzone${drag ? ' is-drag' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => { e.preventDefault(); setDrag(false); const f = e.dataTransfer.files[0]; if (f) void readFile(f, 'first'); }}
            >
              <FileUp size={22} aria-hidden className="muted" />
              <div>
                <b>{hasLetterhead ? 'Replace your letterhead' : 'Upload your letterhead'}</b>
                <p className="small muted" style={{ marginTop: 2 }}>A PDF saved from Word (File › Save As › PDF), or a PNG or JPEG of an A4 page. It’s turned into an image on this computer before upload.</p>
              </div>
              <button className="btn" disabled={reading} onClick={() => fileRef.current?.click()}>{reading ? 'Reading…' : 'Choose file'}</button>
              <input ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void readFile(f, 'first'); e.target.value = ''; }} />
            </section>
          )}

          {hasLetterhead && (
            <section className="card stack" style={{ gap: 12 }} aria-labelledby="wa">
              <div className="row-between">
                <h2 id="wa" className="heading" style={{ fontSize: 15 }}>Writing area</h2>
                <div className="segmented" role="group" aria-label="Page">
                  <button aria-pressed={page === 'first'} onClick={() => setPage('first')}>First page</button>
                  <button aria-pressed={page === 'next'} onClick={() => setPage('next')}>Pages 2+</button>
                </div>
              </div>
              <p className="small muted">Drag the edges of the dashed box on the page, or type the distance from each edge in millimetres.</p>
              <div className="margin-grid">
                {(['top', 'bottom', 'left', 'right'] as const).map((side) => (
                  <div className="field" key={side}>
                    <label htmlFor={`m-${side}`} style={{ textTransform: 'capitalize' }}>{side}</label>
                    <div className="row" style={{ gap: 6 }}>
                      <input id={`m-${side}`} type="number" min={0} max={150} className="input mono" disabled={!canBrand} value={margins[page][side]}
                        onChange={(e) => setMargins((m) => ({ ...m, [page]: { ...m[page], [side]: Math.max(0, Math.min(150, Number(e.target.value) || 0)) } }))} />
                      <span className="small muted">mm</span>
                    </div>
                  </div>
                ))}
              </div>
              {page === 'next' && canBrand && (
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <button className="btn btn-sm" onClick={() => nextRef.current?.click()}>Upload a lighter page for pages 2+</button>
                  {(next || (next === undefined && active?.hasNext)) && <button className="btn btn-ghost btn-sm" onClick={() => setNext(null)}>Use the first page instead</button>}
                  <input ref={nextRef} type="file" accept="application/pdf,image/png,image/jpeg" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void readFile(f, 'next'); e.target.value = ''; }} />
                </div>
              )}
              <p className="small muted">The invoice number, client ID and KRA PIN, lines, VAT, totals and how to pay always appear inside this area: they can’t be hidden.</p>
            </section>
          )}

          {saved && saved.history.length > 0 && (
            <details className="card booking">
              <summary><History size={14} aria-hidden style={{ verticalAlign: -2 }} /> Versions</summary>
              <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: '10px 0 0', gap: 6 }}>
                {saved.history.map((h) => (
                  <li key={h.id} className="small row-between">
                    <span>Version {h.version}{h.id === active?.id ? ' · in use' : ''}</span>
                    <span className="muted">{shortDate(h.createdAt.slice(0, 10))} · {h.createdBy}</span>
                  </li>
                ))}
              </ul>
              <p className="small muted" style={{ marginTop: 8 }}>Every change is kept, so an invoice always reprints exactly as it went out.</p>
              {canBrand && active && <button className="btn btn-ghost btn-sm" style={{ marginTop: 8 }} onClick={remove}><Trash2 size={14} aria-hidden /> Stop using a letterhead</button>}
            </details>
          )}
        </div>

        <div className="span-7">
          <div className="lh-stage">
            {!hasLetterhead ? (
              company ? (
                <>
                  <p className="small muted" style={{ marginBottom: 10 }}>How invoices look now: the Axyon design with your logo.</p>
                  <InvoiceDocument companyId={companyId} company={company} look={look} logoUrl={logoUrl} letterhead={null} doc={sample(company.vatRegistered)} scale="fit" />
                </>
              ) : null
            ) : (
              <MarginEditor
                image={imgUrl(page)}
                margins={margins[page]}
                editable={canBrand}
                onChange={(m) => setMargins((all) => ({ ...all, [page]: m }))}
              >
                {page === 'first' && company ? (
                  <InvoiceDocument
                    companyId={companyId}
                    company={company}
                    look={look}
                    logoUrl={logoUrl}
                    letterhead={{ id: active?.id ?? 'draft', margins, hasNext: false }}
                    letterheadImages={{ first: imgUrl('first') ?? '' }}
                    doc={sample(company.vatRegistered)}
                    scale={1}
                  />
                ) : null}
              </MarginEditor>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

/**
 * A4 page with the letterhead and a dashed writing area whose four edges can be dragged.
 * For the first page the sample invoice is drawn underneath, so you see exactly where text lands.
 */
function MarginEditor({ image, margins, editable, onChange, children }: {
  image: string | null;
  margins: Margins;
  editable: boolean;
  onChange: (m: Margins) => void;
  children?: React.ReactNode;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.6);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(Math.min(1, el.clientWidth / (210 * MM))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const startDrag = useCallback((side: Side) => (e: React.PointerEvent) => {
    if (!editable) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const start = margins[side];
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / (MM * scale);
      const dy = (ev.clientY - startY) / (MM * scale);
      const delta = side === 'top' ? dy : side === 'bottom' ? -dy : side === 'left' ? dx : -dx;
      onChange({ ...margins, [side]: Math.max(0, Math.min(150, Math.round(start + delta))) });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [editable, margins, onChange, scale]);

  const nudge = (side: Side) => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 5 : 1;
    const dir = { ArrowUp: side === 'top' ? -1 : side === 'bottom' ? 1 : 0, ArrowDown: side === 'top' ? 1 : side === 'bottom' ? -1 : 0, ArrowLeft: side === 'left' ? -1 : side === 'right' ? 1 : 0, ArrowRight: side === 'left' ? 1 : side === 'right' ? -1 : 0 }[e.key as 'ArrowUp'];
    if (!dir || !editable) return;
    e.preventDefault();
    onChange({ ...margins, [side]: Math.max(0, Math.min(150, margins[side] + dir * step)) });
  };

  const px = (mm: number) => mm * MM * scale;
  return (
    <div ref={wrap} style={{ width: '100%' }}>
      <div className="lh-page" style={{ width: px(210), height: px(297) }}>
        {children ? (
          <div style={{ position: 'absolute', inset: 0, zoom: scale }}>{children}</div>
        ) : (
          image && <img src={image} alt="Your letterhead" className="doc-letterhead" />
        )}
        <div className="lh-area" style={{ top: px(margins.top), right: px(margins.right), bottom: px(margins.bottom), left: px(margins.left) }}>
          {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
            <div
              key={side}
              className={`lh-handle lh-${side}`}
              role="slider"
              tabIndex={editable ? 0 : -1}
              aria-label={`${side} margin`}
              aria-valuemin={0}
              aria-valuemax={150}
              aria-valuenow={margins[side]}
              aria-valuetext={`${margins[side]} millimetres`}
              onPointerDown={startDrag(side)}
              onKeyDown={nudge(side)}
            />
          ))}
          <span className="lh-label">Writing area</span>
        </div>
      </div>
    </div>
  );
}

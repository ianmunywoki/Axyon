'use client';

import { CircleCheck, CircleX, Download, Lock, ShieldCheck, Stamp, X } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { InvoiceDocument, type DocData } from '@/components/InvoiceDocument';
import { PayPanel } from '@/components/PayPanel';
import { api, ApiError, type CompanyDetails, type Look, type PublicDoc } from '@/lib/api';
import { initials } from '@/lib/brand';
import { formatDate, formatMoney, moneyDigits } from '@/lib/money';

const TYPE = { invoice: 'Invoice', quote: 'Quotation', credit_note: 'Credit note' } as const;
const stampTime = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' }) + ' EAT';

/**
 * What a client sees when they open a link from WhatsApp or email: the document in the sender's
 * brand, a clear summary first (most open this on a phone), save as PDF, and for quotes, accept or
 * decline. No sign-in; the link itself is the key, and it can be switched off by the sender.
 */
export default function PublicDocumentPage() {
  const { token } = useParams<{ token: string }>();
  const [doc, setDoc] = useState<PublicDoc | null>(null);
  const [missing, setMissing] = useState(false);
  const [answer, setAnswer] = useState<null | boolean>(null);
  // Whether the client is offered a way to pay online here; off, the page shows only how to pay directly.
  const [payOnline, setPayOnline] = useState(false);
  const counted = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const base = `/v1/public/documents/${encodeURIComponent(token)}`;

  const load = useCallback(() => {
    api<PublicDoc>(base)
      .then(setDoc)
      .catch(() => setMissing(true));
  }, [base]);

  useEffect(() => {
    // Always light: a document reads like paper, whatever the device prefers.
    document.documentElement.setAttribute('data-theme', 'light');
    load();
  }, [load]);

  // Count the view once a person has had it on screen for a moment, not when a link preview fetches it.
  useEffect(() => {
    if (!doc || counted.current) return;
    const t = setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      counted.current = true;
      void api(`${base}/viewed`, { method: 'POST', body: {} }).catch(() => undefined);
    }, 2000);
    return () => clearTimeout(t);
  }, [doc, base]);

  useEffect(() => {
    if (doc?.look && root.current) {
      root.current.style.setProperty('--action', doc.look.actionColor);
      root.current.style.setProperty('--brand', doc.look.primaryColor);
      root.current.style.setProperty('--axis', doc.look.actionColor);
    }
    if (doc) document.title = `${TYPE[doc.type]} ${doc.number} · ${doc.issuer?.tradingName || doc.issuer?.legalName || ''}`;
  }, [doc]);

  if (missing) {
    return (
      <main className="public-missing">
        <div className="card stack" style={{ maxWidth: 440, gap: 12, textAlign: 'center', justifyItems: 'center', padding: 32 }}>
          <Lock size={22} aria-hidden className="muted" />
          <h1 className="heading">This link isn’t available</h1>
          <p className="muted">It may have been switched off or expired. Ask whoever sent it for a new link.</p>
        </div>
      </main>
    );
  }
  if (!doc) return <main className="public-missing muted" aria-busy>Opening…</main>;

  const name = doc.issuer?.tradingName || doc.issuer?.legalName || '';
  const logoUrl = doc.look?.hasLogo ? `${base}/image/logo` : null;
  const company: CompanyDetails = {
    legalName: doc.issuer?.legalName ?? name,
    tradingName: doc.issuer?.tradingName ?? null,
    kraPin: doc.issuer?.kraPin ?? null,
    vatRegistered: doc.issuer?.vatRegistered ?? true,
    address: doc.issuer?.address ?? null,
    phone: doc.issuer?.phone ?? null,
    email: doc.issuer?.email ?? null,
    website: doc.issuer?.website ?? null,
    paymentInstructions: doc.issuer?.paymentInstructions ?? null,
  } as CompanyDetails;
  const look = {
    ...(doc.look ?? { primaryColor: '#0A0A0C', secondaryColor: '#0A0A0C', inkColor: '#0A0A0C', neutralColor: '#F5F5F4', actionSource: 'primary', actionColor: '#0A0A0C', warmth: 0, hasLogo: false }),
    documentFooter: doc.issuer?.documentFooter ?? doc.look?.documentFooter ?? null,
    pattern: 'none', patternStrength: 0, hasBackground: false, backgroundVersion: null, documentStyle: doc.letterhead ? 'letterhead' : 'axyon', logoVersion: null,
  } as Look;
  // In dollars, everything the client sees is the dollars; the shillings are the tax line alone.
  const f = doc.foreign;
  const credited = f ? f.credited ?? 0 : doc.credited ?? 0;
  const paid = doc.paid ?? 0;
  const gross = f?.gross ?? doc.gross;
  const balance = gross - credited - paid;
  const quoteOpen = doc.type === 'quote' && doc.status === 'open' && (doc.expiryDate ?? doc.dueDate) >= new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  const quoteExpired = doc.type === 'quote' && doc.status === 'open' && !quoteOpen;
  const data: DocData = {
    kind: doc.type, number: doc.number, issueDate: doc.issueDate, dueDate: doc.dueDate, termsDays: doc.termsDays ?? null, poNumber: doc.poNumber,
    client: doc.client ? { ...doc.client, code: doc.client.code ?? '' } : null, 
    ...(f
      ? { currency: 'USD' as const, lines: f.lines, net: f.net, vat: f.vat, gross: f.gross, ...(f.rate && f.rateDay ? { tax: { net: doc.net, vat: doc.vat, gross: doc.gross, rate: f.rate, day: f.rateDay, centralBank: f.rateSource === 'cbk' } } : {}) }
      : { lines: doc.lines, net: doc.net, vat: doc.vat, gross: doc.gross }),
    paid, credited, notes: doc.notes ?? null, reason: doc.reason ?? null, invoiceNumber: doc.invoiceNumber ?? null, status: doc.status,
  };

  return (
    <div className="public" ref={root}>
      <header className="public-head no-print">
        <div className="public-brand">
          {logoUrl ? <img src={logoUrl} alt="" /> : <span className="public-initials" style={{ background: look.primaryColor }}>{initials(name)}</span>}
          <div>
            <b>{name}</b>
            {company.kraPin && <span className="small muted">KRA PIN {company.kraPin}</span>}
          </div>
        </div>
        <button className="btn btn-sm" onClick={() => window.print()}><Download size={15} aria-hidden /> Save PDF</button>
      </header>

      <main className="public-main">
        <section className="public-summary no-print" aria-label="Summary">
          <div className="small muted">{TYPE[doc.type]} <span className="mono">{doc.number}</span>{doc.client ? <> · for {doc.client.name}</> : null}</div>
          <div className="public-total figure"><span className="cur">{doc.currency ?? 'KES'}</span>{moneyDigits(doc.type === 'invoice' ? balance : gross)}</div>
          <div className="small" style={{ color: 'var(--ink-soft)' }}>
            {doc.type === 'invoice' && (balance <= 0 ? 'Paid in full. Thank you.' : `${paid > 0 || credited > 0 ? 'Balance due' : 'Due'} ${formatDate(doc.dueDate)}`)}
            {doc.type === 'quote' && (doc.status === 'open' ? (quoteOpen ? `Valid until ${formatDate(doc.expiryDate ?? doc.dueDate)}` : `Expired ${formatDate(doc.expiryDate ?? doc.dueDate)}`) : null)}
            {doc.type === 'credit_note' && `Credited against invoice ${doc.invoiceNumber ?? ''}`}
          </div>

          {doc.type === 'quote' && doc.respondedAt && (
            <div className={`stamp ${doc.status === 'declined' ? 'stamp-no' : ''}`} style={{ marginTop: 14 }}>
              <Stamp size={16} aria-hidden />
              <span>{doc.status === 'declined' ? 'Declined' : 'Accepted'}{doc.respondedName ? ` by ${doc.respondedName}` : ''} · {stampTime(doc.respondedAt)}</span>
            </div>
          )}
          {quoteOpen && (
            <div className="row" style={{ gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={() => setAnswer(true)}><CircleCheck size={16} aria-hidden /> Accept quote</button>
              <button className="btn btn-ghost" onClick={() => setAnswer(false)}>Decline</button>
            </div>
          )}
          {quoteExpired && <p className="small muted" style={{ marginTop: 12 }}>This quote has expired. Ask {name} for an updated one.</p>}

          {doc.type === 'invoice' && balance > 0 && <PayPanel base={base} token={token} onPaid={load} onOffered={setPayOnline} />}

          {doc.type === 'invoice' && balance > 0 && company.paymentInstructions && (
            <div className="public-pay">
              <div className="small" style={{ fontWeight: 600 }}>{payOnline ? 'Or pay directly' : 'How to pay'}</div>
              <div style={{ whiteSpace: 'pre-line', fontSize: 14 }}>{company.paymentInstructions}</div>
              <div className="small muted">Reference: <span className="mono">{doc.number}</span></div>
              <p className="public-warn"><ShieldCheck size={14} aria-hidden /> {name}’s payment details never change by message. If these differ from earlier invoices, call {name} before paying.</p>
            </div>
          )}
        </section>

        <section className="public-doc" aria-label={`${TYPE[doc.type]} ${doc.number}`}>
          <InvoiceDocument
            companyId=""
            company={company}
            look={look}
            logoUrl={logoUrl}
            letterhead={doc.letterhead}
            letterheadUrl={(page) => `${base}/image/${page}`}
            scale="fit"
            doc={data}
          />
        </section>
      </main>

      <footer className="public-foot no-print">
        <Lock size={12} aria-hidden /> Private link from {name} · delivered securely by Axyon
      </footer>

      {answer !== null && <RespondDialog accept={answer} doc={doc} name={name} base={base} onClose={() => setAnswer(null)} onDone={() => { setAnswer(null); load(); }} />}
    </div>
  );
}

function RespondDialog({ accept, doc, name, base, onClose, onDone }: { accept: boolean; doc: PublicDoc; name: string; base: string; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [person, setPerson] = useState('');
  const [role, setRole] = useState('');
  const [reason, setReason] = useState('');
  const [authorised, setAuthorised] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const client = doc.client?.name ?? 'my organisation';

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!person.trim()) return setError('Type your full name.');
    if (accept && !authorised) return setError(`Confirm you can accept for ${client}.`);
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/response`, { method: 'POST', body: { accept, name: person.trim(), role: role.trim() || undefined, reason: reason.trim() || undefined, authorised: accept ? authorised : undefined } });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="resp-t">
      <form className="dialog-body" onSubmit={submit}>
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <h2 className="heading" id="resp-t">{accept ? `Accept quote ${doc.number}` : `Decline quote ${doc.number}`}</h2>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        {accept && (
          <div className="soft-box" style={{ fontSize: 13 }}>
            <b className="figure">{formatMoney(doc.foreign?.gross ?? doc.gross, doc.currency)}</b> including VAT, from {name}. Valid until {formatDate(doc.expiryDate ?? doc.dueDate)}.
          </div>
        )}
        {error && <div className="alert alert-critical" role="alert">{error}</div>}
        <div className="grid-2">
          <label className="field"><span className="label">Your full name</span><input className="input" value={person} onChange={(e) => setPerson(e.target.value)} maxLength={120} autoComplete="name" required /></label>
          <label className="field"><span className="label">Your role <span className="muted">(optional)</span></span><input className="input" value={role} onChange={(e) => setRole(e.target.value)} maxLength={80} placeholder="For example: Finance Manager" /></label>
        </div>
        {!accept && (
          <label className="field"><span className="label">Anything {name} should know? <span className="muted">(optional)</span></span><textarea className="input textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></label>
        )}
        {accept && (
          <label className="row" style={{ fontSize: 13, cursor: 'pointer', alignItems: 'flex-start' }}>
            <input type="checkbox" checked={authorised} onChange={(e) => setAuthorised(e.target.checked)} style={{ width: 18, height: 18, marginTop: 1 }} />
            <span>I am authorised to accept this quote for {client}.</span>
          </label>
        )}
        <p className="small muted">{name} sees your name, the time, and that it came from this link.</p>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className={`btn ${accept ? 'btn-primary' : 'btn-danger'}`} disabled={busy}>
            {accept ? <CircleCheck size={16} aria-hidden /> : <CircleX size={16} aria-hidden />} {busy ? 'Sending…' : accept ? `Accept quote · ${formatMoney(doc.foreign?.gross ?? doc.gross, doc.currency)}` : 'Decline quote'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

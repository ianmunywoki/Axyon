'use client';

import { Check, Copy, Eye, Link2Off, Mail, MessageCircle, ShieldCheck, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type Client, type LinkInfo } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { ErrorNote } from './ErrorNote';

export type ShareKind = 'invoice' | 'quote' | 'credit_note';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Something was sent or the link changed: refresh the timeline. */
  onChanged: () => void;
  companyId: string;
  companyName: string;
  kind: ShareKind;
  docId: string;
  number: string;
  client: { id?: string | null; name: string; email?: string | null; contactName?: string | null };
  amount: number;
  /** The document's own currency, when it isn't shillings: the message names the amount in it. */
  currency?: 'USD';
  /** Due date (invoice), valid-until (quote) or issue date (credit note). */
  date: string;
}

const WORD: Record<ShareKind, string> = { invoice: 'invoice', quote: 'quote', credit_note: 'credit note' };
const PATH: Record<ShareKind, string> = { invoice: 'invoice', quote: 'quote', credit_note: 'credit-note' };

/** Kenyan numbers as WhatsApp wants them: 0712 345 678 → 254712345678. Anything unclear: let the person pick the chat. */
function waNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let d = phone.replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (/^0[17]\d{8}$/.test(d)) d = `254${d.slice(1)}`;
  return /^\d{9,15}$/.test(d) ? d : null;
}

export function ShareDialog(p: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  // undefined while loading; null once switched off.
  const [link, setLink] = useState<LinkInfo | null | undefined>(undefined);
  const [phone, setPhone] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(p.client.email ?? null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = `/v1/companies/${p.companyId}/documents/${PATH[p.kind]}/${p.docId}`;
  const url = link && typeof window !== 'undefined' ? `${window.location.origin}/d/${link.token}` : '';

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (p.open && !d.open) d.showModal();
    if (!p.open && d.open) d.close();
  }, [p.open]);

  useEffect(() => {
    if (!p.open) return;
    setError(null);
    setConfirmRevoke(false);
    setLink(undefined);
    api<LinkInfo>(`${base}/link`, { method: 'POST', body: {} })
      .then(setLink)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'The link could not be made.'));
    if (p.client.id) {
      api<Client>(`/v1/companies/${p.companyId}/clients/${p.client.id}`)
        .then((c) => {
          setPhone(c.phone);
          setEmail(c.email ?? p.client.email ?? null);
        })
        .catch(() => undefined);
    }
  }, [p.open, base, p.companyId, p.client.id, p.client.email]);

  useEffect(() => {
    if (!url) return;
    const hello = p.client.contactName ? p.client.contactName.split(' ')[0] : p.client.name;
    const total = formatMoney(p.amount, p.currency);
    const lines =
      p.kind === 'quote'
        ? `Hello ${hello}, here is our quote ${p.number} for ${total}, valid until ${formatDate(p.date)}. You can review and accept it here:`
        : p.kind === 'invoice'
          ? `Hello ${hello}, here is invoice ${p.number} from ${p.companyName} for ${total}, due ${formatDate(p.date)}. View and download it here:`
          : `Hello ${hello}, here is credit note ${p.number} from ${p.companyName} for ${total}. View it here:`;
    setMessage(`${lines}\n${url}\n\nThank you,\n${p.companyName}`);
  }, [url, p.kind, p.number, p.amount, p.currency, p.date, p.companyName, p.client.name, p.client.contactName]);

  async function record(channel: 'email' | 'whatsapp' | 'link') {
    try {
      await api(`${base}/shared`, { method: 'POST', body: { channel } });
      p.onChanged();
    } catch {
      /* the message still went; only the timeline line is missing */
    }
  }

  function sendWhatsApp() {
    const n = waNumber(phone);
    window.open(`https://wa.me/${n ?? ''}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
    void record('whatsapp');
  }

  function sendEmail() {
    const subject = `${WORD[p.kind][0]!.toUpperCase()}${WORD[p.kind].slice(1)} ${p.number} from ${p.companyName}`;
    window.location.href = `mailto:${encodeURIComponent(email ?? '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
    void record('email');
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
      void record('link');
    } catch {
      setError('Copying is blocked in this browser. Select the link and copy it yourself.');
    }
  }

  async function revoke() {
    setBusy(true);
    try {
      await api(`${base}/link`, { method: 'DELETE' });
      setLink(null);
      setConfirmRevoke(false);
      p.onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The link could not be switched off.');
    } finally {
      setBusy(false);
    }
  }

  async function newLink() {
    setBusy(true);
    try {
      setLink(await api<LinkInfo>(`${base}/link`, { method: 'POST', body: {} }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The link could not be made.');
    } finally {
      setBusy(false);
    }
  }

  const shortUrl = url ? `${url.slice(0, url.indexOf('/d/') + 7)}…${url.slice(-4)}` : '';

  return (
    <dialog className="dialog dialog-wide" ref={ref} aria-labelledby="share-title" onClose={p.onClose}>
      <div className="dialog-body">
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 className="heading" id="share-title">Send {p.number} to {p.client.name}</h2>
            <p className="small muted" style={{ marginTop: 4 }}>
              {p.kind === 'quote' ? 'They can read it and accept it online, without an account.' : 'They can read it and save a PDF, without an account.'}
            </p>
          </div>
          <button className="btn btn-ghost btn-icon" aria-label="Close" onClick={p.onClose}><X size={18} /></button>
        </div>
        <ErrorNote message={error} />

        {link ? (
          <>
            <div className="share-ways">
              <button className="share-way" onClick={sendWhatsApp}>
                <span className="share-icon wa"><MessageCircle size={18} aria-hidden /></span>
                <span><b>WhatsApp</b><span className="small muted">{waNumber(phone) ? `To ${phone}` : 'Choose the chat'}</span></span>
              </button>
              <button className="share-way" onClick={sendEmail}>
                <span className="share-icon"><Mail size={18} aria-hidden /></span>
                <span><b>Email</b><span className="small muted">{email ?? 'From your own email'}</span></span>
              </button>
              <button className="share-way" onClick={copy}>
                <span className="share-icon">{copied ? <Check size={18} aria-hidden /> : <Copy size={18} aria-hidden />}</span>
                <span><b>{copied ? 'Copied' : 'Copy link'}</b><span className="small muted mono">{shortUrl}</span></span>
              </button>
            </div>
            <label className="field">
              <span className="label">Message</span>
              <textarea className="input textarea" rows={6} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={1500} />
              <span className="hint">Sent from your own WhatsApp or email, so the client knows it’s really you.</span>
            </label>
            <div className="soft-box row" style={{ gap: 10, fontSize: 13 }}>
              <Eye size={16} aria-hidden className="muted" />
              <span style={{ flex: 1 }}>
                {link.firstViewedAt
                  ? <>Opened {link.views} time{link.views === 1 ? '' : 's'} · first {formatDate(link.firstViewedAt.slice(0, 10))}{link.lastViewedAt ? `, last ${formatDate(link.lastViewedAt.slice(0, 10))}` : ''}</>
                  : 'Not opened yet'}
                <span className="muted"> · link works until {formatDate(link.expiresAt.slice(0, 10))}</span>
              </span>
            </div>
            {confirmRevoke ? (
              <div className="alert alert-critical" role="alert" style={{ alignItems: 'center' }}>
                <Link2Off size={16} aria-hidden />
                <span style={{ flex: 1 }}>The link stops working at once, for anyone who has it.</span>
                <button className="btn btn-sm btn-danger" disabled={busy} onClick={revoke}>Switch off</button>
                <button className="btn btn-sm btn-ghost" onClick={() => setConfirmRevoke(false)}>Keep</button>
              </div>
            ) : (
              <div className="row-between">
                <span className="small muted row" style={{ gap: 6 }}><ShieldCheck size={14} aria-hidden /> Private link: only people you send it to can open it.</span>
                <button className="link-btn small" style={{ color: 'var(--critical)' }} onClick={() => setConfirmRevoke(true)}>Switch off link</button>
              </div>
            )}
          </>
        ) : link === undefined ? (
          error ? null : <p className="muted" aria-busy>Preparing a private link…</p>
        ) : (
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted">The client link is switched off. Make a new one to send it again; the old link stays off.</p>
            <div><button className="btn btn-primary" disabled={busy} onClick={newLink}>Make a new link</button></div>
          </div>
        )}
      </div>
    </dialog>
  );
}

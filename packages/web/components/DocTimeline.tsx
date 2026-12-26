'use client';

import { CircleCheck, CircleX, Eye, FileMinus, Link2Off, Mail, MessageCircle, Repeat, Send, Undo2, Wallet } from 'lucide-react';
import Link from 'next/link';
import type { TimelineEvent } from '@/lib/api';
import { formatMoney } from '@/lib/money';

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });

/** What happened to a document, from issue to paid: who did what, and how it reached the client. */
export function DocTimeline({ events, base, kind }: { events: TimelineEvent[]; base: string; kind: 'invoice' | 'quote' | 'credit_note' }) {
  if (!events.length) return <p className="muted small">Nothing has happened yet.</p>;
  const word = kind === 'quote' ? 'Quote' : kind === 'credit_note' ? 'Credit note' : 'Invoice';
  return (
    <ol className="doc-timeline">
      {events.map((e, i) => {
        const d = e.detail ?? {};
        let icon = Send;
        let text: React.ReactNode = e.kind;
        const by = e.by ? <span className="muted"> · {e.by}</span> : null;
        switch (e.kind) {
          case 'issued':
            // An unpaid invoice brought in from the company's earlier records (Settings › Bring in data).
            text = d.broughtIn
              ? <>Brought in from earlier records{d.issueDate ? <> (issued {String(d.issueDate)})</> : null}{by}</>
              : <>{word} {kind === 'quote' ? 'created' : 'issued'}{by}</>;
            break;
          case 'shared':
            icon = e.channel === 'whatsapp' ? MessageCircle : e.channel === 'email' ? Mail : Send;
            text = <>Sent {e.channel === 'whatsapp' ? 'on WhatsApp' : e.channel === 'email' ? 'by email' : 'as a link'}{by}</>;
            break;
          case 'viewed':
            icon = Eye;
            text = <>Opened by the client for the first time</>;
            break;
          case 'accepted':
            icon = CircleCheck;
            text = d.via === 'client'
              ? <>Accepted by <b>{String(d.name)}</b>{d.role ? `, ${String(d.role)}` : ''} <span className="muted">(client, from the link)</span></>
              : <>Marked accepted{d.name && d.name !== 'Recorded by the team' ? <> for <b>{String(d.name)}</b></> : ''}{by}</>;
            break;
          case 'declined':
            icon = CircleX;
            text = d.via === 'client'
              ? <>Declined by <b>{String(d.name)}</b> <span className="muted">(client)</span>{d.reason ? <span className="muted">: “{String(d.reason)}”</span> : null}</>
              : <>Marked declined{by}</>;
            break;
          case 'converted':
            icon = Repeat;
            text = <>Turned into invoice {d.invoiceId ? <Link href={`${base}/invoices/${String(d.invoiceId)}`} className="mono">{String(d.invoice)}</Link> : String(d.invoice ?? '')}{by}</>;
            break;
          case 'credited':
            icon = FileMinus;
            text = <>Credit note {d.creditNoteId ? <Link href={`${base}/credit-notes/${String(d.creditNoteId)}`} className="mono">{String(d.creditNote)}</Link> : String(d.creditNote ?? '')} for <span className="figure">{formatMoney(Number(d.amount ?? 0))}</span>{by}</>;
            break;
          case 'paid':
          case 'part_paid':
            icon = Wallet;
            text = <>{e.kind === 'paid' ? 'Paid in full' : 'Part payment'}{d.fromCredit ? ' from the client’s credit' : ''}{d.amount ? <> · <span className="figure">{formatMoney(Number(d.amount))}</span></> : null}{by}</>;
            break;
          case 'payment_reversed':
            icon = Undo2;
            text = <>{d.fromCredit ? 'Credit used' : 'Payment'}{d.amount ? <> of <span className="figure">{formatMoney(Number(d.amount))}</span></> : null}{d.receiptId ? <> (<Link href={`${base}/money-in/${String(d.receiptId)}`} className="mono">{String(d.receipt ?? 'receipt')}</Link>)</> : null} {d.fromCredit ? 'taken back' : 'reversed'}{d.reason ? <span className="muted">: “{String(d.reason)}”</span> : null}{by}</>;
            break;
          case 'link_revoked':
            icon = Link2Off;
            text = <>Client link switched off{by}</>;
            break;
        }
        const Icon = icon;
        return (
          <li key={i} data-kind={e.kind} className={i === events.length - 1 ? 'settle' : undefined}>
            <span className="tl-icon" aria-hidden><Icon size={13} strokeWidth={2} /></span>
            <div style={{ minWidth: 0 }}>
              <div>{text}</div>
              <div className="small muted">{when(e.at)}</div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientOnInvoice, CompanyDetails, Look, Margins, VatCode } from '@/lib/api';
import { formatDate } from '@/lib/money';

/**
 * An invoice exactly as the client receives it: A4 pages, on the company's letterhead or in Axyon's
 * built-in design (logo and colours). The same component draws the live preview, the invoice page
 * and the printable PDF, so what you see is what goes out.
 */

export interface DocLine {
  description: string;
  quantity?: number;
  rate?: number;
  net: number;
  vat: VatCode;
}

export interface DocData {
  number: string;
  issueDate: string;
  dueDate: string;
  termsDays: number | null;
  poNumber: string | null;
  client: Pick<ClientOnInvoice, 'code' | 'name' | 'country' | 'kraPin' | 'taxId' | 'email' | 'address' | 'contactName'> | null;
  lines: DocLine[];
  net: number;
  vat: number;
  gross: number;
  /** Paid so far, including tax the client withheld. Shown once anything is paid. */
  paid?: number;
  notes: string | null;
  status?: string;
}

export interface DocLetterhead {
  id: string;
  margins: { first: Margins; next: Margins };
  hasNext: boolean;
}

export interface DocProps {
  companyId: string;
  company: CompanyDetails;
  look: Look;
  logoUrl: string | null;
  /** The letterhead to print on, or null for Axyon's built-in design. */
  letterhead: DocLetterhead | null;
  /** Images for a letterhead not saved yet (the settings preview): data URLs. */
  letterheadImages?: { first: string; next?: string | null };
  doc: DocData;
  /** 'fit' scales the pages to the width available; 1 is real size, for printing. */
  scale?: 'fit' | number;
  /** Show the writing area outline (letterhead settings). */
  showWritingArea?: boolean;
}

const PAGE_W = 210;
const PAGE_H = 297;
const MM = 96 / 25.4; // CSS pixels per millimetre
const BUILT_IN = { first: { top: 16, right: 16, bottom: 22, left: 16 }, next: { top: 16, right: 16, bottom: 22, left: 16 } };
const VAT_LABEL: Record<VatCode, string> = { standard: '16%', reduced: '8%', zero: '0%', exempt: 'Exempt' };

const money = (cents: number) =>
  `${cents < 0 ? '−' : ''}${Math.floor(Math.abs(cents) / 100).toLocaleString('en-KE')}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
const qty = (q: number) => (Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/0$/, ''));

// ------------------------------------------------------------------ layout

interface PagePlan {
  lines: number[];
  tail: boolean;
}

/** Heights in millimetres, a little generous so text never runs into a letterhead's footer. */
function plan(doc: DocData, margins: { first: Margins; next: Margins }, builtIn: boolean, company: CompanyDetails): PagePlan[] {
  const avail = (m: Margins) => PAGE_H - m.top - m.bottom - 7; // 7 mm kept for the page number
  const width = PAGE_W - margins.first.left - margins.first.right;
  const descChars = Math.max(20, Math.floor((width - 84) * 0.58));
  const textLines = (s: string | null | undefined, chars: number) =>
    !s ? 0 : s.split('\n').reduce((t, part) => t + Math.max(1, Math.ceil(part.length / chars)), 0);

  const clientExtra = (doc.client?.address ? textLines(doc.client.address, 40) : 0) + (doc.client?.email ? 1 : 0) + (doc.client?.contactName ? 1 : 0);
  const head = (builtIn ? 30 : 0) + 44 + clientExtra * 4.2;
  const tableHead = 9;
  const lineH = (i: number) => 4 + textLines(doc.lines[i]!.description, descChars) * 4.4;
  const pay = company.paymentInstructions ? 9 + textLines(company.paymentInstructions, Math.floor(width * 0.55)) * 4.2 : 0;
  const tail = 34 + (doc.paid ? 12 : 0) + (doc.notes ? 8 + textLines(doc.notes, Math.floor(width * 0.55)) * 4.2 : 0) + pay;

  const pages: PagePlan[] = [];
  let page: PagePlan = { lines: [], tail: false };
  let left = avail(margins.first) - head - tableHead;
  doc.lines.forEach((_, i) => {
    const h = lineH(i);
    if (h > left && page.lines.length > 0) {
      pages.push(page);
      page = { lines: [], tail: false };
      left = avail(margins.next) - 10 - tableHead;
    }
    page.lines.push(i);
    left -= h;
  });
  if (tail <= left) {
    page.tail = true;
    pages.push(page);
  } else {
    pages.push(page);
    pages.push({ lines: [], tail: true });
  }
  return pages;
}

// --------------------------------------------------------------- component

export function InvoiceDocument(props: DocProps) {
  const { company, look, letterhead, doc } = props;
  const builtIn = !letterhead;
  const margins = letterhead?.margins ?? BUILT_IN;
  const pages = useMemo(() => plan(doc, margins, builtIn, company), [doc, margins, builtIn, company]);

  const wrap = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(0.6);
  useEffect(() => {
    if (props.scale !== 'fit' || !wrap.current) return;
    const el = wrap.current;
    const ro = new ResizeObserver(() => setFit(Math.min(1, el.clientWidth / (PAGE_W * MM))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.scale]);
  const zoom = props.scale === 'fit' ? fit : props.scale ?? 1;

  const imgFor = (n: number) => {
    if (!letterhead) return null;
    const page = n === 0 ? 'first' : 'next';
    if (props.letterheadImages) return page === 'first' ? props.letterheadImages.first : props.letterheadImages.next ?? props.letterheadImages.first;
    return `/v1/companies/${props.companyId}/letterheads/${letterhead.id}/${page}`;
  };

  return (
    <div ref={wrap} className="doc-wrap">
      <div className="doc-pages" style={{ zoom }}>
        {pages.map((p, n) => {
          const m = n === 0 ? margins.first : margins.next;
          const img = imgFor(n);
          return (
            <section key={n} className="doc-page" aria-label={`Page ${n + 1} of ${pages.length}`}>
              {img && <img className="doc-letterhead" src={img} alt="" />}
              {builtIn && <div className="doc-band" style={{ background: look.primaryColor }} />}
              <div
                className={`doc-area${props.showWritingArea ? ' doc-area-outline' : ''}`}
                style={{ top: `${m.top}mm`, right: `${m.right}mm`, bottom: `${m.bottom}mm`, left: `${m.left}mm` }}
              >
                {n === 0 ? <FirstPageHead {...props} builtIn={builtIn} /> : <ContinuedHead doc={doc} page={n + 1} pages={pages.length} />}
                {p.lines.length > 0 && <LinesTable doc={doc} indexes={p.lines} />}
                {p.tail && <Tail {...props} />}
                <div className="doc-pageno">
                  {pages.length > 1 ? `Page ${n + 1} of ${pages.length}` : ''}
                </div>
              </div>
              {builtIn && <BuiltInFooter company={company} look={look} />}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function FirstPageHead({ company, logoUrl, doc, builtIn, look }: DocProps & { builtIn: boolean }) {
  const name = company.tradingName || company.legalName;
  const terms = doc.termsDays === 0 ? 'Due on receipt' : doc.termsDays ? `${doc.termsDays} days` : null;
  return (
    <>
      {builtIn && (
        <div className="doc-company">
          <div className="doc-brand">
            {logoUrl ? <img src={logoUrl} alt="" className="doc-logo" /> : <div className="doc-logo doc-logo-initials" style={{ background: look.primaryColor }}>{name.slice(0, 1)}</div>}
            <div>
              <div className="doc-company-name">{name}</div>
              {company.tradingName && company.tradingName !== company.legalName && <div className="doc-soft">{company.legalName}</div>}
            </div>
          </div>
          <div className="doc-soft doc-right">
            {company.address && <div>{company.address}</div>}
            {[company.phone, company.email].filter(Boolean).join(' · ') && <div>{[company.phone, company.email].filter(Boolean).join(' · ')}</div>}
            {company.website && <div>{company.website}</div>}
            {company.kraPin && <div>KRA PIN {company.kraPin}</div>}
          </div>
        </div>
      )}
      <div className="doc-title-row">
        <div>
          <div className="doc-title">Invoice</div>
          {!builtIn && company.kraPin && <div className="doc-soft">{company.tradingName || company.legalName} · KRA PIN {company.kraPin}</div>}
        </div>
        <dl className="doc-meta">
          <div><dt>Invoice no.</dt><dd>{doc.number}</dd></div>
          <div><dt>Issued</dt><dd>{formatDate(doc.issueDate)}</dd></div>
          <div><dt>Due</dt><dd>{formatDate(doc.dueDate)}{terms ? <span className="doc-soft"> · {terms}</span> : null}</dd></div>
          {doc.poNumber && <div><dt>Your PO</dt><dd>{doc.poNumber}</dd></div>}
        </dl>
      </div>
      <div className="doc-billto">
        <div className="doc-label">Bill to</div>
        {doc.client ? (
          <>
            <div className="doc-client-name">{doc.client.name}</div>
            <div className="doc-soft">
              Client ID {doc.client.code}
              {doc.client.kraPin ? ` · KRA PIN ${doc.client.kraPin}` : doc.client.taxId ? ` · Tax no. ${doc.client.taxId}` : ''}
            </div>
            {doc.client.contactName && <div className="doc-soft">Attn: {doc.client.contactName}</div>}
            {doc.client.address && <div className="doc-soft" style={{ whiteSpace: 'pre-line' }}>{doc.client.address}</div>}
            {doc.client.email && <div className="doc-soft">{doc.client.email}</div>}
          </>
        ) : (
          <div className="doc-placeholder">Choose a client</div>
        )}
      </div>
    </>
  );
}

function ContinuedHead({ doc, page, pages }: { doc: DocData; page: number; pages: number }) {
  return (
    <div className="doc-continued">
      <b>Invoice {doc.number}</b>
      <span className="doc-soft">{doc.client?.name ?? ''} · continued, page {page} of {pages}</span>
    </div>
  );
}

function LinesTable({ doc, indexes }: { doc: DocData; indexes: number[] }) {
  return (
    <table className="doc-table">
      <thead>
        <tr>
          <th>Description</th>
          <th className="doc-num" style={{ width: '13mm' }}>Qty</th>
          <th className="doc-num" style={{ width: '26mm' }}>Rate</th>
          <th className="doc-num" style={{ width: '15mm' }}>VAT</th>
          <th className="doc-num" style={{ width: '28mm' }}>Amount</th>
        </tr>
      </thead>
      <tbody>
        {indexes.map((i) => {
          const l = doc.lines[i]!;
          const q = l.quantity ?? 1;
          const rate = l.rate ?? l.net;
          return (
            <tr key={i}>
              <td style={{ whiteSpace: 'pre-line' }}>{l.description || <span className="doc-placeholder">Description</span>}</td>
              <td className="doc-num">{qty(q)}</td>
              <td className="doc-num">{money(rate)}</td>
              <td className="doc-num">{VAT_LABEL[l.vat]}</td>
              <td className="doc-num">{money(l.net)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Tail({ doc, company }: DocProps) {
  const balance = doc.gross - (doc.paid ?? 0);
  return (
    <div className="doc-tail">
      <div className="doc-tail-left">
        {doc.notes && (
          <div>
            <div className="doc-label">Note</div>
            <div style={{ whiteSpace: 'pre-line' }}>{doc.notes}</div>
          </div>
        )}
        {company.paymentInstructions && (
          <div className="doc-pay">
            <div className="doc-label">How to pay</div>
            <div style={{ whiteSpace: 'pre-line' }}>{company.paymentInstructions}</div>
            <div className="doc-soft">Reference: {doc.number}</div>
          </div>
        )}
      </div>
      <div className="doc-totals">
        <div><span>Subtotal</span><span>{money(doc.net)}</span></div>
        <div><span>VAT</span><span>{money(doc.vat)}</span></div>
        <div className="doc-grand"><span>Total KES</span><span>{money(doc.gross)}</span></div>
        {doc.paid ? (
          <>
            <div><span>Paid</span><span>−{money(doc.paid)}</span></div>
            <div className="doc-grand"><span>Balance due</span><span>{money(balance)}</span></div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function BuiltInFooter({ company, look }: { company: CompanyDetails; look: Look }) {
  const text = look.documentFooter || [company.tradingName || company.legalName, company.website, company.email, company.phone].filter(Boolean).join(' · ');
  return (
    <div className="doc-footer" style={{ borderTopColor: look.primaryColor }}>
      {text}
    </div>
  );
}

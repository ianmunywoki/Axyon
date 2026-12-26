'use client';

import { chargesVat } from '@axyon/ledger';
import QRCode from 'qrcode';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientOnInvoice, CompanyDetails, Look, Margins, VatCode } from '@/lib/api';
import { type DocEtims, kenyaDateTime } from '@/lib/etims';
import { taxLine } from '@/lib/dollars';
import { formatDate } from '@/lib/money';
import '@/app/etims.css';
import '@/app/dollars.css';
import '@/app/goods.css';

/**
 * An invoice exactly as the client receives it: A4 pages, on the company's letterhead or in Axyon's
 * built-in design (logo and colours). The same component draws the live preview, the invoice page
 * and the printable PDF, so what you see is what goes out.
 */

export interface DocLine {
  description: string;
  /** Smaller, under the description: serial numbers, where the goods left from. */
  detail?: string;
  quantity?: number;
  rate?: number;
  net: number;
  vat: VatCode;
}

export type DocKind = 'invoice' | 'quote' | 'credit_note' | 'receipt';

export interface DocData {
  /** Invoice unless said otherwise. */
  kind?: DocKind;
  number: string;
  issueDate: string;
  dueDate: string;
  termsDays: number | null;
  poNumber: string | null;
  client: Pick<ClientOnInvoice, 'code' | 'name' | 'country' | 'kraPin' | 'taxId' | 'email' | 'address' | 'contactName'> | null;
  /** USD: every amount here is dollars. Left out: shillings. */
  currency?: 'USD';
  /** On an invoice or credit note in dollars: the shillings for tax in Kenya, and the rate they are at (lib/dollars.ts). */
  tax?: { net: number; vat: number; gross: number; rate: string; day: string; centralBank: boolean };
  lines: DocLine[];
  net: number;
  vat: number;
  gross: number;
  /** Paid so far, including tax the client withheld. Shown once anything is paid. */
  paid?: number;
  notes: string | null;
  status?: string;
  /** Credit notes: the reason, and the invoice they reduce. */
  reason?: string | null;
  invoiceNumber?: string | null;
  /** Credited against an invoice so far. */
  credited?: number;
  /** eTIMS: what KRA returned for the document (with its QR code), or the number from KRA's portal. */
  etims?: DocEtims | null;
  /** Receipts: the payment, and the invoice it settled. `issueDate` is the date received. */
  receipt?: {
    paidBy: string;
    reference: string | null;
    invoiceNumber: string;
    invoiceGross: number;
    amount: number;
    withheldIncomeTax: number;
    withheldVat: number;
    /** What the invoice still owed once this payment was in. */
    balanceAfter: number | null;
    reversed: { at: string; reason: string | null } | null;
  };
}

const TITLE: Record<DocKind, string> = { invoice: 'Invoice', quote: 'Quotation', credit_note: 'Credit note', receipt: 'Receipt' };
const NO_LABEL: Record<DocKind, string> = { invoice: 'Invoice no.', quote: 'Quote no.', credit_note: 'Credit note no.', receipt: 'Receipt no.' };
const TO_LABEL: Record<DocKind, string> = { invoice: 'Bill to', quote: 'Prepared for', credit_note: 'Credit to', receipt: 'Received from' };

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
  /** 'fit' scales the pages down to the width available, never up; printing is always at real size (globals.css). */
  scale?: 'fit' | number;
  /** Show the writing area outline (letterhead settings). */
  showWritingArea?: boolean;
  /** Where letterhead pages load from, when not the signed-in company address (the client's link). */
  letterheadUrl?: (page: 'first' | 'next') => string;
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
  const lineH = (i: number) => 4 + textLines(doc.lines[i]!.description, descChars) * 4.4 + (doc.lines[i]!.detail ? 1 + textLines(doc.lines[i]!.detail, descChars) * 4 : 0);
  const pay = company.paymentInstructions ? 9 + textLines(company.paymentInstructions, Math.floor(width * 0.55)) * 4.2 : 0;
  const etims = doc.etims?.signature ? 34 : doc.etims?.manualNumber ? 9 : 0;
  const tail = 34 + (doc.paid ? 12 : 0) + (doc.notes ? 8 + textLines(doc.notes, Math.floor(width * 0.55)) * 4.2 : 0) + pay + etims + (doc.tax ? 13 : 0);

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

/** How much to shrink a page to its space: whole where it fits but for the rounding of a pixel. */
export const fitScale = (space: number, page: number) => (space >= page - 1 ? 1 : space / page);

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
    const ro = new ResizeObserver(() => setFit(fitScale(el.clientWidth, PAGE_W * MM)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.scale]);
  const zoom = props.scale === 'fit' ? fit : props.scale ?? 1;

  const imgFor = (n: number) => {
    if (!letterhead) return null;
    const page = n === 0 ? 'first' : 'next';
    if (props.letterheadImages) return page === 'first' ? props.letterheadImages.first : props.letterheadImages.next ?? props.letterheadImages.first;
    if (props.letterheadUrl) return props.letterheadUrl(page);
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
                {p.lines.length > 0 && <LinesTable doc={doc} vat={showsVat(company, doc)} indexes={p.lines} />}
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
  const kind = doc.kind ?? 'invoice';
  const terms = kind !== 'invoice' ? null : doc.termsDays === 0 ? 'Due on receipt' : doc.termsDays ? `${doc.termsDays} days` : null;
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
          <div className="doc-title">{TITLE[kind]}</div>
          {!builtIn && company.kraPin && <div className="doc-soft">{company.tradingName || company.legalName} · KRA PIN {company.kraPin}</div>}
        </div>
        <dl className="doc-meta">
          <div><dt>{NO_LABEL[kind]}</dt><dd>{doc.number}</dd></div>
          <div><dt>{kind === 'quote' ? 'Date' : kind === 'receipt' ? 'Received' : 'Issued'}</dt><dd>{formatDate(doc.issueDate)}</dd></div>
          {kind === 'invoice' && <div><dt>Due</dt><dd>{formatDate(doc.dueDate)}{terms ? <span className="doc-soft"> · {terms}</span> : null}</dd></div>}
          {kind === 'quote' && <div><dt>Valid until</dt><dd>{formatDate(doc.dueDate)}</dd></div>}
          {kind === 'credit_note' && doc.invoiceNumber && <div><dt>Against invoice</dt><dd>{doc.invoiceNumber}</dd></div>}
          {kind === 'receipt' && doc.receipt && <div><dt>For invoice</dt><dd>{doc.receipt.invoiceNumber}</dd></div>}
          {kind === 'receipt' && doc.receipt && <div><dt>Paid by</dt><dd>{doc.receipt.paidBy}{doc.receipt.reference ? <span className="doc-soft"> · {doc.receipt.reference}</span> : null}</dd></div>}
          {doc.poNumber && <div><dt>Your PO</dt><dd>{doc.poNumber}</dd></div>}
        </dl>
      </div>
      <div className="doc-billto">
        <div className="doc-label">{TO_LABEL[kind]}</div>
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
      <b>{TITLE[doc.kind ?? 'invoice']} {doc.number}</b>
      <span className="doc-soft">{doc.client?.name ?? ''} · continued, page {page} of {pages}</span>
    </div>
  );
}

/** A company that isn't registered for VAT says nothing of it on its paper, unless the document does charge VAT (one from before, or its credit note). */
const showsVat = (company: Pick<CompanyDetails, 'vatRegistered'>, doc: DocData) => company.vatRegistered !== false || doc.vat !== 0 || doc.lines.some((l) => chargesVat(l.vat));

function LinesTable({ doc, indexes, vat }: { doc: DocData; indexes: number[]; vat: boolean }) {
  return (
    <table className="doc-table">
      <thead>
        <tr>
          <th>Description</th>
          <th className="doc-num" style={{ width: '13mm' }}>Qty</th>
          <th className="doc-num" style={{ width: '26mm' }}>Rate</th>
          {vat && <th className="doc-num" style={{ width: '15mm' }}>VAT</th>}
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
              <td style={{ whiteSpace: 'pre-line' }}>
                {l.description || <span className="doc-placeholder">Description</span>}
                {l.detail && <div className="doc-detail">{l.detail}</div>}
              </td>
              <td className="doc-num">{qty(q)}</td>
              <td className="doc-num">{money(rate)}</td>
              {vat && <td className="doc-num">{VAT_LABEL[l.vat]}</td>}
              <td className="doc-num">{money(l.net)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** A receipt: what arrived, the tax the client kept back, and what the invoice owed after it. */
function ReceiptTail({ doc }: { doc: DocData }) {
  const r = doc.receipt!;
  const withheld = r.withheldIncomeTax + r.withheldVat;
  return (
    <>
      {r.reversed && (
        <div className="doc-reversed" role="note">
          Reversed on {formatDate(r.reversed.at.slice(0, 10))}{r.reversed.reason ? `: ${r.reversed.reason}` : ''}. This payment is no longer in the books.
        </div>
      )}
      <table className="doc-table">
        <thead>
          <tr>
            <th>Description</th>
            <th className="doc-num" style={{ width: '32mm' }}>Amount</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Payment for invoice {r.invoiceNumber}, by {r.paidBy}{r.reference ? `, reference ${r.reference}` : ''}</td>
            <td className="doc-num">{money(r.amount)}</td>
          </tr>
          {r.withheldIncomeTax > 0 && (
            <tr>
              <td>Income tax you withheld (5%), to be shown on your withholding certificate</td>
              <td className="doc-num">{money(r.withheldIncomeTax)}</td>
            </tr>
          )}
          {r.withheldVat > 0 && (
            <tr>
              <td>VAT you withheld (2%), to be shown on your withholding certificate</td>
              <td className="doc-num">{money(r.withheldVat)}</td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="doc-tail">
        <div className="doc-tail-left">
          <div>{r.reversed ? 'This receipt is kept for the record only.' : 'Thank you for your payment.'}</div>
        </div>
        <div className="doc-totals">
          <div className="doc-grand"><span>Received KES</span><span>{money(r.amount)}</span></div>
          {withheld > 0 && <div><span>Settled on {r.invoiceNumber}</span><span>{money(r.amount + withheld)}</span></div>}
          <div><span>Invoice total</span><span>{money(r.invoiceGross)}</span></div>
          {r.balanceAfter !== null && <div className="doc-grand"><span>Balance due</span><span>{money(r.balanceAfter)}</span></div>}
        </div>
      </div>
    </>
  );
}

function Tail({ doc, company }: DocProps) {
  const kind = doc.kind ?? 'invoice';
  if (kind === 'receipt' && doc.receipt) return <ReceiptTail doc={doc} />;
  const credited = doc.credited ?? 0;
  const balance = doc.gross - credited - (doc.paid ?? 0);
  return (
    <>
    <div className="doc-tail">
      <div className="doc-tail-left">
        {kind === 'credit_note' && doc.reason && (
          <div>
            <div className="doc-label">Reason</div>
            <div style={{ whiteSpace: 'pre-line' }}>{doc.reason}</div>
          </div>
        )}
        {kind === 'quote' && (
          <div>
            <div className="doc-label">Validity</div>
            <div>This quotation is valid until {formatDate(doc.dueDate)}. Prices are in {doc.currency ? 'US dollars (USD)' : 'Kenya shillings'}{showsVat(company, doc) ? ' and include VAT where shown' : ''}.{doc.currency ? ' The shilling amount for tax is worked out on the day of the invoice.' : ''}</div>
          </div>
        )}
        {doc.notes && (
          <div>
            <div className="doc-label">Note</div>
            <div style={{ whiteSpace: 'pre-line' }}>{doc.notes}</div>
          </div>
        )}
        {kind === 'invoice' && balance > 0 && company.paymentInstructions && (
          <div className="doc-pay">
            <div className="doc-label">How to pay</div>
            <div style={{ whiteSpace: 'pre-line' }}>{company.paymentInstructions}</div>
            <div className="doc-soft">Reference: {doc.number}</div>
          </div>
        )}
      </div>
      <div className="doc-totals">
        {showsVat(company, doc) && <><div><span>Subtotal</span><span>{money(doc.net)}</span></div>
        <div><span>VAT</span><span>{money(doc.vat)}</span></div></>}
        <div className="doc-grand"><span>{kind === 'credit_note' ? 'Total credited' : 'Total'} {doc.currency ?? 'KES'}</span><span>{money(doc.gross)}</span></div>
        {kind === 'invoice' && credited > 0 && <div><span>Credited</span><span>−{money(credited)}</span></div>}
        {kind === 'invoice' && (doc.paid || credited) ? (
          <>
            {doc.paid ? <div><span>Paid</span><span>−{money(doc.paid)}</span></div> : null}
            <div className="doc-grand"><span>Balance due</span><span>{money(balance)}</span></div>
          </>
        ) : null}
      </div>
    </div>
    {doc.tax && <p className="doc-tax">Amounts are in US dollars (USD). {taxLine(doc.tax, showsVat(company, doc))}</p>}
    {(kind === 'invoice' || kind === 'credit_note') && doc.etims && <EtimsBlock etims={doc.etims} />}
    </>
  );
}

/**
 * What KRA returned for the document, as the law asks it to be shown: the control unit, the receipt
 * number, the internal data and signature, the date and time, and a QR code that opens KRA's own
 * page for the receipt. Or, for a document issued on KRA's portal by hand, its eTIMS number.
 */
function EtimsBlock({ etims }: { etims: DocEtims }) {
  const [qr, setQr] = useState<string | null>(null);
  const url = etims.qrUrl ?? null;
  useEffect(() => {
    let live = true;
    // Only ever KRA's own https address (the API and the database check it too).
    if (!url || !/^https:\/\/([a-z0-9-]+\.)*kra\.go\.ke\//.test(url)) return setQr(null);
    QRCode.toDataURL(url, { margin: 0, width: 240, errorCorrectionLevel: 'M' }).then((d) => live && setQr(d)).catch(() => live && setQr(null));
    return () => {
      live = false;
    };
  }, [url]);
  if (!etims.signature) {
    return etims.manualNumber ? <div className="doc-etims doc-etims-manual"><span className="doc-label">KRA eTIMS invoice no.</span> <b>{etims.manualNumber}</b></div> : null;
  }
  return (
    <div className="doc-etims">
      {qr && <img className="doc-etims-qr" src={qr} alt="QR code: check this document on KRA’s eTIMS" />}
      <div className="doc-etims-body">
        <div className="doc-label">KRA eTIMS{etims.mode === 'sandbox' ? ' · test (sandbox), not a tax invoice' : ''}</div>
        <dl className="doc-etims-grid">
          <div><dt>SCU ID</dt><dd>{etims.sdcId}</dd></div>
          <div><dt>Receipt no.</dt><dd>{etims.receiptNo}{etims.totalReceipts ? ` / ${etims.totalReceipts}` : ''}</dd></div>
          <div><dt>Date and time</dt><dd>{etims.time ? kenyaDateTime(etims.time) : ''}</dd></div>
          <div><dt>Internal data</dt><dd>{etims.internalData}</dd></div>
          <div><dt>Receipt signature</dt><dd>{etims.signature}</dd></div>
        </dl>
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

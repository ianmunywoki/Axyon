import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReceiptDetail, Refund } from '../lib/api';
import { InvoiceDocument } from '../components/InvoiceDocument';
import { receiptDoc } from '../app/c/[companyId]/money-in/[receiptId]/receiptDoc';
import { REFUND_STATE, REFUND_STEPS, refundLine } from '../lib/credits';

const refund = (o: Partial<Refund> = {}): Refund => ({
  id: 'r', state: 'asked', amount: 4_500_000, reason: 'Paid INV-7 twice', client: { id: 'c', name: 'Jaribio Clinic' }, creditDate: '2026-12-02', account: { id: 'b', name: 'Bank', kind: 'bank' },
  asked: { by: 'Faith', mine: false, at: '2026-12-09T22:00:00Z' }, approved: null, ended: null, paid: null, reversed: null, lapsed: false, earliest: null,
  can: { approve: false, alone: false, decline: false, withdraw: false, pay: false, takeBack: false }, ...o,
});
const approved = { by: 'Ian', at: '2026-12-10T08:00:00Z', note: null, alone: false };

describe('credit used, on paper', () => {
  const paper = (channel: string, reversed: { at: string; reason: string } | null = null) => {
    const r = { channel, number: channel === 'credit' ? null : 'RCT-1', date: '2026-12-26', client: 'Jaribio Clinic', clientDetails: null, amount: 660_000, reference: null, withheldIncomeTax: 0, withheldVat: 0, balanceAfter: reversed ? null : 500_000, reversed, invoice: { number: 'INV-3', gross: 1_160_000 } };
    return renderToStaticMarkup(createElement(InvoiceDocument as never, { companyId: 'c', company: { legalName: 'RADD ltd' }, look: { primary: '#2244ff', theme: {} }, logoUrl: null, letterhead: null, doc: receiptDoc(r as unknown as ReceiptDetail) } as never)).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
  };
  it('says what it is, and never that money was received', () => {
    const p = paper('credit');
    for (const words of ['|Credit used|', '|Used on|', 'Credit from an earlier payment, used on invoice INV-3', '|Credit used KES|6,600.00|', 'This is not a receipt. No new money was received.', '|Balance due|5,000.00|']) expect(p, words).toContain(words);
    expect(p).not.toMatch(/\|Receipt|Received|Thank you|Paid by/);
    expect(paper('credit', { at: '2026-12-26T09:00:00Z', reason: 'Wrong invoice' })).toMatch(/Taken back on 26 Dec 2026: Wrong invoice\. ?\|?The invoice owes this again/);
  });
  it('leaves a payment’s receipt as it was', () => {
    const p = paper('bank');
    for (const words of ['|Receipt|', '|Receipt no.|RCT-1|', '|Received from|', '|Received KES|6,600.00|', 'Thank you for your payment.']) expect(p, words).toContain(words);
    expect(p).not.toContain('Credit used');
  });
});

describe('a refund, in words', () => {
  it('says who asked, on the day in Nairobi, and why; and who must act', () => {
    expect(refundLine(refund())).toBe('Faith asked on 10 Dec 2026. “Paid INV-7 twice.” Someone else has to approve it.');
    expect(refundLine(refund({ can: { ...refund().can, approve: true } }))).not.toMatch(/Someone else/);
    expect(refundLine(refund({ state: 'approved', approved }))).toBe('Ian approved it. Pay the client from your Bank account, then press “I’ve paid it”.');
    expect(refundLine(refund({ state: 'approved', approved, lapsed: true }))).toMatch(/needs approving again/);
  });
  it('names an owner who approved alone, before it is paid and after', () => {
    const alone = { ...approved, alone: true };
    expect(refundLine(refund({ state: 'approved', approved: alone }))).toMatch(/approved it alone: nobody else could/);
    expect(refundLine(refund({ state: 'paid', approved: alone, paid: { by: 'Ian', on: '2026-12-11', reference: 'FT1', entryId: 'e' } }))).toBe('Paid from your Bank account on 11 Dec 2026, reference FT1. Faith asked, and Ian approved it alone.');
    expect(REFUND_STEPS.approve(refund({ can: { ...refund().can, approve: true, alone: true } })).lines.join(' ')).toMatch(/marked as approved by you alone/);
  });
  it('has words for every state, and never says Axyon sends the money', () => {
    for (const state of ['asked', 'approved', 'paid', 'reversed', 'declined', 'withdrawn'] as const) {
      expect(REFUND_STATE[state].label).toBeTruthy();
      expect(refundLine(refund({ state, approved, ended: { by: 'Ian', at: '2026-12-10T08:00:00Z', note: 'Not owed' }, paid: { by: 'Faith', on: '2026-12-11', reference: 'FT1', entryId: 'e' }, reversed: { by: 'Ian', at: '2026-12-12T08:00:00Z', reason: 'Came back' } }))).toMatch(/\.|”$/);
    }
    expect(REFUND_STEPS.paid(refund()).lines[0]).toMatch(/Axyon doesn’t send it/);
    expect(refundLine(refund({ state: 'approved', approved, account: { id: 'b', name: 'KCB dollar account', kind: 'bank' } }))).toMatch(/from your KCB dollar account,/);
  });
});

import type { DocData } from '@/components/InvoiceDocument';
import type { ReceiptDetail } from '@/lib/api';
import { CHANNELS } from '@/lib/labels';

/** A payment as a document: the receipt the client gets, on the company's letterhead or design. */
export function receiptDoc(r: ReceiptDetail): DocData {
  return {
    kind: 'receipt',
    number: r.number ?? '–',
    issueDate: r.date,
    dueDate: r.date,
    termsDays: null,
    poNumber: null,
    client: r.clientDetails ?? { code: '', name: r.client, country: 'KE', kraPin: null, taxId: null, email: null, address: null, contactName: null },
    lines: [],
    net: r.amount,
    vat: 0,
    gross: r.amount,
    notes: null,
    receipt: {
      paidBy: CHANNELS[r.channel],
      reference: r.reference,
      invoiceNumber: r.invoice.number,
      invoiceGross: r.invoice.gross,
      amount: r.amount,
      withheldIncomeTax: r.withheldIncomeTax,
      withheldVat: r.withheldVat,
      balanceAfter: r.balanceAfter,
      ...(r.channel === 'credit' ? { fromCredit: true } : {}),
      // The day it was reversed, in Kenya.
      reversed: r.reversed ? { at: new Date(Date.parse(r.reversed.at) + 3 * 3_600_000).toISOString(), reason: r.reversed.reason } : null,
    },
  };
}

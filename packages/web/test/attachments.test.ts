import { describe, expect, it } from 'vitest';
import { getsText } from '../lib/contacts';
import { fileUrl, formatSize, fromHref, fromText, viewable } from '../lib/attachments';

describe('attachments: how files read and where they link', () => {
  it('writes sizes the way people read them', () => {
    expect(formatSize(512)).toBe('512 bytes');
    expect(formatSize(1005)).toBe('1 KB');
    expect(formatSize(1024)).toBe('1 KB');
    expect(formatSize(840 * 1024)).toBe('840 KB');
    expect(formatSize(3.4 * 1024 * 1024)).toBe('3.4 MB');
    expect(formatSize(10 * 1024 * 1024)).toBe('10 MB');
  });

  it('opens pictures and PDFs in the viewer, downloads everything else', () => {
    expect(viewable({ kind: 'image' })).toBe(true);
    expect(viewable({ kind: 'pdf' })).toBe(true);
    for (const kind of ['word', 'excel', 'powerpoint', 'csv', 'text', 'email'] as const) expect(viewable({ kind })).toBe(false);
    expect(fileUrl('c1', 'f1')).toBe('/v1/companies/c1/attachments/f1/file');
    expect(fileUrl('c1', 'f1', true)).toBe('/v1/companies/c1/attachments/f1/file?inline=1');
  });

  it('links each file to the page it came from', () => {
    expect(fromHref('c1', { type: 'comment', id: 'm1', taskId: 't1', label: 'Trip history', detail: null })).toBe('/c/c1/tasks/t1#comment-m1');
    expect(fromHref('c1', { type: 'task', id: 't1', taskId: 't1', label: 'Trip history' })).toBe('/c/c1/tasks/t1');
    expect(fromHref('c1', { type: 'activity', id: 'a1', leadId: null, dealId: 'd1', label: 'Sent it', on: 'Telemetry' })).toBe('/c/c1/pipeline/deals/d1');
    expect(fromHref('c1', { type: 'activity', id: 'a1', leadId: 'l1', dealId: null, label: 'Called', on: 'Kisima' })).toBe('/c/c1/pipeline/leads/l1');
    expect(fromHref('c1', { type: 'project', id: 'p1', label: 'Fleet' })).toBe('/c/c1/projects/p1');
    expect(fromHref('c1', { type: 'client', id: 'k1', label: 'Kilima' })).toBe('/c/c1/clients/k1');
    expect(fromHref('c1', { type: 'invoice', id: 'i1', label: 'INV-2026-0001' })).toBe('/c/c1/invoices/i1');
    expect(fromHref('c1', { type: 'quote', id: 'q1', label: 'QUO-2026-0001' })).toBe('/c/c1/quotes/q1');
    expect(fromHref('c1', { type: 'bill', id: 'b1', label: 'BILL-2026-0001' })).toBe('/c/c1/spend/bills/b1');
    expect(fromHref('c1', { type: 'supplier', id: 's1', label: 'Paper Mills' })).toBe('/c/c1/spend/suppliers/s1');
    expect(fromHref('c1', { type: 'ticket', id: 'r1', label: 'TKT-2026-0001' })).toBe('/c/c1/help-desk/r1');
    expect(fromHref('c1', { type: 'ticket_message', id: 'm1', ticketId: 'r1', label: 'TKT-2026-0001', staffOnly: true })).toBe('/c/c1/help-desk/r1#message-m1');
    expect(fromText({ type: 'ticket_message', id: 'm1', ticketId: 'r1', label: 'TKT-2026-0001', staffOnly: true })).toBe('Staff note on TKT-2026-0001');
    expect(fromHref('c1', { type: 'library', id: null, label: null })).toBe('/c/c1/documents/library');
    expect(fromText({ type: 'library', id: null, label: null })).toBe('Library');
    expect(fromText({ type: 'invoice', id: 'i1', label: 'INV-2026-0001' })).toBe('Invoice INV-2026-0001');
    expect(fromText({ type: 'supplier', id: 's1', label: 'Paper Mills' })).toBe('Paper Mills');
    expect(fromText({ type: 'comment', id: 'm1', taskId: 't1', label: 'Trip history', detail: null })).toBe('Comment on Trip history');
    expect(fromText({ type: 'activity', id: 'a1', leadId: null, dealId: 'd1', label: 'Sent the proposal', on: null })).toBe('Note: Sent the proposal');
  });
});

describe('contacts: what they get, in words', () => {
  it('lists it the way people say it', () => {
    expect(getsText([])).toBe('Gets nothing by default');
    expect(getsText(['tickets'])).toBe('Gets support requests');
    expect(getsText(['statements', 'quotes', 'invoices'])).toBe('Gets quotes, invoices and statements');
  });
});

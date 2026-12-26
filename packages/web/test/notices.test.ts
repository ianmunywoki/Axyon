import { describe, expect, it } from 'vitest';
import { NOTICE_KINDS } from '../../api/src/services/notices';
import { ago, noticeWords, type Notice } from '../lib/notices';

const notice = (kind: string, params: Notice['params'] = {}): Notice => ({ id: 'n1', kind, subject: null, params, at: '2026-12-23T09:00:00Z' });

describe('"For you" on Home', () => {
  it('has words for every kind the API can send, and leaves out one it doesn’t know', () => {
    // One only says something: there is nothing to open.
    expect(noticeWords(notice('rules_full'))).toMatchObject({ title: expect.stringMatching(/50/), path: null });
    for (const kind of NOTICE_KINDS.filter((k) => k !== 'rules_full')) expect(noticeWords(notice(kind)), kind).toMatchObject({ title: expect.stringMatching(/\S/), path: expect.stringMatching(/^\/[a-z/-]+$/) });
    expect(noticeWords({ ...notice('request_assigned', { number: 'TKT-2026-0001' }), subject: { type: 'ticket', id: 'r1' } })).toMatchObject({ detail: 'TKT-2026-0001', path: '/help-desk/r1' });
    expect(noticeWords(notice('not_yet'))).toBeNull();
    expect(noticeWords(notice('constructor'))).toBeNull();
    expect(noticeWords(notice('mail_over_limit', { limit: 10 }))!.detail).toMatch(/one address/);
    expect(noticeWords(notice('mail_over_limit', { limit: 500 }))!.detail).toMatch(/500 messages/);
  });
  it('says of a rule’s notice what happened, to which record and whose rule it was, and never a name it doesn’t have', () => {
    const late = { ...notice('rule_invoice_overdue', { number: 'INV-2026-0012', days: 7, run: 'r', by: 'u' }), subject: { type: 'invoice', id: 'i1' }, by: 'Faith Wanjiru' };
    expect(noticeWords(late)).toEqual({ title: 'An invoice is 7 days late', detail: 'INV-2026-0012 · set up by Faith Wanjiru', verb: 'Open it', path: '/invoices/i1' });
    expect(noticeWords({ ...late, params: { days: 1 }, by: undefined })).toMatchObject({ title: 'An invoice is 1 day late', detail: 'Set up by someone who has left' });
    expect(noticeWords(notice('rule_bill_due', { days: 0 }))!.title).toBe('A bill is due today');
    expect(noticeWords({ ...notice('rule_stopped'), subject: { type: 'automation_rule', id: 'x' } })!.path).toBe('/settings/rules/x');
  });
  it('says how long ago in plain words', () => {
    const at = Date.parse('2026-12-23T09:00:00Z');
    const after = (min: number) => ago('2026-12-23T09:00:00Z', at + min * 60_000);
    expect([after(-5), after(3), after(60), after(300), after(1500), after(4320), after(14_400)]).toEqual(['just now', '3 min ago', '1 hour ago', '5 hours ago', 'yesterday', '3 days ago', '23 Dec']);
  });
});

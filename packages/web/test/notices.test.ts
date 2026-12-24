import { describe, expect, it } from 'vitest';
import { NOTICE_KINDS } from '../../api/src/services/notices';
import { ago, noticeWords, type Notice } from '../lib/notices';

const notice = (kind: string, params: Notice['params'] = {}): Notice => ({ id: 'n1', kind, subject: null, params, at: '2026-12-23T09:00:00Z' });

describe('"For you" on Home', () => {
  it('has words for every kind the API can send, and leaves out one it doesn’t know', () => {
    for (const kind of NOTICE_KINDS) expect(noticeWords(notice(kind)), kind).toMatchObject({ title: expect.stringMatching(/\S/), path: expect.stringMatching(/^\/[a-z/-]+$/) });
    expect(noticeWords({ ...notice('request_assigned', { number: 'TKT-2026-0001' }), subject: { type: 'ticket', id: 'r1' } })).toMatchObject({ detail: 'TKT-2026-0001', path: '/help-desk/r1' });
    expect(noticeWords(notice('not_yet'))).toBeNull();
    expect(noticeWords(notice('constructor'))).toBeNull();
    expect(noticeWords(notice('mail_over_limit', { limit: 10 }))!.detail).toMatch(/one address/);
    expect(noticeWords(notice('mail_over_limit', { limit: 500 }))!.detail).toMatch(/500 messages/);
  });
  it('says how long ago in plain words', () => {
    const at = Date.parse('2026-12-23T09:00:00Z');
    const after = (min: number) => ago('2026-12-23T09:00:00Z', at + min * 60_000);
    expect([after(-5), after(3), after(60), after(300), after(1500), after(4320), after(14_400)]).toEqual(['just now', '3 min ago', '1 hour ago', '5 hours ago', 'yesterday', '3 days ago', '23 Dec']);
  });
});

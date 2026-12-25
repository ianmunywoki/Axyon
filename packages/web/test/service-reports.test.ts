import { describe, expect, it } from 'vitest';
import { askedWords, eventWords } from '@/lib/desk';
import { dayOfMoment, hoursWords, isMonth, lastDay, lateWords, monthName, monthShift, monthSummary, ownWords, reportWords, targetWords, titleOf, type MonthFigures, type ReportRequest } from '@/lib/serviceReports';
import { layoutMonthBand } from '@/lib/viz/monthBand';

// The service report's words and the month band's layout.

const req = (number: string, raisedOn: string, over: Partial<ReportRequest> = {}): ReportRequest => ({ number, title: 'x', raisedOn, closedOn: null, lateReply: false, lateEnd: false, ...over });
const figures = (over: Partial<MonthFigures> = {}): MonthFigures => ({
  month: '2026-11', company: 'Duka', client: 'Kilima', plan: null, raised: 0, closed: 0, merged: 0, stillOpen: 0, own: 0, reopened: 0, lowered: 0,
  firstReply: { met: 0, missed: 0 }, resolution: { met: 0, missed: 0 }, hours: null, ratings: null, requests: [], notListed: 0, ...over,
});
const row = (clientId: string, requests: ReportRequest[]) => ({ clientId, figures: figures({ client: clientId, requests }) });

describe('the words', () => {
  it('moves by whole months and takes only a month from the address', () => {
    expect([monthShift('2026-01', -1), monthShift('2026-12', 1), monthName('2026-11'), lastDay('2028-02')]).toEqual(['2025-12', '2027-01', 'November 2026', '2028-02-29']);
    // Issued at one in the morning in Nairobi: that day, not the day before.
    expect(dayOfMoment('2026-11-30T22:00:00.000Z')).toBe('2026-12-01');
    for (const v of [null, '', '2026-13', '2026-1', '1999-01', '2026-11-01', '<b>']) expect(isMonth(v), String(v)).toBe(false);
  });
  it('says how the month went in one or two sentences', () => {
    const busy = { figures: figures({ requests: [req('1', '2026-11-02')], firstReply: { met: 1, missed: 1 } }) };
    expect(monthSummary('2026-11', true, [busy, { figures: figures() }])).toBe('One client had requests in November 2026. One target was missed.');
    expect(monthSummary('2026-12', false, [])).toBe('No client has had a request in December 2026 so far.');
    expect(reportWords(figures({ raised: 3, closed: 1, stillOpen: 2, requests: [req('1', '2026-11-02')] }), true)).toBe('Three requests were raised, and one was closed. Two were open when the month ended.');
    expect(reportWords(figures({ raised: 1, closed: 0, stillOpen: 1, requests: [req('1', '2026-12-02')] }), false)).toBe('One request was raised, and none was closed. One is open now.');
    expect(reportWords(figures(), true)).toBe('There were no requests in the month.');
  });
  it('says what was met, never by leaving out what wasn’t', () => {
    expect([targetWords({ met: 0, missed: 0 }), targetWords({ met: 1, missed: 0 }), targetWords({ met: 4, missed: 0 }), targetWords({ met: 4, missed: 2 }), targetWords({ met: 0, missed: 1 })]).toEqual([null, 'Met', 'All 4 met', '4 of 6 met', '0 of 1 met']);
    expect([lateWords(req('1', 'x')), lateWords(req('1', 'x', { lateReply: true })), lateWords(req('1', 'x', { lateReply: true, lateEnd: true }))]).toEqual([null, 'First reply', 'First reply and resolving it']);
    expect(hoursWords({ used: 3.75, included: 10 })).toBe('3.75 of 10');
  });
  it('says how many staff raised themselves, and why someone wasn’t asked', () => {
    const requests = [req('1', '2026-11-02'), req('2', '2026-11-03', { title: null })];
    expect([ownWords({ own: 1, requests, notListed: 0 }), ownWords({ own: 1, requests: requests.slice(1), notListed: 0 })]).toEqual(['1 of the 2 requests, counted in every figure here', '1 of the 1 request, counted in every figure here']);
    expect(requests.map(titleOf)).toEqual(['x', 'Raised by our team']);
    const r = { askedAt: 'then', until: '2026-12-31T00:00:00Z', given: null, to: 'gr…@kilima.co.ke', waiting: false, problem: null };
    const at = Date.parse('2026-12-25T00:00:00Z');
    expect([askedWords(r, String, at), askedWords({ ...r, to: null }, String, at + 9e8), askedWords({ ...r, waiting: true }, String, at), askedWords({ ...r, problem: 'Because.' }, String, at)])
      .toEqual(['Asked then at gr…@kilima.co.ke. No answer yet.', 'Asked then. No answer came.', 'The email asking them is waiting to go.', 'Because.']);
  });
  it('names a rating and a project in a request’s history', () => {
    const e = { field: null, from: null, by: null, at: '' };
    expect(eventWords({ ...e, kind: 'rated', to: '4' })).toBe('rated it good (4 of 5)');
    expect(eventWords({ ...e, kind: 'edited', field: 'project', to: 'Kilima support' })).toBe('sent its time to Kilima support');
    expect(eventWords({ ...e, kind: 'edited', field: 'project', from: 'Kilima support', to: null })).toBe('sent its time back to the plan’s project');
  });
});

describe('the month band', () => {
  const rows = [
    row('quiet', []),
    row('one', [req('a', '2026-11-30')]),
    row('busy', [req('b', '2026-10-20', { lateEnd: true }), req('c', '2026-11-01'), req('d', '2026-11-01'), req('e', '2026-11-01'), req('f', '2026-11-01')]),
  ];
  it('gives each client with requests a line, busiest first, and each request its day', () => {
    for (const width of [1100, 340]) {
      const l = layoutMonthBand(rows, '2026-11', { width });
      expect(l.rows.map((r) => r.clientId)).toEqual(['busy', 'one']);
      expect(l.marks).toHaveLength(6);
      for (const m of l.marks) {
        expect(m.x, m.key).toBeGreaterThanOrEqual(5);
        expect(m.x, m.key).toBeLessThanOrEqual(width - 5);
        const r = l.rows.find((x) => x.clientId === m.clientId)!;
        expect(m.y).toBeGreaterThan(r.top);
        expect(m.y).toBeLessThan(r.top + r.height);
      }
      const at = (k: string) => l.marks.find((m) => m.key.endsWith(`/${k}`))!;
      expect([at('b').carried, at('b').late, at('b').x < l.x0, at('a').carried]).toEqual([true, true, true, false]);
      expect(at('a').x).toBeGreaterThan(at('c').x);
      // The same day: one above another, and past three they share the top place.
      expect([at('c').y > at('d').y, at('d').y > at('e').y, at('e').y === at('f').y]).toEqual([true, true, true]);
      expect(l.rows[1]!.top).toBeGreaterThanOrEqual(l.rows[0]!.top + l.rows[0]!.height);
    }
  });
  it('shows the busiest twelve and says how many more there are', () => {
    const many = Array.from({ length: 15 }, (_, i) => row(`c${i}`, [req('a', '2026-11-02')]));
    const l = layoutMonthBand(many, '2026-11', { width: 800 });
    expect([l.rows.length, l.more]).toEqual([12, 3]);
  });
});

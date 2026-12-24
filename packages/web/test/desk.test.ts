import { describe, expect, it } from 'vitest';
import { ageWords, eventWords, mailWords, missedWords, moveWords, summary, textParts, timingShort, timingWords, workWords, type RequestEvent, type Timing } from '@/lib/desk';
import { clockMinutes, clockText, hoursMinutes, hoursText, weekWords } from '@/lib/deskSetup';
import { endFor, layoutClockLine } from '@/lib/viz/clockLine';

// The help desk's words, its picture's layout, and what becomes of text a client wrote.

const NOW = Date.parse('2026-12-23T09:00:00Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe('text from outside the company', () => {
  it('stays text, whatever it looks like', () => {
    const nasty = '<img src=x onerror=alert(1)> **bold** [click](javascript:alert(1)) http://plain.example javascript:alert(1) data:text/html,x';
    expect(textParts(nasty)).toEqual([{ text: nasty }]);
    expect(textParts('')).toEqual([]);
  });

  it('links only a whole https address, exactly as written, without the full stop after it', () => {
    expect(textParts('See https://radd.co.ke/help?a=1. Thanks')).toEqual([{ text: 'See ' }, { href: 'https://radd.co.ke/help?a=1', text: 'https://radd.co.ke/help?a=1' }, { text: '. Thanks' }]);
    // The page shown is the page opened: no address that hides its real host, and nothing that breaks out of one.
    for (const t of ['https://radd.co.ke@evil.example/', 'https://user:pw@evil.example', 'https://', 'https://localhost/x', 'xhttp://a.example']) expect(textParts(t), t).toEqual([{ text: t }]);
    expect(textParts('https://a.example/"onmouseover="x')).toEqual([{ href: 'https://a.example/', text: 'https://a.example/' }, { text: '"onmouseover="x' }]);
    for (const p of textParts('https://a.example/x https://b.example, (https://c.example/y)')) if ('href' in p) expect(p.href).toBe(p.text);
    // Nothing typed is lost.
    const long = 'a https://a.example/x?y=(z)! b https://@ c\nhttps://b.example;';
    expect(textParts(long).map((p) => p.text).join('')).toBe(long);
  });
});

describe('the words', () => {
  const event = (e: Partial<RequestEvent>): RequestEvent => ({ kind: 'status', field: null, from: null, to: null, by: 'Ian', at: ago(1), ...e });
  it('says what happened in plain English', () => {
    expect(eventWords(event({ from: 'open', to: 'waiting_client' }))).toBe('moved it from open to waiting for the client');
    expect(eventWords(event({ kind: 'assignment', to: 'Kevin' }))).toBe('gave it to Kevin');
    expect(eventWords(event({ kind: 'assignment', from: 'Kevin', to: null }))).toBe('took it off Kevin');
    expect(eventWords(event({ kind: 'edited', field: 'client', from: 'Kilima', to: 'Simba' }))).toBe('changed the client from Kilima to Simba');
    expect(eventWords(event({ kind: 'edited', field: 'category', to: 'Email' }))).toBe('set the category to Email');
    expect(eventWords(event({ kind: 'merged', from: 'TKT-2026-0002' }))).toBe('merged TKT-2026-0002 into it');
    expect(eventWords(event({ kind: 'message_removed', from: 'note' }))).toBe('removed a staff note');
    expect(eventWords(event({ kind: 'something later' }))).toBe('updated it');
    expect(eventWords(event({ from: 'constructor', to: 'closed' }))).toBe('moved it from another status to closed');
    expect([moveWords('resolved', 'open'), moveWords('new', 'open'), moveWords('open', 'closed')]).toEqual(['Reopen', 'Open', 'Close']);
  });

  it('says plainly whether a reply was emailed', () => {
    expect(mailWords('queued', 'Grace')).toBe('Saved, and on its way to Grace by email.');
    for (const m of ['held', null] as const) expect(mailWords(m, 'Grace')).toMatch(/^Saved.*tell the client yourself\.$/i);
  });

  const timing = (used: number, o: Partial<Timing> = {}): Timing => ({ next: 'resolution', dueAt: ago(-1), left: used > 1 ? -60 : 60, used, paused: false, late: used > 1, ...o });
  it('counts what is open and what is past its target', () => {
    const r = (status: 'new' | 'open' | 'resolved' | 'closed', late = false) => ({ status, timing: status === 'closed' ? null : timing(late ? 1.2 : 0.4) });
    expect(summary([])).toBe('No requests are open.');
    expect(summary([...Array.from({ length: 5 }, () => r('new')), r('open', true), r('open', true), r('resolved', true)])).toBe('Seven requests are open. Two are past their target.');
    expect(summary([r('open', true)])).toBe('One request is open. One is past its target.');
    expect(summary([r('open', true), r('new', true)])).toBe('Two requests are open. All are past their target.');
    expect(summary([r('open')])).toBe('One request is open. It is within target.');
    expect(summary([r('open'), r('new')])).toBe('Two requests are open. All are within target.');
    expect([0, 0.5, 3, 30, 72].map((h) => ageWords(ago(h), NOW))).toEqual(['just now', '30 minutes ago', '3 hours ago', 'yesterday', '3 days ago']);
  });

  it('says how long is left in working time', () => {
    expect([1, 25, 60, 90, 119, 1440].map((m) => workWords(m))).toEqual(['1 working minute', '25 working minutes', '1 working hour', '1½ working hours', '2 working hours', '24 working hours']);
    expect(timingWords(timing(0.5, { next: 'first_reply', left: 120 }))).toBe('First reply due in 2 working hours');
    expect(timingWords(timing(1.5, { left: -180 }))).toBe('Resolving it is 3 working hours late');
    expect(timingWords(timing(0.5, { paused: true, left: 60, dueAt: null }))).toBe('The clock stands still while it waits. 1 working hour left after that.');
    expect([timingShort(timing(0.5)), timingShort(timing(2)), timingShort(timing(0.5, { paused: true }))]).toEqual(['1 hour left', '1 hour late', 'Waiting']);
    expect([[false, false], [true, false], [false, true], [true, true]].map(([firstReply, resolution]) => missedWords({ firstReply: firstReply!, resolution: resolution! }))).toEqual(['Met', 'First reply late', 'Resolved late', 'Both missed']);
  });
});

describe('Settings › Help desk', () => {
  it('turns what people type into minutes and back', () => {
    expect([clockText(480), clockText(1020), clockText(1440)]).toEqual(['08:00', '17:00', '23:59']);
    expect([clockMinutes('08:00'), clockMinutes('23:59', true), clockMinutes('23:59'), clockMinutes('24:00'), clockMinutes('8')]).toEqual([480, 1440, 1439, null, null]);
    expect([hoursText(240), hoursText(90), hoursText(50)]).toEqual(['4', '1.5', '0.83']);
    expect(['4', '1.5', '1,5', '0', '', '-1', 'two', '1e3'].map(hoursMinutes)).toEqual([240, 90, 90, null, null, null, null, null]);
    expect(weekWords([...Array(5).fill({ opens: 480, closes: 1020 }), null, null])).toBe('45 hours over 5 days a week');
    expect(weekWords(Array(7).fill(null))).toBe('Closed every day');
  });
});

describe('the clock line', () => {
  const req = (id: string, used: number, o: Partial<Timing> = {}) => ({ id, timing: timing(used, o) });
  const timing = (used: number, o: Partial<Timing> = {}): Timing => ({ next: 'resolution', dueAt: null, left: 1, used, paused: false, late: used > 1, ...o });
  it('runs from opened to due, with what is late past the mark and nothing else', () => {
    const l = layoutClockLine([req('a', 0.1, { next: 'first_reply' }), req('b', 0.999), req('c', 1.001), req('d', 7)], { width: 800, gap: 15 });
    expect(l.marks.map((m) => [m.id, m.late, m.answered])).toEqual([['a', false, false], ['b', false, true], ['c', true, true], ['d', true, true]]);
    for (const m of l.marks) expect(m.late ? m.x > l.due : m.x < l.due, m.id).toBe(true);
    expect(l.marks.every((m) => m.x >= l.x0 && m.x <= l.x1 && m.y > 0)).toBe(true);
    expect(l.marks.at(-1)!.x).toBe(l.x1);
    expect(l.ticks.map((t) => t.label)).toEqual(['Opened', 'Half its time', 'Due', 'Twice its time']);
    expect(layoutClockLine([req('a', 0.4)], { width: 800, gap: 15 }).ticks.map((t) => t.label)).toEqual(['Opened', 'Half its time', 'Due']);
  });

  it('leaves room between its labels on a phone', () => {
    expect(layoutClockLine([req('a', 3)], { width: 310, gap: 13 }).ticks.map((t) => t.label)).toEqual(['Opened', 'Due', 'Twice its time']);
  });

  it('stacks requests that stand together, and copes with none, a closed one and five hundred', () => {
    const together = layoutClockLine([req('a', 0.5), req('b', 0.5), req('c', 0.5)], { width: 600, gap: 15 });
    expect(new Set(together.marks.map((m) => m.y)).size).toBe(3);
    expect(layoutClockLine([], { width: 600, gap: 15 }).marks).toEqual([]);
    expect(layoutClockLine([{ id: 'x', timing: null }], { width: 600, gap: 15 }).marks).toEqual([]);
    const many = layoutClockLine(Array.from({ length: 500 }, (_, i) => req(`r${i}`, i / 200)), { width: 700, gap: 13 });
    expect(many.marks).toHaveLength(500);
    expect(many.height).toBeLessThan(120);
    expect([endFor(0), endFor(1.2), endFor(9)]).toEqual([1.25, 1.5, 2]);
  });
});

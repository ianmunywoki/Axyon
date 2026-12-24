import { describe, expect, it } from 'vitest';
import { ageWords, eventWords, mailWords, moveWords, summary, textParts, type RequestEvent } from '@/lib/desk';
import { layoutClockLine, spanFor } from '@/lib/viz/clockLine';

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

  it('counts what is open and what has had no reply', () => {
    const r = (status: 'new' | 'open' | 'resolved' | 'closed', replied: boolean) => ({ status, firstRespondedAt: replied ? ago(1) : null });
    expect(summary([])).toBe('No requests are open.');
    expect(summary([r('new', false), r('open', true), r('resolved', true)])).toBe('Two requests are open. One has had no reply yet.');
    expect(summary([r('open', true)])).toBe('One request is open. Each has had a reply.');
    expect([0, 0.5, 3, 30, 72].map((h) => ageWords(ago(h), NOW))).toEqual(['just now', '30 minutes ago', '3 hours ago', 'yesterday', '3 days ago']);
  });
});

describe('the clock line', () => {
  const req = (id: string, hours: number, replied = false) => ({ id, openedAt: ago(hours), firstRespondedAt: replied ? ago(0) : null });
  it('puts the longest open furthest right, inside the line, and every request once', () => {
    const l = layoutClockLine([req('a', 2), req('b', 100, true), req('c', 24 * 20)], { now: NOW, width: 800, gap: 15 });
    expect(l.span).toBe(30);
    expect(l.marks.map((m) => [m.id, m.answered])).toEqual([['a', false], ['b', true], ['c', false]]);
    expect(l.marks[0]!.x).toBeLessThan(l.marks[1]!.x);
    expect(l.marks.every((m) => m.x >= l.x0 && m.x <= l.x1 && m.y > 0)).toBe(true);
    expect([l.ticks[0]!.label, l.ticks.at(-1)!.label]).toEqual(['Just opened', '30 days']);
  });

  it('leaves room between its labels on a phone', () => {
    const labels = (hours: number, width: number) => layoutClockLine([req('a', hours)], { now: NOW, width, gap: 13 }).ticks.map((t) => t.label);
    expect(labels(5, 310)).toEqual(['Just opened', '12 hours', '24 hours']);
    expect(labels(5, 760)).toHaveLength(5);
    expect(labels(60, 310)).toEqual(['Just opened', '1 day', '2 days', '3 days']);
  });

  it('stacks requests opened together, and copes with none, one and five hundred', () => {
    const together = layoutClockLine([req('a', 1), req('b', 1), req('c', 1)], { now: NOW, width: 600, gap: 15 });
    expect(new Set(together.marks.map((m) => m.y)).size).toBe(3);
    expect(layoutClockLine([], { now: NOW, width: 600, gap: 15 }).marks).toEqual([]);
    expect(layoutClockLine([req('a', -5)], { now: NOW, width: 240, gap: 15 }).marks[0]).toMatchObject({ days: 0 });
    const many = layoutClockLine(Array.from({ length: 500 }, (_, i) => req(`r${i}`, i * 3)), { now: NOW, width: 700, gap: 13 });
    expect(many.marks).toHaveLength(500);
    expect(many.height).toBeLessThan(120);
    expect([spanFor(0), spanFor(8), spanFor(400)]).toEqual([1, 14, 730]);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KEEP_START, KEEP_KINDS } from '../../api/src/services/document-store';
import type { FileKind, Keep } from '../lib/attachments';
import { BACKUP_WORDS, folderPath, GROUPS, KEEP_CHOICE, KEEP_WORDS, keepSentence, keepShort, yearsWord } from '../lib/documents';
import { layoutShelf, tintOf, WEEKS, weekOf, weekWords } from '../lib/viz/shelf';

const now = Date.parse('2026-12-24T09:00:00Z'); // a Thursday
const KINDS: FileKind[] = ['image', 'pdf', 'word', 'excel', 'powerpoint', 'csv', 'text', 'email'];
const file = (id: string, addedAt: string, kind: FileKind = 'pdf') => ({ id, addedAt, kind });

describe('the shelf', () => {
  it('starts each week on Monday in Kenya', () => {
    expect(weekOf('2026-12-24T09:00:00Z')).toBe('2026-12-21');
    expect(weekOf('2026-12-21T00:00:00Z')).toBe('2026-12-21');
    // Sunday 20 December, 23:30 in London, is already Monday in Nairobi.
    expect(weekOf('2026-12-20T20:59:59Z')).toBe('2026-12-14');
    expect(weekOf('2026-12-20T21:00:00Z')).toBe('2026-12-21');
    expect([weekWords('2026-12-21', now), weekWords('2026-12-14', now), weekWords('2026-11-02', now), weekWords('2025-12-29', now)]).toEqual(['This week', 'Last week', 'Week of 2 Nov', 'Week of 29 Dec 2025']);
  });

  it('gives every file of the last year one block, in its own week, standing on the shelf', () => {
    const files = [...Array.from({ length: 7 }, (_, i) => file(`a${i}`, '2026-12-22T10:00:00Z', KINDS[i])), file('b', '2026-06-10T10:00:00Z'), file('old', '2025-01-10T10:00:00Z')];
    for (const width of [300, 760, 1200]) {
      const l = layoutShelf(files, { now, width });
      expect([l.weeks.length, l.shown, l.weeks.at(-1)!.week, l.weeks.at(-1)!.count]).toEqual([WEEKS, 8, '2026-12-21', 7]);
      for (const w of l.weeks) {
        expect(w.blocks).toHaveLength(w.count);
        for (const b of w.blocks) {
          expect(b.y).toBeGreaterThanOrEqual(0);
          expect(b.y + b.h).toBeLessThanOrEqual(l.base + 0.01);
          expect(b.x + b.w).toBeLessThanOrEqual(width);
        }
      }
      for (const m of l.months) expect(m.x).toBeLessThan(width - 20);
    }
  });

  it('keeps to its height however busy a week is, and blocks in proportion', () => {
    const l = layoutShelf([...Array.from({ length: 900 }, (_, i) => file(`x${i}`, '2026-12-22T10:00:00Z')), ...Array.from({ length: 90 }, (_, i) => file(`y${i}`, '2026-12-15T10:00:00Z'))], { now, width: 760 });
    const [busy, less] = [l.weeks.at(-1)!, l.weeks.at(-2)!];
    expect(l.height).toBeLessThan(150);
    expect((l.base - busy.top) / (l.base - less.top)).toBeCloseTo(10);
  });

  it('tints and groups every kind of file', () => {
    for (const k of KINDS) {
      expect(tintOf(k), k).toBeTruthy();
      expect(GROUPS.filter((g) => g.kinds.includes(k)), k).toHaveLength(1);
    }
  });
});

describe('how long a file is kept, in words', () => {
  const keep = (k: Partial<Keep>): Keep => ({ kind: 'general', until: null, hold: false, kept: false, ...k });
  it('says why a file can’t be removed, and until when', () => {
    expect(keepShort(keep({}))).toBeNull();
    expect(keepSentence(keep({}))).toBe('This file can be removed at any time.');
    const tax = keep({ kind: 'tax_record', until: '2033-12-24', kept: true });
    expect([keepShort(tax), keepSentence(tax)]).toEqual(['Until 24 Dec 2033', 'Kept as a tax record. It can’t be removed before 24 Dec 2033.']);
    expect(keepShort(keep({ kind: 'contract', kept: true }))).toBe('Until it ends');
    expect(keepShort(keep({ kind: 'hr', kept: true }))).toBe('Until they leave');
    expect(keepSentence({ ...tax, hold: true })).toMatch(/^On hold: this file can’t be removed .* it stays until 24 Dec 2033\.$/);
    expect(keepSentence(keep({ kind: 'contract', until: '2020-01-01' }))).toMatch(/can be removed now/);
  });
  it('has words for every kind the API knows', () => {
    for (const k of KEEP_KINDS) expect([KEEP_WORDS[k].title, KEEP_CHOICE[k], yearsWord(KEEP_START[k])].every(Boolean), k).toBe(true);
    expect([yearsWord(null), yearsWord(1), yearsWord(7)]).toEqual(['No set time', '1 year', '7 years']);
  });
  it('L5: says how long a deleted file can stay in backups, by the backups’ own figures', () => {
    const script = readFileSync(new URL('../../../deploy/backup.sh', import.meta.url), 'utf8');
    const weeks = Number(/BACKUP_KEEP_WEEKLY (\d+)\)/.exec(script)![1]);
    const days = Number(/BACKUP_KEEP_DAILY (\d+)\)/.exec(script)![1]);
    // "About two months": change the words with the figures.
    expect(Math.max(weeks * 7, days)).toBe(56);
    expect(BACKUP_WORDS).toMatch(/backups until those expire: about two months, or longer in any backup made by hand or kept elsewhere/);
    for (const page of ['FileMistakes', 'FileSpaceCard']) {
      const text = readFileSync(new URL(`../components/${page}.tsx`, import.meta.url), 'utf8');
      expect(text, page).toContain('{BACKUP_WORDS}');
      expect(text, page).not.toMatch(/for good/);
    }
  });
  it('names a folder with those above it', () => {
    expect(folderPath([{ id: 'a', name: 'Contracts', parentId: null }, { id: 'b', name: '2026', parentId: 'a' }], 'b')).toBe('Contracts › 2026');
  });
});

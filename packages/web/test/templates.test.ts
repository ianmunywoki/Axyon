import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FIELDS, KINDS, SOURCES, STARTERS } from '../../api/src/services/doc-fields';
import { AREA_WORDS, BLOCK_WORDS, bytesOf, emptyBlock, fromWords, insertField, KIND_WORDS, listWords, moveBlock, NOT_REVIEWED, withExamples } from '../lib/templates';

describe('templates', () => {
  it('have words for every kind, part and area the API knows', () => {
    expect(Object.keys(KIND_WORDS).sort()).toEqual([...KINDS].sort());
    expect(Object.keys(AREA_WORDS).sort()).toEqual([...new Set(FIELDS.map((f) => f.area))].sort());
    for (const s of STARTERS) for (const b of s.blocks) expect(BLOCK_WORDS[b.type], b.type).toBeTruthy();
    for (const type of Object.keys(BLOCK_WORDS) as (keyof typeof BLOCK_WORDS)[]) expect(emptyBlock(type).type).toBe(type);
    expect(fromWords(Object.values(SOURCES).map((s) => s.type))).toBe('a client, a quote, a deal and a project');
    expect([fromWords([]), fromWords(['quote']), listWords(['a', 'b'])]).toEqual(['Nothing else', 'a quote', 'a and b']);
  });

  it('read with examples, and take a field where the cursor is', () => {
    expect(withExamples('Dear {{ client.contact_name }}, {{nothing.here}}', FIELDS)).toBe('Dear Wanjirũ Kamau, {{nothing.here}}');
    expect(insertField('Dear X, hello', 5, 6, 'client.name')).toEqual({ text: 'Dear {{client.name}}, hello', at: 20 });
    expect([moveBlock(['a', 'b', 'c'], 0, 1), moveBlock(['a', 'b'], 0, -1), moveBlock(['a', 'b'], 1, 2)]).toEqual([['b', 'a', 'c'], ['a', 'b'], ['a', 'b']]);
    expect([...bytesOf(Buffer.from([0, 255, 37]).toString('base64'))]).toEqual([0, 255, 37]);
  });

  it('ship no legal wording: a contract and an NDA start with parts to write, and no term of their own', () => {
    for (const s of STARTERS.filter((x) => x.kind === 'contract' || x.kind === 'nda')) {
      const said = s.blocks.flatMap((b) => (b.type === 'paragraph' ? [b.text] : []));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/^This agreement is made on/);
      expect(s.blocks.filter((b) => b.type === 'gap').length).toBeGreaterThanOrEqual(4);
    }
    expect(JSON.stringify(STARTERS)).not.toMatch(/shall|hereby|indemnif|liab|binding|warrant|RADD/i);
  });

  it('print the advocate’s mark nowhere the document is drawn', () => {
    for (const file of ['../../api/src/pdf-worker.ts', '../../api/src/services/doc-fields.ts']) expect(readFileSync(new URL(file, import.meta.url), 'utf8')).not.toContain(NOT_REVIEWED);
  });
});

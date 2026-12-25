import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRESETS } from '@axyon/ledger';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.js';
import { CATALOGUE, needsOf } from '../src/services/report-catalogue.js';
import { compile, compileChoices, compileMay, compileNames, datesOf, readReport, REPORT_CAPS, type Definition } from '../src/services/report-compiler.js';
import { Fixed, fixed, Sentence } from '../src/services/report-sql.js';
import { reportSlots } from '../src/services/report-slots.js';
import { EDITABLE_GRANTS, MODULES } from '../src/services/permissions.js';
import { random } from '../../ledger/test/histories.js';

/** The report builder's compiler: it takes choices and never SQL, and its text never shows a value. */
const TODAY = '2026-12-10';
const base = (over: object = {}) => ({ dataset: 'invoices', groupBy: ['client'], measures: ['after_credits'], filters: [], period: { preset: 'this_year' }, compare: 'none', sort: null, top: null, ...over });
const refused = (input: unknown): string | null => { try { readReport(input); return null; } catch (e) { if (!(e instanceof ApiError)) throw e; return e.code; } };
const said = (input: unknown): string => { try { readReport(input); return ''; } catch (e) { return JSON.stringify([(e as ApiError).message, (e as ApiError).details ?? null]); } };

/** What people have tried on other systems, and a few for this one. */
const HOSTILE = ["'; drop table invoices; --", '1 or 1=1', "x' union select password_hash from user_credentials --", '$1', '$$x$$', 'x.net_minor', 'report_ledger', '*', '/* */', '\\', "\\'", '%', '_', ')', '(select 1)', 'client; select 1',
  '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'client ', ' client', 'CLIENT', 'ｃlient', 'сlient', '\u202eclient', '${x}', '{{x}}', 'null', 'undefined', ''];

/** Made-up reports: any shape the list allows, with values from `v`. */
function madeUp(r: ReturnType<typeof random>, v: () => string): Definition {
  const set = r.pick([...CATALOGUE.values()]);
  const some = <T,>(xs: T[], lo: number, hi: number) => { const pool = [...xs]; const out: T[] = []; for (let n = r.int(lo, Math.min(hi, xs.length)); n > 0; n--) out.push(pool.splice(r.int(0, pool.length - 1), 1)[0]!); return out; };
  const groupBy = some([...set.fields.keys()], 0, 3);
  const measures = some([...set.measures.keys()], 1, 5);
  const filters = Array.from({ length: r.int(0, 4) }, () => {
    const f = r.pick([...set.fields.values()].filter((x) => !x.month));
    const op = r.pick(['is', 'is_not', 'one_of', 'is_empty'] as const);
    const value = () => (f.codes ? r.pick([...f.codes.keys()]) : v());
    return { field: f.key, op, ...(op === 'is_empty' ? {} : { value: op === 'one_of' ? Array.from({ length: r.int(1, 8) }, value) : value() }) };
  });
  // What adds up only within one item is asked for by item.
  const within = measures.map((k) => set.measures.get(k)!.within).find((x) => x);
  if (within && !groupBy.includes(within)) groupBy.splice(0, 1, within);
  const all = r.chance(0.1);
  const period = all ? { preset: 'all' as const } : r.chance(0.3) ? { from: '2026-02-03', to: r.pick(['2026-02-03', '2026-11-30']) } : { preset: r.pick(PRESETS.filter((p) => p.value !== 'custom')).value as 'this_year' };
  const shown = [...groupBy, ...measures];
  return { dataset: set.key, groupBy, measures, filters, period, compare: all ? 'none' : r.pick(['none', 'previous', 'last_year'] as const), sort: r.chance(0.5) ? { by: r.pick(shown), direction: r.pick(['up', 'down'] as const) } : null, top: groupBy.length && r.chance(0.3) ? r.int(1, 500) : null };
}

describe('the text of a report’s SQL', () => {
  it('is the same, byte for byte, whatever the values are and however many: 2,000 made-up reports', () => {
    const shapes = new Set<string>();
    for (let seed = 1; seed <= 2_000; seed++) {
      let n = 0;
      const plain = madeUp(random(seed), () => `value ${++n}`);
      const report = readReport(plain);
      const one = compile(report, datesOf(plain, TODAY), 500);
      // The same shape with every value changed: hostile text for text, other dates, another limit, longer lists.
      const other: Definition = { ...plain, top: plain.top && 7,
        filters: plain.filters.map((f, i) => {
          const codes = CATALOGUE.get(plain.dataset)!.fields.get(f.field)!.codes;
          const swap = (k: number) => (codes ? [...codes.keys()][k % codes.size]! : HOSTILE[(seed + i + k) % (HOSTILE.length - 1)]!);
          return { ...f, ...(f.op === 'is_empty' ? {} : { value: Array.isArray(f.value) ? Array.from({ length: 50 }, (_, k) => swap(k)) : swap(0) }) };
        }) };
      const two = compile(readReport(other), datesOf(other, '2024-03-31'), 3);
      expect(two.text, JSON.stringify(plain)).toBe(one.text);
      // As many places as values, each once, in order; and nothing typed is in the text.
      expect([...one.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]))).toEqual(one.values.map((_, i) => i + 1));
      for (const s of [one, two]) for (const v of s.values.flat()) if (typeof v === 'string' && v.length > 5 && (HOSTILE.includes(v) || v.startsWith('value')) && !/^\d{4}-|^x\.net_minor$|^report_ledger$|^client$/i.test(v)) expect(s.text.includes(v), v).toBe(false);
      expect(one.text).not.toContain('value ');
      expect(one.text).not.toMatch(/;|--|\/\*/);
      shapes.add(one.text);
    }
    expect(shapes.size).toBeGreaterThan(1_500);
  });

  it('is made in one file, from pieces nothing can be put into', () => {
    // `fixed` takes no value, and nothing else makes a piece.
    const v = 'x';
    expect(() => (fixed as unknown as (s: TemplateStringsArray, ...x: unknown[]) => Fixed)`select ${v}`).toThrow();
    expect(() => (fixed as unknown as (s: unknown) => Fixed)('select 1')).toThrow();
    expect(() => (fixed as unknown as (s: unknown) => Fixed)(['select 1'])).toThrow();
    expect(() => (fixed as unknown as (s: unknown) => Fixed)(Object.assign(['select 1'], { raw: ['select 1'] }))).toThrow();
    expect(() => new (Fixed as unknown as new (k: unknown, t: string) => Fixed)(Symbol('made here'), 'select 1')).toThrow();
    for (const not of ['select 1', { text: 'select 1' }, Object.create(Fixed.prototype), null]) expect(() => new Sentence().add(not as unknown as Fixed)).toThrow();
    const dir = fileURLToPath(new URL('../src/', import.meta.url));
    const src = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => [f.replaceAll('\\', '/'), readFileSync(dir + f, 'utf8')] as const);
    expect(src.filter(([, t]) => /new Fixed\(/.test(t)).map(([f]) => f)).toEqual(['services/report-sql.ts']);
    // Work in the reports role is asked for in one place, and its SQL is a Sentence.
    expect(src.filter(([, t]) => /run\(\s*'axyon_reports'/.test(t)).map(([f]) => f)).toEqual(['services/built-reports.ts']);
    const service = src.find(([f]) => f === 'services/built-reports.ts')![1];
    const viewer = service.slice(service.indexOf('async function asViewer'), service.indexOf('\n}\n', service.indexOf('async function asViewer')));
    expect([...viewer.matchAll(/sql\.query/g)]).toHaveLength(1);
    expect(viewer).toContain('sql.query<R>(s.text, [...s.values])');
    // A tag with a value in it would not compile; nor is one hidden from the compiler.
    for (const [f, t] of src) for (const m of t.matchAll(/fixed`([^`]*)`/g)) expect(m[1], f).not.toContain('${');
    for (const f of ['services/report-catalogue.ts', 'services/report-compiler.ts', 'services/report-sql.ts', 'services/built-reports.ts']) expect(src.find(([n]) => n === f)![1], f).not.toMatch(/as any|as unknown as|@ts-/);
  });
});

describe('a name that isn’t on the list', () => {
  it('is refused in every slot, and never said back', () => {
    for (const x of HOSTILE) {
      for (const input of [base({ dataset: x }), base({ groupBy: [x] }), base({ groupBy: ['client', x] }), base({ measures: [x] }), base({ filters: [{ field: x, op: 'is', value: 'a' }] }), base({ filters: [{ field: 'client', op: x, value: 'a' }] }),
        base({ filters: [{ field: 'status', op: 'is', value: x }] }), base({ filters: [{ field: 'status', op: 'one_of', value: ['paid', x] }] }), base({ sort: { by: x, direction: 'up' } }), base({ sort: { by: 'client', direction: x } }),
        base({ period: { preset: x } }), base({ period: { from: x, to: '2026-01-01' } }), base({ compare: x }), base({ top: x })]) {
        expect(refused(input), JSON.stringify(input)).toMatch(/^(NOT_IN_CATALOGUE|INVALID_REPORT)$/);
        if (x.length > 8) expect(said(input)).not.toContain(x);
      }
      // As a value to look for, it is a parameter.
      if (x) {
        const s = compile(readReport(base({ filters: [{ field: 'client', op: 'is', value: x }] })), datesOf(base() as Definition, TODAY), 5);
        expect(s.values).toContain(x);
      }
    }
  });
  it('and nothing but the choices is taken: another key, another kind of value, more than allowed, the same twice', () => {
    const none = [null, 1, 'x', [], [base()], {}, { ...base(), sql: 'select 1' }, { ...base(), owner: 'x' }, JSON.parse(`{"__proto__": {"x": 1}, "dataset": "invoices", "measures": ["net"], "period": {"preset": "all"}}`),
      base({ groupBy: 'client' }), base({ groupBy: { 0: 'client', length: 1 } }), base({ groupBy: [['client']] }), base({ groupBy: ['client', 'client'] }), base({ groupBy: ['client', 'month', 'status', 'currency'] }),
      base({ measures: [] }), base({ measures: ['net', 'net'] }), base({ measures: ['net', 'vat', 'gross', 'count', 'owed', 'credited'] }), base({ measures: undefined }),
      base({ filters: [{ field: 'client', op: 'is' }] }), base({ filters: [{ field: 'client', op: 'is', value: ['a'] }] }), base({ filters: [{ field: 'client', op: 'is', value: 5 }] }), base({ filters: [{ field: 'client', op: 'is', value: { a: 1 } }] }),
      base({ filters: [{ field: 'client', op: 'one_of', value: [] }] }), base({ filters: [{ field: 'client', op: 'one_of', value: Array(51).fill('a') }] }), base({ filters: [{ field: 'client', op: 'one_of', value: [['a']] }] }),
      base({ filters: [{ field: 'client', op: 'is_empty', value: 'a' }] }), base({ filters: [{ field: 'client', op: 'is', value: 'a', or: 1 }] }), base({ filters: Array(11).fill({ field: 'client', op: 'is_empty' }) }), base({ filters: [{ field: 'month', op: 'is', value: '2026-01' }] }),
      base({ filters: [{ field: 'client', op: 'is', value: 'a'.repeat(121) }] }), base({ filters: [{ field: 'client', op: 'is', value: 'a\u0000b' }] }), base({ filters: [{ field: 'client', op: 'is', value: 'a\nb' }] }), base({ filters: [{ field: 'client', op: 'is', value: '\ud800' }] }),
      base({ period: { preset: 'custom' } }), base({ period: { preset: 'all', from: '2026-01-01', to: '2026-01-02' } }), base({ period: { from: '2026-01-02', to: '2026-01-01' } }), base({ period: { from: '2026-02-30', to: '2026-03-01' } }), base({ period: { from: '2026-1-1', to: '2026-03-01' } }),
      base({ period: { from: '2021-01-01', to: '2026-01-01' } }), base({ period: { from: '0001-01-01', to: '0002-01-01' } }), base({ period: {} }), base({ period: { preset: 'all' }, compare: 'last_year' }),
      base({ sort: { by: 'status', direction: 'up' } }), base({ sort: { by: 'client' } }), base({ sort: 'client' }), base({ top: 0 }), base({ top: 501 }), base({ top: 1.5 }), base({ top: '5' }), base({ top: NaN }), base({ groupBy: [], top: 5 })];
    for (const x of none) expect(refused(x), JSON.stringify(x)).toMatch(/^(NOT_IN_CATALOGUE|INVALID_REPORT)$/);
    const yes = [base(), base({ groupBy: ['client', 'month', 'status'] }), base({ measures: ['net', 'vat', 'gross', 'count', 'owed'] }), base({ filters: Array(10).fill({ field: 'client', op: 'is_empty' }) }), base({ filters: [{ field: 'client', op: 'one_of', value: Array(50).fill('a') }] }),
      base({ filters: [{ field: 'client', op: 'is', value: 'a'.repeat(120) }] }), base({ period: { from: '2021-01-02', to: '2026-01-01' } }), base({ period: { from: '2024-02-29', to: '2024-02-29' } }), base({ top: 500 }), base({ top: 1 }), base({ period: { preset: 'all' } }), { dataset: 'invoices', measures: ['net'], period: { preset: 'this_month' } }];
    for (const x of yes) expect(refused(x), JSON.stringify(x)).toBeNull();
  });
  it('keeps what was read: reading it again gives the same, and nothing that was sent beside it', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const d = madeUp(random(seed), () => 'v');
      const read = readReport(d).definition;
      expect(readReport(JSON.parse(JSON.stringify(read))).definition).toEqual(read);
    }
  });
});

describe('the days a report covers', () => {
  const dates = (over: object, today = TODAY) => { const d = readReport(base(over)).definition; return datesOf(d, today); };
  it('are the fixed reports’ own, compared the same way', () => {
    expect(dates({ period: { preset: 'this_year' } })).toEqual({ from: '2026-01-01', to: TODAY, compare: null });
    expect(dates({ period: { preset: 'this_month' }, compare: 'previous' })).toEqual({ from: '2026-12-01', to: TODAY, compare: { from: '2026-11-01', to: '2026-11-10' } });
    expect(dates({ period: { preset: 'last_quarter' }, compare: 'last_year' })).toEqual({ from: '2026-07-01', to: '2026-09-30', compare: { from: '2025-07-01', to: '2025-09-30' } });
    expect(dates({ period: { from: '2026-03-01', to: '2026-04-30' }, compare: 'previous' }).compare).toEqual({ from: '2026-01-01', to: '2026-02-28' });
    expect(dates({ period: { from: '2026-03-05', to: '2026-03-14' }, compare: 'previous' }).compare).toEqual({ from: '2026-02-23', to: '2026-03-04' });
    expect(dates({ period: { preset: 'this_month' } }, '2027-01-01')).toEqual({ from: '2027-01-01', to: '2027-01-01', compare: null });
  });
});

describe('the catalogue', () => {
  const all = [...CATALOGUE.values()];
  it('asks for grants there are, and for each column at least what the page that shows it asks', () => {
    for (const s of all) {
      for (const c of [...s.fields.values(), ...s.measures.values()]) {
        const needs = needsOf(s, [c]);
        for (const n of needs) { const [m, a] = n.split(':') as [(typeof MODULES)[number], 'view']; expect(EDITABLE_GRANTS[m], n).toContain(a); }
        expect(needs, `${s.key} ${c.key}`).toContain(c.shown.needs);
        expect(c.words.length > 1 && c.about.endsWith('.'), `${s.key} ${c.key}`).toBe(true);
      }
      expect(s.fields.has(s.start.groupBy) && s.measures.has(s.start.measure), s.key).toBe(true);
      expect([...s.fields.values()].filter((f) => f.month), s.key).toHaveLength(1);
    }
  });
  it('asks for a column’s grant wherever it is used, a filter included', () => {
    const needs = (o: object) => readReport({ dataset: 'ledger', measures: ['net'], period: { preset: 'all' }, ...o }).needs;
    expect(needs({})).toEqual(['reports:view']);
    expect(needs({ groupBy: ['claimed_by'] })).toContain('claims:view');
    expect(needs({ filters: [{ field: 'claimed_by', op: 'is_empty' }] })).toContain('claims:view');
  });
  it('adds up a quantity only for one item at a time', () => {
    const ask = (o: object) => () => readReport({ dataset: 'stock', measures: ['value', 'quantity'], period: { preset: 'all' }, ...o });
    for (const o of [{}, { groupBy: ['kind'] }, { filters: [{ field: 'item', op: 'is_not', value: 'a' }] }, { filters: [{ field: 'item', op: 'one_of', value: ['a', 'b'] }] }, { filters: [{ field: 'item', op: 'is_empty' }] }]) expect(ask(o), JSON.stringify(o)).toThrow(/one thing at a time/);
    for (const o of [{ groupBy: ['kind', 'item'] }, { filters: [{ field: 'item', op: 'is', value: 'a' }] }, { groupBy: ['month'], filters: [{ field: 'item', op: 'one_of', value: ['a'] }] }]) expect(ask(o), JSON.stringify(o)).not.toThrow();
  });
  it('writes its other questions with parameters too', () => {
    for (const s of all) for (const f of s.fields.values()) {
      if (f.month) continue;
      const [a, b] = [compileChoices(s, f, null, 51), compileChoices(s, f, "%'; drop%", 2)];
      expect(a.text).toBe(b.text);
      expect(compileNames(s, f, ['x']).text).toBe(compileNames(s, f, HOSTILE).text);
    }
    expect(compileMay(['reports:view']).text).toBe(compileMay(['reports:view', 'bills:view']).text);
    expect(REPORT_CAPS.groups).toBe(5_000);
  });
});

describe('turns', () => {
  const later = () => { let done!: () => void; const p = new Promise<void>((r) => { done = r; }); return { p, done }; };
  it('gives each person one report at a time and the server a few, and a turn always comes back', async () => {
    const slots = reportSlots(2, 60);
    const [a, b, c] = [later(), later(), later()];
    const order: string[] = [];
    const run = (who: string | null, name: string, w: { p: Promise<void> }) => slots.run(who, async () => { order.push(name); await w.p; return name; });
    const one = run('ann', 'a1', a);
    const two = run('ann', 'a2', later());
    const other = run('ben', 'b1', b);
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['a1', 'b1']);
    // Ann's second waits for her first, not for a free place, and gives up in words.
    await expect(two).rejects.toMatchObject({ status: 429 });
    const third = run('cat', 'c1', c);
    await expect(third).rejects.toMatchObject({ status: 503, code: 'BUSY' });
    const waiting = run('cat', 'c2', c);
    a.done(); await one;
    c.done();
    expect(await waiting).toBe('c2');
    b.done(); await other;
    // One that fails gives its place back.
    await expect(slots.run('ann', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await slots.run('ann', async () => 'ok')).toBe('ok');
  });
  it('doesn’t let one person’s queue hold up another, and refuses a long one', async () => {
    const slots = reportSlots(2, 200);
    const w = later();
    const first = slots.run('ann', () => w.p);
    const queue = Array.from({ length: 5 }, () => slots.run('ann', async () => 1));
    await expect(slots.run('ann', async () => 1)).rejects.toMatchObject({ status: 429 });
    expect(await slots.run('ben', async () => 'ben')).toBe('ben');
    w.done(); await first;
    expect(await Promise.all(queue)).toEqual([1, 1, 1, 1, 1]);
  });
});

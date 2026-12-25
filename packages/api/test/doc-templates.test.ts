import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { formatMoney as pageMoney } from '@/lib/money';
import { withExamples } from '@/lib/templates';
import { FIELDS, STARTERS } from '../src/services/doc-fields.js';
import { BLANK, fillBlocks, inOrder } from '../src/services/doc-merge.js';
import { cleanBlocks, cleanText, oneLine } from '../src/services/doc-templates.js';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';
import { flat, pdfPages } from './pdf-text.js';

// Documents, part 2 (DOC-2, migration doc_templates): templates, their fields, and documents made from them. Each
// rule in the API and, by plain SQL as the app's own database role, in the database. The migrations run as
// an ordinary owner, as in production.

/** As a page writes it. It keeps KES and its figure on one line with a space that doesn't break; a PDF's words are read back with plain ones. */
const formatMoney = (cents: number) => pageMoney(cents).replace(/[\u00a0\u202f]/g, ' ');

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
type C = Pick<Co, 'c'>;
let A: Co;
let B: Co;
let base: string;
let client: string;
let other: string;
let quote: string;
let deal: string;
let project: string;
const who: Record<string, Mem> = {};
const NONE = '00000000-0000-4000-8000-000000000000';
const kenya = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
const code = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body?.error?.code];
const sql = (user: string, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));
const p = (text: string) => ({ type: 'paragraph', text });

const ok = async (url: string, body: object, m: C = A) => {
  const res = await m.c.post(`${base}${url}`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
let n = 0;
const template = async (blocks: object[], kind = 'letter', name = `T${++n}`) => (await ok('/doc-templates', { kind, name, blocks })) as { id: string; version: number; versionId: string };
const preview = (m: C, body: object) => m.c.post(`${base}/made-documents/preview`, body);
const make = (m: C, body: object) => m.c.post(`${base}/made-documents`, body);
/** Look at a document, then make it. */
async function made(m: C, body: object, on: object, more: object = {}) {
  const look = await preview(m, body);
  expect(look.status, JSON.stringify(look.body)).toBe(200);
  const res = await make(m, { ...body, on, fingerprint: look.body.fingerprint, ...more });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { ...res.body, shown: Buffer.from(look.body.pdf, 'base64') } as { id: string; file: { id: string; name: string }; shown: Buffer };
}
const words = async (pdfBase64: string) => flat(await pdfPages(Buffer.from(pdfBase64, 'base64')));
const seesFile = async (m: C, id: string) => (await m.c.get(`${base}/attachments/${id}/file`)).status === 200;

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Works Limited');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  for (const [name, grants] of Object.entries({ Writer: ['documents:view', 'documents:create', 'documents:edit'], Clerk: ['documents:view', 'documents:create', 'clients:view'] })) {
    const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, split_part($3, ':', 1), split_part($3, ':', 2))`, [A.companyId, rows[0]!.id, g]);
  }
  for (const role of ['Accountant', 'Billing', 'Viewer', 'Employee', 'Sales', 'Support agent', 'Project manager', 'Writer', 'Clerk']) who[role] = await member(kit, A.companyId, `${role.toLowerCase().replace(' ', '.')}@duka.example`, role);
  client = (await ok('/clients', { name: 'Wanjirũ & Sons <Kilima> Ltd', kraPin: 'P051000001A', email: 'a@kilima.example', address: 'Moi Avenue\nMombasa' })).id;
  other = (await ok('/clients', { name: 'Other Client Ltd', kraPin: 'P051000002B' })).id;
  quote = (await ok('/quotes', { clientId: client, issueDate: kenya(), lines: [{ ...line('Cabling for the Kisumu branch', 1_234_567_89), quantity: 2.5 }, { ...line('Survey', 333_33), vat: 'exempt' }] })).id;
  const stages = (await A.c.get(`${base}/crm/pipeline`)).body.stages as { id: string }[];
  deal = (await ok('/crm/deals', { title: 'Kisumu network', clientId: client, value: 500_000_00, stageId: stages[0]!.id })).id;
  project = (await ok('/projects', { name: 'Kisumu fit-out', clientId: client, status: 'active' })).id;
}, 180_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('the fields', () => {
  it('are one closed list, the same in the API and the database', async () => {
    for (const f of FIELDS) expect((await kit.pg.query<{ a: string }>(`select doc_field_area($1) as a`, [f.key])).rows[0]!.a, f.key).toBe(f.area);
    const { rows } = await kit.pg.query<{ src: string }>(`select prosrc as src from pg_proc where proname = 'doc_field_area'`);
    expect([...rows[0]!.src.matchAll(/'([a-z]+\.[a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(FIELDS.map((f) => f.key).sort());
  });

  it('refuse one outside the list, or braces with none, in the API and by SQL', async () => {
    for (const text of ['{{client.secret}}', '{{users.password}}', 'a {{ b', 'a }} b', '{{}}', '{{client.name', '{{quote.lines}}', '{{{{client.name}}}}']) {
      expect(code(await A.c.post(`${base}/doc-templates`, { kind: 'letter', name: 'Bad', blocks: [p(text)] })), text).toEqual([400, 'UNKNOWN_FIELD']);
    }
    const t = await template([p('Hi {{ client.name }}')]);
    expect((await A.c.get(`${base}/doc-templates/${t.id}`)).body.blocks).toEqual([p('Hi {{client.name}}')]);
    const add = (blocks: unknown) => sql(A.userId, `insert into doc_template_versions (id, company_id, template_id, blocks, created_by) values (gen_random_uuid(), $1, $2, $3::jsonb, $4)`, [A.companyId, t.id, JSON.stringify(blocks), A.userId]);
    for (const blocks of [[p('{{client.secret}}')], [p('{{ client.name }}')], [p('{{x')], [{ type: 'html', text: '<b>' }], ['text'], [{ type: 'signature', party: 'me' }], [], {}]) expect((await add(blocks))?.code, JSON.stringify(blocks)).toMatch(/^(23514|22023)$/);
  });

  it('are filled once, in one pass, and what a record says is only text', () => {
    const { blocks, missing } = fillBlocks([
      { type: 'paragraph', text: '{{client.name}} / {{client.email}} / {{client.name}}' }, { type: 'heading', level: 1, text: '{{client.address}}' }, { type: 'ask', text: 'What?' },
    ], { 'client.name': '{{quote.total}} $& $1 {{client.email}}', 'client.email': null, 'client.address': 'One\nTwo' }, ['{{quote.total}}\n\nTwo'], null);
    expect(blocks).toEqual([
      { type: 'paragraph', text: `{{quote.total}} $& $1 {{client.email}} / ${BLANK} / {{quote.total}} $& $1 {{client.email}}` },
      { type: 'heading', level: 1, text: 'One, Two' }, { type: 'paragraph', text: '{{quote.total}}' }, { type: 'paragraph', text: 'Two' },
    ]);
    // An amount keeps the page's space, which never breaks over a line; a record's own is a plain one.
    expect(fillBlocks([{ type: 'paragraph', text: '{{quote.total}} {{quote.notes}}' }], { 'quote.total': pageMoney(100_00), 'quote.notes': pageMoney(5_00) }, [], null).blocks).toEqual([{ type: 'paragraph', text: 'KES\u00a0100.00 KES 5.00' }]);
    expect(missing).toEqual([{ field: 'client.email', label: 'The client’s email' }]);
    expect(() => fillBlocks(Array.from({ length: 300 }, () => ({ type: 'paragraph' as const, text: '{{client.name}}'.repeat(500) })), { 'client.name': 'x'.repeat(200) }, [], null)).toThrow(/too long/);
    // Letters that hide or turn text round, control characters and half letters never reach a document.
    expect(cleanText('a\u202Eb\u200B\u0000c\r\nd\u2028e\u00AD\uD800f\n\n\n\ng\tW\u0061\u0303')).toBe('ab c\nd\nef\n\ng W\u00E3');
    expect(inOrder({ b: 1, a: [{ d: null, c: 'x' }], e: undefined })).toBe('{"a":[{"c":"x","d":null}],"b":1}');
  });
});

describe('text of any shape', () => {
  it('is read in time that grows with its length, never faster (review H1)', () => {
    const n = 100_000;
    const sp = ' '.repeat(n);
    const shapes = [`{{${sp}{`, `{{${sp}x`, '{{'.repeat(n / 2), '{{a '.repeat(n / 4), `${sp}x`, `${sp}\n`.repeat(3), '\n'.repeat(n), ' \n'.repeat(n / 2), 'x'.repeat(n), `${'x'.repeat(59)} `.repeat(n / 60), 'a\u0301\u0316'.repeat(n / 3), '\u0301\u0316'.repeat(n / 2), '\ud800'.repeat(n), '}'.repeat(n), '9'.repeat(n), '.'.repeat(n)];
    const slowest = (work: (t: string) => unknown) => Math.max(...shapes.map((t) => { const from = performance.now(); try { work(t); } catch { /* refused */ } return performance.now() - from; }));
    expect(slowest(cleanText)).toBeLessThan(1500);
    expect(slowest(oneLine)).toBeLessThan(1500);
    // The review's own case, at its full length, and as many of them as a request can hold.
    expect(slowest((t) => cleanBlocks(Array.from({ length: 60 }, () => ({ type: 'paragraph', text: t.slice(0, 8000) }))))).toBeLessThan(1500);
    expect(slowest((t) => fillBlocks([{ type: 'paragraph', text: t }], {}, [], null))).toBeLessThan(1500);
    expect(slowest((t) => fillBlocks([{ type: 'paragraph', text: '{{client.name}}' }], { 'client.name': t }, [], null))).toBeLessThan(1500);
    expect(slowest((t) => withExamples(t, FIELDS))).toBeLessThan(1500);
    expect(cleanText('a\u0301\u0323 Ng\u0303\u0303')).toBe('a\u0301\u0323 Ng\u0303\u0303'.normalize('NFC'));
    // Cleaned twice is cleaned once, so a template saved unchanged makes no new version (N4).
    const odd = ['a' + '\u0301\u200d'.repeat(30), 'a' + '\u0301\ufe0f\u0316'.repeat(9), '\u0958' + '\u0301'.repeat(12), 'e\ud800\u0301', '\u1100\u200b\u1161', 'a\u0000\u0301', ...shapes.map((t) => t.slice(0, 5000))];
    for (const t of odd) for (const clean of [cleanText, oneLine]) expect(clean(clean(t))).toBe(clean(t));
    expect(cleanBlocks([{ type: 'paragraph', text: `a {{${' '.repeat(3000)}client.name }}` }])).toEqual([p('a {{client.name}}')]);
  });
});

describe('templates', () => {
  it('are seen with documents:view and changed with documents:edit, in the API and the database', async () => {
    const t = await template([p('Habari')]);
    const insert = `insert into doc_templates (id, company_id, kind, name, created_by) values (gen_random_uuid(), $1, 'letter', $2, $3)`;
    const version = `insert into doc_template_versions (id, company_id, template_id, blocks, created_by) values (gen_random_uuid(), $1, $2, '[{"type":"page_break"}]', $3)`;
    for (const [role, sees, edits] of [['Viewer', true, false], ['Accountant', true, false], ['Employee', false, false], ['Writer', true, true]] as const) {
      const m = who[role]!;
      for (const url of ['/doc-templates', '/doc-templates/fields', `/doc-templates/${t.id}`, '/made-documents']) expect((await m.c.get(`${base}${url}`)).status, `${role} ${url}`).toBe(sees ? 200 : 403);
      expect((await m.c.post(`${base}/doc-templates`, { kind: 'letter', name: `By ${role}`, blocks: [p('x')] })).status, role).toBe(edits ? 201 : 403);
      expect((await m.c.put(`${base}/doc-templates/${NONE}`, { name: 'x' })).status, role).toBe(edits ? 404 : 403);
      expect((await m.c.post(`${base}/doc-templates/${t.id}/archive`)).status, role).toBe(edits ? 200 : 403);
      expect((await m.c.post(`${base}/doc-templates/${t.id}/restore`)).status, role).toBe(edits ? 200 : 403);
      expect((await sql(m.id, insert, [A.companyId, `SQL ${role}`, m.id]))?.code ?? 'let in', role).toBe(edits ? 'let in' : '42501');
      expect((await sql(m.id, version, [A.companyId, t.id, m.id]))?.code ?? 'let in', role).toBe(edits ? 'let in' : '42501');
      expect((await sql(m.id, `update doc_templates set name = 'Sly ${role}' where id = $1`, [t.id]))?.code ?? 'let in', role).toBe(edits ? 'let in' : '42501');
    }
    // Never in someone else's name, and nobody's kind or maker changes.
    expect((await sql(who.Writer!.id, insert, [A.companyId, 'x', A.userId]))?.code).toBe('42501');
    expect((await sql(who.Writer!.id, version, [A.companyId, t.id, A.userId]))?.code).toBe('42501');
    expect((await sql(A.userId, `update doc_templates set kind = 'nda' where id = $1`, [t.id]))?.code).toBe('42501');
    expect((await sql(A.userId, `delete from doc_templates where id = $1`, [t.id]))?.code).toBe('42501');
    // Another company.
    expect((await B.c.get(`${B.base}/doc-templates/${t.id}`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/doc-templates`)).body.templates).toEqual([]);
    expect((await sql(B.userId, version, [B.companyId, t.id, B.userId], B.companyId))?.code).toBe('23514');
    expect((await sql(B.userId, version, [A.companyId, t.id, B.userId], B.companyId))?.code).toMatch(/42501|23514/);
  });

  it('add a version for each change, and no version ever changes', async () => {
    const t = await template([p('One')]);
    const put = (body: object) => A.c.put(`${base}/doc-templates/${t.id}`, body);
    expect((await put({ blocks: [p('One')], from: 1 })).body.version).toBe(1);
    expect((await put({ name: 'Renamed one' })).body).toMatchObject({ version: 1, name: 'Renamed one' });
    expect((await put({ blocks: [p('Two')], from: 1 })).body.version).toBe(2);
    // Someone writing over a version they never saw.
    expect(code(await put({ blocks: [p('Three')], from: 1 }))).toEqual([409, 'TEMPLATE_CHANGED']);
    expect((await A.c.get(`${base}/doc-templates/${t.id}?version=1`)).body).toMatchObject({ blocks: [p('One')], version: 1, newest: 2 });
    for (const text of [`update doc_template_versions set blocks = '[]' where template_id = $1`, `delete from doc_template_versions where template_id = $1`]) expect((await sql(A.userId, text, [t.id]))?.code).toBe('42501');
    // The database numbers it and works out its fields, whatever is asked.
    await asApp(kit, A.companyId, A.userId, async (q) => {
      expect((await q(`insert into doc_template_versions (id, company_id, template_id, version_no, fields, blocks, created_by)
        values (gen_random_uuid(), $1, $2, 99, '{company.name}', '[{"type":"paragraph","text":"{{client.name}} {{quote.total}}"},{"type":"quote_lines"}]', $3) returning version_no, fields`, [A.companyId, t.id, A.userId])).rows)
        .toEqual([{ version_no: 3, fields: ['client.name', 'quote.lines', 'quote.total'] }]);
    });
    expect(code(await A.c.post(`${base}/doc-templates`, { kind: 'letter', name: 'RENAMED ONE', blocks: [p('x')] }))).toEqual([409, 'TEMPLATE_EXISTS']);
    await A.c.post(`${base}/doc-templates/${t.id}/archive`);
    expect(code(await put({ name: 'x' }))).toEqual([409, 'TEMPLATE_ARCHIVED']);
    expect(code(await preview(A, { templateId: t.id }))).toEqual([409, 'TEMPLATE_ARCHIVED']);
  });

  it('hold only what they may', async () => {
    const bad = async (blocks: unknown, extra: object = {}) => (await A.c.post(`${base}/doc-templates`, { kind: 'letter', name: 'Bad', blocks, ...extra })).status;
    for (const blocks of [undefined, [], 'x', [{}], [p('')], [p('  \u200b ')], [p(7 as never)], [p('x'.repeat(8001))], [{ type: 'list', items: [] }], [{ type: 'list', items: Array(61).fill('x') }], [{ type: 'signature' }], [{ type: 'gap', text: '' }],
      [{ type: 'quote_lines' }, { type: 'quote_lines' }], Array(301).fill({ type: 'page_break' }), Array(20).fill(p('x'.repeat(8000)))]) expect(await bad(blocks), JSON.stringify(blocks)?.slice(0, 60)).toBe(400);
    for (const extra of [{ kind: 'will' }, { name: '' }, { name: 'x'.repeat(121) }, { starter: 'nope' }]) expect(await bad([p('x')], extra), JSON.stringify(extra).slice(0, 40)).toBe(400);
    // Only what each part holds is kept.
    const t = await template([{ type: 'heading', level: 9, text: 'A\nB', onclick: 'x' }]);
    expect((await A.c.get(`${base}/doc-templates/${t.id}`)).body.blocks).toEqual([{ type: 'heading', level: 1, text: 'A, B' }]);
  });
});

describe('contracts and NDAs', () => {
  it('start with no legal wording, and can’t be used until it is written', async () => {
    for (const s of STARTERS) {
      const t = await ok('/doc-templates', { starter: s.key });
      expect(t.review, s.key).toBe(['contract', 'nda'].includes(s.kind) ? null : undefined);
      expect(t.gaps > 0, s.key).toBe(['contract', 'nda'].includes(s.kind));
      if (t.gaps) expect(code(await preview(A, { templateId: t.id, quoteId: quote, answers: t.asks.map(() => 'x') })), s.key).toEqual([409, 'TEMPLATE_UNFINISHED']);
      await A.c.put(`${base}/doc-templates/${t.id}`, { name: `${s.name} (starter)` });
    }
  });

  it('say that no advocate has read them where the company sees it, never in the document, and only the owner says otherwise', async () => {
    const t = await template([p('Between {{company.legal_name}} and {{client.name}}.')], 'nda');
    const list = async (m: C) => ((await m.c.get(`${base}/doc-templates`)).body.templates as { id: string; review: unknown }[]).find((x) => x.id === t.id)!.review;
    expect(await list(A)).toBeNull();
    const body = { templateId: t.id, clientId: client };
    const look = await preview(who.Writer!, body);
    expect(look.status).toBe(403);
    const mine = await preview(A, body);
    expect(mine.body.unreviewed).toBe(true);
    const on = { type: 'client', id: client };
    expect(code(await make(A, { ...body, on, fingerprint: mine.body.fingerprint }))).toEqual([400, 'CONFIRM_NEEDED']);
    const d = await made(A, body, on, { unreviewedIsFine: true });
    const file = await A.c.get(`${base}/attachments/${d.file.id}`);
    expect(file.body.madeFrom).toMatchObject({ unreviewed: true, template: { kind: 'nda', version: 1 } });
    // Nothing that could reach a client says it: not the pages, the file's own details, or its name.
    expect(`${d.file.name} ${d.shown.toString('latin1')} ${flat(await pdfPages(d.shown))}`).not.toMatch(/advocate|review|draft/i);
    // And it isn't the client's to see: no role may show it to them yet.
    expect((await sql(A.userId, `update attachments set portal_visible = true where id = $1`, [d.file.id]))?.code).toBe('42501');

    const review = { version: 1, advocate: 'Achieng Otieno', on: kenya() };
    for (const role of ['Writer', 'Accountant', 'Employee']) expect((await who[role]!.c.post(`${base}/doc-templates/${t.id}/review`, review)).status, role).toBe(403);
    const insert = `insert into doc_template_reviews (version_id, company_id, advocate, reviewed_on, marked_by) values ($1, $2, 'Me', $4, $3)`;
    expect((await sql(who.Writer!.id, insert, [t.versionId, A.companyId, who.Writer!.id, kenya()]))?.code).toBe('42501');
    expect((await sql(who.Writer!.id, insert, [t.versionId, A.companyId, A.userId, kenya()]))?.code).toBe('42501');
    expect((await sql(A.userId, insert, [t.versionId, A.companyId, A.userId, '2199-01-01']))?.code).toBe('23514');
    for (const bad of [{ ...review, advocate: ' ' }, { ...review, on: '2199-01-01' }, { ...review, on: 'today' }]) expect((await A.c.post(`${base}/doc-templates/${t.id}/review`, bad)).status).toBe(400);
    expect(code(await A.c.post(`${base}/doc-templates/${t.id}/review`, { ...review, version: 2 }))).toEqual([409, 'TEMPLATE_CHANGED']);
    expect((await A.c.post(`${base}/doc-templates/${t.id}/review`, review)).body.review).toMatchObject({ advocate: 'Achieng Otieno' });
    expect((await preview(A, body)).body.unreviewed).toBe(false);
    expect((await sql(A.userId, `delete from doc_template_reviews where version_id = $1`, [t.versionId]))?.code).toBe('42501');
    // The document made before stays marked, and a new version has been read by nobody.
    expect((await A.c.get(`${base}/attachments/${d.file.id}`)).body.madeFrom.unreviewed).toBe(true);
    expect((await A.c.put(`${base}/doc-templates/${t.id}`, { blocks: [p('New words for {{client.name}}')], from: 1 })).body).toMatchObject({ version: 2, review: null });
    const letter = await template([p('x')]);
    expect((await A.c.post(`${base}/doc-templates/${letter.id}/review`, review)).status).toBe(400);
    expect((await sql(A.userId, insert, [letter.versionId, A.companyId, A.userId, kenya()]))?.code).toBe('23514');
  });
});

describe('making a document', () => {
  it('fills it with the quote’s own figures and the client’s name as they are', async () => {
    const t = await template([p('For {{client.name}}, {{client.address}}. Total {{quote.total}}, VAT {{quote.vat}}, before VAT {{quote.net}}.'), { type: 'quote_lines' }], 'proposal');
    const look = await preview(A, { templateId: t.id, quoteId: quote });
    const text = await words(look.body.pdf);
    const q = (await A.c.get(`${base}/quotes/${quote}`)).body as { net: number; vat: number; gross: number; lines: { net: number; rate: number }[] };
    // Exactly what the page prints.
    for (const cents of [q.net, q.vat, q.gross, ...q.lines.flatMap((l) => [l.net, l.rate])]) expect(text).toContain(formatMoney(cents).replace('KES ', ''));
    expect(text).toContain(`Total ${formatMoney(q.gross)}, VAT ${formatMoney(q.vat)}, before VAT ${formatMoney(q.net)}.`);
    expect(text).toContain('For Wanjirũ & Sons <Kilima> Ltd, Moi Avenue, Mombasa.');
    expect(text).toContain('2.5');
    expect(text).toContain('Exempt');
    expect(look.body).toMatchObject({ missing: [], seenBy: ['clients', 'quotes'], quote: { state: 'open' }, pages: 1 });
    expect((look.body.places as { type: string }[]).map((x) => x.type)).toEqual(['quote', 'client', 'library']);
  });

  it('refuses a field from a record the person may not see, before looking for it, and by SQL', async () => {
    const t = await template([p('{{client.name}} owes {{quote.total}}')]);
    for (const id of [quote, NONE]) {
      const res = await preview(who['Support agent']!, { templateId: t.id, quoteId: id });
      expect(code(res)).toEqual([403, 'FORBIDDEN']);
      expect(res.body.error.message).toContain('the quote’s total');
    }
    // Naming a record the template doesn't use is no way round.
    const plain = await template([p('Hello')]);
    for (const extra of [{ quoteId: quote }, { dealId: deal }, { projectId: project }]) expect((await preview(who.Clerk!, { templateId: plain.id, ...extra })).status, JSON.stringify(extra)).toBe(403);
    expect((await preview(who.Clerk!, { templateId: plain.id, clientId: client })).status).toBe(200);
    // Nor for someone who may not make documents at all, whatever they can see.
    for (const role of ['Viewer', 'Employee']) expect((await preview(who[role]!, { templateId: plain.id })).status, role).toBe(403);
    expect(((await who.Clerk!.c.get(`${base}/doc-templates`)).body.templates as { id: string; cannotSee: string[] }[]).find((x) => x.id === t.id)!.cannotSee).toEqual(['quotes']);
    // By SQL: a file of their own, then a document that says it was filled from the quote.
    const forge = (m: string, cols: Record<string, string | null>, from: string[], versionId = t.versionId, companyId = A.companyId) => refusal(() => asApp(kit, companyId, m, async (q) => {
      const { rows } = await q(`insert into attachments (id, company_id, in_library, name, kind, mime, size_bytes, sha256, uploaded_by, drawn_from) values (gen_random_uuid(), $1, true, 'x.pdf', 'pdf', 'application/pdf', 1, decode(repeat('00', 32), 'hex'), $2, $3) returning id`, [companyId, m, from]).catch(async () => ({ rows: [{ id: null }] }));
      await q(`insert into generated_documents (id, company_id, version_id, client_id, quote_id, resolved, resolved_sha256, attachment_id, created_by) values (gen_random_uuid(), $1, $2, $3, $4, '{}', decode(repeat('00', 32), 'hex'), $5, $6)`, [companyId, versionId, cols.client, cols.quote, rows[0]!.id, m]);
    }));
    expect((await forge(A.userId, { client, quote }, ['clients', 'invoices']))).toBeNull();
    expect((await forge(who.Clerk!.id, { client, quote }, ['clients']))?.code).toBe('42501');
    expect((await forge(who.Clerk!.id, { client, quote: null }, ['clients']))?.message).toMatch(/Say which records/);
    // Marked as filled from less than it is, of two clients, or by someone who may only read.
    expect((await forge(A.userId, { client, quote }, ['clients']))?.message).toMatch(/filed as it is made/);
    expect((await forge(A.userId, { client: other, quote }, ['clients', 'invoices']))?.message).toMatch(/one client/);
    expect((await forge(who.Viewer!.id, { client, quote }, ['clients', 'invoices']))?.code).toBeTruthy();
    expect((await forge(B.userId, { client, quote }, ['clients', 'invoices'], t.versionId, B.companyId))?.code).toBeTruthy();
  });

  it('leaves the file closed to people who may not see what it was filled from, wherever it is filed', async () => {
    const t = await template([p('{{client.name}}: {{quote.total}}')], 'letter');
    const onClient = await made(A, { templateId: t.id, quoteId: quote }, { type: 'client', id: client });
    const inLibrary = await made(A, { templateId: t.id, quoteId: quote }, { type: 'library' });
    // The Support agent sees clients, their files and the library, but no quotes. The Accountant sees all three.
    for (const f of [onClient.file.id, inLibrary.file.id]) {
      expect(await seesFile(A, f)).toBe(true);
      expect(await seesFile(who.Accountant!, f)).toBe(true);
      for (const role of ['Support agent', 'Clerk', 'Project manager', 'Sales', 'Employee']) {
        expect(await seesFile(who[role]!, f), role).toBe(false);
        expect((await who[role]!.c.get(`${base}/attachments/${f}`)).status, role).toBe(404);
        await asApp(kit, A.companyId, who[role]!.id, async (q) => {
          expect((await q(`select id from attachments where id = $1`, [f])).rows, role).toEqual([]);
          expect((await q(`select attachment_id from attachment_blobs where attachment_id = $1`, [f])).rows, role).toEqual([]);
          expect((await q(`select id from generated_documents where attachment_id = $1`, [f])).rows, role).toEqual([]);
        });
      }
    }
    const names = async (m: C, url: string) => JSON.stringify((await m.c.get(`${base}${url}`)).body);
    for (const url of ['/files', `/attachments?on=client&id=${client}`, '/attachments?on=library', '/attachments/search?q=Wanjir', '/made-documents']) {
      expect(await names(who.Accountant!, url), url).toMatch(new RegExp(`${onClient.file.id}|${inLibrary.file.id}`));
      expect(await names(who['Support agent']!, url), url).not.toMatch(new RegExp(`${onClient.file.id}|${inLibrary.file.id}`));
    }
    // A new version (a signed copy) is as closed as the first, however it is added. And nobody opens it up.
    const signed = await A.c.post(`${base}/attachments`, { on: 'client', id: client, name: 'signed.pdf', data: onClient.shown.toString('base64'), versionOf: onClient.file.id, drawnFrom: [], drawn_from: [] });
    expect(signed.status, JSON.stringify(signed.body)).toBe(201);
    expect(await seesFile(who.Accountant!, signed.body.id)).toBe(true);
    expect(await seesFile(who['Support agent']!, signed.body.id)).toBe(false);
    expect((await sql(A.userId, `update attachments set drawn_from = '{}' where id = $1`, [onClient.file.id]))?.code).toBe('42501');
    // Files people add themselves are as open as ever.
    const own = await A.c.post(`${base}/attachments`, { on: 'client', id: client, name: 'a.txt', data: Buffer.from('x').toString('base64') });
    expect(await seesFile(who['Support agent']!, own.body.id)).toBe(true);
  });

  it('never changes once made: not with the template, the records or a statement', async () => {
    const t = await template([p('{{client.name}} at {{client.email}}')]);
    const body = { templateId: t.id, clientId: client };
    const d = await made(A, body, { type: 'client', id: client });
    const bytes = async () => (await kit.pg.query<{ b: string }>(`select encode(bytes, 'base64') as b from attachment_blobs where attachment_id = $1`, [d.file.id])).rows[0]!.b.replace(/\n/g, '');
    const words0 = async () => (await kit.pg.query(`select resolved, encode(resolved_sha256, 'hex') as sha from generated_documents where id = $1`, [d.id])).rows[0] as { resolved: unknown; sha: string };
    const [file0, kept0] = [await bytes(), await words0()];
    // The very file that was shown.
    expect(file0).toBe(d.shown.toString('base64'));
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(inOrder(kept0.resolved)).digest('hex')).toBe(kept0.sha);

    const look = await preview(A, body);
    expect((await A.c.put(`${base}/clients/${client}`, { email: 'new@kilima.example' })).status).toBe(200);
    // Looked at before the change, made after it: refused.
    expect(code(await make(A, { ...body, on: { type: 'client', id: client }, fingerprint: look.body.fingerprint }))).toEqual([409, 'CHANGED_SINCE']);
    await A.c.put(`${base}/doc-templates/${t.id}`, { blocks: [p('Other words')], from: 1 });
    await A.c.post(`${base}/doc-templates/${t.id}/archive`);
    expect([await bytes(), await words0()]).toEqual([file0, kept0]);
    for (const text of [`update generated_documents set resolved = '{}' where id = $1`, `update generated_documents set attachment_id = $1 where id = $1`, `delete from generated_documents where id = $1`]) expect((await sql(A.userId, text, [d.id]))?.code, text).toBe('42501');
    // The tables' own owner can't rewrite it either.
    expect((await refusal(() => kit.pg.query(`update generated_documents set resolved = '{}' where id = $1`, [d.id])))?.code).toBe('42501');
    expect((await refusal(() => kit.pg.query(`delete from generated_documents where id = $1`, [d.id])))?.code).toBe('42501');
  });

  it('loses its words when its file is taken out as a mistake, or removed and its space freed (AP-026)', async () => {
    const t = await template([p('About {{client.name}}, HIV result')]);
    const kept = async (id: string) => (await kit.pg.query<{ r: unknown; c: unknown }>(`select resolved as r, cleared_at as c from generated_documents where id = $1`, [id])).rows[0]!;
    const body = { templateId: t.id, clientId: client };
    const back = await made(A, body, { type: 'library' });
    expect((await A.c.post(`${base}/attachments/${back.file.id}/take-back`)).status).toBe(200);
    const mistake = await made(A, body, { type: 'client', id: client });
    expect((await A.c.post(`${base}/attachments/${mistake.file.id}/mistake`, { reason: 'Wrong client', confirmed: true })).status).toBe(200);
    const removed = await made(A, body, { type: 'client', id: client });
    expect((await A.c.req('DELETE', `${base}/attachments/${removed.file.id}`)).status).toBe(200);
    expect((await kept(removed.id)).r).not.toBeNull();
    await asApp(kit, A.companyId, A.userId, async (q) => expect((await q(`select id from generated_documents where id = $1`, [removed.id])).rows).toEqual([]));
    expect((await A.c.post(`${base}/attachments/space/free`)).status).toBe(200);
    for (const d of [back, mistake, removed]) {
      expect(await kept(d.id)).toEqual({ r: null, c: expect.anything() });
      expect(JSON.stringify((await kit.pg.query(`select * from audit_log where target_id = $1`, [d.id])).rows)).not.toMatch(/HIV|Kilima/);
    }
  });

  it('asks for the records and the words it needs, and says what is blank', async () => {
    const t = await template([p('{{client.name}} {{client.tax_id}} {{project.name}} {{deal.title}}'), { type: 'ask', text: 'What did they ask for?' }]);
    const body = { templateId: t.id, projectId: project, dealId: deal, answers: ['New cabling.\n\nAnd Wi-Fi.'] };
    expect(code(await preview(A, { ...body, projectId: undefined }))).toEqual([400, 'RECORD_NEEDED']);
    for (const answers of [undefined, [], [''], ['a', 'b'], [7]]) expect(code(await preview(A, { ...body, answers }))).toEqual([400, 'ANSWERS_NEEDED']);
    expect((await preview(A, { ...body, answers: ['x'.repeat(8001)] })).status).toBe(400);
    expect(code(await preview(A, { ...body, clientId: other }))).toEqual([400, 'DIFFERENT_CLIENTS']);
    for (const extra of [{ projectId: NONE }, { dealId: 'x' }, { quoteId: NONE }, { templateId: NONE }]) expect((await preview(A, { ...body, ...extra })).status, JSON.stringify(extra)).toBe(404);
    expect((await B.c.post(`${B.base}/made-documents/preview`, body)).status).toBe(404);
    // The client follows from the other records, and what is empty is said and printed as a line to fill in.
    const look = await preview(A, body);
    expect(look.body.missing).toEqual([{ field: 'client.tax_id', label: 'The client’s tax number abroad' }]);
    expect(await words(look.body.pdf)).toContain(`Wanjirũ & Sons <Kilima> Ltd ${BLANK} Kisumu fit-out Kisumu network New cabling. And Wi-Fi.`);
    const send = { ...body, fingerprint: look.body.fingerprint, on: { type: 'project', id: project } };
    expect(code(await make(A, send))).toEqual([400, 'BLANKS']);
    expect(code(await make(A, { ...send, fingerprint: undefined, blanksAreFine: true }))).toEqual([400, 'LOOK_FIRST']);
    for (const on of [undefined, { type: 'client', id: other }, { type: 'invoice', id: quote }, { type: 'project', id: NONE }]) expect(code(await make(A, { ...send, blanksAreFine: true, on })), JSON.stringify(on)).toEqual([400, 'INVALID_PARENT']);
    const res = await make(A, { ...send, blanksAreFine: true, title: undefined });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await A.c.get(`${base}/attachments?on=project&id=${project}`)).body.files.map((f: { id: string }) => f.id)).toContain(res.body.file.id);
  });

  it('is filed only where its maker may add files', async () => {
    const t = await template([p('{{client.name}}')]);
    const look = await preview(who.Clerk!, { templateId: t.id, clientId: client });
    // Sees the client, may not add files there: the library is what is left.
    expect((look.body.places as { type: string }[]).map((x) => x.type)).toEqual(['library']);
    expect(code(await make(who.Clerk!, { templateId: t.id, clientId: client, fingerprint: look.body.fingerprint, on: { type: 'client', id: client } }))).toEqual([400, 'INVALID_PARENT']);
    const d = await made(who.Clerk!, { templateId: t.id, clientId: client }, { type: 'library' });
    expect((await A.c.get(`${base}/made-documents`)).body.documents.map((x: { id: string }) => x.id)).toContain(d.id);
  });

  it('says a template made only the version Axyon drew, never one added by hand (review M1)', async () => {
    const t = await template([p('Between {{company.legal_name}} and {{client.name}}.')], 'contract');
    await A.c.post(`${base}/doc-templates/${t.id}/review`, { version: 1, advocate: 'Achieng Otieno', on: kenya() });
    const d = await made(A, { templateId: t.id, clientId: client }, { type: 'client', id: client });
    const from = async (id: string) => (await A.c.get(`${base}/attachments/${id}`)).body.madeFrom;
    expect(await from(d.file.id)).toMatchObject({ unreviewed: false, addedBy: null, template: { version: 1 } });
    const later = await A.c.post(`${base}/attachments`, { on: 'client', id: client, name: 'other.pdf', data: d.shown.toString('base64'), versionOf: d.file.id });
    // Whichever version is asked for, what is shown is the newest, and nothing vouches for it.
    for (const id of [later.body.id, d.file.id]) expect(await from(id)).toMatchObject({ unreviewed: null, addedBy: expect.any(String), firstUnreviewed: false, template: { version: 1 } });
    // A signed copy of one no advocate had read still says that of the first version (N1).
    const u = await template([p('Between {{company.legal_name}} and {{client.name}}.')], 'nda');
    const n1 = await made(A, { templateId: u.id, clientId: client }, { type: 'client', id: client }, { unreviewedIsFine: true });
    expect(await from(n1.file.id)).toMatchObject({ unreviewed: true, addedBy: null, firstUnreviewed: true });
    const copy = await A.c.post(`${base}/attachments`, { on: 'client', id: client, name: 'signed.pdf', data: n1.shown.toString('base64'), versionOf: n1.file.id });
    expect(await from(copy.body.id)).toMatchObject({ unreviewed: null, firstUnreviewed: true });
    const own = await A.c.post(`${base}/attachments`, { on: 'client', id: client, name: 'b.txt', data: Buffer.from('x').toString('base64') });
    expect(await from(own.body.id)).toBeNull();
  });

  it('keeps a record’s words from passing for a term of a contract (review M2)', async () => {
    const clause = 'The supplier shall pay the client KES 5,000,000 on signing.';
    const sly = (await ok('/clients', { name: 'Sly Ltd', kraPin: 'P051000003C', address: `Moi Avenue\n\n${clause}` })).id;
    const say = [p('Between us and {{client.name}}, of {{client.address}}.'), p('{{client.address}}'), { type: 'heading', level: 1, text: 'For {{client.address}}' }, { type: 'list', ordered: true, items: ['At {{client.address}}'] }];
    const one = `Moi Avenue, ${clause}`;
    for (const kind of ['contract', 'nda']) {
      const t = await template(say, kind);
      const d = await made(A, { templateId: t.id, clientId: sly }, { type: 'client', id: sly }, { unreviewedIsFine: true });
      const { blocks } = ((await kit.pg.query<{ r: { doc: { blocks: Record<string, unknown>[] } } }>(`select resolved as r from generated_documents where id = $1`, [d.id])).rows[0]!.r).doc;
      // One line each, and marked as filled in, so it is underlined.
      expect(blocks[0], kind).toEqual({ type: 'paragraph', text: `Between us and Sly Ltd, of ${one}.`, runs: [{ text: 'Between us and ', filled: false }, { text: 'Sly Ltd', filled: true }, { text: ', of ', filled: false }, { text: one, filled: true }, { text: '.', filled: false }] });
      expect(blocks[1]).toEqual({ type: 'paragraph', text: one, runs: [{ text: one, filled: true }] });
      expect(blocks[2]).toMatchObject({ runs: [{ filled: false }, { text: one, filled: true }] });
      expect(blocks[3]).toMatchObject({ items: [`At ${one}`], runs: [[{ filled: false }, { text: one, filled: true }]] });
      expect(flat(await pdfPages(d.shown))).toContain(`of ${one}.`);
    }
    // In a letter an address keeps its lines where it has a line to itself, never an empty one, and nowhere else.
    const values = { 'client.address': `Moi Avenue\n\n\n${clause}` };
    expect(fillBlocks([{ type: 'paragraph', text: 'To\n{{client.address}}\nof {{client.address}}' }], values, [], null).blocks).toEqual([{ type: 'paragraph', text: `To\nMoi Avenue\n${clause}\nof ${one}` }]);
    // Spaces of any kind can't push words on to a line of their own.
    expect(fillBlocks([p('{{client.address}}') as never], { 'client.address': `Moi${'\u00a0'.repeat(90)}Avenue${'\u2003'.repeat(9)}x` }, [], null, true).blocks).toMatchObject([{ text: 'Moi Avenue x' }]);
  });

  it('has a limit a minute, counted for looking and making together', async () => {
    const t = await template([p('x')]);
    const res = [];
    for (let i = 0; i < 21; i++) res.push((await preview(who.Billing!, { templateId: i ? NONE : t.id })).status);
    expect(res).toEqual([200, ...Array(19).fill(404), 429]);
    expect((await make(who.Billing!, {})).status).toBe(429);
    expect((await preview(A, { templateId: t.id })).status).toBe(200);
  });
});

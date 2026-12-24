import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ARTICLE_READS_PER_MINUTE } from '../src/app.js';
import { fillReply } from '../src/services/placeholders.js';
import { getArticle } from '../src/services/help-articles.js';
import { loadActor } from '../src/services/permissions.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Saved replies and help articles (migration 0049, SD-3). Each rule in the API and, called as the app's own
// database role with plain SQL, in the database. The database owner is an ordinary role, as in production.

const NONE = '00000000-0000-4000-8000-000000000000';
/** Words of a draft: they may show to people who write articles and nowhere else. */
const DRAFT = 'zebra-draft-not-yet-published';
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
const who: Record<string, Mem> = {};
let kilima: string;
/* eslint-disable @typescript-eslint/no-explicit-any */

const sql = async (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) =>
  (await refusal(() => asApp(kit, companyId, user, (q) => q(text, params))))?.message ?? null;
const rows = (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) => asApp(kit, companyId, user, async (q) => (await q(text, params)).rows) as Promise<any[]>;
const agent = () => who['Support agent']!;
const pm = () => who['Project manager']!;
const approver = () => who.Approver!;
const employee = () => who.Employee!;
type By = { c: Mem['c'] };
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];

let n = 0;
async function article(fields: object = {}, as: By = agent()): Promise<any> {
  const res = await as.c.post(`${base}/desk/articles`, { title: `Article ${++n}`, category: 'Email', audience: 'staff', body: 'Turn it off and on.', ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const newest = (d: any) => (d.article.newest ?? d.article.live) as { id: string; number: number; title: string; body: string };
const publish = (d: any, as: By = agent(), over: object = {}) => as.c.post(`${base}/desk/articles/${d.article.id}/publish`, { versionId: newest(d).id, audience: d.article.audience, ...over });
const write = (d: any, fields: object, as: By = agent()) => as.c.post(`${base}/desk/articles/${d.article.id}/versions`, { title: newest(d).title, body: 'Changed.', basedOn: newest(d).number, ...fields });
const status = (id: string, to: string, as: By = agent()) => as.c.post(`${base}/desk/articles/${id}/status`, { status: to });
const open = (id: string, as: By = agent()) => as.c.get(`${base}/desk/articles/${id}`);

async function canned(fields: object = {}, as: By = agent()): Promise<any> {
  const res = await as.c.post(`${base}/desk/canned`, { title: `Reply ${++n}`, body: 'We are on it.', ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const cannedList = async (as: By) => (await as.c.get(`${base}/desk/canned`)).body.replies as any[];

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  const own = async (name: string, grants: string[]) => {
    const { rows: r } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, r[0]!.id, ...g.split(':')]);
  };
  await own('Approver', ['desk:view', 'desk:approve']);
  await own('Answerer', ['desk:view', 'desk:create']);
  for (const role of ['Support agent', 'Project manager', 'Accountant', 'Employee', 'Approver', 'Answerer']) {
    who[role] = await member(kit, A.companyId, `${role.toLowerCase().replaceAll(' ', '.')}@duka.example`, role);
  }
  who.Second = await member(kit, A.companyId, 'second.agent@duka.example', 'Support agent');
  const res = await A.c.post(`${base}/clients`, { name: 'Kilima $& {{my.name}} Ltd', kraPin: 'P051000001A', contactName: 'Grace', email: 'grace@x.example', phone: '0700 000 100' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  kilima = res.body.id;
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(() => {
  kit.clock.ms += 61_000;
});

describe('saved replies', () => {
  it('are one’s own until shared, and nobody sees another’s, by plain SQL either', async () => {
    const mine = await canned({ title: '  Mine\nonly ', body: ' Hello.\r\nThanks. ' });
    expect(mine).toMatchObject({ title: 'Mine only', body: 'Hello.\nThanks.', shared: false, mine: true, canChange: true, by: 'support.agent' });
    const shared = await canned({ shared: true });
    const ids = async (as: By) => (await cannedList(as)).map((r) => r.id);
    expect(await ids(agent())).toEqual(expect.arrayContaining([mine.id, shared.id]));
    for (const as of [who.Second!, who.Answerer!, { ...A, id: A.userId }]) {
      const seen = await ids(as);
      expect([seen.includes(mine.id), seen.includes(shared.id)]).toEqual([false, true]);
      expect(await rows(as.id, `select id from canned_replies where id = $1`, [mine.id])).toEqual([]);
      expect(code(await as.c.put(`${base}/desk/canned/${mine.id}`, { title: 'x' }))).toEqual([404, 'NOT_FOUND']);
      expect((await rows(as.id, `update canned_replies set title = 'x' where id = $1 returning id`, [mine.id]))).toEqual([]);
    }
    // Someone who doesn't answer requests has none, whatever is shared.
    for (const as of [pm(), employee(), who.Accountant!, approver()]) {
      expect(code(await as.c.get(`${base}/desk/canned`))).toEqual([403, 'FORBIDDEN']);
      expect(await rows(as.id, `select id from canned_replies`)).toEqual([]);
    }
  });

  it('are shared and looked after only with desk:edit', async () => {
    const answerer = who.Answerer!;
    expect(code(await answerer.c.post(`${base}/desk/canned`, { title: 'x', body: 'y', shared: true }))).toEqual([403, 'FORBIDDEN']);
    const own = await canned({}, answerer);
    expect(code(await answerer.c.put(`${base}/desk/canned/${own.id}`, { shared: true }))).toEqual([403, 'FORBIDDEN']);
    expect((await answerer.c.put(`${base}/desk/canned/${own.id}`, { body: 'Better words.' })).body).toMatchObject({ body: 'Better words.', title: own.title });
    const shared = await canned({ shared: true });
    expect((await cannedList(answerer)).find((r) => r.id === shared.id)).toMatchObject({ canChange: false, mine: false });
    expect(code(await answerer.c.put(`${base}/desk/canned/${shared.id}`, { body: 'Mine now' }))).toEqual([403, 'FORBIDDEN']);
    expect(code(await answerer.c.post(`${base}/desk/canned/${shared.id}/archive`))).toEqual([403, 'FORBIDDEN']);
    // Another with desk:edit may change it, and nobody takes it back from the others.
    expect((await who.Second!.c.put(`${base}/desk/canned/${shared.id}`, { title: 'Tidied' })).body).toMatchObject({ title: 'Tidied', by: 'support.agent' });
    expect(code(await agent().c.put(`${base}/desk/canned/${shared.id}`, { shared: false }))).toEqual([409, 'STAYS_SHARED']);

    const insert = `insert into canned_replies (company_id, title, body, shared, owner_id) values ($1, 'By hand', 'Text', $2, $3)`;
    expect(await sql(answerer.id, insert, [A.companyId, true, answerer.id])).toMatch(/sharing a saved reply/);
    expect(await sql(answerer.id, insert, [A.companyId, false, agent().id])).toMatch(/own name|row-level/);
    expect(await sql(pm().id, insert, [A.companyId, false, pm().id])).toMatch(/answers requests/);
    expect(await sql(answerer.id, `update canned_replies set shared = true where id = $1`, [own.id])).toMatch(/shared replies/);
    expect(await sql(answerer.id, `update canned_replies set body = 'x' where id = $1`, [shared.id])).toMatch(/shared replies/);
    expect(await sql(agent().id, `update canned_replies set shared = false where id = $1`, [shared.id])).toMatch(/stays shared/);
    expect(await sql(agent().id, `update canned_replies set owner_id = $2 where id = $1`, [shared.id, answerer.id])).toMatch(/permission denied/);
    expect(await sql(agent().id, `delete from canned_replies where id = $1`, [shared.id])).toMatch(/permission denied/);
    expect(await sql(agent().id, `insert into canned_replies (id, company_id, title, body, owner_id) values ($1, $2, 'a', 'b', $3)`, [shared.id, A.companyId, agent().id])).toMatch(/permission denied/);
  });

  it('refuse bad input, and take only the three names', async () => {
    const bad = async (fields: object, want: string) => expect(code(await agent().c.post(`${base}/desk/canned`, { title: 'Fine', body: 'Fine', ...fields })), JSON.stringify(fields)).toEqual([400, want]);
    await bad({ title: ' ' }, 'INVALID_TITLE');
    await bad({ title: 'x'.repeat(121) }, 'TOO_LONG');
    await bad({ title: 7 }, 'INVALID_FIELD');
    await bad({ body: '' }, 'INVALID_BODY');
    await bad({ body: 'x'.repeat(5001) }, 'TOO_LONG');
    await bad({ body: ['x'] }, 'INVALID_FIELD');
    await bad({ shared: 'yes' }, 'INVALID_FIELD');
    for (const body of ['{{client.email}}', '{{ client.name }}', '{{constructor}}', 'a }} b', '{{{{client.name}}', '{{client.na{{my.name}}me}}']) await bad({ body }, 'UNKNOWN_PLACEHOLDER');
    const insert = (body: string) => sql(agent().id, `insert into canned_replies (company_id, title, body, owner_id) values ($1, 'By hand', $2, $3)`, [A.companyId, body, agent().id]);
    for (const body of ['{{client.email}}', 'a }} b', '{{{{client.name}}', '\u202Egnp.exe', 'x'.repeat(5001), ' ']) expect(await insert(body), body.slice(0, 20)).toMatch(/check constraint/);
    expect(await insert('Hello {{client.name}}, {single} braces are fine. {{my.name}}')).toBeNull();
    // Characters that turn text round are taken out, not kept.
    expect((await canned({ title: 'pay \u202Egnp', body: 'a\u200Bb' }))).toMatchObject({ title: 'pay gnp', body: 'ab' });
  });

  it('are filled in on the server, once, for a request the writer can see', async () => {
    const r = await canned({ body: 'Dear {{client.name}}, {{ticket.number}} is with {{my.name}}. {{client.name}}' });
    const raise = async (fields: object) => (await agent().c.post(`${base}/desk/requests`, { subject: 'Printer', ...fields })).body.request;
    const theirs = await raise({ clientId: kilima });
    const use = (requestId: string, id: string, as: By = agent()) => as.c.get(`${base}/desk/requests/${requestId}/canned/${id}`);
    // The client's name reads like a placeholder and like a replacement pattern: written as it is.
    expect((await use(theirs.id, r.id)).body).toEqual({
      text: `Dear Kilima $& {{my.name}} Ltd, ${theirs.number} is with support.agent. Kilima $& {{my.name}} Ltd`, missing: [],
    });
    const nobody = await raise({});
    expect((await use(nobody.id, r.id)).body).toEqual({ text: `Dear {{client.name}}, ${nobody.number} is with support.agent. {{client.name}}`, missing: ['client.name'] });
    expect(fillReply('{{my.name}}', { 'client.name': null, 'ticket.number': null, 'my.name': '{{client.name}}' })).toEqual({ text: '{{client.name}}', missing: [] });
    // One's own only, on a request one can see, by someone who answers.
    expect(code(await use(theirs.id, r.id, who.Second!))).toEqual([404, 'NOT_FOUND']);
    expect(code(await use(NONE, r.id))).toEqual([404, 'NOT_FOUND']);
    expect(code(await use(theirs.id, 'nope'))).toEqual([404, 'NOT_FOUND']);
    expect(code(await use(theirs.id, r.id, pm()))).toEqual([403, 'FORBIDDEN']);
    expect(code(await B.c.get(`${B.base}/desk/requests/${theirs.id}/canned/${r.id}`))).toEqual([404, 'NOT_FOUND']);
  });

  it('are put away, not deleted, and then stay as they were', async () => {
    const r = await canned();
    expect((await agent().c.post(`${base}/desk/canned/${r.id}/archive`)).status).toBe(200);
    expect((await cannedList(agent())).some((x) => x.id === r.id)).toBe(false);
    expect(code(await agent().c.put(`${base}/desk/canned/${r.id}`, { title: 'x' }))).toEqual([404, 'NOT_FOUND']);
    expect(await sql(agent().id, `update canned_replies set archived_at = null where id = $1`, [r.id])).toMatch(/was removed/);
    expect(await sql(agent().id, `truncate canned_replies`)).toMatch(/permission denied/);
  });

  it('never reach a client with a name still to be filled in (review, Low 2)', async () => {
    const { id } = (await agent().c.post(`${base}/desk/requests`, { subject: 'Printer' })).body.request;
    const say = (kind: string, body: string) => agent().c.post(`${base}/desk/requests/${id}/messages`, { kind, body });
    for (const mark of ['{{client.name}}', '{{ticket.number}}', '{{my.name}}']) expect(code(await say('reply', `Dear ${mark}`)), mark).toEqual([400, 'UNFILLED_NAME']);
    expect((await agent().c.get(`${base}/desk/requests/${id}`)).body.messages).toEqual([]);
    expect((await say('note', 'The {{client.name}} mark is odd')).status).toBe(201);
    expect((await say('reply', 'Set {{port}} to 8080')).status).toBe(201);
  });

  it('stop at 1,000 made, counting those removed, in the API and the database (review, Low 3)', async () => {
    const me = await member(kit, A.companyId, 'busy.agent@duka.example', 'Support agent');
    const insert = `insert into canned_replies (company_id, title, body, owner_id) select $1, 'r' || i, 'b', $2 from generate_series(1, $3::int) i`;
    for (let i = 0; i < 5; i++) {
      await rows(me.id, insert, [A.companyId, me.id, 200]);
      await rows(me.id, `update canned_replies set archived_at = now() where owner_id = $1 and archived_at is null`, [me.id]);
    }
    expect(await cannedList(me).then((l) => l.filter((r) => r.mine))).toEqual([]);
    expect(code(await me.c.post(`${base}/desk/canned`, { title: 'One more', body: 'x' }))).toEqual([409, 'TOO_MANY_REPLIES']);
    expect(await sql(me.id, insert, [A.companyId, me.id, 1])).toMatch(/1,000 saved replies/);
  });

  it('stop at 200 each, in the API and the database', async () => {
    const second = who.Second!;
    await rows(second.id, `insert into canned_replies (company_id, title, body, owner_id) select $1, 'r' || i, 'b', $2 from generate_series(1, 200) i`, [A.companyId, second.id]);
    expect(code(await second.c.post(`${base}/desk/canned`, { title: 'One more', body: 'x' }))).toEqual([409, 'TOO_MANY_REPLIES']);
    expect(await sql(second.id, `insert into canned_replies (company_id, title, body, owner_id) values ($1, 'One more', 'x', $2)`, [A.companyId, second.id])).toMatch(/200 saved replies/);
  });
});

describe('writing help articles', () => {
  it('starts a draft, keeps every version, and never changes one', async () => {
    const d = await article({ title: ' Set up\temail ', body: '## On a phone\r\n\r\n- Open **Settings**' });
    expect(d.article).toMatchObject({ audience: 'staff', status: 'draft', live: null, newest: { number: 1, title: 'Set up email', body: '## On a phone\n\n- Open **Settings**', by: 'support.agent', published: null } });
    expect(d.can).toEqual({ write: true, publish: true, takeDown: true, changeAudience: true });
    const second = (await write(d, { body: 'Second.' }, who.Second!)).body;
    expect(second.versions.map((v: any) => [v.number, v.by])).toEqual([[2, 'second.agent'], [1, 'support.agent']]);
    // Saving the same words again makes no version.
    expect((await write(second, { body: 'Second.', category: second.article.newest.category })).body.versions).toHaveLength(2);
    const first = await agent().c.get(`${base}/desk/articles/${d.article.id}/versions/${newest(d).id}`);
    expect(first.body).toMatchObject({ number: 1, body: '## On a phone\n\n- Open **Settings**' });

    const v = newest(d).id;
    for (const [set, why] of [[`body = 'x'`, /permission denied/], [`published_at = now()`, /permission denied/], [`number = 9`, /permission denied/]] as const) {
      expect(await sql(agent().id, `update kb_article_versions set ${set} where id = $1`, [v]), set).toMatch(why);
    }
    for (const t of ['kb_articles', 'kb_article_versions', 'kb_article_reads']) {
      expect(await sql(A.userId, `delete from ${t}`), t).toMatch(/permission denied/);
      expect(await sql(A.userId, `truncate ${t} cascade`), t).toMatch(/permission denied/);
    }
    // Not even the owner of the tables changes what was written.
    await expect(kit.pg.query(`update kb_article_versions set body = 'x' where id = $1`, [v])).rejects.toThrow(/stays as it was written/);
    await expect(kit.pg.query(`delete from kb_article_versions where id = $1`, [v])).rejects.toThrow(/not allowed/);
  });

  it('doesn’t write over a version saved meanwhile', async () => {
    const d = await article();
    expect((await write(d, { body: 'Theirs.' }, who.Second!)).status).toBe(201);
    expect(code(await write(d, { body: 'Mine.' }))).toEqual([409, 'ARTICLE_CHANGED']);
    expect(code(await write(d, { basedOn: undefined }))).toEqual([400, 'INVALID_VERSION']);
    expect(newest((await open(d.article.id)).body).body).toBe('Theirs.');
  });

  it('refuses bad input, and keeps markup as the text it is', async () => {
    const bad = async (fields: object, want: string) => expect(code(await agent().c.post(`${base}/desk/articles`, { title: 'Fine', body: 'Fine', audience: 'staff', ...fields })), JSON.stringify(fields).slice(0, 60)).toEqual([400, want]);
    await bad({ title: '' }, 'INVALID_TITLE');
    await bad({ title: 'x'.repeat(201) }, 'TOO_LONG');
    await bad({ category: 'x'.repeat(61) }, 'TOO_LONG');
    await bad({ body: '  ' }, 'INVALID_BODY');
    await bad({ body: 'x'.repeat(50_001) }, 'TOO_LONG');
    await bad({ audience: 'everyone' }, 'INVALID_AUDIENCE');
    await bad({ audience: undefined }, 'INVALID_AUDIENCE');
    const html = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
    expect(newest(await article({ body: html })).body).toBe(html);
    expect(newest(await article({ body: 'x'.repeat(50_000) })).body).toHaveLength(50_000);
    const d = await article();
    const insert = (over: { title?: string; body?: string; by?: string }) => sql(agent().id, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, $3, $4, $5)`,
      [A.companyId, d.article.id, over.title ?? 'T', over.body ?? 'B', over.by ?? agent().id]);
    expect(await insert({ title: 'a\u202Eb' })).toMatch(/check constraint/);
    expect(await insert({ body: 'a\u200Bb' })).toMatch(/check constraint/);
    expect(await insert({ body: 'x'.repeat(50_001) })).toMatch(/check constraint/);
    expect(await insert({ by: A.userId })).toMatch(/own name/);
  });

  it('is for people with desk:edit, in the API and by plain SQL', async () => {
    const d = await article();
    for (const as of [pm(), employee(), who.Answerer!, approver()]) {
      expect(code(await as.c.post(`${base}/desk/articles`, { title: 'x', body: 'y', audience: 'staff' }))).toEqual([403, 'FORBIDDEN']);
      expect(code(await write(d, {}, as))).toEqual([403, 'FORBIDDEN']);
      expect(code(await as.c.put(`${base}/desk/articles/${d.article.id}/audience`, { audience: 'clients' }))).toEqual([403, 'FORBIDDEN']);
      expect(await sql(as.id, `insert into kb_articles (company_id, audience, created_by) values ($1, 'staff', $2)`, [A.companyId, as.id])).toMatch(/writes articles/);
      expect(await sql(as.id, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, 'T', 'B', $3)`, [A.companyId, d.article.id, as.id])).toMatch(/writes articles/);
    }
    const insert = `insert into kb_articles (company_id, audience, created_by`;
    expect(await sql(agent().id, `${insert}) values ($1, 'staff', $2)`, [A.companyId, A.userId])).toMatch(/own name/);
    expect(await sql(agent().id, `${insert}, status) values ($1, 'staff', $2, 'published')`, [A.companyId, agent().id])).toMatch(/permission denied/);
    // An article with nothing in it can't be saved.
    expect(await sql(agent().id, `${insert}) values ($1, 'staff', $2)`, [A.companyId, agent().id])).toMatch(/first version/);
  });

  it('stops at 60 versions in an hour, in the API and the database', async () => {
    const d = await article({}, who.Second!);
    await kit.pg.query(`alter table kb_article_versions disable trigger kb_article_versions_guard`);
    await kit.pg.query(`insert into kb_article_versions (company_id, article_id, number, title, body, created_by) select $1, $2, i, 'v' || i, 'b', $3 from generate_series(2, 61) i`, [A.companyId, d.article.id, who.Second!.id]);
    await kit.pg.query(`alter table kb_article_versions enable trigger kb_article_versions_guard`);
    expect((await write(d, { basedOn: 61 }, who.Second!)).status).toBe(429);
    expect(await sql(who.Second!.id, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, 'T', 'B', $3)`, [A.companyId, d.article.id, who.Second!.id])).toMatch(/60 versions/);
    await kit.pg.query(`alter table kb_article_versions disable trigger kb_article_versions_guard`);
    await kit.pg.query(`update kb_article_versions set created_at = created_at - interval '2 hours'`);
    await kit.pg.query(`alter table kb_article_versions enable trigger kb_article_versions_guard`);
  });
});

describe('publishing', () => {
  it('for staff needs desk:edit; for clients desk:approve, in the API and by plain SQL', async () => {
    const staff = await article();
    expect(code(await publish(staff, approver()))).toEqual([403, 'FORBIDDEN']);
    expect((await publish(staff)).body.article).toMatchObject({ status: 'published', newest: null, live: { number: 1, published: { by: 'support.agent' } } });

    const clients = await article({ audience: 'clients' });
    expect(clients.can.publish).toBe(false);
    const byHand = (as: Mem, d: any) => sql(as.id, `update kb_articles set status = 'published', current_version_id = $2 where id = $1`, [d.article.id, newest(d).id]);
    expect(code(await publish(clients))).toEqual([403, 'FORBIDDEN']);
    // Saying it is for staff doesn't get it out.
    expect(code(await publish(clients, agent(), { audience: 'staff' }))).toEqual([409, 'ARTICLE_CHANGED']);
    expect(await byHand(agent(), clients)).toMatch(/publishing this article/);
    for (const as of [pm(), employee(), who.Answerer!]) {
      expect(code(await publish(clients, as))).toEqual([403, 'FORBIDDEN']);
      await byHand(as, clients);
      expect((await open(clients.article.id)).body.article.status).toBe('draft');
    }
    const out = (await publish(clients, approver())).body;
    expect(out.article).toMatchObject({ status: 'published', live: { by: 'support.agent', published: { by: 'approver' } } });
    expect(await byHand(approver(), await article())).toMatch(/publishing this article/);
  });

  it('leaves what readers see until the new version is published too', async () => {
    const d = (await publish(await article({ title: 'Reset a password', audience: 'clients' }), A)).body;
    const next = (await write(d, { title: 'Reset it yourself', body: DRAFT })).body;
    expect(next.article).toMatchObject({ status: 'published', live: { number: 1, title: 'Reset a password' }, newest: { number: 2, body: DRAFT } });
    // The Project manager reads what is published, and learns of nothing newer.
    const seen = (await open(d.article.id, pm())).body;
    expect(seen).toMatchObject({ article: { live: { title: 'Reset a password' }, newest: null }, versions: [], can: { write: false, publish: false, takeDown: false } });
    expect((await pm().c.get(`${base}/desk/articles`)).body.articles.find((a: any) => a.id === d.article.id)).toMatchObject({ title: 'Reset a password', unpublished: false });
    expect(JSON.stringify([seen, (await pm().c.get(`${base}/desk/articles`)).body])).not.toContain(DRAFT);
    expect(code(await pm().c.get(`${base}/desk/articles/${d.article.id}/versions/${newest(next).id}`))).toEqual([403, 'FORBIDDEN']);
    expect((await rows(pm().id, `select body from kb_article_versions where article_id = $1`, [d.article.id])).map((r) => r.body)).toEqual(['Turn it off and on.']);
    expect((await agent().c.get(`${base}/desk/articles`)).body.articles.find((a: any) => a.id === d.article.id)).toMatchObject({ title: 'Reset a password', unpublished: true });
    // The writer can't put it out by hand; the publisher names the version they read.
    expect(await sql(agent().id, `update kb_articles set current_version_id = $2 where id = $1`, [d.article.id, newest(next).id])).toMatch(/publishing this article/);
    expect((await publish(next, approver())).body.article.live).toMatchObject({ number: 2, body: DRAFT });
    // Going back to an older version is a publishing too.
    expect((await publish(next, approver(), { versionId: newest(d).id })).body.article).toMatchObject({ live: { number: 1 }, newest: { number: 2 } });
    expect(code(await publish(next, agent(), { versionId: newest(d).id }))).toEqual([403, 'FORBIDDEN']);
  });

  it('answers a reader whole when a version is published while they read (review, Low 4)', async () => {
    const d = (await publish(await article({ body: 'First.' }))).body;
    const next = (await write(d, { body: 'Second.' })).body;
    // Somebody else's publishing lands after the reader's first statement, as it can between two connections.
    const seen = await kit.pg.transaction(async (tx) => {
      const as = (role: string) => tx.query(`set local role ${role}`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, pm().id]);
      await as('axyon_app');
      const actor = await loadActor(tx as never, A.companyId, pm().id);
      let statements = 0;
      const between = { query: async (text: string, params?: unknown[]) => {
        const res = await tx.query(text, params);
        if (++statements === 1) {
          await as('postgres');
          await tx.query(`update kb_articles set current_version_id = $2 where id = $1`, [d.article.id, newest(next).id]);
          await as('axyon_app');
        }
        return res;
      } };
      return getArticle(between as never, actor, d.article.id);
    });
    expect(seen.article).toMatchObject({ status: 'published', live: { number: 1, body: 'First.' }, newest: null });
    expect((await open(d.article.id, pm())).body.article).toMatchObject({ live: { number: 2, body: 'Second.' }, newest: null });
  });

  it('shows one of the article’s own versions and nothing else', async () => {
    const one = await article();
    const other = await article();
    expect(code(await publish(one, agent(), { versionId: newest(other).id }))).toEqual([404, 'NOT_FOUND']);
    expect(code(await publish(one, agent(), { versionId: 'x' }))).toEqual([400, 'INVALID_VERSION']);
    expect(await sql(agent().id, `update kb_articles set status = 'published', current_version_id = $2 where id = $1`, [one.article.id, newest(other).id])).toMatch(/foreign key/);
    expect(await sql(agent().id, `update kb_articles set status = 'published' where id = $1`, [one.article.id])).toMatch(/check constraint/);
  });

  it('can’t be got round by changing who it is for', async () => {
    const d = (await publish(await article())).body;
    const to = (id: string, audience: string) => agent().c.put(`${base}/desk/articles/${id}/audience`, { audience });
    expect(code(await to(d.article.id, 'clients'))).toEqual([409, 'ARTICLE_NOT_DRAFT']);
    expect(await sql(agent().id, `update kb_articles set audience = 'clients' where id = $1`, [d.article.id])).toMatch(/Take the article down/);
    expect((await status(d.article.id, 'draft')).body.article).toMatchObject({ status: 'draft', live: null });
    expect(await sql(agent().id, `update kb_articles set audience = 'clients', status = 'published', current_version_id = $2 where id = $1`, [d.article.id, d.article.live.id])).toMatch(/Take the article down/);
    expect((await to(d.article.id, 'clients')).body.article.audience).toBe('clients');
    expect(code(await agent().c.post(`${base}/desk/articles/${d.article.id}/publish`, { versionId: d.article.live.id, audience: 'clients' }))).toEqual([403, 'FORBIDDEN']);
  });

  it('is undone by taking it down or archiving, and nothing is lost', async () => {
    const d = (await publish(await article({ audience: 'clients' }), A)).body;
    const id = d.article.id;
    expect(code(await status(id, 'published'))).toEqual([400, 'INVALID_STATUS']);
    for (const as of [pm(), employee(), who.Answerer!]) {
      expect(code(await status(id, 'draft', as))).toEqual([403, 'FORBIDDEN']);
      await sql(as.id, `update kb_articles set status = 'draft', current_version_id = null where id = $1`, [id]);
    }
    expect((await open(id)).body.article.status).toBe('published');
    // Someone who publishes can take it down as well.
    expect((await status(id, 'draft', approver())).body.article.status).toBe('draft');
    expect(code(await open(id, pm()))).toEqual([404, 'NOT_FOUND']);
    expect(await rows(pm().id, `select a.id from kb_articles a where a.id = $1 union all select v.id from kb_article_versions v where v.article_id = $1`, [id])).toEqual([]);

    expect((await status(id, 'archived')).body).toMatchObject({ article: { status: 'archived' }, can: { write: false, publish: false, changeAudience: false } });
    expect(code(await write(d, {}))).toEqual([409, 'ARTICLE_ARCHIVED']);
    expect(code(await publish(d, A))).toEqual([409, 'ARTICLE_ARCHIVED']);
    expect(await sql(A.userId, `update kb_articles set status = 'published', current_version_id = $2 where id = $1`, [id, d.article.live.id])).toMatch(/Bring an archived article back/);
    expect(await sql(agent().id, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, 'T', 'B', $3)`, [A.companyId, id, agent().id])).toMatch(/Bring an archived article back/);
    expect((await status(id, 'draft')).body.versions).toHaveLength(1);
  });

  it('is in the audit log, without the words', async () => {
    const d = (await publish(await article({ title: 'Quokka title', body: 'Quokka body', audience: 'clients' }), A)).body;
    await canned({ title: 'Quokka reply', body: 'Quokka text' });
    const { rows: log } = await kit.pg.query<{ action: string; detail: any }>(`select action, detail from audit_log where target_id = $1 order by at, id`, [d.article.id]).catch(() =>
      kit.pg.query<{ action: string; detail: any }>(`select action, detail from audit_log where target_id = $1`, [d.article.id]));
    expect(log.map((l) => l.action).sort()).toEqual(['article.published', 'article.started']);
    expect(log.find((l) => l.action === 'article.published')!.detail).toEqual({ version: 1, audience: 'clients' });
    expect((await kit.pg.query(`select 1 from audit_log where detail::text ilike '%quokka%'`)).rows).toEqual([]);
  });
});

describe('what is read', () => {
  it('counts opens of published articles by day, and never who', async () => {
    const d = await article();
    const read = (as: By) => as.c.post(`${base}/desk/articles/${d.article.id}/read`);
    const weeks = async (as: By = agent()) => (await as.c.get(`${base}/desk/articles`)).body.articles.find((a: any) => a.id === d.article.id).weeks as number[];
    expect((await read(agent())).status).toBe(200);
    expect(await weeks()).toEqual([]);
    await publish(d);
    expect(await weeks()).toEqual(Array(13).fill(0));
    await read(pm());
    await read(agent());
    expect(await weeks(pm())).toEqual([...Array(12).fill(0), 2]);
    expect(code(await read(employee()))).toEqual([403, 'FORBIDDEN']);
    const { rows: cols } = await kit.pg.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'kb_article_reads' order by 1`);
    expect(cols.map((c) => c.column_name)).toEqual(['article_id', 'company_id', 'day', 'opens']);
    // Thirteen weeks and no more: 90 days ago is the first bar, 91 is gone.
    await kit.pg.query(`insert into kb_article_reads (company_id, article_id, day, opens) select $1, $2, (now() at time zone 'Africa/Nairobi')::date - x.ago, x.n from (values (90, 5), (91, 7), (7, 3)) x(ago, n)`, [A.companyId, d.article.id]);
    expect(await weeks()).toEqual([5, ...Array(10).fill(0), 3, 2]);
  });

  it('is counted by the database’s own function alone', async () => {
    const d = (await publish(await article())).body;
    const count = async () => (await kit.pg.query<{ n: number }>(`select coalesce(sum(opens), 0)::int as n from kb_article_reads where article_id = $1`, [d.article.id])).rows[0]!.n;
    expect(await sql(agent().id, `insert into kb_article_reads (company_id, article_id, day, opens) values ($1, $2, current_date, 900)`, [A.companyId, d.article.id])).toMatch(/permission denied/);
    expect(await sql(employee().id, `select count_article_read($1)`, [d.article.id])).toMatch(/does not show help articles/);
    // From another company: no error to learn from, and nothing counted.
    expect(await sql(B.userId, `select count_article_read($1)`, [d.article.id], B.companyId)).toBeNull();
    expect(await sql(null, `select count_article_read($1)`, [d.article.id])).toMatch(/does not show/);
    expect(await count()).toBe(0);
    expect(await sql(agent().id, `select count_article_read($1)`, [d.article.id])).toBeNull();
    expect(await count()).toBe(1);
  });

  it('is held to so many a minute', async () => {
    const d = (await publish(await article())).body;
    let last = 0;
    for (let i = 0; i <= ARTICLE_READS_PER_MINUTE; i++) last = (await approver().c.post(`${base}/desk/articles/${d.article.id}/read`)).status;
    expect(last).toBe(429);
  });
});

describe('who sees any of it', () => {
  it('nobody without desk:view, and nobody from another company', async () => {
    const d = (await publish(await article({ audience: 'clients' }), A)).body;
    const r = await canned({ shared: true });
    for (const as of [employee(), who.Accountant!]) {
      expect(code(await as.c.get(`${base}/desk/articles`))).toEqual([403, 'FORBIDDEN']);
      expect(code(await open(d.article.id, as))).toEqual([403, 'FORBIDDEN']);
      for (const t of ['kb_articles', 'kb_article_versions', 'kb_article_reads']) expect(await rows(as.id, `select 1 from ${t}`), t).toEqual([]);
    }
    expect((await B.c.get(`${B.base}/desk/articles`)).body.articles).toEqual([]);
    expect((await B.c.get(`${B.base}/desk/canned`)).body.replies).toEqual([]);
    for (const res of [
      await B.c.get(`${B.base}/desk/articles/${d.article.id}`), await B.c.post(`${B.base}/desk/articles/${d.article.id}/status`, { status: 'draft' }),
      await B.c.post(`${B.base}/desk/articles/${d.article.id}/publish`, { versionId: d.article.live.id, audience: 'clients' }), await B.c.post(`${B.base}/desk/articles/${d.article.id}/read`),
      await B.c.put(`${B.base}/desk/canned/${r.id}`, { title: 'x' }), await B.c.post(`${B.base}/desk/canned/${r.id}/archive`),
    ]) expect(res.status).toBe(404);
    expect(await sql(B.userId, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, 'T', 'B', $3)`, [B.companyId, d.article.id, B.userId], B.companyId)).toMatch(/not found/);
    expect(await sql(B.userId, `insert into kb_article_versions (company_id, article_id, title, body, created_by) values ($1, $2, 'T', 'B', $3)`, [A.companyId, d.article.id, B.userId], B.companyId)).toMatch(/not found|row-level|own name/);
    for (const t of ['canned_replies', 'kb_articles', 'kb_article_versions', 'kb_article_reads']) {
      expect(await rows(B.userId, `select 1 from ${t}`, [], B.companyId), t).toEqual([]);
      const { rows: [c] } = await kit.pg.query<any>(`select relrowsecurity as on, relforcerowsecurity as forced from pg_class where relname = $1`, [t]);
      expect(c, t).toEqual({ on: true, forced: true });
      const { rows: g } = await kit.pg.query<{ grantee: string }>(`select distinct grantee from information_schema.role_table_grants where table_name = $1 and grantee not in ('axyon_owner', 'postgres')`, [t]);
      expect(g.map((x) => x.grantee), t).toEqual(['axyon_app']);
    }
  });
});

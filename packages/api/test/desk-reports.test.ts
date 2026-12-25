import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { redactUrl } from '../src/app.js';
import type { MailMessage } from '../src/mail/sender.js';
import { tokenHash } from '../src/security/crypto.js';
import { deskRatingsJob } from '../src/services/desk-ratings.js';
import { mailOutJob } from '../src/services/messages.js';
import { kenyaDate } from '../src/services/validate.js';
import { registerJob, runJobBody } from '../src/worker.js';
import { asApp, Client, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Time on requests, ratings and the monthly service report (SD-4, migration 0061). Run as an ordinary
// database owner, as production is. Each refusal is tried through the API and by plain SQL as the app's role.

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Words only staff may ever see. */
const NOTE = 'zebra-note-only-for-staff';
const TIMENOTE = 'walrus-time-note-only-for-staff';
type Mem = Awaited<ReturnType<typeof member>>;
type Co = Awaited<ReturnType<typeof onboard>>;
let kit: Kit;
let A: Co;
let B: Co;
let base: string;
let agent: Mem;
let pm: Mem;
let employee: Mem;
let accountant: Mem;
let kilima: string;
let grace: string;
let simba: string;
let theirs: string;
let project: string;
let other: string;
const gone: MailMessage[] = [];

const all = async <T = any>(text: string, params: unknown[] = []) => (await kit.pg.query<T>(text, params)).rows;
const code = async (user: string | null, text: string, params: unknown[] = [], company = A.companyId) => (await refusal(() => asApp(kit, company, user, (q) => q(text, params))))?.code;
/** Move the past: as the database's own superuser, with the triggers off. Nothing in the app can. */
const past = (text: string, params: unknown[] = []) => kit.pg.transaction(async (tx) => {
  await tx.query(`set local session_replication_role = replica`);
  await tx.query(text, params);
});
const raise = async (fields: object = {}, as: { c: Mem['c'] } = agent) => {
  const res = await as.c.post(`${base}/desk/requests`, { subject: 'Printer jams', clientId: kilima, contactId: grace, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request;
};
const post = (id: string, what: string, body: object, as: { c: Mem['c'] } = agent) => as.c.post(`${base}/desk/requests/${id}/${what}`, body);
const see = async (id: string, as: { c: Mem['c'] } = agent) => (await as.c.get(`${base}/desk/requests/${id}`)).body;
const today = () => kenyaDate(new Date());
const log = (id: string, fields: object = {}, as: { c: Mem['c'] } = agent) => post(id, 'time', { date: today(), hours: 1.5, note: TIMENOTE, ...fields }, as);
const newPlan = (fields: object = {}) => A.c.post(`${base}/desk/plans`, { clientId: kilima, name: 'Managed IT', startsOn: '2026-01-01', projectId: project, hoursIncluded: 10, ...fields });
const TIME = `insert into time_entries (company_id, user_id, project_id, ticket_id, entry_date, hours, created_by) values ($1, $2, $3, $4, current_date, 1, $5)`;

beforeAll(async () => {
  kit = await makeKit(Date.now(), { mail: { send: async (_s, m) => { gone.push(m); } }, resolveHost: async () => ['8.8.8.8'] }, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  agent = await member(kit, A.companyId, 'agent@duka.example', 'Support agent');
  pm = await member(kit, A.companyId, 'pm@duka.example', 'Project manager');
  employee = await member(kit, A.companyId, 'employee@duka.example', 'Employee');
  accountant = await member(kit, A.companyId, 'accountant@duka.example', 'Accountant');
  const client = async (co: Co, name: string, pin: string, email: string) => (await co.c.post(`${co.base}/clients`, { name, kraPin: pin, contactName: 'Grace', email })).body.id as string;
  kilima = await client(A, 'Kilima', 'P051000001A', 'grace@kilima.co.ke');
  simba = await client(A, 'Simba', 'P051000002A', 'sam@simba.co.ke');
  theirs = await client(B, 'Theirs', 'P051000003A', 'them@theirs.co.ke');
  grace = (await A.c.get(`${base}/clients/${kilima}/contacts`)).body.contacts[0].id;
  project = (await A.c.post(`${base}/projects`, { name: 'Kilima support', clientId: kilima, billingType: 'time_and_materials', rate: 500_000, status: 'active' })).body.id;
  other = (await A.c.post(`${base}/projects`, { name: 'Simba website', clientId: simba, status: 'active' })).body.id;
  const set = await A.c.put(`${base}/settings/email`, { mode: 'smtp', host: 'mail.duka.co.ke', port: 465, username: 'desk@duka.co.ke', password: randomBytes(12).toString('hex'), fromName: 'Duka Ltd', fromAddress: 'desk@duka.co.ke' });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  registerJob(mailOutJob);
  registerJob(deskRatingsJob);
}, 180_000);
afterAll(async () => { await kit?.close(); });
beforeEach(async () => {
  kit.clock.ms += 61_000;
  gone.length = 0;
  await kit.pg.exec(`set session_replication_role = replica; delete from service_reports; delete from ticket_askers; delete from ticket_ratings; delete from outbound_messages; delete from notices; delete from time_entries; delete from time_bills;
    delete from ticket_events; delete from ticket_removed_words; delete from ticket_messages; delete from tickets; delete from desk_targets; delete from support_plans; delete from desk_settings;
    update client_contacts set email = 'grace@kilima.co.ke', archived_at = null where id = '${grace}'; update mail_settings set mode = 'smtp'; set session_replication_role = origin;`);
});

// ==================================================================== time

describe('time on a request', () => {
  it('goes to the plan’s project, by someone who can’t see projects, and shows on their timesheet and in a time bill', async () => {
    expect((await newPlan()).status).toBe(201);
    const r = await raise();
    const res = await log(r.id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // The project's name and nothing else about it.
    expect(res.body.time).toEqual({
      project: { id: null, name: 'Kilima support', open: true }, everyones: false, hours: 1.5, canLog: true, canChoose: false,
      entries: [{ id: expect.any(String), date: today(), hours: 1.5, note: TIMENOTE, billable: true, by: { id: agent.id, name: 'agent' }, canRemove: true }],
    });
    expect((await agent.c.get(`${base}/projects`)).status).toBe(403);
    expect(await asApp(kit, A.companyId, agent.id, async (q) => (await q(`select id from projects`)).rows)).toEqual([]);

    const week = (await agent.c.get(`${base}/timesheet`)).body;
    expect(week.total).toBe(1.5);
    expect(week.rows).toEqual([expect.objectContaining({ projectId: project, projectName: 'Kilima support', taskId: null, request: { id: r.id, number: r.number }, total: 1.5 })]);
    expect(week.entries[0]).toMatchObject({ request: { id: r.id, number: r.number }, note: TIMENOTE });

    const entry = week.entries[0].id;
    const bill = await A.c.post(`${base}/projects/${project}/time-bills`, { entryIds: [entry], groupBy: 'person' });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    expect(bill.body).toMatchObject({ hours: 1.5, entries: 1 });
    // Held by the draft: no longer theirs to take away.
    expect((await see(r.id)).time.entries[0].canRemove).toBe(false);
    expect((await agent.c.req('DELETE', `${base}/time/${entry}`)).status).toBe(409);
  });

  it('is one’s own, by whoever may answer the request; somebody else’s needs projects:edit', async () => {
    await newPlan();
    const r = await raise();
    // Assigned, an Employee may; before that the request isn't there for them.
    expect((await log(r.id, {}, employee)).status).toBe(404);
    await post(r.id, 'assign', { assigneeId: employee.id });
    expect((await log(r.id, {}, employee)).status).toBe(201);
    expect((await see(r.id, employee)).time).toMatchObject({ project: { id: null, name: 'Kilima support' }, hours: 1.5 });
    // An agent sees only their own; a Project manager, who sees projects, everyone's.
    expect((await see(r.id)).time.entries).toEqual([]);
    expect((await see(r.id, pm)).time).toMatchObject({ everyones: true, hours: 1.5, project: { id: project } });
    for (const who of [agent, employee]) expect((await log(r.id, { userId: accountant.id }, who)).status).toBe(403);
    expect((await log(r.id, { userId: accountant.id }, pm)).status).toBe(201);
    expect((await log(r.id, { userId: B.userId }, pm)).status).toBe(400);
    expect((await log(r.id, {}, accountant)).status).toBe(404);

    // By SQL: in someone else's name, for someone else, unseen, on another project, on a task, into a bill.
    const sql = (who: string, over: { user?: string; project?: string; ticket?: string; by?: string } = {}) =>
      code(who, TIME, [A.companyId, over.user ?? who, over.project ?? project, over.ticket ?? r.id, over.by ?? who]);
    expect(await sql(agent.id)).toBeUndefined();
    expect(await sql(agent.id, { user: employee.id })).toBe('42501');
    expect(await sql(agent.id, { user: employee.id, by: employee.id })).toBe('42501');
    expect(await sql(agent.id, { by: employee.id })).toBe('42501');
    expect(await sql(agent.id, { project: other })).toBe('42501');
    expect(await sql(accountant.id)).toBe('42501');
    expect(await sql(pm.id, { user: B.userId })).toBe('42501');
    expect(await code(null, TIME, [A.companyId, agent.id, project, r.id, agent.id])).toBe('42501');
    expect(await code(B.userId, TIME, [B.companyId, B.userId, project, r.id, B.userId], B.companyId)).toBe('42501');
    // Somebody whose only link is having raised it reads it, and logs nothing.
    await past(`update tickets set created_by = $2, assignee_id = null where id = $1`, [r.id, accountant.id]);
    expect((await log(r.id, {}, accountant)).status).toBe(403);
    expect(await sql(accountant.id)).toBe('42501');
  });

  it('stays with its request and project, and is changed and deleted by its own person', async () => {
    await newPlan();
    const r = await raise();
    const id = (await log(r.id)).body.time.entries[0].id;
    expect((await agent.c.put(`${base}/time/${id}`, { hours: 2, note: 'Longer' })).body).toMatchObject({ hours: 2, note: 'Longer', request: { id: r.id }, billable: true });
    expect((await agent.c.put(`${base}/time/${id}`, { projectId: other })).body.error.code).toBe('TIME_ON_REQUEST');
    expect((await A.c.put(`${base}/time/${id}`, { projectId: other })).body.error.code).toBe('TIME_ON_REQUEST');
    expect((await employee.c.put(`${base}/time/${id}`, { hours: 3 })).status).toBe(404);
    for (const who of [agent.id, A.userId]) {
      expect(await code(who, `update time_entries set project_id = $2 where id = $1`, [id, other])).toBe('42501');
      expect(await code(who, `update time_entries set ticket_id = null where id = $1`, [id])).toBe('42501');
    }
    expect((await agent.c.req('DELETE', `${base}/time/${id}`)).status).toBe(200);
    expect((await see(r.id)).time.hours).toBe(0);
  });

  it('checks what is typed', async () => {
    await newPlan();
    const r = await raise();
    for (const bad of [{ hours: 0 }, { hours: 25 }, { hours: 1.234 }, { hours: '1' }, { date: '2026-13-01' }, { date: '2199-01-01' }, { note: 'x'.repeat(501) }, { billable: 'yes' }, { userId: 'x' }]) {
      expect([400, 403], JSON.stringify(bad)).toContain((await log(r.id, bad)).status);
    }
    expect((await log('not-an-id')).status).toBe(404);
  });

  it('has nowhere to go without a project, until someone who sees projects chooses one of the client’s own', async () => {
    const r = await raise();
    expect((await see(r.id)).time).toMatchObject({ project: null, canLog: false, canChoose: false });
    expect((await log(r.id)).body.error.code).toBe('NO_PROJECT');
    expect((await A.c.get(`${base}/desk/requests/${r.id}/projects`)).body.projects).toEqual([{ id: project, name: 'Kilima support' }]);
    const choose = (projectId: unknown, as: { c: Mem['c'] } = A) => as.c.put(`${base}/desk/requests/${r.id}/project`, { projectId });
    expect((await choose(project)).body.time).toMatchObject({ project: { id: project, open: true }, canChoose: true });
    expect((await log(r.id)).status).toBe(201);
    expect((await choose(other)).status).toBe(400);
    expect((await choose('x')).status).toBe(400);
    for (const who of [agent, pm, employee]) expect((await choose(project, who)).status).toBe(403);
    // The same by SQL. An agent may change a request, but doesn't see projects; an assignee, before the first reply, neither.
    expect(await code(A.userId, `update tickets set project_id = $2 where id = $1`, [r.id, other])).toBe('42501');
    expect(await code(agent.id, `update tickets set project_id = null where id = $1`, [r.id])).toBe('42501');
    expect(await code(pm.id, `update tickets set project_id = null where id = $1`, [r.id])).toBe('42501');
    // In the request's record, by name to those who see projects.
    const events = (await see(r.id, A)).events.filter((e: any) => e.field === 'project');
    expect(events).toEqual([expect.objectContaining({ kind: 'edited', from: null, to: 'Kilima support' })]);
    expect((await see(r.id)).events.find((e: any) => e.field === 'project').to).toBe('another project');
    // Another client: the project doesn't come along.
    expect((await agent.c.put(`${base}/desk/requests/${r.id}`, { clientId: simba, contactId: null })).body.time.project).toBeNull();
    // A project that is closed, and one that has gone to another client.
    await agent.c.put(`${base}/desk/requests/${r.id}`, { clientId: kilima });
    await choose(project);
    await past(`update projects set status = 'done' where id = $1`, [project]);
    expect((await log(r.id)).body.error.code).toBe('PROJECT_CLOSED');
    await past(`update projects set status = 'active', client_id = $2 where id = $1`, [project, simba]);
    expect((await see(r.id)).time.project).toBeNull();
    await past(`update projects set client_id = $2 where id = $1`, [project, kilima]);
    // Closed: its project is settled, and time can still be written down.
    await post(r.id, 'status', { status: 'closed' });
    expect((await choose(null)).status).toBe(409);
    expect(await code(A.userId, `update tickets set project_id = null where id = $1`, [r.id])).toBe('P0001');
    expect((await log(r.id)).status).toBe(201);
  });

  it('tells nobody a project’s name who doesn’t see the request', async () => {
    await newPlan();
    const r = await raise();
    const name = (who: string, company = A.companyId) => asApp(kit, company, who, async (q) => (await q(`select name from desk_time_project($1)`, [r.id])).rows);
    expect(await name(agent.id)).toHaveLength(1);
    expect(await name(accountant.id)).toEqual([]);
    expect(await name(B.userId, B.companyId)).toEqual([]);
    // The setting that opens the functions' own way in opens nothing to anyone else.
    const open = await asApp(kit, A.companyId, employee.id, async (q) => {
      await q(`select set_config('app.desk_time', 'on', true), set_config('app.desk_watch', 'on', true)`);
      return [(await q(`select id from projects`)).rows, (await q(`select id from support_plans`)).rows, (await q(`select id from time_entries`)).rows, (await q(`select ticket_id from ticket_ratings`)).rows];
    });
    expect(open).toEqual([[], [], [], []]);
  });
});

// ================================================================= ratings

const askOn = () => A.c.put(`${base}/desk/settings`, { hours: [1, 2, 3, 4, 5].map(() => ({ opens: 480, closes: 1020 })).concat([null as any, null as any]), autoCloseDays: 7, ratingOn: true });
const ask = () => runJobBody(kit.deps, deskRatingsJob);
const send = async () => { kit.clock.ms += 61_000; await runJobBody(kit.deps, mailOutJob); return gone.filter((m) => m.subject.startsWith('How did we do?')); };
const tokenIn = (m: MailMessage) => /https:\/\/axyon\.example\.test\/rate\/([A-Za-z0-9_-]+)/.exec(m.text)![1]!;
const close = async (id: string) => expect((await post(id, 'status', { status: 'closed' })).status).toBe(200);
/** Someone with no sign-in at all. */
const visitor = () => new Client(kit.app);
/** A closed request, and the token in the one email about it. */
const asked = async (fields: object = {}) => {
  await askOn();
  const r = await raise(fields);
  await post(r.id, 'messages', { kind: 'note', body: NOTE });
  await close(r.id);
  await ask();
  const [m] = await send();
  return { r, mail: m!, token: tokenIn(m!) };
};

describe('how did we do?', () => {
  it('asks whoever asked, once, after closing, and takes one answer', async () => {
    const { r, mail, token } = await asked();
    expect(mail.to).toEqual({ name: 'Grace', address: 'grace@kilima.co.ke' });
    expect(mail.text).toBe(`Duka Ltd has closed “Printer jams” (${r.number}).\n\nTell us how we did. It takes a moment:\n\nhttps://axyon.example.test/rate/${token}\n\nThe link works once, for 30 days.\n\nDuka Ltd\nSent with Axyon`);
    // Never asked again.
    await ask();
    expect(await send()).toHaveLength(1);

    const c = visitor();
    const page = await c.get(`/v1/public/ratings/${token}`);
    // The company and the number. Not who asked, for whom, what about, or anything anyone wrote.
    expect(page.body).toEqual({ company: 'Duka Ltd', number: r.number, actionColor: null });
    await kit.pg.query(`insert into company_branding (company_id, primary_color, secondary_color) values ($1, '#0B5D3B', '#FFE680') on conflict (company_id) do nothing`, [A.companyId]);
    expect((await c.get(`/v1/public/ratings/${token}`)).body.actionColor).toMatch(/^#[0-9A-F]{6}$/i);
    expect((await see(r.id)).rating).toEqual({ askedAt: expect.any(String), until: expect.any(String), given: null, to: 'gr…@kilima.co.ke', waiting: false, problem: null });
    for (const bad of [{}, { score: 0 }, { score: 6 }, { score: 2.5 }, { score: '5' }, { score: 5, comment: 'x'.repeat(1001) }, { score: 5, comment: 7 }]) expect((await c.post(`/v1/public/ratings/${token}`, bad)).status).toBe(400);
    expect((await c.post(`/v1/public/ratings/${token}`, { score: 4, comment: ' Quick.\u202e Thank you ' })).body).toEqual({ rated: true });

    // The second use, and looking again, find nothing: the same nothing as a link that never was.
    for (const t of [token, 'A'.repeat(43), 'short']) {
      const read = await visitor().get(`/v1/public/ratings/${t}`);
      const write = await visitor().post(`/v1/public/ratings/${t}`, { score: 1 });
      expect([read.status, write.status, read.body, write.body]).toEqual([404, 404, read.body, read.body]);
    }
    const after = await see(r.id);
    expect(after.rating.given).toEqual({ score: 4, comment: 'Quick. Thank you', at: expect.any(String) });
    expect(after.events.filter((e: any) => e.kind === 'rated')).toEqual([expect.objectContaining({ to: '4', by: null })]);
    expect(await all(`select actor_id, detail from audit_log where action = 'request.rated'`)).toEqual([{ actor_id: null, detail: { score: 4, via: 'client link' } }]);
  });

  it('keeps the hash alone: the token is in no row, no answer and no log', async () => {
    const { r, token } = await asked();
    const [row] = await all(`select token_hash, octet_length(token_hash) as n from ticket_ratings`);
    expect(Buffer.from(row.token_hash)).toEqual(tokenHash(token));
    for (const t of ['ticket_ratings', 'outbound_messages', 'audit_log', 'ticket_events', 'notices']) expect(JSON.stringify(await all(`select * from ${t}`)), t).not.toContain(token);
    expect(JSON.stringify([await see(r.id, A), (await A.c.get(`${base}/settings/email/messages`)).body])).not.toContain(token);
    expect(redactUrl(`/v1/public/ratings/${token}?a=1`)).toBe('/v1/public/ratings/[token]?a=1');
    expect(redactUrl(`/v1/public/ratings/${token}`)).toBe('/v1/public/ratings/[token]');
    // Nor may the app's role read the hash.
    expect(await code(A.userId, `select token_hash from ticket_ratings`)).toBe('42501');
  });

  it('lets nobody in the company, the owner and system work included, rate, change a rating or make a link', async () => {
    const { r, token } = await asked();
    const [ticket] = [r.id];
    const hash = Buffer.alloc(32, 7);
    const tries: [string, unknown[]][] = [
      [`update ticket_ratings set score = 5, rated_at = now(), via = 'link' where ticket_id = $1`, [ticket]],
      [`update ticket_ratings set token_hash = $2::bytea where ticket_id = $1`, [ticket, hash]],
      [`insert into ticket_ratings (ticket_id, company_id, token_hash) values ($1, $2, $3::bytea) on conflict (ticket_id) do update set token_hash = excluded.token_hash`, [ticket, A.companyId, hash]],
      [`delete from ticket_ratings where ticket_id = $1`, [ticket]], [`truncate ticket_ratings`, []],
      [`select * from desk_rating_ask($1::bytea)`, [hash]], [`select desk_rating_companies()`, []], [`select public_rate($1::bytea, 5, null)`, [hash]], [`select public_rating($1::bytea)`, [hash]],
      [`select desk_rating_failed($1, 'X')`, [ticket]], [`update ticket_askers set address = 'x@x.example' where ticket_id = $1`, [ticket]], [`insert into ticket_askers (ticket_id, company_id, contact_id, address) values ($1, $2, $3, 'x@x.example')`, [ticket, A.companyId, grace]], [`delete from ticket_askers where ticket_id = $1`, [ticket]],
      [`select * from desk_ratings_due(null)`, []], [`select * from desk_rating_mail($1)`, [ticket]],
      [`insert into ticket_events (company_id, ticket_id, kind, to_value) values ($2, $1, 'rated', '5')`, [ticket, A.companyId]],
    ];
    for (const who of [A.userId, agent.id, null]) for (const [text, params] of tries) expect(await code(who, text, params), `${who} ${text}`).toBe('42501');
    expect((await visitor().post(`/v1/public/ratings/${token}`, { score: 2 })).status).toBe(200);
    // Once given, not even the owning role changes it.
    expect((await refusal(() => kit.pg.query(`update ticket_ratings set score = 5`)))?.code).toBe('42501');
    expect(await refusal(() => kit.pg.query(`delete from ticket_ratings`))).not.toBeNull();
  });

  it('gives the public role those two functions and no table', async () => {
    const as = (text: string, params: unknown[] = []) => refusal(() => kit.deps.db.run('axyon_public', {}, (sql) => sql.query(text, params)));
    for (const t of ['ticket_ratings', 'tickets', 'ticket_messages', 'service_reports', 'time_entries']) expect((await as(`select * from ${t}`))?.code, t).toBe('42501');
    for (const f of [`select desk_month('2026-01-01', null)`, `select desk_rating_ask('\\x00')`, `select desk_my_time_projects()`]) expect((await as(f))?.code, f).toBe('42501');
    // And leaves no company switched on behind it.
    const { token } = await asked();
    expect(await kit.deps.db.run('axyon_public', {}, async (sql) => {
      await sql.query(`select public_rating($1::bytea)`, [tokenHash(token)]);
      return (await sql.query(`select current_setting('app.company_id', true) as c, current_setting('app.desk_watch', true) as w, current_setting('app.token_hash', true) as t`)).rows;
    })).toEqual([{ c: '', w: '', t: '' }]);
  });

  it('refuses a link past its thirty days, and holds each link to ten tries a minute', async () => {
    const { token } = await asked();
    await past(`update ticket_ratings set asked_at = now() - interval '30 days 1 second', expires_at = now() - interval '1 second'`);
    expect((await visitor().get(`/v1/public/ratings/${token}`)).status).toBe(404);
    expect((await visitor().post(`/v1/public/ratings/${token}`, { score: 5 })).status).toBe(404);
    const tries = [];
    for (let i = 0; i < 11; i++) tries.push((await visitor().post(`/v1/public/ratings/${'B'.repeat(43)}`, { score: 5 })).status);
    expect([tries.slice(0, 10).every((s) => s === 404), tries[10]]).toEqual([true, 429]);
    expect((await visitor().get(`/v1/public/r%61tings/${token}`)).status).toBe(404);
  });

  it('asks nobody while ratings or email are off, too late, or about a merged request', async () => {
    const quiet = async () => { await ask(); expect(await all(`select ticket_id from ticket_ratings`)).toEqual([]); };
    const r = await raise();
    await close(r.id);
    await quiet(); // Off until someone with desk:admin turns it on.
    expect((await agent.c.put(`${base}/desk/settings`, { ratingOn: true })).status).toBe(403);
    expect(await code(agent.id, `insert into desk_settings (company_id, opens, closes, rating_on) values ($1, '{480,480,480,480,480,null,null}', '{1020,1020,1020,1020,1020,null,null}', true)`, [A.companyId])).toBe('42501');
    expect((await askOn()).body.ratingOn).toBe(true);
    await kit.pg.query(`update mail_settings set mode = 'off'`);
    await quiet();
    await kit.pg.query(`update mail_settings set mode = 'smtp'`);
    await past(`update tickets set closed_at = now() - interval '4 days'`);
    await quiet();
    const [a, b] = [await raise(), await raise()];
    await post(a.id, 'merge', { into: b.id });
    await quiet();
    await close(b.id);
    await ask();
    expect(await all(`select ticket_id from ticket_ratings`)).toEqual([{ ticket_id: b.id }]);
    // Saving the hours alone leaves the choice as it was.
    const set = (await A.c.get(`${base}/desk/setup`)).body;
    expect((await A.c.put(`${base}/desk/settings`, { hours: set.hours, autoCloseDays: 9 })).body).toMatchObject({ autoCloseDays: 9, ratingOn: true });
  });

  const email = (address: string | null) => A.c.put(`${base}/clients/${kilima}/contacts/${grace}`, { email: address });
  it('sends the link only to the address the request was raised with, and says why when it can’t (review, M1)', async () => {
    await askOn();
    /** Raise, do something, close, let the worker look: nothing goes, and the request says why for good. */
    const refused = async (reason: string, words: RegExp, during: (id: string) => Promise<unknown>, fields: object = {}) => {
      const r = await raise(fields);
      await during(r.id);
      await close(r.id);
      await ask();
      expect(await all(`select not_asked, token_hash from ticket_ratings where ticket_id = $1`, [r.id]), reason).toEqual([{ not_asked: reason, token_hash: null }]);
      expect((await see(r.id)).rating).toMatchObject({ given: null, to: null, waiting: false, problem: expect.stringMatching(words) });
      await past(`update client_contacts set email = 'grace@kilima.co.ke', archived_at = null, is_primary = true where id = $1`, [grace]);
      await ask();
      expect(await send()).toEqual([]);
      expect(await all(`select id from outbound_messages where kind = 'ticket_rating'`)).toEqual([]);
    };
    // The review's proof: the address changed to one's own before closing, tag and all.
    await refused('address_changed', /email address changed after/, () => email('agent+me@duka.example'));
    await refused('address_changed', /email address changed after/, () => email('friend@elsewhere.example'));
    await refused('contact_changed', /names someone else/, (id) => agent.c.put(`${base}/desk/requests/${id}`, { clientId: simba, contactId: null }));
    await refused('contact_changed', /names someone else/, (id) => agent.c.put(`${base}/desk/requests/${id}`, { contactId: grace }), { contactId: null });
    await refused('no_address', /nobody to email/, async () => undefined, { contactId: null });
    await refused('archived', /archived/, () => past(`update client_contacts set is_primary = false, archived_at = now() where id = $1`, [grace]));
    // Raised for one of the company's own mailboxes, however it is written.
    for (const own of ['agent@duka.example', 'agent+client@duka.example']) {
      await past(`update client_contacts set email = $2 where id = $1`, [grace, own]);
      await refused('own_people', /someone in your company/, async () => undefined);
    }
  });

  it('calls a waiting link off when the address changes, and never sends it anywhere else (review, M1)', async () => {
    await askOn();
    const r = await raise();
    await close(r.id);
    await ask();
    expect((await see(r.id)).rating).toMatchObject({ waiting: true, problem: null });
    expect((await email('agent@duka.example')).status).toBe(200);
    expect(await all(`select to_address, status, secret_sealed from outbound_messages where kind = 'ticket_rating'`)).toEqual([{ to_address: 'grace@kilima.co.ke', status: 'cancelled', secret_sealed: null }]);
    expect(await all(`select not_asked, token_hash from ticket_ratings`)).toEqual([{ not_asked: 'address_changed', token_hash: null }]);
    expect((await see(r.id)).rating.problem).toMatch(/changed after/);
    await email('grace@kilima.co.ke');
    await ask();
    expect(await send()).toEqual([]);
    // A reply still follows its contact, as before.
    const other = await raise();
    await post(other.id, 'messages', { kind: 'reply', body: 'Hello' });
    await email('new@kilima.co.ke');
    expect((await all(`select distinct to_address from outbound_messages where status = 'queued'`))).toEqual([{ to_address: 'new@kilima.co.ke' }]);
  });

  it('takes the address anew when the client writes through their own sign-in', async () => {
    await askOn();
    const r = await raise();
    await email('grace.new@kilima.co.ke');
    // What the portal's own function will write (PT-3). No role of the app can.
    await kit.pg.query(`insert into ticket_messages (company_id, ticket_id, kind, body, author_portal_user_id) values ($1, $2, 'client', 'Any news?', gen_random_uuid())`, [A.companyId, r.id]);
    await close(r.id);
    await ask();
    const [m] = await send();
    expect(m!.to.address).toBe('grace.new@kilima.co.ke');
  });

  it('shows the address asked, shortened, to those who may see the contact, on the request and beside the report', async () => {
    const { r, token } = await asked();
    await visitor().post(`/v1/public/ratings/${token}`, { score: 5 });
    expect((await see(r.id)).rating.to).toBe('gr…@kilima.co.ke');
    const month = kenyaDate(new Date()).slice(0, 7);
    const page = async () => (await agent.c.get(`${base}/desk/reports/${kilima}/${month}`)).body;
    expect((await page()).askedAt).toEqual([{ id: r.id, number: r.number, score: 5, to: 'gr…@kilima.co.ke' }]);
    expect(JSON.stringify((await page()).figures)).not.toContain('kilima.co.ke');
    // Without clients:view: the score, and not where it was asked, in the database too.
    await kit.pg.query(`delete from role_permissions where module = 'clients' and role_id = (select role_id from memberships where user_id = $1)`, [agent.id]);
    try {
      expect((await see(r.id)).rating).toMatchObject({ to: null, given: { score: 5 } });
      expect((await page()).askedAt).toEqual([]);
      expect(await asApp(kit, A.companyId, agent.id, async (q) => (await q(`select address from ticket_askers`)).rows)).toEqual([]);
    } finally {
      await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) select company_id, role_id, 'clients', 'view' from memberships where user_id = $1`, [agent.id]);
    }
    expect(await asApp(kit, B.companyId, B.userId, async (q) => (await q(`select address from ticket_askers`)).rows)).toEqual([]);
  });

  it('shows on the request why an ask failed, and tries again (review, L2)', async () => {
    await askOn();
    const r = await raise();
    await close(r.id);
    await kit.pg.exec(`create function broken_outbox() returns trigger language plpgsql as $$ begin raise exception 'secret words' using errcode = '53100'; end $$; create trigger broken_outbox before insert on outbound_messages for each row execute function broken_outbox();`);
    try { await ask(); } finally { await kit.pg.exec(`drop trigger broken_outbox on outbound_messages; drop function broken_outbox();`); }
    const problem = (await see(r.id)).rating.problem;
    expect(problem).toMatch(/couldn’t be made \([A-Za-z0-9_ ]*53100\)/);
    expect(problem).not.toContain('secret words');
    await past(`update ticket_ratings set asked_at = now() - interval '11 minutes', expires_at = now() + interval '1 day'`);
    await ask();
    expect(await send()).toHaveLength(1);
    expect((await see(r.id)).rating).toMatchObject({ problem: null, waiting: false });
    // Held or failed on its way: the reason, to someone who can't see the outbox; nothing to someone who can't see the request.
    for (const [set, words] of [[`status = 'held', held_reason = 'address_limit', sent_at = null`, /ten in an hour/], [`status = 'failed', held_reason = null, last_error = 'SMTP_550'`, /reply 550/], [`status = 'cancelled'`, /called off/]] as const) {
      await past(`update outbound_messages set ${set} where kind = 'ticket_rating'`);
      expect((await see(r.id)).rating.problem).toMatch(words);
    }
    const mail = (who: string) => asApp(kit, A.companyId, who, async (q) => (await q(`select status from desk_rating_email($1)`, [r.id])).rows);
    expect([await mail(agent.id), await mail(accountant.id)]).toEqual([[{ status: 'cancelled' }], []]);
  });

  it('asks one person at most once a day, however many of their requests are closed', async () => {
    await askOn();
    const [a, b] = [await raise(), await raise()];
    await close(a.id);
    await close(b.id);
    await ask();
    await ask();
    expect(await send()).toHaveLength(1);
    await past(`update ticket_ratings set asked_at = asked_at - interval '25 hours', expires_at = expires_at - interval '25 hours'`);
    await past(`update outbound_messages set created_at = created_at - interval '25 hours'`);
    await ask();
    expect(await send()).toHaveLength(2);
  });

  it('takes up again what stopped between keeping the hash and queueing the email', async () => {
    await askOn();
    const r = await raise();
    await close(r.id);
    const lost = tokenHash('L'.repeat(43));
    const take = () => kit.deps.db.run('axyon_worker', { companyId: A.companyId }, async (sql) => (await sql.query(`select ticket_id from desk_rating_ask($1::bytea)`, [lost])).rows);
    expect(await take()).toEqual([{ ticket_id: r.id }]);
    expect(await take()).toEqual([]);
    await past(`update ticket_ratings set asked_at = now() - interval '11 minutes', expires_at = now() + interval '29 days'`);
    await ask();
    const [m] = await send();
    expect((await visitor().get(`/v1/public/ratings/${'L'.repeat(43)}`)).status).toBe(404);
    expect((await visitor().post(`/v1/public/ratings/${tokenIn(m!)}`, { score: 5 })).status).toBe(200);
  });

  it('lets no one write the email by hand, and only its own words to its own person', async () => {
    await askOn();
    const r = await raise();
    await close(r.id);
    const token = 'T'.repeat(43);
    await kit.deps.db.run('axyon_worker', { companyId: A.companyId }, (sql) => sql.query(`select desk_rating_ask($1::bytea)`, [tokenHash(token)]));
    const body = (link = 'https://axyon.example.test/rate/[[axyon:secret]]', title = 'Printer jams') =>
      `Duka Ltd has closed “${title}” (${r.number}).\n\nTell us how we did. It takes a moment:\n\n${link}\n\nThe link works once, for 30 days.\n\nDuka Ltd\nSent with Axyon`;
    const out = (who: string | null, over: Record<string, unknown> = {}) => {
      const v = { address: 'grace@kilima.co.ke', name: 'Grace', subject: `How did we do? (${r.number})`, body: body(), type: 'ticket', id: r.id, ...over };
      return code(who, `insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, secret_sealed, related_type, related_id, status) values ($1, 'ticket_rating', $2, $3, $4, $5, 'v1.a.b.c', $6, $7, 'queued')`,
        [A.companyId, v.address, v.name, v.subject, v.body, v.type, v.id]);
    };
    for (const who of [A.userId, agent.id]) expect(await out(who)).toBe('42501');
    for (const over of [{ address: 'thief@else.example' }, { subject: 'Win a prize' }, { body: body(undefined, 'Something else') }, { body: body('https://evil.example/x?[[axyon:secret]]') },
      { body: body('Click https://evil.example https://axyon.example.test/rate/[[axyon:secret]]') }, { id: (await raise()).id }, { type: 'invoice' }]) expect(await out(null, over), JSON.stringify(over)).toBe('42501');
    expect(await out(null)).toBeUndefined();
    expect(await out(null)).toBe('23505');
  });

  it('is seen by whoever sees the request, and by no other company', async () => {
    const { r, token } = await asked();
    await visitor().post(`/v1/public/ratings/${token}`, { score: 3 });
    const seen = (who: string, company = A.companyId) => asApp(kit, company, who, async (q) => (await q(`select score from ticket_ratings`)).rows);
    expect(await seen(agent.id)).toEqual([{ score: 3 }]);
    expect(await seen(accountant.id)).toEqual([]);
    expect(await seen(B.userId, B.companyId)).toEqual([]);
    expect((await see(r.id, employee)).error.code).toBe('NOT_FOUND');
  });
});

// ================================================================= reports

/** November 2026, which is over. */
const NOV = '2026-11';
const list = async (as: { c: Mem['c'] } = A, month = NOV) => (await as.c.get(`${base}/desk/reports?month=${month}`)).body;
const report = async (client = kilima, as: { c: Mem['c'] } = A, q = '') => (await as.c.get(`${base}/desk/reports/${client}/${NOV}${q}`)).body;
const issueIt = (seal: unknown, client = kilima, as: { c: Mem['c'] } = A, month = NOV) => as.c.post(`${base}/desk/reports/${client}/${month}`, { seal });
/** A request as if it had lived in November: raised, answered and closed on those days, with its misses marked on theirs. */
async function lived(o: { raised: string; answered?: string; closed?: string; lateReply?: string; lateEnd?: string; client?: string; events?: [string, string, string, string][]; subject?: string }) {
  const r = await raise({ subject: o.subject ?? 'Printer jams', ...(o.client ? { clientId: o.client, contactId: null } : {}) });
  await past(`update tickets set opened_at = $2::timestamptz, created_at = $2::timestamptz, first_responded_at = $3::timestamptz, closed_at = $4::timestamptz, status = $5, breached_response = $6, breached_resolution = $7 where id = $1`,
    [r.id, o.raised, o.answered ?? null, o.closed ?? null, o.closed ? 'closed' : 'open', Boolean(o.lateReply), Boolean(o.lateEnd)]);
  const event = (kind: string, from: string | null, to: string, at: string) => past(`insert into ticket_events (company_id, ticket_id, kind, from_value, to_value, at) values ($1, $2, $3, $4, $5, $6)`, [A.companyId, r.id, kind, from, to, at]);
  if (o.lateReply) await event('target_missed', null, 'first_reply', o.lateReply);
  if (o.lateEnd) await event('target_missed', null, 'resolution', o.lateEnd);
  for (const [kind, from, to, at] of o.events ?? []) await event(kind, from, to, at);
  return r;
}
const spent = (ticket: string, date: string, hours: number, user = agent.id) => past(
  `insert into time_entries (company_id, user_id, project_id, ticket_id, entry_date, hours, note, created_by) values ($1, $2, $3, $4, $5, $6, $7, $2)`, [A.companyId, user, project, ticket, date, hours, TIMENOTE]);
const rate = (ticket: string, score: number, at: string, comment: string | null = null) => past(
  `insert into ticket_ratings (ticket_id, company_id, token_hash, asked_at, expires_at, score, comment, rated_at, via) values ($1::uuid, $2, sha256(convert_to($1::uuid::text, 'UTF8')), $4::timestamptz, $4::timestamptz + interval '30 days', $3, $5, $4::timestamptz, 'link')`, [ticket, A.companyId, score, at, comment]);
/** A November worth reporting. */
async function november() {
  await newPlan();
  // Raised in October, answered then, closed late in November.
  const old = await lived({ raised: '2026-10-28T08:00Z', answered: '2026-10-28T09:00Z', lateEnd: '2026-11-02T08:00Z', closed: '2026-11-03T08:00Z' });
  // All well. Its last hour is the last of November in Nairobi.
  const good = await lived({ raised: '2026-11-04T08:00Z', answered: '2026-11-04T09:00Z', closed: '2026-11-30T20:59Z', events: [['status', 'resolved', 'open', '2026-11-05T08:00Z'], ['priority', 'urgent', 'normal', '2026-11-04T08:30Z'], ['priority', 'low', 'high', '2026-11-04T08:40Z']] });
  // Answered late, and still open when the month ended (closed a minute into December, Nairobi time).
  const late = await lived({ raised: '2026-11-20T08:00Z', lateReply: '2026-11-23T08:00Z', answered: '2026-11-24T08:00Z', closed: '2026-11-30T21:01Z', subject: 'Email <b>down</b>' });
  // Raised in November and missed only in December.
  const next = await lived({ raised: '2026-11-30T09:00Z', lateReply: '2026-12-01T08:00Z' });
  await post(next.id, 'messages', { kind: 'note', body: NOTE });
  await spent(good.id, '2026-11-04', 2.5);
  await spent(late.id, '2026-11-30', 1.25, employee.id);
  await spent(late.id, '2026-12-01', 5);
  await rate(old.id, 5, '2026-11-10T08:00Z', 'hippo-comment');
  await rate(good.id, 2, '2026-11-30T20:59:59Z');
  await rate(late.id, 1, '2026-12-02T08:00Z');
  return { old, good, late, next };
}

describe('the monthly service report', () => {
  it('counts each thing in its own month, by Nairobi’s clock', async () => {
    const { old, good, late, next } = await november();
    const { figures } = await report();
    expect(figures).toEqual({
      v: 1, month: NOV, company: 'Duka Ltd', client: 'Kilima', plan: 'Managed IT',
      raised: 3, closed: 2, merged: 0, stillOpen: 2, own: 0, reopened: 1, lowered: 1,
      firstReply: { met: 1, missed: 1 }, resolution: { met: 1, missed: 1 }, hours: { used: 3.75, included: 10 }, ratings: { count: 2, average: 3.5 },
      requests: [
        { number: old.number, title: 'Printer jams', raisedOn: '2026-10-28', closedOn: '2026-11-03', lateReply: false, lateEnd: true },
        { number: good.number, title: 'Printer jams', raisedOn: '2026-11-04', closedOn: '2026-11-30', lateReply: false, lateEnd: false },
        { number: late.number, title: 'Email <b>down</b>', raisedOn: '2026-11-20', closedOn: null, lateReply: true, lateEnd: false },
        { number: next.number, title: 'Printer jams', raisedOn: '2026-11-30', closedOn: null, lateReply: false, lateEnd: false },
      ], notListed: 0,
    });
    // The miss of December is in December, once.
    const december = (await list(A, '2026-12')).rows[0].figures;
    expect(december).toMatchObject({ firstReply: { met: 0, missed: 1 }, resolution: { met: 1, missed: 0 }, hours: { used: 5 }, ratings: { count: 1, average: 1 } });
  });

  it('shows the same figures to everyone who may see them, whoever logged the time', async () => {
    await november();
    const mine = await report();
    for (const who of [agent, pm]) {
      const seen = await report(kilima, who);
      expect([seen.figures, seen.seal, seen.can.issue]).toEqual([mine.figures, mine.seal, false]);
      expect((await list(who)).rows.map((x: any) => x.figures)).toEqual([mine.figures]);
    }
    for (const who of [employee, accountant]) {
      expect((await who.c.get(`${base}/desk/reports?month=${NOV}`)).status).toBe(403);
      expect((await who.c.get(`${base}/desk/reports/${kilima}/${NOV}`)).status).toBe(403);
      expect(await code(who.id, `select * from desk_month('2026-11-01', null)`)).toBe('42501');
    }
    expect((await B.c.get(`${B.base}/desk/reports?month=${NOV}`)).body.rows).toEqual([]);
    expect((await B.c.get(`${B.base}/desk/reports/${kilima}/${NOV}`)).status).toBe(404);
    for (const month of ['', '2026-13', '1999-01', '2026-1', `2026-11-01`]) expect((await A.c.get(`${base}/desk/reports?month=${month}`)).status, month).toBe(400);
  });

  it('never holds a note, a message, a name, what was written about time, a comment, or hours nobody agreed on', async () => {
    const { good } = await november();
    await post(good.id, 'messages', { kind: 'reply', body: 'otter-reply' });
    await issueIt((await report()).seal);
    const everything = JSON.stringify([await report(), await list(), await all(`select figures from service_reports`)]);
    for (const word of [NOTE, TIMENOTE, 'otter-reply', 'hippo-comment', 'Grace', 'agent', 'employee', 'grace@']) expect(everything, word).not.toContain(word);
    // A plan with no hours: none are given, though time was spent.
    await past(`update support_plans set hours_included = null`);
    expect((await report(kilima, A, '?version=now')).figures.hours).toBeNull();
    // No function that can be called reads a message for it.
    const { rows } = await kit.pg.query<{ n: string }>(`select proname as n from pg_proc where pronamespace = 'public'::regnamespace and prosrc ~ 'ticket_messages|ticket_removed_words' and proname in ('desk_month', 'public_rating', 'public_rate', 'desk_rating_mail', 'desk_rating_ask', 'guard_service_report', 'desk_time_project')`);
    expect(rows).toEqual([]);
  });

  it('is issued as it was read, by desk:approve, once the month is over, and kept as it was sent', async () => {
    const { late } = await november();
    const before = await report();
    expect(before).toMatchObject({ over: true, issued: null, versions: [], changed: false, can: { issue: true } });
    for (const who of [agent, pm, employee]) expect((await issueIt(before.seal, kilima, who)).status).toBe(403);
    for (const bad of [undefined, 'x', 7]) expect((await issueIt(bad)).status).toBe(400);
    expect((await issueIt('0'.repeat(64))).body.error.code).toBe('FIGURES_CHANGED');
    expect(await all(`select id from service_reports`)).toEqual([]);
    expect((await issueIt(before.seal, simba)).status).toBe(409);
    expect((await issueIt(before.seal, theirs)).status).toBe(409);
    expect((await issueIt(before.seal, kilima, A, kenyaDate(new Date()).slice(0, 7))).body.error.code).toBe('MONTH_NOT_OVER');

    const done = await issueIt(before.seal);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({ figures: before.figures, issued: { version: 1, by: 'Ian Owner', intact: true }, changed: false, can: { issue: false } });
    expect((await list()).rows).toEqual([{ clientId: kilima, figures: before.figures, issued: { version: 1, at: expect.any(String), by: 'Ian Owner', changed: false } }]);
    // Issuing the same again makes nothing.
    expect((await issueIt(before.seal)).body.error).toMatchObject({ code: 'NOTHING_TO_ISSUE', message: 'Nothing has changed since this report was issued' });

    // The world moves; the report doesn't, on the list or the page. The figures as they stand are a click away.
    await spent(late.id, '2026-11-24', 4);
    await past(`update clients set name = 'Kilima Holdings' where id = $1`, [kilima]);
    const after = await report();
    expect([after.figures, after.changed, after.can.issue]).toEqual([before.figures, true, true]);
    expect((await list()).rows[0]).toMatchObject({ figures: before.figures, issued: { changed: true } });
    const now = await report(kilima, A, '?version=now');
    expect(now).toMatchObject({ issued: null, figures: { client: 'Kilima Holdings', hours: { used: 7.75 } } });
    // Put right with a second one; the first stays.
    expect((await issueIt(before.seal)).body.error.code).toBe('FIGURES_CHANGED');
    expect((await issueIt(now.seal)).body).toMatchObject({ issued: { version: 2 }, figures: now.figures });
    expect((await report(kilima, A, '?version=1')).figures).toEqual(before.figures);
    expect((await A.c.get(`${base}/desk/reports/${kilima}/${NOV}?version=9`)).status).toBe(404);
    await past(`update clients set name = 'Kilima' where id = $1`, [kilima]);
  });

  it('takes no figures from anyone, and is never changed, by SQL', async () => {
    await november();
    const put = `insert into service_reports (company_id, client_id, month) values ($1, $2, $3)`;
    for (const who of [agent.id, pm.id, employee.id, null]) expect(await code(who, put, [A.companyId, kilima, '2026-11-01'])).toBe('42501');
    expect(await code(B.userId, put, [A.companyId, kilima, '2026-11-01'], B.companyId)).toBe('42501');
    expect(await code(B.userId, put, [B.companyId, kilima, '2026-11-01'], B.companyId)).toBe('P0001');
    for (const column of ['figures', 'version', 'sealed_sha256', 'issued_by', 'issued_at']) expect(await code(A.userId, `insert into service_reports (company_id, client_id, month, ${column}) values ($1, $2, '2026-11-01', null)`, [A.companyId, kilima]), column).toBe('42501');
    expect(await code(A.userId, put, [A.companyId, kilima, `${kenyaDate(new Date()).slice(0, 7)}-01`])).toBe('P0001');
    expect(await code(A.userId, put, [A.companyId, kilima, '2026-11-02'])).not.toBeUndefined();
    expect(await code(A.userId, put, [A.companyId, kilima, '2026-11-01'])).toBeUndefined();
    for (const text of [`update service_reports set figures = '{}'`, `update service_reports set issued_at = now()`, `delete from service_reports`, `truncate service_reports`]) {
      expect(await code(A.userId, text), text).toBe('42501');
      expect(await refusal(() => kit.pg.query(text)), text).not.toBeNull();
    }
    // Even with the triggers off, figures that aren't the sealed ones don't fit.
    expect(await refusal(() => past(`update service_reports set figures = figures || '{"raised": 0}'`))).toMatchObject({ code: '23514' });
    expect(await asApp(kit, A.companyId, employee.id, async (q) => (await q(`select id from service_reports`)).rows)).toEqual([]);
  });

  it('counts a request merged away as closed, never as resolved in time, and takes a late priority change as it was', async () => {
    const a = await lived({ raised: '2026-11-04T08:00Z', answered: '2026-11-04T09:00Z', closed: '2026-11-05T08:00Z' });
    const b = await lived({ raised: '2026-11-04T08:00Z', answered: '2026-11-04T09:00Z' });
    await past(`update tickets set merged_into = $2 where id = $1`, [a.id, b.id]);
    expect((await report()).figures).toMatchObject({ plan: null, hours: null, ratings: null, closed: 1, merged: 1, stillOpen: 1, resolution: { met: 0, missed: 0 }, firstReply: { met: 2, missed: 0 } });
  });

  it('counts every request for the client, a miss included, and keeps out only the subject of one staff raised naming nobody (review, L1 and N1)', async () => {
    await newPlan();
    const named = await lived({ raised: '2026-11-04T08:00Z', lateEnd: '2026-11-05T08:00Z' });
    const own = await lived({ raised: '2026-11-06T08:00Z', lateEnd: '2026-11-07T08:00Z', client: kilima, subject: 'Chase overdue invoice' });
    await spent(own.id, '2026-11-06', 1);
    const { figures } = await report();
    expect(figures).toMatchObject({ raised: 2, stillOpen: 2, own: 1, firstReply: { met: 0, missed: 0 }, resolution: { met: 0, missed: 2 }, hours: { used: 1 } });
    expect(figures.requests).toEqual([
      { number: named.number, title: 'Printer jams', raisedOn: '2026-11-04', closedOn: null, lateReply: false, lateEnd: true },
      { number: own.number, title: null, raisedOn: '2026-11-06', closedOn: null, lateReply: false, lateEnd: true },
    ]);
    expect(JSON.stringify([await report(), await list()])).not.toContain('Chase');
    // Taking the contact off a request later changes nothing.
    await agent.c.put(`${base}/desk/requests/${named.id}`, { contactId: null });
    expect((await report()).figures).toEqual(figures);
  });

  it('lists a client with a plan and a quiet month, by the plan that covered them', async () => {
    const made = (await newPlan({ startsOn: '2026-11-15' })).body.plans[0].id;
    expect((await list()).rows).toEqual([expect.objectContaining({ clientId: kilima, figures: expect.objectContaining({ plan: 'Managed IT', raised: 0, hours: { used: 0, included: 10 }, requests: [] }) })]);
    expect((await list(A, '2026-10')).rows).toEqual([]);
    await past(`update support_plans set status = 'ended', ended_at = '2026-10-31T08:00Z', ended_by = created_by, starts_on = '2026-01-01' where id = $1`, [made]);
    expect((await list()).rows).toEqual([]);
    expect((await list(A, '2026-10')).rows).toHaveLength(1);
  });
});

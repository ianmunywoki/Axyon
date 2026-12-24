import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DESK_MESSAGES_PER_MINUTE } from '../src/app.js';
import { MOVES, STATUSES } from '../src/services/desk.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The help desk's requests (migration 0044, SD-1). Each rule in the API and, called as the app's own
// database role with plain SQL, in the database.

const NONE = '00000000-0000-4000-8000-000000000000';
/** Words that only a staff note holds: they may show in the request itself and nowhere else. */
const SECRET = 'zebra-note-only-for-staff';
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
const who: Record<string, Mem> = {};
let kilima: string;
let grace: string;
let simba: string;
let theirs: string;
/* eslint-disable @typescript-eslint/no-explicit-any */

const sql = (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));
const rows = (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) => asApp(kit, companyId, user, async (q) => (await q(text, params)).rows);
const agent = () => who['Support agent']!;
let n = 0;
async function raise(fields: object = {}, as: { c: Mem['c'] } = agent()): Promise<any> {
  const res = await as.c.post(`${base}/desk/requests`, { subject: `Printer ${++n}`, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request;
}
const say = (id: string, kind: string, body: string, as: { c: Mem['c'] } = agent()) => as.c.post(`${base}/desk/requests/${id}/messages`, { kind, body });
const see = async (id: string, as: { c: Mem['c'] } = agent()) => (await as.c.get(`${base}/desk/requests/${id}`)).body;
const move = (id: string, status: string, as: { c: Mem['c'] } = agent()) => as.c.post(`${base}/desk/requests/${id}/status`, { status });
const assign = async (id: string, to: string | null) => expect((await A.c.post(`${base}/desk/requests/${id}/assign`, { assigneeId: to })).status).toBe(200);
const upload = (on: string, id: string, name: string, as: { c: Mem['c'] } = agent()) => as.c.post(`${base}/attachments`, { on, id, name, data: Buffer.from(`notes ${name}`).toString('base64') });
const insertTicket = `insert into tickets (company_id, subject, created_by) values ($1, 'By hand', $2)`;
const insertMessage = `insert into ticket_messages (company_id, ticket_id, kind, body, author_user_id) values ($1, $2, $3, $4, $5)`;

async function client(co: Co, name: string, pin: string, contact: string) {
  const res = await co.c.post(`${co.base}/clients`, { name, kraPin: pin, contactName: contact, email: `${contact.toLowerCase()}@x.example`, phone: '0700 000 100' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const { contacts } = (await co.c.get(`${co.base}/clients/${res.body.id}/contacts`)).body;
  return [res.body.id as string, contacts[0].id as string] as const;
}

beforeAll(async () => {
  kit = await makeKit(Date.now());
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  const own = async (name: string, grants: string[]) => {
    const { rows: r } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, r[0]!.id, ...g.split(':')]);
  };
  await own('Raiser', ['desk:create']);
  await own('Editor only', ['desk:edit']);
  for (const role of ['Support agent', 'Project manager', 'Accountant', 'Employee', 'Raiser', 'Editor only']) {
    who[role] = await member(kit, A.companyId, `${role.toLowerCase().replaceAll(' ', '.')}@duka.example`, role);
  }
  who.Other = await member(kit, A.companyId, 'other.employee@duka.example', 'Employee');
  [kilima, grace] = await client(A, 'Kilima Logistics', 'P051000001A', 'Grace');
  [simba] = await client(A, 'Simba Ridge', 'P051000002A', 'Joseph');
  [theirs] = await client(B, 'Their client', 'P051000003A', 'Stranger');
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(async () => {
  kit.clock.ms += 61_000;
  // The hourly limit has its own test: here, what was raised before counts as older.
  await kit.pg.query(`update tickets set created_at = created_at - interval '2 hours'`);
});

describe('raising a request', () => {
  it('gives it a number, the database’s time, and a first event', async () => {
    const before = Date.now();
    const r = await raise({ subject: '  Email\nis down ', description: 'Since 8.\r\nNobody can send.', clientId: kilima, contactId: grace, priority: 'urgent', group: 'Network', category: 'Email' });
    expect(r).toMatchObject({
      subject: 'Email is down', description: 'Since 8.\nNobody can send.', source: 'staff', status: 'new', priority: 'urgent', group: 'Network', category: 'Email',
      client: { id: kilima, name: 'Kilima Logistics' }, contact: { id: grace, name: 'Grace', email: 'grace@x.example' }, assignee: null, raisedBy: { id: agent().id }, firstRespondedAt: null,
    });
    expect(r.number).toMatch(/^TKT-\d{4}-0001$/);
    expect(Math.abs(Date.parse(r.openedAt) - before)).toBeLessThan(60_000);
    const { events, moves, can } = await see(r.id);
    expect(events).toMatchObject([{ kind: 'raised', to: 'staff', by: 'support.agent' }]);
    expect(moves).toEqual(['open', 'waiting_client', 'resolved', 'closed']);
    expect(can).toEqual({ answer: true, edit: true, removeMessages: true, email: true, openClient: true });
    expect((await raise()).number).toMatch(/-0002$/);
  });

  it('refuses bad input, and takes nothing the server works out', async () => {
    const bad = async (fields: object, code: string) => {
      const res = await agent().c.post(`${base}/desk/requests`, { subject: 'Fine', ...fields });
      expect([res.status, res.body.error?.code], JSON.stringify(fields)).toEqual([400, code]);
    };
    await bad({ subject: ' ' }, 'INVALID_SUBJECT');
    await bad({ subject: 7 }, 'INVALID_FIELD');
    await bad({ subject: 'x'.repeat(201) }, 'TOO_LONG');
    await bad({ description: 'x'.repeat(10_001) }, 'TOO_LONG');
    await bad({ category: 'x'.repeat(61) }, 'TOO_LONG');
    await bad({ priority: 'now' }, 'INVALID_PRIORITY');
    await bad({ clientId: "' or 1=1" }, 'INVALID_CLIENT');
    await bad({ clientId: theirs }, 'INVALID_CLIENT');
    await bad({ contactId: grace }, 'INVALID_CONTACT');
    await bad({ clientId: simba, contactId: grace }, 'INVALID_CONTACT');
    await bad({ assigneeId: B.userId }, 'INVALID_ASSIGNEE');

    const r = await raise({ number: 'TKT-1', status: 'closed', source: 'portal', openedAt: '2020-01-01', firstResponseDue: '2020-01-01', breachedResponse: true, escalationLevel: 2, createdBy: A.userId });
    expect(r).toMatchObject({ status: 'new', source: 'staff', raisedBy: { id: agent().id } });
    const { rows: [row] } = await kit.pg.query<any>(`select first_response_due, breached_response, escalation_level from tickets where id = $1`, [r.id]);
    expect(row).toMatchObject({ breached_response: false, escalation_level: 0 });
    expect(row.first_response_due.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('stops one person at thirty in an hour, in the API and the database', async () => {
    for (let i = 0; i < 30; i++) await rows(who.Raiser!.id, insertTicket, [A.companyId, who.Raiser!.id]);
    const res = await who.Raiser!.c.post(`${base}/desk/requests`, { subject: 'One more' });
    expect(res.status).toBe(429);
    expect((await sql(who.Raiser!.id, insertTicket, [A.companyId, who.Raiser!.id]))?.message).toMatch(/30 requests/);
    // Someone else still can.
    await raise();
    await kit.pg.query(`update tickets set created_at = created_at - interval '2 hours'`);
    await raise({}, who.Raiser);
  });

  it('keeps numbers without a gap when a request fails, and lets nobody write a counter', async () => {
    const first = await raise();
    expect(await sql(agent().id, `insert into tickets (company_id, subject, priority, created_by) values ($1, 'x', 'now', $2)`, [A.companyId, agent().id])).toMatchObject({ code: '23514' });
    const second = await raise();
    expect(Number(second.number.slice(-4))).toBe(Number(first.number.slice(-4)) + 1);
    expect(await sql(A.userId, `update desk_counters set last = last + 1`)).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `insert into desk_counters (company_id, year, last) values ($1, 2030, 1)`, [A.companyId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `insert into desk_counters (company_id, year, last) select company_id, year, 1 from desk_counters on conflict (company_id, year) do update set last = 900`)).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `delete from desk_counters`)).toMatchObject({ code: '42501' });
    // Nobody names a request's id, so none is found out in another company, and an insert that would do nothing uses no number.
    const again = `insert into tickets (id, company_id, subject, created_by) values ($1, $2, 'x', $3) on conflict do nothing`;
    expect(await sql(agent().id, again, [second.id, A.companyId, agent().id])).toMatchObject({ code: '42501' });
    expect(await sql(B.userId, again, [second.id, B.companyId, B.userId], B.companyId)).toMatchObject({ code: '42501' });
    const third = await raise();
    expect(Number(third.number.slice(-4))).toBe(Number(second.number.slice(-4)) + 1);
    // How many there are is for people who raise or see requests.
    for (const role of ['Employee', 'Accountant']) expect(await rows(who[role]!.id, `select last from desk_counters`), role).toEqual([]);
    expect(await rows(who['Project manager']!.id, `select last from desk_counters`)).toHaveLength(1);
    // The other company starts at one.
    const other = await B.c.post(`${B.base}/desk/requests`, { subject: 'Ours' });
    expect(other.body.request.number).toMatch(/-0001$/);
  });
});

describe('who may do what', () => {
  it('refuses by role before anything is looked up, in the API and as the app role', async () => {
    const r = await raise();
    const refused: [string, string, string, unknown][] = [
      ['Project manager', 'post', '/desk/requests', { subject: 'x' }], ['Accountant', 'post', '/desk/requests', { subject: 'x' }], ['Employee', 'post', '/desk/requests', {}],
      ['Project manager', 'put', `/desk/requests/${NONE}`, {}], ['Raiser', 'post', `/desk/requests/${NONE}/status`, {}], ['Employee', 'post', `/desk/requests/${NONE}/assign`, {}],
      ['Project manager', 'post', `/desk/requests/${NONE}/merge`, {}], ['Raiser', 'post', `/desk/requests/${NONE}/messages/${NONE}/remove`, {}], ['Raiser', 'get', '/desk/people', undefined],
      // Assigning needs desk:edit, and naming a client needs clients:view.
      ['Raiser', 'post', '/desk/requests', { subject: 'x', assigneeId: agent().id }], ['Raiser', 'post', '/desk/requests', { subject: 'x', clientId: NONE }],
      ['Editor only', 'put', `/desk/requests/${NONE}`, { clientId: kilima }],
    ];
    for (const [role, method, path, body] of refused) {
      expect((await (who[role]!.c as any)[method](`${base}${path}`, body)).status, `${role} ${method} ${path}`).toBe(403);
    }
    expect(await sql(who['Project manager']!.id, insertTicket, [A.companyId, who['Project manager']!.id])).toMatchObject({ code: '42501' });
    expect(await sql(who.Employee!.id, insertTicket, [A.companyId, who.Employee!.id])).toMatchObject({ code: '42501' });
    // Not in someone else's name, not as the portal, not already assigned or for a client without the right.
    expect(await sql(agent().id, insertTicket, [A.companyId, A.userId])).toMatchObject({ code: '42501' });
    expect(await sql(agent().id, `insert into tickets (company_id, subject, source, created_by) values ($1, 'x', 'portal', $2)`, [A.companyId, agent().id])).toMatchObject({ code: '42501' });
    expect(await sql(who.Raiser!.id, `insert into tickets (company_id, subject, assignee_id, created_by) values ($1, 'x', $2, $2)`, [A.companyId, who.Raiser!.id])).toMatchObject({ code: '42501' });
    expect(await sql(who.Raiser!.id, `insert into tickets (company_id, subject, client_id, created_by) values ($1, 'x', $3, $2)`, [A.companyId, who.Raiser!.id, kilima])).toMatchObject({ code: '42501' });
    // The Project manager sees it and changes nothing.
    const pm = who['Project manager']!;
    expect((await see(r.id, pm)).can).toMatchObject({ answer: false, edit: false });
    expect((await say(r.id, 'note', 'Hm', pm)).status).toBe(403);
    expect(await sql(pm.id, insertMessage, [A.companyId, r.id, 'note', 'Hm', pm.id])).toMatchObject({ code: '42501' });
    expect(await sql(pm.id, `update tickets set priority = 'low' where id = $1`, [r.id])).toMatchObject({ code: '42501' });
    expect(await sql(pm.id, `update tickets set status = 'open' where id = $1`, [r.id])).toMatchObject({ code: '42501' });
  });

  it('shows an Employee only what is assigned to them or raised by them, in the API, in search and as the database role', async () => {
    const [mine, notMine] = [await raise({ subject: 'Mine', clientId: kilima, contactId: grace }), await raise({ subject: 'Not mine' })];
    await assign(mine.id, who.Employee!.id);
    await say(mine.id, 'note', 'About mine');
    await say(notMine.id, 'note', 'About the other');
    expect((await upload('ticket', mine.id, 'mine-file.txt')).status).toBe(201);
    expect((await upload('ticket', notMine.id, 'other-file.txt')).status).toBe(201);
    // Raised by them, before they were an Employee.
    const { rows: [raised] } = await kit.pg.query<any>(`select set_config('app.company_id', $1, false)`, [A.companyId]).then(() =>
      kit.pg.query(`insert into tickets (company_id, subject, created_by) values ($1, 'Raised by them', $2) returning id`, [A.companyId, who.Employee!.id]));

    const e = who.Employee!;
    const list = (await e.c.get(`${base}/desk/requests`)).body;
    expect(list.requests.map((x: any) => x.subject).sort()).toEqual(['Mine', 'Raised by them']);
    expect(list.seesAll).toBe(false);
    expect((await e.c.get(`${base}/desk/mine`)).body).toEqual({ any: true });
    expect((await who.Other!.c.get(`${base}/desk/mine`)).body).toEqual({ any: false });
    expect((await who.Other!.c.get(`${base}/desk/requests`)).status).toBe(403);
    expect(await rows(who.Other!.id, `select 1 from tickets`)).toEqual([]);

    // The one they hold, with the person to answer but not that person's details, which are the client's record.
    const seen = await see(mine.id, e);
    expect(seen.request.contact).toEqual({ id: grace, name: 'Grace' });
    expect(seen.can).toEqual({ answer: true, edit: false, removeMessages: false, email: true, openClient: false });
    for (const [method, path, body] of [['get', '', undefined], ['post', '/messages', { kind: 'reply', body: 'Hi' }]] as const) {
      expect((await (e.c as any)[method](`${base}/desk/requests/${notMine.id}${path}`, body)).status).toBe(404);
    }
    expect((await e.c.get(`${base}/attachments?on=ticket&id=${notMine.id}`)).status).toBe(404);
    const found = (await e.c.get(`${base}/attachments/search?q=-file`)).body;
    expect(JSON.stringify(found)).toContain('mine-file.txt');
    expect(JSON.stringify(found)).not.toContain('other-file.txt');

    // The same as the database role, with nothing but SQL.
    expect((await rows(e.id, `select subject from tickets order by 1`)).map((x) => x.subject)).toEqual(['Mine', 'Raised by them']);
    expect((await rows(e.id, `select body from ticket_messages`)).map((x) => x.body)).toEqual(['About mine']);
    expect((await rows(e.id, `select distinct ticket_id from ticket_events order by 1`)).map((x) => x.ticket_id).sort()).toEqual([mine.id, raised.id].sort());
    expect((await rows(e.id, `select name from attachments where ticket_id is not null or ticket_message_id is not null`)).map((x) => x.name)).toEqual(['mine-file.txt']);
    expect((await rows(e.id, `select 1 from attachment_blobs b join attachments a on a.id = b.attachment_id where a.ticket_id = $1`, [notMine.id]))).toEqual([]);
    expect(await sql(e.id, insertMessage, [A.companyId, notMine.id, 'reply', 'Hi', e.id])).toMatchObject({ code: '42501' });
    expect(await rows(e.id, `update tickets set priority = 'low' where id = $1 returning id`, [notMine.id])).toEqual([]);

    // Answering what is assigned works, and opens it. What they only raised, they read.
    expect((await say(mine.id, 'reply', 'On my way', e)).body.request.status).toBe('open');
    expect((await say(raised.id, 'reply', 'Any news?', e)).status).toBe(403);
    expect(await sql(e.id, insertMessage, [A.companyId, raised.id, 'reply', 'Hi', e.id])).toMatchObject({ code: '42501' });
    // Given to someone else, it is gone, and so is its file.
    await assign(mine.id, who.Other!.id);
    expect((await e.c.get(`${base}/desk/requests/${mine.id}`)).status).toBe(404);
    expect((await rows(e.id, `select name from attachments where ticket_id is not null`))).toEqual([]);
  });

  it('keeps another company out', async () => {
    const r = await raise();
    await say(r.id, 'reply', 'Hello');
    expect((await B.c.get(`${base}/desk/requests/${r.id}`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/desk/requests/${r.id}`)).status).toBe(404);
    expect((await B.c.post(`${B.base}/desk/requests/${r.id}/messages`, { kind: 'reply', body: 'x' })).status).toBe(404);
    expect((await B.c.post(`${B.base}/desk/requests/${r.id}/status`, { status: 'open' })).status).toBe(404);
    for (const t of ['tickets', 'ticket_messages', 'ticket_events']) expect(await rows(B.userId, `select 1 from ${t} where company_id = $1`, [A.companyId], B.companyId), t).toEqual([]);
    expect(await sql(B.userId, insertTicket, [A.companyId, B.userId], B.companyId)).not.toBeNull();
    expect(await sql(B.userId, insertMessage, [B.companyId, r.id, 'reply', 'x', B.userId], B.companyId)).not.toBeNull();
    // Nothing of another company's can be named.
    expect(await sql(A.userId, `insert into tickets (company_id, subject, client_id, created_by) values ($1, 'x', $2, $3)`, [A.companyId, theirs, A.userId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `insert into tickets (company_id, subject, assignee_id, created_by) values ($1, 'x', $2, $3)`, [A.companyId, B.userId, A.userId])).toMatchObject({ code: '42501' });
  });
});

describe('a request’s life', () => {
  it('allows exactly the moves in the table, in the API and the database', async () => {
    // How to reach each status from new.
    const reach: Record<string, string[]> = { new: [], open: ['open'], waiting_client: ['waiting_client'], resolved: ['resolved'], closed: ['closed'] };
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        if (from === to) continue;
        const { rows: [made] } = await kit.pg.query<any>(`insert into tickets (company_id, subject, created_by) values ($1, 'Move', $2) returning id`, [A.companyId, A.userId]);
        for (const s of reach[from]!) expect((await move(made.id, s)).status).toBe(200);
        const allowed = (MOVES[from] as readonly string[]).includes(to);
        const direct = await refusal(() => asApp(kit, A.companyId, agent().id, async (q) => {
          await q(`update tickets set status = $2 where id = $1`, [made.id, to]);
          throw new Error('undo');
        }));
        expect(direct!.message === 'undo', `${from} to ${to} by SQL`).toBe(allowed);
        expect((await move(made.id, to)).status, `${from} to ${to}`).toBe(allowed ? 200 : 409);
      }
    }
  });

  it('stamps its own times, and lets nobody write them', async () => {
    const r = await raise();
    expect((await say(r.id, 'note', 'Looking')).body.request).toMatchObject({ status: 'new', firstRespondedAt: null });
    const answered = (await say(r.id, 'reply', 'We are on it')).body.request;
    expect(answered.status).toBe('open');
    expect(answered.firstRespondedAt).not.toBeNull();
    expect((await say(r.id, 'reply', 'Still on it')).body.request.firstRespondedAt).toBe(answered.firstRespondedAt);
    expect((await move(r.id, 'resolved')).body.request.resolvedAt).not.toBeNull();
    expect((await move(r.id, 'open')).body.request.resolvedAt).toBeNull();
    for (const column of ['first_responded_at', 'resolved_at', 'closed_at', 'opened_at', 'created_at', 'updated_at', 'first_response_due', 'resolution_due']) {
      expect(await sql(A.userId, `update tickets set ${column} = now() where id = $1`, [r.id]), column).toMatchObject({ code: '42501' });
    }
    for (const set of [`number = 'TKT-2026-9999'`, `seq = 9`, `description = 'Something else'`, `source = 'portal'`, `created_by = null`, `breached_response = true`, `breached_resolution = true`,
      `escalation_level = 2`, `paused_minutes = 5`, `plan_id = gen_random_uuid()`, `project_id = null`, `created_by_portal_user = gen_random_uuid()`, `company_id = company_id`]) {
      expect(await sql(A.userId, `update tickets set ${set} where id = $1`, [r.id]), set).toMatchObject({ code: '42501' });
    }
    for (const column of ['number', 'status', 'opened_at', 'created_at', 'first_response_due', 'breached_response', 'created_by_portal_user']) {
      const value = { number: `'TKT-2026-9999'`, status: `'closed'`, breached_response: 'true', created_by_portal_user: 'gen_random_uuid()' }[column] ?? 'now()';
      expect(await sql(A.userId, `insert into tickets (company_id, subject, created_by, ${column}) values ($1, 'x', $2, ${value})`, [A.companyId, A.userId]), column).toMatchObject({ code: '42501' });
    }
    expect(await sql(A.userId, `delete from tickets where id = $1`, [r.id])).toMatchObject({ code: '42501' });
  });

  it('takes the first reply from its assignee whatever its status, and opens only a new one', async () => {
    // Moved along before anyone replied: the assignee has no desk:edit, and the reply must still be saved and timed.
    const e = who.Employee!;
    for (const status of ['open', 'waiting_client', 'resolved']) {
      const r = await raise();
      await assign(r.id, e.id);
      expect((await move(r.id, status)).status).toBe(200);
      const res = await say(r.id, 'reply', 'On my way', e);
      expect(res.status, `${status}: ${JSON.stringify(res.body)}`).toBe(201);
      expect(res.body.request).toMatchObject({ status, firstRespondedAt: expect.any(String) });
      // Answering gives no way to change anything else, by SQL either.
      for (const set of [`status = 'closed'`, `priority = 'low'`, `assignee_id = null`, `subject = 'x'`]) {
        expect(await sql(e.id, `update tickets set ${set} where id = $1`, [r.id]), `${status} ${set}`).toMatchObject({ code: '42501' });
      }
    }
  });

  it('lets nobody without desk:edit touch a request that has been answered, not even its last-changed time', async () => {
    const r = await raise();
    await assign(r.id, who.Employee!.id);
    await say(r.id, 'reply', 'Hello');
    for (const p of [who['Project manager']!, who.Employee!]) {
      expect(await sql(p.id, `update tickets set subject = subject where id = $1`, [r.id])).toMatchObject({ code: '42501' });
    }
  });

  it('keeps a closed request as it is', async () => {
    const r = await raise();
    await move(r.id, 'closed');
    for (const [path, body] of [['/status', { status: 'open' }], ['/assign', { assigneeId: A.userId }], ['/messages', { kind: 'note', body: 'x' }], ['/merge', { into: (await raise()).id }]] as const) {
      expect((await agent().c.post(`${base}/desk/requests/${r.id}${path}`, body)).status, path).toBe(409);
    }
    expect((await agent().c.put(`${base}/desk/requests/${r.id}`, { priority: 'low' })).status).toBe(409);
    expect((await upload('ticket', r.id, 'late.txt')).status).toBe(409);
    expect((await sql(A.userId, `update tickets set priority = 'low' where id = $1`, [r.id]))?.message).toMatch(/closed/);
    expect((await sql(A.userId, insertMessage, [A.companyId, r.id, 'note', 'x', A.userId]))?.message).toMatch(/closed/);
  });

  it('records every move, assignment and edit, and nobody can write, change or remove the record', async () => {
    const r = await raise({ clientId: kilima, contactId: grace });
    await agent().c.put(`${base}/desk/requests/${r.id}`, { subject: 'New words', priority: 'high', category: 'Email', clientId: simba });
    await assign(r.id, who.Employee!.id);
    await assign(r.id, null);
    await move(r.id, 'waiting_client');
    // A change to the same values, or a refused one, writes nothing.
    await agent().c.put(`${base}/desk/requests/${r.id}`, { priority: 'high' });
    await move(r.id, 'new');
    const { events } = await see(r.id);
    expect(events.map((e: any) => [e.kind, e.field, e.from, e.to, e.by])).toEqual([
      ['raised', null, null, 'staff', 'support.agent'],
      ['edited', 'subject', r.subject, 'New words', 'support.agent'],
      ['edited', 'client', 'Kilima Logistics', 'Simba Ridge', 'support.agent'],
      ['edited', 'contact', 'Grace', null, 'support.agent'],
      ['edited', 'category', null, 'Email', 'support.agent'],
      ['priority', null, 'normal', 'high', 'support.agent'],
      ['assignment', null, null, 'employee', 'Ian Owner'],
      ['assignment', null, 'employee', null, 'Ian Owner'],
      ['status', null, 'new', 'waiting_client', 'support.agent'],
    ]);
    // Direct SQL that changes a request is recorded just the same.
    await rows(A.userId, `update tickets set priority = 'low' where id = $1`, [r.id]);
    expect((await see(r.id)).events.at(-1)).toMatchObject({ kind: 'priority', from: 'high', to: 'low', by: 'Ian Owner' });

    expect(await sql(A.userId, `insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values ($1, $2, 'status', 'closed', $3)`, [A.companyId, r.id, A.userId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `update ticket_events set to_value = 'x'`)).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `delete from ticket_events`)).toMatchObject({ code: '42501' });
    for (const t of ['ticket_events', 'ticket_messages', 'tickets', 'desk_counters']) {
      expect(await sql(A.userId, `truncate ${t} cascade`), t).toMatchObject({ code: '42501' });
      // Even the schema's owner is stopped by the guard.
      expect((await refusal(() => kit.pg.query(`truncate ${t} cascade`)))?.message, t).toMatch(/TRUNCATE|not allowed/);
    }
    expect((await refusal(() => kit.pg.query(`update ticket_events set to_value = 'x'`)))?.message).toMatch(/not allowed/);
  });

  it('merges a request into another of the same client, once, and never into a closed one', async () => {
    const [a, b, other, blank] = [await raise({ clientId: kilima }), await raise({ clientId: kilima }), await raise({ clientId: simba }), await raise()];
    const merge = (from: string, into: string) => agent().c.post(`${base}/desk/requests/${from}/merge`, { into });
    expect((await merge(a.id, a.id)).status).toBe(400);
    expect((await merge(a.id, NONE)).status).toBe(404);
    expect((await merge(a.id, other.id)).body.error.code).toBe('DIFFERENT_CLIENT');
    expect((await merge(a.id, blank.id)).body.error.code).toBe('DIFFERENT_CLIENT');
    const direct = `update tickets set status = 'closed', merged_into = $2 where id = $1`;
    expect((await sql(agent().id, direct, [a.id, other.id]))?.message).toMatch(/same client/);
    expect(await sql(agent().id, `update tickets set merged_into = $2 where id = $1`, [a.id, b.id])).toMatchObject({ code: '23514' });

    const merged = await merge(a.id, b.id);
    expect(merged.body.request).toMatchObject({ status: 'closed', mergedInto: { id: b.id, number: b.number } });
    expect(merged.body.events.slice(-2)).toMatchObject([{ kind: 'merged', to: b.number }, { kind: 'status', to: 'closed' }]);
    expect((await see(b.id)).events.at(-1)).toMatchObject({ kind: 'merged', from: a.number, to: null });
    expect((await merge(b.id, a.id)).body.error.code).toBe('REQUEST_CLOSED');
    expect((await sql(agent().id, direct, [b.id, a.id]))?.message).toMatch(/still open/);
    expect((await merge(blank.id, b.id)).status).toBe(200);
  });

  it('is assigned only to someone active in the company, and an archived client or contact is not chosen', async () => {
    const r = await raise();
    const gone = await member(kit, A.companyId, 'gone@duka.example', 'Employee');
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [gone.id]);
    expect((await agent().c.post(`${base}/desk/requests/${r.id}/assign`, { assigneeId: gone.id })).body.error.code).toBe('INVALID_ASSIGNEE');
    expect(await sql(agent().id, `update tickets set assignee_id = $2 where id = $1`, [r.id, gone.id])).toMatchObject({ code: '42501' });
    expect(JSON.stringify((await agent().c.get(`${base}/desk/people`)).body)).not.toContain('gone');
    const [old] = await client(A, 'Old client', 'P051000009A', 'Past');
    await kit.pg.query(`update clients set archived_at = now() where id = $1`, [old]);
    expect((await agent().c.put(`${base}/desk/requests/${r.id}`, { clientId: old })).body.error.code).toBe('INVALID_CLIENT');
    expect(await sql(agent().id, `update tickets set client_id = $2 where id = $1`, [r.id, old])).toMatchObject({ code: '42501' });
  });
});

describe('what is written in a request', () => {
  it('is a reply or a note, in one’s own name, and never the client’s words', async () => {
    const r = await raise();
    for (const kind of ['client', 'system', undefined, 'Note']) expect((await agent().c.post(`${base}/desk/requests/${r.id}/messages`, { kind, body: 'x' })).body.error.code).toBe('INVALID_KIND');
    expect((await say(r.id, 'note', ' \n ')).body.error.code).toBe('INVALID_MESSAGE');
    expect((await say(r.id, 'note', 'x'.repeat(10_001))).body.error.code).toBe('TOO_LONG');
    // As the app role: no kind but the two, whoever it claims to be from, the owner included.
    expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'client', 'I agree', null])).not.toBeNull();
    expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'client', 'I agree', A.userId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `insert into ticket_messages (company_id, ticket_id, kind, body, author_portal_user_id) values ($1, $2, 'client', 'I agree', gen_random_uuid())`, [A.companyId, r.id])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'system', 'x', null])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'reply', 'x', agent().id])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'reply', 'x'.repeat(10_001), A.userId])).toMatchObject({ code: '23514' });
    // Written over by an upsert, or edited: refused.
    const { messageId } = (await say(r.id, 'reply', 'As written')).body;
    expect(await sql(A.userId, `insert into ticket_messages (id, company_id, ticket_id, kind, body, author_user_id) values ($1, $2, $3, 'reply', 'New', $4) on conflict (id) do update set body = 'New'`, [messageId, A.companyId, r.id, A.userId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `update ticket_messages set kind = 'note' where id = $1`, [messageId])).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `delete from ticket_messages where id = $1`, [messageId])).toMatchObject({ code: '42501' });
  });

  it('keeps hostile text as plain text, exactly as typed', async () => {
    const hostile = `<script>alert(1)</script> **bold** [x](javascript:alert(1)) '; drop table tickets; -- %s \${x} ../../etc/passwd`;
    const r = await raise({ subject: hostile, description: `${hostile}\u0000\u0007\n\tindented` });
    expect(r.subject).toBe(hostile);
    expect(r.description).toBe(`${hostile}\n\tindented`);
    expect((await say(r.id, 'reply', hostile)).body.messages[0].body).toBe(hostile);
    expect(await sql(A.userId, `insert into tickets (company_id, subject, description, created_by) values ($1, 'x', E'bell \\x07', $2)`, [A.companyId, A.userId])).toMatchObject({ code: '23514' });
    expect(await sql(A.userId, `insert into tickets (company_id, subject, created_by) values ($1, E'two\\nlines', $2)`, [A.companyId, A.userId])).toMatchObject({ code: '23514' });
    // Accents, emoji and other scripts are ordinary text.
    expect((await say(r.id, 'reply', 'Asante sana — кофе ☕')).body.messages.at(-1).body).toBe('Asante sana — кофе ☕');
  });

  it('holds no characters that turn or hide its words, but keeps other scripts', async () => {
    const [turn, back, gap] = ['\u202e', '\u2069', '\u200b'];
    const r = await raise({ subject: `pay ${turn}gnp.exe${gap}${back}`, description: `a${turn}b\u2028c`, category: `E${gap}mail` });
    expect([r.subject, r.description, r.category]).toEqual(['pay gnp.exe', 'ab\nc', 'Email']);
    expect((await say(r.id, 'reply', `ok${gap}ay مرحبا 👩‍💻`)).body.messages[0].body).toBe('okay مرحبا 👩‍💻');
    for (const c of [turn, back, gap]) {
      expect(await sql(A.userId, `insert into tickets (company_id, subject, created_by) values ($1, $3, $2)`, [A.companyId, A.userId, `x${c}y`])).toMatchObject({ code: '23514' });
      expect(await sql(A.userId, insertMessage, [A.companyId, r.id, 'reply', `x${c}y`, A.userId])).toMatchObject({ code: '23514' });
    }
  });

  it('is held to so many a minute for each person', async () => {
    const r = await raise();
    for (let i = 0; i < DESK_MESSAGES_PER_MINUTE; i++) expect((await say(r.id, 'note', `n${i}`)).status).toBe(201);
    expect((await say(r.id, 'note', 'one more')).status).toBe(429);
    // Someone else still can, and so can they a minute later.
    expect((await say(r.id, 'note', 'mine', A)).status).toBe(201);
    kit.clock.ms += 61_000;
    expect((await say(r.id, 'note', 'later')).status).toBe(201);
  });

  it('is held to 200 an hour for each person, by plain SQL too (fix check, F4)', async () => {
    await kit.pg.query(`update ticket_messages set created_at = created_at - interval '2 hours'`);
    const r = await raise();
    await rows(agent().id, `insert into ticket_messages (company_id, ticket_id, kind, body, author_user_id) select $1, $2, 'note', 'n' || i, $3 from generate_series(1, 200) i`, [A.companyId, r.id, agent().id]);
    expect((await sql(agent().id, insertMessage, [A.companyId, r.id, 'note', 'one more', agent().id]))?.message).toMatch(/200/);
    expect((await say(r.id, 'note', 'one more')).status).toBe(429);
    expect((await say(r.id, 'note', 'mine', A)).status).toBe(201);
    // On requests they no longer see as well (review of SD-2, L4).
    const e = who.Employee!;
    const [first, second] = [await raise(), await raise()];
    await assign(first.id, e.id);
    await rows(e.id, `insert into ticket_messages (company_id, ticket_id, kind, body, author_user_id) select $1, $2, 'note', 'n' || i, $3 from generate_series(1, 200) i`, [A.companyId, first.id, e.id]);
    await assign(first.id, null);
    await assign(second.id, e.id);
    expect((await sql(e.id, insertMessage, [A.companyId, second.id, 'note', 'one more', e.id]))?.message).toMatch(/200/);
    expect((await say(second.id, 'note', 'one more', e)).status).toBe(429);
    await kit.pg.query(`update ticket_messages set created_at = created_at - interval '2 hours'`);
  });

  it('is removed by desk:edit, once, leaving its place and an event', async () => {
    const r = await raise();
    const { messageId } = (await say(r.id, 'reply', 'Wrong client')).body;
    const file = (await upload('ticket_message', messageId, 'wrong.txt')).body;
    const path = `${base}/desk/requests/${r.id}/messages/${messageId}/remove`;
    expect((await who.Raiser!.c.post(path)).status).toBe(403);
    expect((await agent().c.post(`${base}/desk/requests/${(await raise()).id}/messages/${messageId}/remove`)).status).toBe(404);
    expect(await sql(agent().id, `update ticket_messages set removed_at = now(), removed_by = $2 where id = $1`, [messageId, A.userId])).toMatchObject({ code: '42501' });
    const res = await agent().c.post(path);
    expect(res.body.messages[0]).toMatchObject({ id: messageId, body: null, removed: { by: 'support.agent' } });
    expect(res.body.events.at(-1)).toMatchObject({ kind: 'message_removed', from: 'reply' });
    expect(JSON.stringify(res.body)).not.toContain('Wrong client');
    // Out of reach in the database too, and kept where only the database's owner can read it.
    expect(await rows(A.userId, `select body from ticket_messages where id = $1`, [messageId])).toEqual([{ body: null }]);
    expect(await sql(A.userId, `select body from ticket_removed_words`)).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `insert into ticket_removed_words (message_id, company_id, body) values ($1, $2, 'x')`, [messageId, A.companyId])).toMatchObject({ code: '42501' });
    expect((await kit.pg.query(`select body from ticket_removed_words where message_id = $1`, [messageId])).rows).toEqual([{ body: 'Wrong client' }]);
    for (const change of [`update ticket_removed_words set body = 'x'`, `delete from ticket_removed_words`, `truncate ticket_removed_words`]) expect(await refusal(() => kit.pg.query(change)), change).not.toBeNull();
    expect((await agent().c.get(`${base}/attachments/${file.id}/file`)).status).toBe(404);
    expect((await agent().c.post(path)).status).toBe(409);
    expect((await sql(agent().id, `update ticket_messages set removed_at = null, removed_by = null where id = $1`, [messageId]))?.message).toMatch(/already/);
  });
});

describe('files', () => {
  it('go on a request by whoever may answer it, and on a message by its author', async () => {
    const r = await raise();
    await assign(r.id, who.Employee!.id);
    const e = who.Employee!;
    const pm = who['Project manager']!;
    const onRequest = await upload('ticket', r.id, 'photo.txt', e);
    expect(onRequest.body.from).toEqual({ type: 'ticket', id: r.id, label: r.number });
    expect((await upload('ticket', r.id, 'pm.txt', pm)).status).toBe(403);
    expect((await upload('ticket', NONE, 'x.txt')).status).toBe(404);
    const { messageId } = (await say(r.id, 'note', 'See the log', e)).body;
    expect((await upload('ticket_message', messageId, 'agent.txt')).status).toBe(403);
    const onNote = await upload('ticket_message', messageId, 'log.txt', e);
    expect(onNote.body.from).toEqual({ type: 'ticket_message', id: messageId, ticketId: r.id, label: r.number, staffOnly: true });
    // Everything on the request in one list; five on a message.
    const list = (await pm.c.get(`${base}/attachments?on=ticket&id=${r.id}`)).body;
    expect(list.files.map((f: any) => f.name).sort()).toEqual(['log.txt', 'photo.txt']);
    expect(list.canAdd).toBe(false);
    for (let i = 0; i < 4; i++) expect((await upload('ticket_message', messageId, `more${i}.txt`, e)).status).toBe(201);
    expect((await upload('ticket_message', messageId, 'sixth.txt', e)).body.error.code).toBe('TOO_MANY_FILES');
    // No drafts here.
    expect((await e.c.post(`${base}/attachments`, { on: 'ticket', id: r.id, name: 'a.txt', data: 'aGk=', draft: true })).status).toBe(400);

    // The same by SQL.
    const add = `insert into attachments (id, company_id, ${'%'}, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), '${A.companyId}', $1, 'sql.txt', 'text', 'text/plain', 5, decode(repeat('ab', 32), 'hex'), $2)`;
    const on = (column: string) => add.replace('%', column);
    expect(await sql(e.id, on('ticket_id'), [r.id, e.id])).toBeNull();
    expect(await sql(pm.id, on('ticket_id'), [r.id, pm.id])).toMatchObject({ code: '42501' });
    expect(await sql(agent().id, on('ticket_message_id'), [messageId, agent().id])).toMatchObject({ code: '42501' });
    expect(await sql(who.Other!.id, on('ticket_id'), [r.id, who.Other!.id])).toMatchObject({ code: '42501' });

    // Removed by whoever added it, or with desk:edit.
    expect((await pm.c.req('DELETE', `${base}/attachments/${onRequest.body.id}`)).status).toBe(403);
    expect(await rows(pm.id, `update attachments set deleted_at = now(), deleted_by = $2 where id = $1 returning id`, [onRequest.body.id, pm.id])).toEqual([]);
    expect((await agent().c.req('DELETE', `${base}/attachments/${onRequest.body.id}`)).status).toBe(200);
    expect((await e.c.req('DELETE', `${base}/attachments/${onNote.body.id}`)).status).toBe(200);
    // Closed, it keeps its files: whoever added one can't take it off, but desk:edit still can.
    const kept = (await upload('ticket', r.id, 'kept.txt', e)).body.id;
    await move(r.id, 'closed');
    expect((await e.c.req('DELETE', `${base}/attachments/${kept}`)).status).toBe(403);
    expect(await sql(e.id, `update attachments set deleted_at = now(), deleted_by = $2 where id = $1`, [kept, e.id])).toMatchObject({ code: '42501' });
    expect((await agent().c.req('DELETE', `${base}/attachments/${kept}`)).status).toBe(200);
    expect(await sql(A.userId, on('ticket_id'), [r.id, A.userId])).toMatchObject({ code: '42501' });
  });
});

describe('staff notes never leave', () => {
  it('are in no other answer Axyon gives, no audit entry and no activity', async () => {
    const r = await raise({ clientId: kilima, contactId: grace });
    await say(r.id, 'note', SECRET);
    const { messageId } = (await say(r.id, 'note', `${SECRET} again`)).body;
    await agent().c.post(`${base}/desk/requests/${r.id}/messages/${messageId}/remove`);
    expect(JSON.stringify(await see(r.id))).toContain(SECRET);
    for (const path of ['/home', '/desk/requests', '/desk/requests?show=closed', '/desk/mine', '/desk/people', `/clients/${kilima}`, `/clients/${kilima}/connections`, `/clients/${kilima}/contacts`,
      `/attachments?on=ticket&id=${r.id}`, `/attachments/search?q=zebra`, '/reports/glimpse', '/tasks', '/access']) {
      const res = await A.c.get(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(JSON.stringify(res.body), path).not.toContain(SECRET);
    }
    // Nothing about a request goes to the list Home shows as news, which not everyone who reads Home may see.
    expect((await kit.pg.query(`select type from activity_events where type like 'desk.%' or type like 'request.%' or type like 'ticket%'`)).rows).toEqual([]);
    // Anywhere in the database but the message itself.
    const { rows: tables } = await kit.pg.query<{ t: string }>(`select tablename as t from pg_tables where schemaname = 'public' and tablename not in ('ticket_messages', 'ticket_removed_words')`);
    for (const { t } of tables) {
      const { rows: [hit] } = await kit.pg.query<{ n: number }>(`select count(*)::int as n from ${t} x where to_jsonb(x)::text like $1`, [`%${SECRET}%`]);
      expect(hit!.n, t).toBe(0);
    }
  });

  it('are out of reach of every role but the app’s, and of every function that runs with more rights', async () => {
    const { rows: grants } = await kit.pg.query<{ g: string }>(
      `select distinct grantee || ' ' || table_name || ' ' || privilege_type as g from information_schema.role_table_grants
        where table_name in ('tickets', 'ticket_messages', 'ticket_events', 'desk_counters', 'ticket_removed_words') and grantee in ('axyon_app', 'axyon_auth', 'axyon_public', 'axyon_provisioner', 'axyon_worker', 'PUBLIC')`);
    // Inserts and updates are granted on named columns, so only SELECT is on a whole table (and the counter's insert).
    expect(grants.map((x) => x.g).sort()).toEqual(['axyon_app desk_counters INSERT', 'axyon_app desk_counters SELECT', 'axyon_app ticket_events SELECT', 'axyon_app ticket_messages SELECT', 'axyon_app tickets SELECT']);
    for (const role of ['axyon_public', 'axyon_auth', 'axyon_worker', 'axyon_rules', 'axyon_provisioner']) {
      expect(await refusal(() => kit.pg.transaction(async (tx) => {
        await tx.query(`set local role ${role}`);
        await tx.query(`select body from ticket_messages`);
      })), role).toMatchObject({ code: '42501' });
    }
    // A later part that adds one (the portal) must change this list, and choose by kind when it does.
    // attachment_sent (0050) reads a message's kind alone, never its words, and answers yes or no.
    const { rows: fns } = await kit.pg.query<{ f: string; definer: boolean }>(
      `select p.proname as f, p.prosecdef as definer from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.prosrc like '%ticket_messages%' order by 1`);
    expect(fns).toEqual(['attachment_parent_addable', 'attachment_parent_visible', 'attachment_sent', 'desk_mail_for', 'guard_desk_mail', 'guard_ticket', 'guard_ticket_file_removal', 'keep_ticket'].map((f) => ({ f, definer: false })).concat({ f: 'desk_messages_lately', definer: true }).sort((a, b) => (a.f < b.f ? -1 : 1)));
    // That one answers with a number: how many one has written oneself in the last hour (0045).
    expect((await rows(agent().id, `select pg_typeof(desk_messages_lately())::text as t`))[0].t).toBe('integer');
    const { rows: views } = await kit.pg.query(`select 1 from pg_views where schemaname = 'public' and definition like '%ticket%'`);
    expect(views).toEqual([]);
  });
});

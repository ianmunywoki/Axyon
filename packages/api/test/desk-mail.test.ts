import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MailMessage } from '../src/mail/sender.js';
import { mailOutJob } from '../src/services/messages.js';
import { registerJob, runJobBody } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// What a request sends out (migration 0044, on W2-01): an email to its contact when it is raised and with
// each reply, and a notice to whoever is given it. Writing the thing is the only way to send it, in the
// API and by plain SQL as the app's role. The mail server is a fake.

/* eslint-disable @typescript-eslint/no-explicit-any */
const SECRET = 'zebra-note-only-for-staff';
type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
let base: string;
let agent: Mem;
let employee: Mem;
let pm: Mem;
let client: string;
let grace: string;
let silent: string;
const gone: MailMessage[] = [];

const all = async <T = any>(text: string, params: unknown[] = []) => (await kit.pg.query<T>(text, params)).rows;
const outbox = () => all(`select kind, to_address, to_name, subject, body_text, status, related_id, created_by from outbound_messages order by created_at, kind`);
const raise = async (fields: object = {}, as: { c: Mem['c'] } = agent) => {
  const res = await as.c.post(`${base}/desk/requests`, { subject: 'Printer', clientId: client, contactId: grace, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const say = (id: string, kind: string, body: string, as: { c: Mem['c'] } = agent) => as.c.post(`${base}/desk/requests/${id}/messages`, { kind, body });
const mail = (mode: 'off' | 'smtp') => kit.pg.query(`update mail_settings set mode = $1`, [mode]);
const code = async (user: string | null, fn: (q: any) => Promise<unknown>) => (await refusal(() => asApp(kit, A.companyId, user, fn as any)))?.code;
const REPLY = `insert into ticket_messages (company_id, ticket_id, kind, body, author_user_id) values ($1, $2, $3, $4, $5) returning id`;
const OUT = `insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, related_type, related_id, status) values ($1, $2, $3, $4, $5, $6, $7, $8, 'queued')`;
const FOR = `select * from desk_mail_for($1, $2, $3)`;

beforeAll(async () => {
  kit = await makeKit(Date.now(), { mail: { send: async (_s, m) => { gone.push(m); } }, resolveHost: async () => ['8.8.8.8'] }, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  base = A.base;
  agent = await member(kit, A.companyId, 'agent@duka.example', 'Support agent');
  employee = await member(kit, A.companyId, 'employee@duka.example', 'Employee');
  pm = await member(kit, A.companyId, 'pm@duka.example', 'Project manager');
  const made = await A.c.post(`${base}/clients`, { name: 'Kilima', kraPin: 'P051000001A', contactName: 'Grace', email: 'grace@kilima.co.ke' });
  client = made.body.id;
  grace = (await A.c.get(`${base}/clients/${client}/contacts`)).body.contacts[0].id;
  silent = (await A.c.post(`${base}/clients/${client}/contacts`, { name: 'No Email' })).body.contacts?.find((k: any) => k.name === 'No Email')?.id
    ?? (await all(`select id from client_contacts where name = 'No Email'`))[0].id;
  const set = await A.c.put(`${base}/settings/email`, { mode: 'smtp', host: 'mail.duka.co.ke', port: 465, username: 'desk@duka.co.ke', password: randomBytes(12).toString('hex'), fromName: 'Duka Ltd', fromAddress: 'desk@duka.co.ke' });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  registerJob(mailOutJob);
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(async () => {
  kit.clock.ms += 61_000;
  gone.length = 0;
  await mail('smtp');
  await kit.pg.query(`update tickets set created_at = created_at - interval '2 hours'`);
  await kit.pg.exec(`alter table outbound_messages disable trigger user; delete from outbound_messages; alter table outbound_messages enable trigger user;
                     alter table notices disable trigger user; delete from notices; alter table notices enable trigger user;`);
});

describe('email to a request’s contact', () => {
  it('says a request was received and carries each reply, to the contact, once', async () => {
    const { request, mail: first } = await raise({ subject: 'Printer jams' });
    expect(first).toBe('queued');
    const res = await say(request.id, 'reply', 'We will come <b>today</b>.\nBring the key.');
    expect(res.body.mail).toBe('queued');
    expect(res.body.can.email).toBe(true);
    await runJobBody(kit.deps, mailOutJob);
    expect(gone.map((m) => [m.to, m.subject, m.text])).toEqual([
      [{ name: 'Grace', address: 'grace@kilima.co.ke' }, `We have your message (${request.number}): Printer jams`, `Thank you. Duka Ltd has your message “Printer jams”. Its number is ${request.number}.\n\nDuka Ltd\nSent with Axyon`],
      [{ name: 'Grace', address: 'grace@kilima.co.ke' }, `Reply from Duka Ltd (${request.number}): Printer jams`, 'agent at Duka Ltd replied:\n\nWe will come <b>today</b>.\nBring the key.\n\nDuka Ltd\nSent with Axyon'],
    ]);
  });

  it('lets the assignee’s own reply go, whatever their role, and gives them nothing else', async () => {
    const { request } = await raise({ assigneeId: employee.id });
    expect((await say(request.id, 'reply', 'On my way', employee)).body.mail).toBe('queued');
    expect((await outbox()).at(-1)).toMatchObject({ kind: 'ticket_reply', to_address: 'grace@kilima.co.ke', created_by: employee.id });
    // Still no right to any kind of message, their own request's "received" included.
    for (const kind of ['statement', 'ticket_received', 'ticket_reply', 'ticket_rating']) {
      expect(await code(employee.id, (q) => q(OUT, [A.companyId, kind, 'grace@kilima.co.ke', 'Grace', 'Hi', 'Hi', 'ticket', request.id])), kind).toBe('42501');
    }
    expect(await all(`select kind from message_kinds where kind like 'ticket%' and person_module is not null`)).toEqual([]);
    // Someone who may only look can neither reply nor send.
    expect((await say(request.id, 'reply', 'Hm', pm)).status).toBe(403);
  });

  it('sends nothing for a staff note, by any way', async () => {
    const { request } = await raise();
    const before = (await outbox()).length;
    const note = (await say(request.id, 'note', SECRET)).body;
    expect(note.mail).toBeNull();
    expect(await outbox()).toHaveLength(before);
    // By SQL, in the same transaction as the note, for the author, the owner and system work alike.
    for (const user of [agent.id, A.userId]) {
      expect((await asApp(kit, A.companyId, user, async (q) => {
        const { rows } = await q(REPLY, [A.companyId, request.id, 'note', SECRET, user]);
        return q(FOR, ['ticket_reply', 'ticket_message', (rows[0] as any).id]);
      })).rows).toEqual([]);
      expect(await code(user, async (q) => {
        const { rows } = await q(REPLY, [A.companyId, request.id, 'note', SECRET, user]);
        await q(OUT, [A.companyId, 'ticket_reply', 'grace@kilima.co.ke', 'Grace', 'x', SECRET, 'ticket_message', rows[0].id]);
      })).toBe('42501');
    }
    expect(await code(null, (q) => q(OUT, [A.companyId, 'ticket_reply', 'grace@kilima.co.ke', 'Grace', 'x', SECRET, 'ticket_message', note.messageId]))).toBe('42501');
    expect(JSON.stringify(await outbox())).not.toContain(SECRET);
  });

  it('goes only with the reply it carries, in the same transaction, to that address, in those words, once', async () => {
    const { request } = await raise();
    const send = (user: string, change: (m: any) => unknown[], times = 1) => code(user, async (q) => {
      const { rows } = await q(REPLY, [A.companyId, request.id, 'reply', 'As written', user]);
      const [m] = (await q(FOR, ['ticket_reply', 'ticket_message', rows[0].id])).rows;
      for (let i = 0; i < times; i++) await q(OUT, change({ ...m, id: rows[0].id }));
    });
    const right = (m: any) => [A.companyId, 'ticket_reply', m.to_address, m.to_name, m.subject, m.body, 'ticket_message', m.id];
    const but = (i: number, v: unknown) => (m: any) => right(m).map((x, n) => (n === i ? v : x));
    expect(await send(agent.id, right)).toBeUndefined();
    expect(await send(agent.id, right, 2)).toBe('23505');
    for (const user of [agent.id, A.userId]) {
      for (const [i, v] of [[2, 'me@evil.co.ke'], [3, 'Someone'], [4, 'Pay here'], [5, 'As written, and more'], [6, 'ticket'], [7, request.id]] as const) expect(await send(user, but(i, v)), `${i}`).toBe('42501');
    }
    // Later, or somebody else's: not even the owner.
    const { messageId } = (await say(request.id, 'reply', 'Before')).body;
    const [sent] = (await outbox()).slice(-1);
    const again = [A.companyId, 'ticket_reply', sent.to_address, sent.to_name, sent.subject, sent.body_text, 'ticket_message', messageId];
    for (const user of [agent.id, A.userId, employee.id, null]) expect(await code(user, (q) => q(OUT, again))).toBe('42501');
    // As a draft, to be sent on another day: no.
    expect(await code(agent.id, async (q) => {
      const { rows } = await q(REPLY, [A.companyId, request.id, 'reply', 'Draft', agent.id]);
      const [m] = (await q(FOR, ['ticket_reply', 'ticket_message', rows[0].id])).rows;
      await q(OUT.replace(`'queued'`, `'draft'`), right({ ...m, id: rows[0].id }));
    })).toBe('42501');
  });

  it('says the same words as the layouts, however the names are written', async () => {
    const names = (trading: string, person: string) => Promise.all([kit.pg.query(`update companies set trading_name = $2 where id = $1`, [A.companyId, trading]), kit.pg.query(`update users set display_name = $2 where id = $1`, [agent.id, person])]);
    try {
      for (const [trading, person, subject, reply] of [
        ['\u00a0Duka & "Sons"\t', ' Ann\u3000', '😀'.repeat(100), '  [[axyon:secret]]\r\n\r\n.\r\nدعم '],
        ["O'Duka\nLtd", 'Zoë', 'x'.repeat(200), '\u0085a\u0091b\u2028c'],
        ['D', 'A', '[[axyon:secret]] $& \\1 %', '$& \\1 % “quoted”'],
        // The mark inside brackets of its own (fix check, F2).
        ['[[[axyon:secret]]]', '[[[[axyon:secret]]]]', '[[[axyon:secret]]]', '[[[[axyon:secret]]]] and [[axyon:[[axyon:secret]]secret]]'],
      ] as const) {
        await names(trading, person);
        const { request, mail: first } = await raise({ subject });
        expect(first).toBe('queued');
        const res = await say(request.id, 'reply', reply);
        expect([res.status, res.body.mail], JSON.stringify(res.body)).toEqual([201, 'queued']);
      }
    } finally {
      await names('', '');
      await kit.pg.query(`update companies set trading_name = null`);
      await kit.pg.query(`update users set display_name = 'agent' where id = $1`, [agent.id]);
    }
  });

  it('never stands in the way of a reply: with email off, nobody to write to, or a contact who has left', async () => {
    await mail('off');
    const { request, mail: first } = await raise();
    expect(first).toBe('held');
    expect((await say(request.id, 'reply', 'Saved')).body).toMatchObject({ mail: 'held', messages: [{ body: 'Saved' }] });
    await mail('smtp');
    for (const fields of [{ contactId: silent }, { contactId: null }, { clientId: null, contactId: null }]) {
      const r = await raise(fields);
      expect([r.mail, r.can.email]).toEqual([null, false]);
      expect((await say(r.request.id, 'reply', 'Hello')).body.mail).toBeNull();
    }
    // Named on the request while she was there, and gone since.
    await A.c.post(`${base}/clients/${client}/contacts`, { name: 'Leaver', email: 'leaver@kilima.co.ke' });
    const [leaver] = await all(`select id from client_contacts where name = 'Leaver'`);
    const kept = await raise({ contactId: leaver.id });
    expect(kept.mail).toBe('queued');
    expect((await A.c.post(`${base}/clients/${client}/contacts/${leaver.id}/archive`)).status).toBe(200);
    expect((await say(kept.request.id, 'reply', 'Hello')).body.mail).toBeNull();
  });

  it('is called off when the reply is removed before it goes', async () => {
    const { request } = await raise({ assigneeId: employee.id });
    const { messageId } = (await say(request.id, 'reply', 'Wrong client', employee)).body;
    // Removed by somebody who can't see the outbox.
    expect((await agent.c.post(`${base}/desk/requests/${request.id}/messages/${messageId}/remove`)).status).toBe(200);
    const [row] = await all(`select id, status from outbound_messages where related_id = $1`, [messageId]);
    expect(row.status).toBe('cancelled');
    await runJobBody(kit.deps, mailOutJob);
    expect(gone.map((m) => m.subject).join()).not.toContain('Reply from');
    // Nor can the owner send one that was left held or failed.
    await kit.pg.exec(`alter table outbound_messages disable trigger user; update outbound_messages set status = 'failed' where id = '${row.id}'; alter table outbound_messages enable trigger user;`);
    expect(await code(A.userId, (q) => q(`update outbound_messages set status = 'queued' where id = $1`, [row.id]))).toBe('42501');
  });
});

describe('an email that is still waiting', () => {
  const waiting = async (messageId: string) => (await all(`select to_address, to_name, status from outbound_messages where related_id = $1`, [messageId]))[0];
  const person = async (name: string, email: string) => {
    expect((await A.c.post(`${base}/clients/${client}/contacts`, { name, email })).status).toBe(201);
    return (await all(`select id from client_contacts where name = $1`, [name]))[0].id as string;
  };
  const reply = async (contactId: string) => {
    const { request } = await raise({ contactId });
    return { request, messageId: (await say(request.id, 'reply', 'Coming')).body.messageId as string };
  };

  it('follows its contact to a new address, and is called off when they are archived or the request names someone else (F1)', async () => {
    const k = await person('Mover', 'old@kilima.co.ke');
    const a = await reply(k);
    expect((await A.c.put(`${base}/clients/${client}/contacts/${k}`, { name: 'Mover', email: 'new@kilima.co.ke' })).status).toBe(200);
    expect(await waiting(a.messageId)).toEqual({ to_address: 'new@kilima.co.ke', to_name: 'Mover', status: 'queued' });
    await runJobBody(kit.deps, mailOutJob);
    expect(gone.map((m) => m.to.address)).toEqual(['new@kilima.co.ke', 'new@kilima.co.ke']);

    const b = await reply(k);
    expect((await agent.c.put(`${base}/desk/requests/${b.request.id}`, { contactId: grace })).status).toBe(200);
    expect((await waiting(b.messageId)).status).toBe('cancelled');
    // Held while email is off, it is not sent later to someone who has left.
    await mail('off');
    const c = await reply(k);
    expect((await waiting(c.messageId)).status).toBe('held');
    expect((await A.c.post(`${base}/clients/${client}/contacts/${k}/archive`)).status).toBe(200);
    expect((await waiting(c.messageId)).status).toBe('cancelled');
    // One that has gone stays as it was sent.
    expect((await waiting(a.messageId)).status).toBe('sent');
    expect(await code(A.userId, (q) => q(`update outbound_messages set desk_contact_id = $1`, [grace]))).toBe('42501');
  });

  it('moved to another address, joins the ten an hour that address may get (review of SD-2, L3)', async () => {
    const [from, to] = [await person('From', 'from@kilima.co.ke'), await person('To', 'to@kilima.co.ke')];
    const seven = async (contact: string) => { for (let i = 0; i < 7; i++) await raise({ contactId: contact }); };
    await seven(from);
    await seven(to);
    expect((await A.c.put(`${base}/clients/${client}/contacts/${to}`, { name: 'To', email: null })).status).toBe(200);
    await kit.pg.exec(`alter table outbound_messages disable trigger user; update outbound_messages set status = 'queued' where status = 'cancelled'; alter table outbound_messages enable trigger user;`);
    expect((await A.c.put(`${base}/clients/${client}/contacts/${from}`, { name: 'From', email: 'to@kilima.co.ke' })).status).toBe(200);
    const by = await all(`select status, held_reason, count(*)::int as n from outbound_messages where to_address = 'to@kilima.co.ke' group by 1, 2 order by 1`);
    expect(by).toEqual([{ status: 'held', held_reason: 'address_limit', n: 4 }, { status: 'queued', held_reason: null, n: 10 }]);
  });

  it('is called off by whoever wrote it, and by nobody else but the owner (F5)', async () => {
    const { request, messageId } = await reply(grace);
    const path = `${base}/desk/requests/${request.id}/messages/${messageId}/cancel-email`;
    const other = await member(kit, A.companyId, 'second@duka.example', 'Support agent');
    expect((await other.c.post(path)).status).toBe(404);
    expect((await employee.c.post(path)).status).toBe(404);
    expect(await all(`select status from outbound_messages where related_id = $1`, [messageId])).toEqual([{ status: 'queued' }]);
    // Calling it off is all: not holding it, and not sending it again.
    expect(await code(agent.id, (q) => q(`update outbound_messages set status = 'held' where related_id = $1`, [messageId]))).toBe('42501');
    expect((await agent.c.get(`${base}/desk/requests/${request.id}`)).body.messages[0].email).toBe('waiting');
    expect((await other.c.get(`${base}/desk/requests/${request.id}`)).body.messages[0].email).toBeNull();
    const done = await agent.c.post(path);
    expect(done.body.messages[0]).toMatchObject({ body: 'Coming', email: 'not_sent' });
    expect(await code(agent.id, (q) => q(`update outbound_messages set status = 'queued' where related_id = $1`, [messageId]))).toBe('42501');
    const sent = await reply(grace);
    await runJobBody(kit.deps, mailOutJob);
    expect((await agent.c.post(`${base}/desk/requests/${sent.request.id}/messages/${sent.messageId}/cancel-email`)).status).toBe(409);
  });

  it('never costs the reply: one that can’t be made is said, and the words are saved (F2)', async () => {
    const { request } = await raise();
    await kit.pg.exec(`alter table outbound_messages add constraint broken check (kind <> 'ticket_reply') not valid`);
    try {
      expect((await say(request.id, 'reply', 'Still here')).body).toMatchObject({ mail: 'failed', messages: [{ body: 'Still here', email: null }] });
    } finally {
      await kit.pg.exec(`alter table outbound_messages drop constraint broken`);
    }
  });
});

describe('telling someone a request is theirs', () => {
  const told = () => all(`select user_id, kind, params, created_by from notices order by created_at`);
  it('tells whoever is given it, by its number alone, and nobody of what they did themselves', async () => {
    const { request } = await raise({ assigneeId: employee.id });
    expect(await told()).toEqual([{ user_id: employee.id, kind: 'request_assigned', params: { number: request.number }, created_by: agent.id }]);
    expect((await employee.c.get(`${base}/home`)).body.forYou).toMatchObject([{ kind: 'request_assigned', subject: { type: 'ticket', id: request.id }, params: { number: request.number } }]);
    expect((await agent.c.get(`${base}/home`)).body.forYou).toEqual([]);
    const give = (to: string | null) => agent.c.post(`${base}/desk/requests/${request.id}/assign`, { assigneeId: to });
    for (const to of [employee.id, agent.id, null]) expect((await give(to)).status).toBe(200);
    expect(await told()).toHaveLength(1);
    await give(pm.id);
    expect((await told()).at(-1).user_id).toBe(pm.id);
  });

  it('can’t be raised by hand', async () => {
    const { request } = await raise({ assigneeId: employee.id });
    const NOTICE = `insert into notices (company_id, user_id, kind, subject_type, subject_id, params) values ($1, $2, 'request_assigned', 'ticket', $3, $4)`;
    const params = JSON.stringify({ number: request.number });
    // After the fact, by anyone.
    for (const user of [agent.id, employee.id, A.userId, null]) expect(await code(user, (q) => q(NOTICE, [A.companyId, employee.id, request.id, params]))).toBe('42501');
    // While giving it to one person, not to another, and with nothing added.
    const giving = (to: string, p: string) => code(agent.id, async (q) => {
      await q(`update tickets set assignee_id = $2 where id = $1`, [request.id, pm.id]);
      await q(NOTICE, [A.companyId, to, request.id, p]);
    });
    expect(await giving(employee.id, params)).toBe('42501');
    expect(await giving(pm.id, JSON.stringify({ number: request.number, more: 1 }))).toBe('42501');
    expect(await giving(pm.id, params)).toBeUndefined();
    // Another change to the request is no reason to say it again, and giving it says it once (F3).
    expect(await code(agent.id, async (q) => {
      await q(`update tickets set priority = 'low' where id = $1`, [request.id]);
      await q(NOTICE, [A.companyId, pm.id, request.id, params]);
    })).toBe('42501');
    expect(await code(agent.id, async (q) => {
      await q(`update tickets set assignee_id = $2 where id = $1`, [request.id, employee.id]);
      await q(NOTICE, [A.companyId, employee.id, request.id, params]);
      await q(NOTICE, [A.companyId, employee.id, request.id, params]);
    })).toBe('23505');
  });
});

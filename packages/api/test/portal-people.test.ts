import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMessage } from '../src/mail/layouts.js';
import { conflictsOf } from '../src/services/permissions.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/**
 * The people at a client who may sign in to the portal, held by the database itself (migration
 * portal_identity): who on the staff may let them in, what is never changed whoever writes, what switching off
 * does at once, and what the worker may do. All by SQL as the role each comes from, on tables owned by an
 * ordinary role, as in production. There is no route yet. What a client's own request can reach is portal-roles.test.ts.
 */
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type Co = Awaited<ReturnType<typeof onboard>>;
let kit: Kit;
let A: Co; let B: Co;
/** Accountant; portal:edit with clients:view and clients:edit, and nothing else; no grants at all; a second holder of every grant. */
let books: string; let desk: string; let nobody: string; let partner: string;

const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const as = <T>(who: string | null, work: (q: Q) => Promise<T>, co = A) => asApp(kit, co.companyId, who, work);
/** What a statement is answered: refused with which code, or how it went. */
const code = async (who: string | null, text: string, params: unknown[] = [], co = A) => (await refusal(() => as(who, (q) => q(text, params), co)))?.code ?? 'let in';
const says = async (who: string | null, text: string, params: unknown[] = []) => (await refusal(() => as(who, (q) => q(text, params))))?.message ?? 'let in';
const worker = <T = Record<string, unknown>>(text: string, params: unknown[] = [], co = A) => kit.pg.transaction(async (tx) => {
  await tx.query('set local role axyon_worker');
  await tx.query(`select set_config('app.company_id', $1, true)`, [co.companyId]);
  return (await tx.query<T>(text, params)).rows;
});
const hash = () => randomBytes(32);

let n = 0;
async function newClient(co: Co) {
  const r = await co.c.post(`${co.base}/clients`, { name: `Client ${++n}`, kraPin: `P${String(51234000 + n).padStart(9, '0')}B` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
/** A client with one contact, whose address was given by `by` (the owner unless said) and is not fresh unless said. */
async function contact(by = A.userId, o: { email?: string; fresh?: boolean; client?: string; co?: Co } = {}) {
  const co = o.co ?? A;
  const client = o.client ?? await newClient(co);
  const id = randomUUID();
  const email = o.email ?? `person${++n}@client.example`;
  await as(by, (q) => q(`insert into client_contacts (id, company_id, client_id, name, email, created_by) values ($1, $2, $3, 'Grace Person', $4, $5)`, [id, co.companyId, client, email, by]), co);
  if (!o.fresh) await forced(`update client_contacts set email_set_at = now() - interval '8 days' where id = '${id}'`);
  return { id, client, email };
}
/** Past every guard: time gone by, or what a function of step 3 will write. */
const forced = (sql: string) => kit.pg.exec(`begin; set local session_replication_role = replica; ${sql}; commit`);
const personSql = `insert into portal_users (id, company_id, email, name) values ($1, $2, $3, 'Grace Person')`;
const accessSql = `insert into portal_access (id, company_id, portal_user_id, client_id, contact_id, sees_money) values ($1, $2, $3, $4, $5, $6)`;
async function person(k: { email: string }, by = A.userId) {
  const id = randomUUID();
  await as(by, (q) => q(personSql, [id, A.companyId, k.email]));
  return id;
}
async function access(who: string, k: { id: string; client: string }, by = A.userId, money = false) {
  const id = randomUUID();
  await as(by, (q) => q(accessSql, [id, A.companyId, who, k.client, k.id, money]));
  return id;
}
/** Somebody in: person, access, a live session and a waiting link. */
async function inside(k?: Awaited<ReturnType<typeof contact>>) {
  const c = k ?? await contact();
  const p = await person(c);
  const a = await access(p, c);
  const s = randomUUID();
  await forced(`update portal_users set status = 'active' where id = '${p}'; update portal_access set first_used_at = now(), last_used_at = now() where id = '${a}';
    insert into portal_sessions (id, company_id, token_hash, portal_user_id, access_id, client_id, proven_by, expires_at, ip, user_agent) values ('${s}', '${A.companyId}', '\\x${hash().toString('hex')}', '${p}', '${a}', '${c.client}', 'invite', now() + interval '8 hours', '10.1.1.1', 'A phone')`);
  const link = (await as(A.userId, (q) => q(`select make_portal_invitation($1, 'invite', $2) as id`, [a, hash()]))).rows[0]!.id as string;
  return { contact: c, person: p, access: a, session: s, link };
}
const state = async (x: { access: string; session: string; link: string }) => ({
  access: (await one<{ v: string | null }>(`select revoked_why as v from portal_access where id = $1`, [x.access])).v,
  session: (await one<{ v: string | null }>(`select revoked_why as v from portal_sessions where id = $1`, [x.session])).v,
  link: (await one<{ v: boolean }>(`select called_off_at is not null as v from portal_sign_in_tokens where id = $1`, [x.link])).v ? 'called off' : 'waiting',
});
const LIVE = { access: null, session: null, link: 'waiting' };

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@portal.example', 'Portal Ltd');
  B = await onboard(kit, 'other@portal.example', 'Other Ltd');
  books = (await member(kit, A.companyId, 'books@portal.example', 'Accountant')).id;
  partner = (await member(kit, A.companyId, 'partner@portal.example', 'Owner')).id;
  for (const [name, grants] of [['Letting in', ['portal:edit', 'portal:view', 'clients:view', 'clients:create', 'clients:edit']], ['Nothing', []]] as [string, string[]][]) {
    const role = randomUUID();
    await kit.pg.query(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [role, A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, role, ...g.split(':')]);
    const id = (await member(kit, A.companyId, `${name.replace(' ', '')}@portal.example`.toLowerCase(), name)).id;
    if (name === 'Nothing') nobody = id; else desk = id;
  }
  await kit.pg.exec(`insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address)
    values ('${A.companyId}', 'smtp', 'mail.portal.co.ke', 465, 'u', 'v1.a.b.c', 'Portal', 'a@portal.co.ke')`);
  await as(A.userId, (q) => q(`insert into portal_settings (company_id, is_on) values ($1, true)`, [A.companyId]));
}, 180_000);
afterAll(async () => { await kit?.close(); });

describe('the roles that may', () => {
  it('are the owner’s to make: letting clients in needs sight of clients, and shows as what it is', async () => {
    const make = (grants: string[]) => A.c.post(`${A.base}/roles`, { name: `Portal keeper ${++n}`, grants });
    expect((await make(['portal:view', 'portal:edit'])).body.error.message).toBe('A role that lets clients in must also be able to see clients');
    expect((await make(['portal:edit', 'clients:view'])).body.error.message).toMatch(/Client portal must also be able to see it/);
    expect((await make(['portal:view', 'portal:edit', 'clients:view'])).status).toBe(201);
    expect(conflictsOf(['portal:edit', 'clients:edit']).map((c) => `${c.id} ${c.level}`)).toEqual(['change-and-invite watch', 'open-the-portal privileged']);
  });
});

describe('turning the portal on', () => {
  it('starts with money alone, and is for portal:admin', async () => {
    expect(await one(`select is_on, money, projects, documents, help, links_need_sign_in, updated_by from portal_settings where company_id = $1`, [A.companyId]))
      .toEqual({ is_on: true, money: true, projects: false, documents: false, help: false, links_need_sign_in: false, updated_by: A.userId });
    for (const who of [books, desk, nobody, null]) expect(await code(who, `update portal_settings set is_on = false`)).toBe('42501');
    expect(await code(partner, `update portal_settings set help = false`)).toBe('let in');
  });
  it('says who and when itself, has no switch for what waits for PT-3, and is never removed', async () => {
    for (const set of [`links_need_sign_in = true`, `updated_by = '${books}'`, `updated_at = now()`]) expect(await code(A.userId, `update portal_settings set ${set}`)).toBe('42501');
    expect(await code(A.userId, `delete from portal_settings`)).toBe('42501');
  });
  it('is another company’s own affair', async () => {
    expect(await code(A.userId, `insert into portal_settings (company_id, is_on) values ($1, true)`, [B.companyId])).toBe('42501');
    expect((await as(B.userId, (q) => q(`select * from portal_settings`), B)).rows).toEqual([]);
  });
});

describe('letting somebody in', () => {
  it('is for portal:edit, in one’s own name', async () => {
    const k = await contact();
    for (const who of [books, nobody, null]) expect(await code(who, personSql, [randomUUID(), A.companyId, k.email])).toBe('42501');
    const p = await person(k, desk);
    expect(await one(`select status, invited_by from portal_users where id = $1`, [p])).toEqual({ status: 'invited', invited_by: desk });
    for (const who of [books, nobody, null]) expect(await code(who, accessSql, [randomUUID(), A.companyId, p, k.client, k.id, false])).toBe('42501');
    const a = await access(p, k, desk);
    expect(await one(`select granted_by, sees_money, can_accept, can_sign, can_pay, sees_requests from portal_access where id = $1`, [a]))
      .toEqual({ granted_by: desk, sees_money: false, can_accept: false, can_sign: false, can_pay: false, sees_requests: 'own' });
  });
  it('takes only the address of a live contact, as it is on file now', async () => {
    expect(await code(A.userId, personSql, [randomUUID(), A.companyId, 'stranger@else.example'])).toBe('42501');
    const k = await contact();
    await as(A.userId, (q) => q(`update client_contacts set archived_at = now() where id = $1`, [k.id]));
    expect(await code(A.userId, personSql, [randomUUID(), A.companyId, k.email])).toBe('42501');
    const gone = await contact();
    await as(A.userId, (q) => q(`update clients set archived_at = now() where id = $1`, [gone.client]));
    expect(await code(A.userId, personSql, [randomUUID(), A.companyId, gone.email])).toBe('42501');
    // Another company's contact is nobody here.
    const theirs = await contact(B.userId, { co: B });
    expect(await code(A.userId, personSql, [randomUUID(), A.companyId, theirs.email])).toBe('42501');
  });
  it('refuses the mailbox of somebody who works here, however it is written (Q5)', async () => {
    for (const email of ['books@portal.example', 'books+client@portal.example']) {
      const k = await contact(A.userId, { email });
      expect(await says(A.userId, personSql, [randomUUID(), A.companyId, k.email])).toMatch(/works here/);
    }
    // And nobody can use the guard's question to find out who does.
    expect(await code(desk, `select works_here('books@portal.example')`)).toBe('42501');
  });
  it('names a contact of that client, at the person’s own address', async () => {
    const [k, l] = [await contact(), await contact()];
    const p = await person(k);
    const tries: unknown[][] = [[p, l.client, l.id], [p, k.client, l.id], [p, l.client, k.id]];
    for (const [who, client, c] of tries) expect(await code(A.userId, accessSql, [randomUUID(), A.companyId, who, client, c, false])).toBe('42501');
    const theirs = await contact(B.userId, { co: B });
    expect(await code(A.userId, accessSql, [randomUUID(), A.companyId, p, theirs.client, theirs.id, false])).toBe('42501');
    expect(await code(A.userId, accessSql, [randomUUID(), B.companyId, p, k.client, k.id, false])).toBe('42501');
    await access(p, k);
    // One live access a contact and a client.
    expect(await code(A.userId, accessSql, [randomUUID(), A.companyId, p, k.client, k.id, false])).toBe('23505');
  });
  it('shows a client nothing the giver can’t see (M8)', async () => {
    const k = await contact();
    const p = await person(k, desk);
    expect(await says(desk, accessSql, [randomUUID(), A.companyId, p, k.client, k.id, true])).toMatch(/their own role does not see/);
    const a = await access(p, k, desk);
    for (const s of ['sees_money', 'sees_projects', 'sees_documents']) expect(await code(desk, `update portal_access set ${s} = true where id = $1`, [a]), s).toBe('42501');
    await as(A.userId, (q) => q(`update portal_access set sees_money = true where id = $1`, [a]));
    // What somebody else opened they may leave as it is, and take back.
    expect(await code(desk, `update portal_access set sees_money = true, sees_projects = false where id = $1`, [a])).toBe('let in');
    expect(await code(desk, `update portal_access set sees_money = false where id = $1`, [a])).toBe('let in');
  });
  it('can’t be done by whoever gave the address in the last seven days, unless they are the owner (M9)', async () => {
    const mine = await contact(desk, { fresh: true });
    expect(await one(`select email_set_by from client_contacts where id = $1`, [mine.id])).toEqual({ email_set_by: desk });
    const p = await person(mine, desk);
    expect(await says(desk, accessSql, [randomUUID(), A.companyId, p, mine.client, mine.id, false])).toMatch(/last 7 days/);
    // Nor by giving an old contact a new address, or by saying when it was given.
    const old = await contact();
    await as(desk, (q) => q(`update client_contacts set email = 'mine@outside.example' where id = $1`, [old.id]));
    const q2 = await person({ email: 'mine@outside.example' }, desk);
    expect(await code(desk, accessSql, [randomUUID(), A.companyId, q2, old.client, old.id, false])).toBe('42501');
    expect(await code(desk, `update client_contacts set email_set_at = now() - interval '9 days' where id = $1`, [old.id])).toBe('42501');
    // Changing something else about the contact doesn't count as giving its address.
    await as(books, (q) => q(`update client_contacts set job_title = 'Director' where id = $1`, [old.id]));
    expect(await one(`select email_set_by from client_contacts where id = $1`, [old.id])).toEqual({ email_set_by: desk });
    // Somebody else may, and so may the owner.
    await access(p, mine, partner);
    const owners = await contact(A.userId, { fresh: true });
    await access(await person(owners), owners);
  });
});

describe('what never changes, whoever writes', () => {
  it('a person’s address, inviter, and that they became active by signing in', async () => {
    const x = await inside();
    const change = (set: string, who = A.userId) => code(who, `update portal_users set ${set} where id = $1`, [x.person]);
    for (const set of [`email = 'a@b.example'`, `invited_by = '${books}'`, `company_id = '${B.companyId}'`, `last_sign_in_at = now()`, `disabled_at = now()`]) expect(await change(set), set).toBe('42501');
    expect(await change(`status = 'invited'`)).toBe('42501');
    const fresh = await person(await contact());
    expect(await code(A.userId, `update portal_users set status = 'active' where id = $1`, [fresh])).toBe('42501');
    // The schema's owner itself is held to the address.
    await expect(kit.pg.transaction(async (tx) => { await tx.query(`update portal_users set email = 'a@b.example' where id = $1`, [x.person]); })).rejects.toThrow(/keeps the address/);
    expect(await change(`name = 'Grace P.', is_shared = true`)).toBe('let in');
    expect(await code(books, `update portal_users set name = 'x' where id = $1`, [x.person])).toBe('42501');
  });
  it('whose access is, to what, from whom; and what nobody may give yet', async () => {
    const x = await inside();
    const other = await contact();
    for (const set of [`client_id = '${other.client}'`, `contact_id = '${other.id}'`, `portal_user_id = gen_random_uuid()`, `granted_by = '${books}'`, `can_accept = true`, `can_sign = true`, `can_pay = true`,
      `sees_requests = 'all'`, `first_used_at = null`, `last_used_at = now()`, `revoked_why = 'switched_off'`, `revoked_by = '${books}'`]) {
      expect(await code(A.userId, `update portal_access set ${set} where id = $1`, [x.access]), set).toBe('42501');
    }
    for (const [column, value] of [['can_accept', 'true'], ['granted_by', `'${books}'`], ['revoked_at', 'now()']]) {
      expect(await code(A.userId, `insert into portal_access (company_id, portal_user_id, client_id, contact_id, ${column}) values ($1, $2, $3, $4, ${value})`, [A.companyId, x.person, other.client, other.id]), column).toBe('42501');
    }
  });
  it('sessions, links, codes, requests and browsers: no staff member writes one, or reads what would open one', async () => {
    const x = await inside();
    for (const t of ['portal_sign_in_tokens', 'portal_codes', 'portal_asks', 'portal_browsers']) {
      for (const text of [`select 1 from ${t}`, `insert into ${t} (company_id) values ('${A.companyId}')`, `update ${t} set company_id = company_id`, `delete from ${t}`]) expect(await code(A.userId, text), text).toBe('42501');
    }
    for (const text of [`select token_hash from portal_sessions`, `select ip from portal_sessions`, `update portal_sessions set revoked_at = now()`, `delete from portal_sessions`,
      `insert into portal_sessions (company_id) values ('${A.companyId}')`]) expect(await code(A.userId, text), text).toBe('42501');
    expect((await as(books, (q) => q(`select proven_by, user_agent from portal_sessions where id = $1`, [x.session]))).rows).toEqual([{ proven_by: 'invite', user_agent: 'A phone' }]);
    // Whatever is on or off.
    expect(await code(A.userId, `select set_config('app.portal_work', 'on', true)`)).toBe('let in');
    expect((await as(A.userId, async (q) => { await q(`select set_config('app.portal_work', 'on', true)`); return q(`select 1 from portal_users where company_id = $1`, [B.companyId]); })).rows).toEqual([]);
    for (const t of ['portal_settings', 'portal_users', 'portal_access', 'portal_sessions', 'portal_sign_in_tokens', 'portal_codes', 'portal_asks', 'portal_browsers']) {
      expect(await code(A.userId, `delete from ${t}`), t).toBe('42501');
      expect(await code(A.userId, `truncate ${t} cascade`), t).toBe('42501');
      await expect(kit.pg.query(`truncate ${t} cascade`), t).rejects.toThrow();
    }
  });
  it('a session and a link, for the schema’s owner too', async () => {
    const x = await inside();
    const bad = async (table: string, id: string, set: string) => expect(await refusal(() => kit.pg.query(`update ${table} set ${set} where id = $1`, [id])), set).not.toBeNull();
    for (const set of [`expires_at = now() + interval '9 hours'`, `proved_at = now() - interval '1 minute'`, `proven_by = 'link'`, `token_hash = '\\x${hash().toString('hex')}'`, `access_id = null, client_id = null`, `ip = '9.9.9.9'`]) await bad('portal_sessions', x.session, set);
    for (const set of [`expires_at = now() + interval '1 minute'`, `portal_user_id = gen_random_uuid()`, `kind = 'copied'`]) await bad('portal_sign_in_tokens', x.link, set);
    await kit.pg.query(`update portal_sessions set revoked_at = '2020-01-01', revoked_why = 'signed_out' where id = $1`, [x.session]);
    expect(await one(`select revoked_at > now() - interval '1 minute' as now from portal_sessions where id = $1`, [x.session])).toEqual({ now: true });
    await bad('portal_sessions', x.session, `revoked_at = null, revoked_why = null`);
    await kit.pg.query(`update portal_sign_in_tokens set used_at = now() where id = $1`, [x.link]);
    await bad('portal_sign_in_tokens', x.link, `used_at = null`);
  });
  it('the audit log names a person at a client only when the portal itself writes', async () => {
    const x = await inside();
    const text = `insert into audit_log (company_id, actor_id, action, target_type, target_id, portal_user_id) values ($1, $2, 'portal.signed_in', 'portal_user', 'x', $3)`;
    for (const who of [A.userId, books, null]) expect(await code(who, text, [A.companyId, null, x.person])).toBe('42501');
    await expect(kit.pg.query(text, [A.companyId, A.userId, x.person]), 'never two names').rejects.toThrow(/check constraint/);
  });
});

describe('who sees who has access', () => {
  it('portal:view, and nobody else', async () => {
    const x = await inside();
    for (const [who, rows] of [[books, 1], [desk, 1], [A.userId, 1], [nobody, 0], [null, 0]] as const) {
      for (const [t, id] of [['portal_users', x.person], ['portal_access', x.access], ['portal_sessions', x.session]]) expect((await as(who, (q) => q(`select id from ${t} where id = $1`, [id]))).rows, `${t} ${who}`).toHaveLength(rows);
    }
    expect((await as(B.userId, (q) => q(`select id from portal_users`), B)).rows).toEqual([]);
  });
});

describe('switching off', () => {
  it('ends that access’s sessions and links in the same moment, once, in one’s own name', async () => {
    const [x, y] = [await inside(), await inside()];
    expect(await code(books, `update portal_access set revoked_at = now() where id = $1`, [x.access])).toBe('42501');
    await as(desk, (q) => q(`update portal_access set revoked_at = '2020-01-01' where id = $1`, [x.access]));
    expect(await state(x)).toEqual({ access: 'switched_off', session: 'access_off', link: 'called off' });
    expect(await one(`select revoked_by, revoked_at > now() - interval '1 minute' as now from portal_access where id = $1`, [x.access])).toEqual({ revoked_by: desk, now: true });
    expect(await state(y), 'nobody else’s').toEqual(LIVE);
    for (const set of [`revoked_at = null`, `sees_money = true`, `revoked_at = now()`]) expect(await code(A.userId, `update portal_access set ${set} where id = $1`, [x.access]), set).toBe('42501');
    // Let in again: new access, and the old stays as it was.
    await access(x.person, x.contact);
    expect((await state(x)).access).toBe('switched_off');
  });
  it('of one client leaves the person their other', async () => {
    const x = await inside();
    const second = await contact(A.userId, { email: x.contact.email });
    const b = await access(x.person, second);
    const ask = randomUUID();
    await forced(`insert into portal_sign_in_tokens (id, company_id, kind, token_hash, portal_user_id, browser_hash, ask_id, expires_at) values ('${ask}', '${A.companyId}', 'sign_in', '\\x${hash().toString('hex')}', '${x.person}', '\\x${hash().toString('hex')}', gen_random_uuid(), now() + interval '15 minutes')`);
    const off = (id: string) => as(A.userId, (q) => q(`update portal_access set revoked_at = now() where id = $1`, [id]));
    await off(x.access);
    expect(await state({ ...x, access: b, link: ask })).toEqual({ access: null, session: 'access_off', link: 'waiting' });
    // With the last one goes the link to sign in, too.
    await off(b);
    expect((await state({ ...x, link: ask })).link).toBe('called off');
  });
  it('a person disabled loses all of it, and comes back only by a new invitation', async () => {
    const x = await inside();
    const second = await contact(A.userId, { email: x.contact.email });
    const b = await access(x.person, second);
    expect(await code(books, `update portal_users set status = 'disabled' where id = $1`, [x.person])).toBe('42501');
    await as(desk, (q) => q(`update portal_users set status = 'disabled' where id = $1`, [x.person]));
    expect(await state(x)).toEqual({ access: 'person_disabled', session: 'person_disabled', link: 'called off' });
    expect(await one(`select revoked_why, revoked_by from portal_access where id = $1`, [b])).toEqual({ revoked_why: 'person_disabled', revoked_by: desk });
    expect(await code(A.userId, accessSql, [randomUUID(), A.companyId, x.person, x.contact.client, x.contact.id, false]), 'while disabled').toBe('42501');
    expect(await code(A.userId, `update portal_users set status = 'active' where id = $1`, [x.person])).toBe('42501');
    await as(A.userId, (q) => q(`update portal_users set status = 'invited' where id = $1`, [x.person]));
    await access(x.person, x.contact);
    expect((await state(x)).session).toBe('person_disabled');
  });
});

describe('a contact’s address changed, or the contact archived', () => {
  const mail = (accessId: string) => all<{ kind: string; to_address: string; subject: string; body_text: string; status: string; created_by: string | null }>(
    `select kind, to_address, subject, body_text, status, created_by from outbound_messages where related_type = 'portal_access' and related_id = $1`, [accessId]);
  const words = async (x: { contact: { client: string } }, because: string, contactLine: string) =>
    buildMessage('portal_closed', 'Portal Ltd', null, { client: (await one<{ name: string }>(`select name from clients where id = $1`, [x.contact.client])).name, because, contact: contactLine });

  it('shuts the access, whoever may change a contact, and tells the address they had, in the layout’s own words', async () => {
    const x = await inside();
    await as(books, (q) => q(`update client_contacts set email = 'somebody@outside.example' where id = $1`, [x.contact.id]));
    expect(await state(x)).toEqual({ access: 'address_changed', session: 'access_off', link: 'called off' });
    const { subject, body } = await words(x, 'the email address on file was changed', 'Portal Ltd');
    expect(await mail(x.access)).toEqual([{ kind: 'portal_closed', to_address: x.contact.email, subject, body_text: body, status: 'queued', created_by: null }]);
    expect(await one(`select actor_id, detail from audit_log where action = 'portal.access_ended' and target_id = $1`, [x.access])).toEqual({ actor_id: books, detail: { why: 'address_changed', clientId: x.contact.client } });
    // Changing it back brings nothing back, and says nothing more.
    await as(books, (q) => q(`update client_contacts set email = $2 where id = $1`, [x.contact.id, x.contact.email]));
    expect((await state(x)).access).toBe('address_changed');
    expect(await mail(x.access)).toHaveLength(1);
  });
  it('the same when archived, with the company’s own email to write to', async () => {
    const x = await inside();
    await kit.pg.query(`update companies set email = 'office@portal.co.ke' where id = $1`, [A.companyId]);
    await as(books, (q) => q(`update client_contacts set archived_at = now() where id = $1`, [x.contact.id]));
    expect((await state(x)).access).toBe('contact_archived');
    const { subject, body } = await words(x, 'you are no longer on file as a contact', 'office@portal.co.ke');
    expect(await mail(x.access)).toMatchObject([{ subject, body_text: body, to_address: x.contact.email }]);
  });
  it('can’t be kept quiet by whoever did it: they neither see the message nor call it off', async () => {
    const x = await inside();
    await as(books, (q) => q(`update client_contacts set email = null where id = $1`, [x.contact.id]));
    expect((await as(books, (q) => q(`select id from outbound_messages where related_id = $1`, [x.access]))).rows).toEqual([]);
    await as(books, (q) => q(`update outbound_messages set status = 'cancelled' where related_id = $1`, [x.access]));
    expect(await mail(x.access)).toMatchObject([{ status: 'queued' }]);
  });
  it('is sent by nobody by hand, the owner included, about anything', async () => {
    for (const who of [A.userId, books, null]) {
      expect(await code(who, `insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, 'portal_closed', 'a@b.example', 'x', 'y', 'queued')`, [A.companyId])).toBe('42501');
    }
  });
  it('leaves the change of somebody without access as it was: no message, no line', async () => {
    const k = await contact();
    const before = await one(`select (select count(*) from outbound_messages) as m, (select count(*) from audit_log where action = 'portal.access_ended') as l`);
    await as(books, (q) => q(`update client_contacts set email = 'new@client.example' where id = $1`, [k.id]));
    expect(await one(`select (select count(*) from outbound_messages) as m, (select count(*) from audit_log where action = 'portal.access_ended') as l`)).toEqual(before);
  });
  it('holds the message while email is off, and shuts the access all the same', async () => {
    await kit.pg.query(`update mail_settings set mode = 'off' where company_id = $1`, [A.companyId]);
    try {
      const x = await inside();
      await as(books, (q) => q(`update client_contacts set email = null where id = $1`, [x.contact.id]));
      expect((await state(x)).access).toBe('address_changed');
      expect(await mail(x.access)).toMatchObject([{ status: 'held' }]);
    } finally { await kit.pg.query(`update mail_settings set mode = 'smtp' where company_id = $1`, [A.companyId]); }
  });
});

describe('an invitation', () => {
  const make = (who: string | null, a: string, kind = 'invite', h = hash(), co = A) => code(who, `select make_portal_invitation($1, $2, $3)`, [a, kind, h], co);
  it('needs portal:edit, live access of this company, and the portal on', async () => {
    const k = await contact();
    const a = await access(await person(k), k);
    for (const who of [books, nobody, null]) expect(await make(who, a)).toBe('42501');
    expect(await make(B.userId, a, 'invite', hash(), B)).toBe('P0002');
    expect(await make(A.userId, randomUUID())).toBe('P0002');
    expect(await make(A.userId, a, 'sign_in')).toBe('22023');
    expect(await make(A.userId, a, 'invite', randomBytes(8))).toBe('22023');
    await as(A.userId, (q) => q(`update portal_settings set is_on = false`));
    expect(await make(A.userId, a)).toBe('P0002');
    await as(A.userId, (q) => q(`update portal_settings set is_on = true`));
    expect(await make(desk, a)).toBe('let in');
    await as(A.userId, (q) => q(`update portal_access set revoked_at = now() where id = $1`, [a]));
    expect(await make(A.userId, a)).toBe('P0002');
  });
  it('lasts 72 hours, or 24 when copied; the one before it stops working; who and which kind is on record', async () => {
    const k = await contact();
    const a = await access(await person(k), k);
    await make(desk, a, 'invite');
    await make(desk, a, 'copied');
    expect(await all(`select kind, extract(epoch from expires_at - created_at)::int / 3600 as hours, made_by, called_off_at is not null as off from portal_sign_in_tokens where access_id = $1 order by kind desc`, [a]))
      .toEqual([{ kind: 'invite', hours: 72, made_by: desk, off: true }, { kind: 'copied', hours: 24, made_by: desk, off: false }]);
    expect(await all(`select actor_id, detail ->> 'how' as how from audit_log where action = 'portal.invited' and target_id = $1 order by id`, [a])).toEqual([{ actor_id: desk, how: 'invite' }, { actor_id: desk, how: 'copied' }]);
  });
  it('is never copied for somebody who has signed in (M8)', async () => {
    const x = await inside();
    expect(await says(A.userId, `select make_portal_invitation($1, 'copied', $2)`, [x.access, hash()])).toMatch(/first time only/);
    expect(await make(A.userId, x.access)).toBe('let in');
  });
  it('five an hour for one access, sixty a day for the company', async () => {
    const k = await contact();
    const a = await access(await person(k), k);
    for (let i = 0; i < 5; i++) expect(await make(A.userId, a)).toBe('let in');
    expect(await make(A.userId, a)).toBe('54000');
    await forced(`update portal_sign_in_tokens set created_at = created_at - interval '61 minutes', expires_at = expires_at - interval '61 minutes' where access_id = '${a}'`);
    expect(await make(A.userId, a)).toBe('let in');
    const made = (await one<{ n: number }>(`select count(*)::int as n from portal_sign_in_tokens where company_id = $1 and access_id is not null and created_at > now() - interval '24 hours'`, [A.companyId])).n;
    await forced(`insert into portal_sign_in_tokens (company_id, kind, token_hash, portal_user_id, access_id, made_by, created_at, expires_at)
      select company_id, kind, sha256(g::text::bytea), portal_user_id, access_id, made_by, now() - interval '2 hours', now() from portal_sign_in_tokens, generate_series(1, ${60 - made}) g where access_id = '${a}' and called_off_at is null`);
    const other = await contact();
    expect(await make(A.userId, await access(await person(other), other))).toBe('54000');
    await forced(`delete from portal_sign_in_tokens where access_id = '${a}'`);
  });
});

describe('a request for a sign-in link, and the worker', () => {
  const ask = async (address: string, o: { ago?: string; co?: Co } = {}) => {
    const id = randomUUID();
    await forced(`insert into portal_asks (id, company_id, address, address_mac, browser_hash, created_at) values ('${id}', '${(o.co ?? A).companyId}', '${address}', '\\x${hash().toString('hex')}', '\\x${hash().toString('hex')}', now() - interval '${o.ago ?? '0'}')`);
    return id;
  };
  const outcome = async (id: string) => one(`select outcome, address from portal_asks where id = $1`, [id]);
  const take = async () => (await worker<{ ask_id: string; to_address: string }>(`select * from client_ask_take()`))[0];

  it('answers only for somebody with access; every other is closed, and its address emptied', async () => {
    const x = await inside();
    const ids = {
      nobody: await ask('stranger@else.example', { ago: '9 minutes' }), late: await ask(x.contact.email, { ago: '16 minutes' }),
      staff: await ask('books@portal.example', { ago: '8 minutes' }), theirs: await ask(x.contact.email, { co: B }), right: await ask(x.contact.email, { ago: '1 minute' }),
    };
    expect((await worker(`select client_asks_due() as c`)).map((r) => r.c).sort()).toEqual([A.companyId, B.companyId].sort());
    expect(await take()).toMatchObject({ ask_id: ids.right, to_address: x.contact.email });
    expect(await outcome(ids.nobody)).toEqual({ outcome: 'nobody', address: null });
    expect(await outcome(ids.late)).toEqual({ outcome: 'late', address: null });
    // A member's address has no access, so it is nobody's here; one that got it before they were hired is their own people's.
    expect(await outcome(ids.staff)).toEqual({ outcome: 'nobody', address: null });
    // Taken for two minutes, and never twice.
    expect(await take()).toBeUndefined();
    const h = hash();
    await worker(`select client_ask_keep($1, $2, null)`, [ids.right, h]);
    const again = hash();
    await worker(`select client_ask_keep($1, $2, null)`, [ids.right, again]);
    expect(await all(`select token_hash = $2 as second, called_off_at is not null as off, extract(epoch from expires_at - now())::int between 800 and 845 as from_the_asking, kind from portal_sign_in_tokens where ask_id = $1 order by 1`, [ids.right, again]))
      .toEqual([{ second: false, off: true, from_the_asking: true, kind: 'sign_in' }, { second: true, off: false, from_the_asking: true, kind: 'sign_in' }]);
    await worker(`select client_ask_done($1, 'sent')`, [ids.right]);
    expect(await outcome(ids.right)).toEqual({ outcome: 'sent', address: null });
    await expect(worker(`select client_ask_keep($1, $2, null)`, [ids.right, hash()])).rejects.toMatchObject({ code: 'P0002' });
    // Another company's request is not this one's to take, keep or close.
    await expect(worker(`select client_ask_keep($1, $2, null)`, [ids.theirs, hash()])).rejects.toMatchObject({ code: 'P0002' });
    await worker(`select client_ask_done($1, 'sent')`, [ids.theirs]);
    expect(await outcome(ids.theirs)).toEqual({ outcome: null, address: x.contact.email });
    await forced(`delete from portal_asks where company_id = '${B.companyId}'`);
  });
  it('sends nothing to somebody hired since, disabled, shut out, unused for 180 days, or while the portal is off', async () => {
    const shut: [string, (x: Awaited<ReturnType<typeof inside>>) => Promise<unknown>][] = [
      ['own_people', (x) => member(kit, A.companyId, x.contact.email, 'Viewer')],
      ['nobody', (x) => as(A.userId, (q) => q(`update portal_users set status = 'disabled' where id = $1`, [x.person]))],
      ['nobody', (x) => as(A.userId, (q) => q(`update portal_access set revoked_at = now() where id = $1`, [x.access]))],
      ['nobody', (x) => as(A.userId, (q) => q(`update clients set archived_at = now() where id = $1`, [x.contact.client]))],
      ['nobody', (x) => forced(`update portal_access set first_used_at = now() - interval '200 days', last_used_at = now() - interval '181 days' where id = '${x.access}'`)],
      ['late', () => as(A.userId, (q) => q(`update portal_settings set is_on = false`))],
    ];
    for (const [end, change] of shut) {
      const x = await inside();
      await change(x);
      const id = await ask(x.contact.email);
      expect(await take()).toBeUndefined();
      expect(await outcome(id), String(change)).toEqual({ outcome: end, address: null });
    }
    await as(A.userId, (q) => q(`update portal_settings set is_on = true`));
  }, 60_000);
  it('is the worker’s alone', async () => {
    for (const f of [`client_asks_due()`, `client_ask_take()`, `client_ask_keep(gen_random_uuid(), '\\x00', null)`, `client_ask_done(gen_random_uuid(), 'sent')`, `client_portal_sweep()`, `client_at_address(gen_random_uuid(), 'x')`]) {
      for (const role of ['axyon_app', 'axyon_public', 'axyon_auth', 'axyon_portal', 'axyon_portal_reader']) {
        const r = await refusal(() => kit.pg.transaction(async (tx) => { await tx.query(`set local role ${role}`); await tx.query(`select ${f}`); }));
        expect(r, `${f} as ${role}`).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied for function/) });
      }
    }
    await expect(worker(`select 1 from portal_users`)).rejects.toMatchObject({ code: '42501' });
    await expect(worker(`select * from client_at_address($1, 'x')`, [A.companyId])).rejects.toMatchObject({ code: '42501' });
  });
  it('the daily sweep removes what is past its use and nothing before it', async () => {
    const x = await inside();
    await worker(`select client_portal_sweep()`);
    const b = hash().toString('hex');
    const [oldAsk, newAsk] = [await ask('a@b.example', { ago: '25 hours' }), await ask('a@b.example', { ago: '23 hours' })];
    const y = await inside();
    await forced(`update portal_sign_in_tokens set created_at = now() - interval '31 days', expires_at = now() - interval '30 days' where id = '${y.link}';
      update portal_sessions set created_at = now() - interval '91 days', proved_at = now() - interval '91 days', expires_at = now() - interval '90 days 20 hours' where id = '${y.session}';
      insert into portal_browsers (company_id, portal_user_id, browser_hash, address_mac, first_used_at, last_used_at) values ('${A.companyId}', '${x.person}', '\\x${b}', '\\x${b}', now() - interval '95 days', now() - interval '91 days'),
        ('${A.companyId}', '${y.person}', '\\x${b}', '\\x${b}', now() - interval '95 days', now() - interval '89 days')`);
    expect(await worker(`select client_portal_sweep() as n`)).toEqual([{ n: 4 }]);
    expect(await all(`select id from portal_asks where id in ($1, $2)`, [oldAsk, newAsk])).toEqual([{ id: newAsk }]);
    expect(await all(`select id from portal_sign_in_tokens where id in ($1, $2)`, [x.link, y.link])).toEqual([{ id: x.link }]);
    expect(await all(`select portal_user_id from portal_browsers where browser_hash = '\\x${b}'`)).toEqual([{ portal_user_id: y.person }]);
    expect(await all(`select id = $1 as kept, ip, user_agent from portal_sessions where id in ($1, $2) order by 1`, [x.session, y.session]))
      .toEqual([{ kept: false, ip: null, user_agent: null }, { kept: true, ip: '10.1.1.1', user_agent: 'A phone' }]);
  });
});

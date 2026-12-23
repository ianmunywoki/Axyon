import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The fixes from the security review of W2-00 (dab322d). One test for each finding, named by its id:
// what the reviewer proved, now refused or put right, in the API and, called as the app's own database
// role, in the database. L5 is in upgrade-w2-ground.test.ts, and L7's form in the web's contacts.test.ts.

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let base: string;
const who: Record<string, Mem> = {};
let pin = 0;

const newClient = async (fields: object = {}, by: { c: Mem['c'] } = A) => {
  const res = await by.c.post(`${base}/clients`, { name: `Client ${++pin}`, kraPin: `P05200${String(pin).padStart(4, '0')}A`, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; name: string };
};
const contacts = async (clientId: string) => (await kit.pg.query<{ name: string; email: string | null; phone: string | null; is_primary: boolean; gets: string[]; archived: boolean }>(
  `select name, email, phone, is_primary, gets, archived_at is not null as archived from client_contacts where client_id = $1 order by archived_at nulls last, is_primary desc, name`, [clientId])).rows;
const trio = async (clientId: string) => Object.values((await kit.pg.query<Record<string, string | null>>(`select contact_name, email, phone from clients where id = $1`, [clientId])).rows[0]!);
/** The database's answer to one statement run as this person: its error code, or "let through". */
const code = async (user: string, text: string, params: unknown[] = []) => (await refusal(() => asApp(kit, A.companyId, user, (q) => q(text, params))))?.code ?? 'let through';

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-17T08:00:00Z'));
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  base = A.base;
  for (const role of ['Billing', 'Sales', 'Accountant']) who[role] = await member(kit, A.companyId, `${role.toLowerCase()}@duka.example`, role);
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(() => {
  kit.clock.ms += 61_000;
});

describe('review of W2-00: fixes', () => {
  it.each(['Billing', 'Sales'])('M1: %s, who adds clients but can’t edit them, never decides what someone at a client is sent', async (role) => {
    const m = who[role]!;
    const c = await newClient({ contactName: 'Grace', email: 'accounts@kilima.example' });
    const url = `${base}/clients/${c.id}/contacts`;
    for (const gets of [['quotes', 'invoices', 'statements', 'tickets'], ['tickets']]) {
      const res = await m.c.post(url, { name: 'Sly', email: 'sly@outside.example', gets });
      expect([res.status, res.body.error?.message]).toEqual([403, 'Your role does not allow choosing what someone at a client gets.']);
    }
    // Refused before the client is looked up.
    expect((await m.c.post(`${base}/clients/00000000-0000-4000-8000-000000000000/contacts`, { name: 'Sly', gets: ['invoices'] })).status).toBe(403);
    const add = `insert into client_contacts (company_id, client_id, name, email, gets, created_by) values ($1, $2, 'Sly', $3, $4, $5)`;
    expect(await code(m.id, add, [A.companyId, c.id, 'sly@outside.example', ['invoices', 'statements'], m.id])).toBe('42501');
    expect((await contacts(c.id)).map((p) => p.name)).toEqual(['Grace']);

    // Adding someone who gets nothing is still theirs to do, and the record says where they are reached.
    const plain = await m.c.post(url, { name: 'Ann', email: 'ann@kilima.example', phone: '0700 1', gets: [] });
    expect([plain.status, plain.body.contact.gets]).toEqual([201, []]);
    expect(await code(m.id, add, [A.companyId, c.id, 'ben@kilima.example', [], m.id])).toBe('let through');
    const audit = async (action: string) => (await kit.pg.query<{ detail: object }>(`select detail from audit_log where target_id = $1 and action = $2 order by id desc limit 1`, [c.id, action])).rows[0]!.detail;
    expect(await audit('client.contact_added')).toMatchObject({ name: 'Ann', email: 'ann@kilima.example', phone: '0700 1', gets: [], primary: false });
    // Someone who edits clients chooses, and a change keeps the old and the new.
    expect((await who.Accountant!.c.put(`${url}/${plain.body.contact.id}`, { gets: ['quotes'], email: 'ann.b@kilima.example', phone: null })).status).toBe(200);
    expect(await audit('client.contact_updated')).toMatchObject({ changes: {
      gets: { from: [], to: ['quotes'] }, email: { from: 'ann@kilima.example', to: 'ann.b@kilima.example' }, phone: { from: '0700 1', to: null } } });
    expect((await who.Accountant!.c.post(`${url}/${plain.body.contact.id}/primary`)).status).toBe(200);
    expect(await audit('client.main_contact_changed')).toMatchObject({ from: { name: 'Grace', email: 'accounts@kilima.example' }, to: { name: 'Ann', email: 'ann.b@kilima.example' } });
  });

  it('L1: without clients:edit, a main contact comes only with a client being created in the same transaction', async () => {
    const b = who.Billing!.id;
    const main = `insert into client_contacts (company_id, client_id, name, phone, is_primary, gets, created_by) values ($1, $2, $3, $4, true, $5, $6)`;
    const empty = await newClient({ name: 'Empty Co' });
    const phone = await newClient({ name: 'Phone Co', phone: '0711 1' });
    for (const gets of [[], ['quotes', 'invoices', 'statements']]) {
      expect(await code(b, main, [A.companyId, empty.id, 'Empty Co', null, gets, b])).toBe('42501');
      expect(await code(b, main, [A.companyId, phone.id, 'Phone Co', '0711 1', gets, b])).toBe('42501');
    }
    // Touching the client first in the same transaction doesn't make it new.
    expect(await refusal(() => asApp(kit, A.companyId, b, async (q) => {
      await q(`update clients set notes = 'x' where id = $1`, [empty.id]);
      await q(main, [A.companyId, empty.id, 'Empty Co', null, [], b]);
    }))).toMatchObject({ code: '42501' });
    // Nor does a client of their own, made in this very transaction, let them write its main contact by hand.
    const mine = '00000000-0000-4000-8000-0000000000aa';
    const insert = `insert into clients (id, company_id, code, joined_year, seq, name, kra_pin, email, created_by) values ($1, $2, $3, 2026, $4, 'Mine', $5, $6, $7)`;
    expect(await refusal(() => asApp(kit, A.companyId, b, async (q) => {
      await q(insert, [mine, A.companyId, 'CL-26-9001', 9001, 'P053000001A', null, b]);
      await q(main, [A.companyId, mine, 'Mine', null, ['tickets'], b]);
    }))).toMatchObject({ code: '42501' });
    // What does come with it is the mirror's, saying what the client says.
    expect(await code(b, insert, [mine, A.companyId, 'CL-26-9001', 9001, 'P053000001A', 'me@mine.example', b])).toBe('let through');
    expect(await contacts(mine)).toEqual([{ name: 'Mine', email: 'me@mine.example', phone: null, is_primary: true, gets: ['quotes', 'invoices', 'statements'], archived: false }]);
    expect([await contacts(empty.id), await contacts(phone.id)]).toEqual([[], []]);
    const viaApi = await newClient({ contactName: 'Zed', email: 'zed@new.example' }, who.Billing!);
    expect((await contacts(viaApi.id))[0]).toMatchObject({ name: 'Zed', is_primary: true });
  });

  it('L3: the database takes only one plain address as a contact’s email, as the API does', async () => {
    const c = await newClient({ contactName: 'Grace', email: 'g@shape.example' });
    const bad = ['a@b.example, c@d.example', 'not an email', 'a@b.example;c@d.example', '<x@y.example>', 'a@b', '"a"@b.example', 'a b@c.example', 'Upper@c.example'];
    for (const email of bad) {
      expect(await code(A.userId, `insert into client_contacts (company_id, client_id, name, email, created_by) values ($1, $2, 'S', $3, $4)`, [A.companyId, c.id, email, A.userId]), email).toBe('23514');
      expect(await code(A.userId, `update client_contacts set email = $2 where client_id = $1`, [c.id, email]), email).toBe('23514');
      if (email === 'Upper@c.example') continue; // the API lowers the case
      for (const res of [await A.c.post(`${base}/clients/${c.id}/contacts`, { name: 'S', email }), await A.c.put(`${base}/clients/${c.id}`, { email })]) {
        expect([res.status, res.body.error?.code], email).toEqual([400, 'INVALID_EMAIL']);
      }
      // Nor on the client itself, where it would reach its main contact.
      expect(await code(A.userId, `update clients set email = $2 where id = $1`, [c.id, email]), email).toBe('23514');
    }
    expect(await code(A.userId, `update clients set email = E'a@b.example\\nbcc: x@y.example' where id = $1`, [c.id])).toBe('23514');
    expect([await trio(c.id), (await contacts(c.id)).length]).toEqual([['Grace', 'g@shape.example', null], 1]);
    expect(await code(A.userId, `update client_contacts set email = 'first.last+tag@sub.shape.co.ke' where client_id = $1`, [c.id])).toBe('let through');
  });

  it('L6: clearing the contact on the client form clears it, and never gives the person the client’s name', async () => {
    // Name and email cleared: nobody is the main contact. The person is archived as they were; the phone stays.
    const c = await newClient({ name: 'Cleared Ltd', contactName: 'Grace', email: 'grace@cleared.example', phone: '0700 1' });
    expect((await A.c.put(`${base}/clients/${c.id}`, { contactName: null, email: null })).status).toBe(200);
    expect(await trio(c.id)).toEqual([null, null, '0700 1']);
    expect(await contacts(c.id)).toEqual([{ name: 'Grace', email: 'grace@cleared.example', phone: '0700 1', is_primary: false, gets: ['quotes', 'invoices', 'statements'], archived: true }]);
    // The same address can be given again.
    expect((await A.c.put(`${base}/clients/${c.id}`, { contactName: 'Grace again', email: 'grace@cleared.example' })).status).toBe(200);
    expect((await contacts(c.id)).map((p) => [p.name, p.is_primary, p.archived]).sort()).toEqual([['Grace again', true, false], ['Grace', false, true]]);

    // Only the name cleared: the address stays with the client and what it is sent; the person is archived under their own name.
    const n = await newClient({ name: 'Nameless Ltd', contactName: 'Peter', email: 'ap@nameless.example' });
    await A.c.put(`${base}/clients/${n.id}/contacts/${(await A.c.get(`${base}/clients/${n.id}/contacts`)).body.contacts[0].id}`, { gets: ['statements'] });
    expect((await A.c.put(`${base}/clients/${n.id}`, { contactName: null })).status).toBe(200);
    expect(await trio(n.id)).toEqual([null, 'ap@nameless.example', null]);
    expect((await contacts(n.id)).map((p) => [p.name, p.email, p.is_primary, p.archived, p.gets]).sort()).toEqual([
      ['Nameless Ltd', 'ap@nameless.example', true, false, ['statements']], ['Peter', 'ap@nameless.example', false, true, ['statements']]]);

    // With other people at the client: they stay, and nobody is the main contact until one is chosen.
    const o = await newClient({ name: 'Others Ltd', contactName: 'Main', email: 'main@others.example' });
    const other = (await A.c.post(`${base}/clients/${o.id}/contacts`, { name: 'Other', email: 'other@others.example' })).body.contact;
    expect((await A.c.put(`${base}/clients/${o.id}`, { contactName: null, email: null })).status).toBe(200);
    expect([await trio(o.id), (await contacts(o.id)).map((p) => [p.name, p.is_primary, p.archived]).sort()]).toEqual([[null, null, null], [['Main', false, true], ['Other', false, false]]]);
    expect((await A.c.post(`${base}/clients/${o.id}/contacts/${other.id}/primary`)).status).toBe(200);
    expect(await trio(o.id)).toEqual(['Other', 'other@others.example', null]);
    // Someone who gives a name in place of another still just changes the contact, as before.
    expect((await A.c.put(`${base}/clients/${o.id}`, { contactName: 'Other Person' })).status).toBe(200);
    expect((await contacts(o.id)).filter((p) => !p.archived)).toMatchObject([{ name: 'Other Person', is_primary: true }]);
  });

  it('N1 (fix check): clearing the email of a main contact who goes by the client’s own name changes that person and archives nobody', async () => {
    // A client made with an email and no contact name: the common case. Its main contact carries the client's name.
    const c = await newClient({ name: 'Plain Ltd', email: 'info@plain.example' });
    const main = (await A.c.get(`${base}/clients/${c.id}/contacts`)).body.contacts[0];
    expect([main.name, main.email, main.primary]).toEqual(['Plain Ltd', 'info@plain.example', true]);
    const cleared = await A.c.put(`${base}/clients/${c.id}/contacts/${main.id}`, { email: null });
    expect(cleared.status).toBe(200);
    expect(await trio(c.id)).toEqual([null, null, null]);
    expect((await contacts(c.id)).map((p) => [p.name, p.email, p.is_primary, p.archived])).toEqual([['Plain Ltd', null, true, false]]);
    // The same by direct SQL as the app role: the person is changed, not archived.
    const d = await newClient({ name: 'Plainer Ltd', email: 'info@plainer.example' });
    expect(await code(A.userId, `update client_contacts set email = null where client_id = $1 and is_primary`, [d.id])).toBe('let through');
    expect((await contacts(d.id)).map((p) => [p.name, p.email, p.is_primary, p.archived])).toEqual([['Plainer Ltd', null, true, false]]);
  });

  it('L7: a client form opened before someone chose a new main contact never writes over them', async () => {
    const c = await newClient({ contactName: 'Old', email: 'old@stale.example', phone: '0700 1' });
    const was = { contactName: 'Old', email: 'old@stale.example', phone: '0700 1' }; // what the form loaded
    const added = (await A.c.post(`${base}/clients/${c.id}/contacts`, { name: 'New', email: 'new@stale.example', phone: '0700 2' })).body.contact;
    expect((await A.c.post(`${base}/clients/${c.id}/contacts/${added.id}/primary`)).status).toBe(200);
    // The form then changes the phone it was shown.
    const stale = await who.Accountant!.c.put(`${base}/clients/${c.id}`, { phone: '0799 9', was });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'CLIENT_CONTACT_CHANGED']);
    expect(await trio(c.id)).toEqual(['New', 'new@stale.example', '0700 2']);
    // Changing something else is no conflict, and leaves the new main contact alone.
    expect((await who.Accountant!.c.put(`${base}/clients/${c.id}`, { notes: 'Prefers calls', was })).status).toBe(200);
    expect(await trio(c.id)).toEqual(['New', 'new@stale.example', '0700 2']);
    // Opened again, it saves.
    expect((await who.Accountant!.c.put(`${base}/clients/${c.id}`, { phone: '0799 9', was: { contactName: 'New', email: 'new@stale.example', phone: '0700 2' } })).status).toBe(200);
    expect(await trio(c.id)).toEqual(['New', 'new@stale.example', '0799 9']);
    expect((await A.c.put(`${base}/clients/${c.id}`, { phone: '1', was: 'x' })).status).toBe(400);
  });
});

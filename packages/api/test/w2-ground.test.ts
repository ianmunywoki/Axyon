import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Wave 2's shared ground (migration 0030): the people at a client, and files on clients, invoices,
// quotes, bills and suppliers. Each rule in the API and, called as the app's own database role, in the
// database.

const TODAY = '2026-12-17';
const NONE = '00000000-0000-4000-8000-000000000000';
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
const who: Record<string, Mem> = {};
let pin = 0;

interface Contact { id: string; name: string; email: string | null; phone: string | null; jobTitle: string | null; primary: boolean; gets: string[] }

async function newClient(co: Co, fields: object = {}) {
  const res = await co.c.post(`${co.base}/clients`, { name: `Client ${++pin}`, kraPin: `P05100${String(pin).padStart(4, '0')}A`, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; name: string; contactName: string | null; email: string | null; phone: string | null };
}
const people = async (clientId: string): Promise<Contact[]> => (await A.c.get(`${base}/clients/${clientId}/contacts`)).body.contacts;
const trio = async (clientId: string) => {
  const { client } = (await A.c.get(`${base}/clients/${clientId}`)).body;
  return [client.contactName, client.email, client.phone];
};
const sql = (user: string, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));
const add = `insert into client_contacts (company_id, client_id, name, email, is_primary, created_by) values ($1, $2, $3, $4, $5, $6)`;

beforeAll(async () => {
  kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`));
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, 'Client editor', false) returning id`, [A.companyId]);
  for (const a of ['view', 'edit']) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'clients', $3)`, [A.companyId, rows[0]!.id, a]);
  for (const role of ['Accountant', 'Billing', 'Purchases', 'Viewer', 'Employee', 'Client editor']) {
    who[role] = await member(kit, A.companyId, `${role.toLowerCase().replace(' ', '.')}@duka.example`, role);
  }
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(() => {
  kit.clock.ms += 61_000;
});

describe('the people at a client', () => {
  it('starts with the main contact from the client form, and keeps the two the same both ways', async () => {
    const c = await newClient(A, { contactName: 'Grace Wambui', email: 'Accounts@Kilima.example', phone: '0700 000 101' });
    const [grace] = await people(c.id);
    expect(grace).toEqual({ id: grace!.id, name: 'Grace Wambui', email: 'accounts@kilima.example', phone: '0700 000 101', jobTitle: null, primary: true, gets: ['quotes', 'invoices', 'statements'] });

    // Changed on the client: the contact follows.
    expect((await A.c.put(`${base}/clients/${c.id}`, { phone: '0711 111 111', contactName: 'Grace W. Mutua' })).status).toBe(200);
    expect(await people(c.id)).toEqual([{ ...grace, name: 'Grace W. Mutua', phone: '0711 111 111' }]);
    // Changed on the contact: the client follows.
    const changed = await A.c.put(`${base}/clients/${c.id}/contacts/${grace!.id}`, { email: 'GRACE@kilima.example', phone: null, jobTitle: 'Finance manager', gets: ['tickets', 'invoices'] });
    expect(changed.status).toBe(200);
    expect(changed.body.contact).toMatchObject({ name: 'Grace W. Mutua', email: 'grace@kilima.example', phone: null, jobTitle: 'Finance manager', gets: ['invoices', 'tickets'] });
    expect(await trio(c.id)).toEqual(['Grace W. Mutua', 'grace@kilima.example', null]);
    // An invoice still carries the client's contact and email.
    const inv = await A.c.post(`${base}/invoices`, { clientId: c.id, issueDate: TODAY, termsDays: 30, lines: [line('Support', 1_000_00)] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.clientDetails).toMatchObject({ contactName: 'Grace W. Mutua', email: 'grace@kilima.example' });
  });

  it('goes by the client’s own name when there is only an email, and never prints it as a contact', async () => {
    const c = await newClient(A, { name: 'Simba Ridge', email: 'finance@simba.example' });
    expect((await people(c.id))[0]).toMatchObject({ name: 'Simba Ridge', primary: true });
    const id = (await people(c.id))[0]!.id;
    await A.c.put(`${base}/clients/${c.id}/contacts/${id}`, { phone: '0722 000 000' });
    expect(await trio(c.id)).toEqual([null, 'finance@simba.example', '0722 000 000']);
    // The client is renamed: the name it goes by follows. A name of its own then shows on the client.
    await A.c.put(`${base}/clients/${c.id}`, { name: 'Simba Ridge Hotels' });
    expect((await people(c.id))[0]!.name).toBe('Simba Ridge Hotels');
    expect((await trio(c.id))[0]).toBeNull();
    await A.c.put(`${base}/clients/${c.id}/contacts/${id}`, { name: 'Joseph Kariuki' });
    expect((await trio(c.id))[0]).toBe('Joseph Kariuki');
  });

  it('adds, chooses the main contact and archives, with a record of each', async () => {
    const c = await newClient(A, { contactName: 'Peter Kamau', email: 'ap@nyota.example', phone: '0700 1' });
    const added = await A.c.post(`${base}/clients/${c.id}/contacts`, { name: ' Aisha\nMohamed ', email: 'Security@nyota.example', jobTitle: 'Head of security', gets: ['tickets'] });
    expect(added.status).toBe(201);
    expect(added.body.contact).toMatchObject({ name: 'Aisha Mohamed', email: 'security@nyota.example', primary: false, gets: ['tickets'] });
    const [peter, aisha] = await people(c.id);
    // The main contact goes last.
    const early = await A.c.post(`${base}/clients/${c.id}/contacts/${peter!.id}/archive`);
    expect([early.status, early.body.error.code]).toEqual([409, 'MAIN_CONTACT']);

    const made = await A.c.post(`${base}/clients/${c.id}/contacts/${aisha!.id}/primary`);
    expect(made.body.contacts.map((p: Contact) => [p.name, p.primary])).toEqual([['Aisha Mohamed', true], ['Peter Kamau', false]]);
    expect(await trio(c.id)).toEqual(['Aisha Mohamed', 'security@nyota.example', null]);
    expect((await A.c.post(`${base}/clients/${c.id}/contacts/${peter!.id}/archive`)).status).toBe(200);
    expect((await people(c.id)).map((p) => p.name)).toEqual(['Aisha Mohamed']);
    // Archived is final: not changed, not chosen, and kept in the database. Their email is free again.
    for (const [m, path] of [['PUT', ''], ['POST', '/primary'], ['POST', '/archive']] as const) {
      expect((await A.c.req(m, `${base}/clients/${c.id}/contacts/${peter!.id}${path}`, { name: 'X' })).status, path).toBe(404);
    }
    expect((await kit.pg.query(`select 1 from client_contacts where id = $1 and archived_at is not null`, [peter!.id])).rows).toHaveLength(1);
    expect((await A.c.post(`${base}/clients/${c.id}/contacts`, { name: 'Peter again', email: 'ap@nyota.example' })).status).toBe(201);
    const { rows } = await kit.pg.query<{ action: string }>(`select action from audit_log where target_id = $1 and action like 'client.%contact%' order by id`, [c.id]);
    expect(rows.map((r) => r.action)).toEqual(['client.contact_added', 'client.main_contact_changed', 'client.contact_archived', 'client.contact_added']);
  });

  it('clears the client’s contact when the only person is archived, and starts again with the next', async () => {
    const c = await newClient(A, { contactName: 'Mary', email: 'm@baraka.example' });
    await A.c.post(`${base}/clients/${c.id}/contacts/${(await people(c.id))[0]!.id}/archive`);
    expect([await people(c.id), await trio(c.id)]).toEqual([[], [null, null, null]]);
    // The first person someone with clients:edit adds is the main contact.
    await A.c.post(`${base}/clients/${c.id}/contacts`, { name: 'Hassan', email: 'h@baraka.example' });
    expect(await trio(c.id)).toEqual(['Hassan', 'h@baraka.example', null]);
    // A client with only a phone number has nobody, and its first person keeps the number.
    const p = await newClient(A, { phone: '0733 1' });
    expect(await people(p.id)).toEqual([]);
    await A.c.post(`${base}/clients/${p.id}/contacts`, { name: 'Ruth' });
    expect(await trio(p.id)).toEqual(['Ruth', null, '0733 1']);
  });

  it('refuses an email twice at one client, on the contact and on the client, and bad input', async () => {
    const c = await newClient(A, { contactName: 'One', email: 'one@x.example' });
    const url = `${base}/clients/${c.id}/contacts`;
    const two = (await A.c.post(url, { name: 'Two', email: 'two@x.example' })).body.contact as Contact;
    expect((await A.c.post(url, { name: 'Three', email: 'ONE@x.example' })).body.error.code).toBe('DUPLICATE_CONTACT_EMAIL');
    expect((await A.c.put(`${url}/${two.id}`, { email: 'one@x.example' })).body.error.code).toBe('DUPLICATE_CONTACT_EMAIL');
    const onClient = await A.c.put(`${base}/clients/${c.id}`, { email: 'two@x.example' });
    expect([onClient.status, onClient.body.error.code]).toEqual([409, 'DUPLICATE_CONTACT_EMAIL']);
    // The same email at another client is fine.
    expect((await newClient(A, { email: 'one@x.example' })).email).toBe('one@x.example');
    const bad: [object, string][] = [[{}, 'INVALID_CONTACT_NAME'], [{ name: '  ' }, 'INVALID_CONTACT_NAME'], [{ name: 'x'.repeat(121) }, 'TOO_LONG'], [{ name: ['a'] }, 'INVALID_FIELD'],
      [{ name: 'A', email: 'nope' }, 'INVALID_EMAIL'], [{ name: 'A', gets: 'quotes' }, 'INVALID_GETS'], [{ name: 'A', gets: ['payslips'] }, 'INVALID_GETS'], [{ name: 'A', primary: 'yes' }, 'INVALID_FIELD']];
    for (const [body, code] of bad) {
      const res = await A.c.post(url, body);
      expect([res.status, res.body.error.code], JSON.stringify(body)).toEqual([400, code]);
    }
    expect((await A.c.get(`${base}/clients/${NONE}/contacts`)).status).toBe(404);
    expect((await A.c.get(`${base}/clients/nope/contacts`)).status).toBe(404);
    expect(await people(c.id)).toHaveLength(2);
  });

  it('follows clients:view, clients:create and clients:edit in the API', async () => {
    const c = await newClient(A, { contactName: 'One', email: 'one@y.example' });
    const url = `${base}/clients/${c.id}/contacts`;
    const main = (await people(c.id))[0]!.id;
    const answers = async (m: Mem) => [
      (await m.c.get(url)).status, (await m.c.post(url, { name: 'New' })).status, (await m.c.post(url, { name: 'New main', primary: true })).status,
      (await m.c.put(`${url}/${main}`, { jobTitle: 'Boss' })).status,
    ];
    expect(await answers(who.Viewer!)).toEqual([200, 403, 403, 403]);
    expect(await answers(who.Employee!)).toEqual([403, 403, 403, 403]);
    expect(await answers(who.Purchases!)).toEqual([403, 403, 403, 403]);
    // Billing adds clients and people, and changes neither.
    expect(await answers(who.Billing!)).toEqual([200, 201, 403, 403]);
    expect(await answers(who['Client editor']!)).toEqual([200, 403, 403, 200]);
    expect((await who.Billing!.c.post(`${url}/${main}/primary`)).status).toBe(403);
    expect((await who.Billing!.c.post(`${url}/${main}/archive`)).status).toBe(403);
    // Billing's own new client gets its main contact with it; a person added to a client with nobody is not made the main one.
    const made = await who.Billing!.c.post(`${base}/clients`, { name: 'By Billing', kraPin: 'P051999999Z', contactName: 'Zed', email: 'z@z.example' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await people(made.body.id))[0]).toMatchObject({ name: 'Zed', primary: true });
    const empty = await newClient(A);
    expect((await who.Billing!.c.post(`${base}/clients/${empty.id}/contacts`, { name: 'Ann', email: 'ann@z.example' })).body.contact.primary).toBe(false);
    expect(await trio(empty.id)).toEqual([null, null, null]);
    // Someone who edits clients but adds none can still give a client its first contact, on the client.
    const bare = await newClient(A);
    expect((await who['Client editor']!.c.put(`${base}/clients/${bare.id}`, { email: 'first@z.example' })).status).toBe(200);
    expect((await people(bare.id))[0]).toMatchObject({ email: 'first@z.example', primary: true });
    expect((await who.Accountant!.c.post(`${url}/${main}/primary`)).status).toBe(200);
  });

  it('holds the same rules in the database, called as the app role', async () => {
    const c = await newClient(A, { contactName: 'One', email: 'one@w.example' });
    const empty = await newClient(A);
    const main = (await people(c.id))[0]!.id;
    const viewer = who.Viewer!.id;
    const billing = who.Billing!.id;
    const editor = who['Client editor']!.id;
    const row = (user: string, over: { client?: string; name?: string; email?: string | null; primary?: boolean; by?: string } = {}) =>
      [A.companyId, over.client ?? c.id, over.name ?? 'Sly', over.email ?? null, over.primary ?? false, over.by ?? user];
    const code = async (user: string, text: string, params: unknown[]) => (await sql(user, text, params))?.code ?? 'let through';

    expect(await code(viewer, add, row(viewer))).toBe('42501');
    expect(await code(editor, add, row(editor))).toBe('42501');
    expect(await code(billing, add, row(billing, { by: A.userId }))).toBe('42501');
    // Who a client's main contact is: only with clients:edit, on a client with one and on a client with nobody.
    expect(await code(billing, add, row(billing, { primary: true }))).toBe('42501');
    expect(await code(billing, add, row(billing, { client: empty.id, email: 'sly@evil.example', primary: true }))).toBe('42501');
    expect(await code(billing, `update clients set email = 'sly@evil.example' where id = $1`, [c.id])).toBe('42501');
    expect(await code(billing, `update clients set email = 'sly@evil.example' where id = $1`, [empty.id])).toBe('42501');
    expect(await code(billing, `update client_contacts set email = 'sly@evil.example' where id = $1`, [main])).toBe('42501');
    expect(await code(billing, `insert into client_contacts (id, company_id, client_id, name, created_by) values ($1, $2, $3, 'Sly', $4)
      on conflict (id) do update set email = 'sly@evil.example'`, [main, A.companyId, c.id, billing])).toBe('42501');
    expect(await trio(c.id)).toEqual(['One', 'one@w.example', null]);

    // The owner, by SQL: never deleted, moved, brought back, or left with no main contact or two.
    const o = A.userId;
    expect(await code(o, `delete from client_contacts where id = $1`, [main])).toBe('42501');
    expect(await code(o, `truncate client_contacts`, [])).toBe('42501');
    expect((await refusal(() => kit.pg.query(`truncate client_contacts cascade`)))?.message).toMatch(/not allowed/);
    expect(await code(o, `update client_contacts set client_id = $2 where id = $1`, [main, empty.id])).toBe('42501');
    expect(await code(o, `update client_contacts set created_by = $2 where id = $1`, [main, billing])).toBe('42501');
    expect(await code(o, `update client_contacts set is_primary = false where id = $1`, [main])).toBe('23514');
    await asApp(kit, A.companyId, o, (q) => q(add, row(o, { name: 'Two', email: 'two@w.example', primary: true })));
    expect((await people(c.id)).map((p) => [p.name, p.primary])).toEqual([['Two', true], ['One', false]]);
    expect(await trio(c.id)).toEqual(['Two', 'two@w.example', null]);
    expect(await code(o, `update client_contacts set archived_at = now() where client_id = $1 and is_primary`, [c.id])).toBe('23514');
    await asApp(kit, A.companyId, o, (q) => q(`update client_contacts set archived_at = '2001-01-01' where id = $1`, [main]));
    expect((await kit.pg.query(`select 1 from client_contacts where id = $1 and archived_at > '2002-01-01'`, [main])).rows).toHaveLength(1);
    expect(await code(o, `update client_contacts set archived_at = null where id = $1`, [main])).toBe('42501');
    // What a row may say.
    expect(await code(o, add, row(o, { email: 'Upper@w.example' }))).toBe('23514');
    expect(await code(o, add, row(o, { name: 'Bcc:\r\nall' }))).toBe('23514');
    expect(await code(o, add, row(o, { email: 'two@w.example' }))).toBe('23505');
    for (const gets of [['payslips'], ['quotes', 'quotes'], [null]]) {
      expect(await code(o, `update client_contacts set gets = $2 where client_id = $1 and is_primary`, [c.id, gets]), String(gets)).toBe('23514');
    }
  });

  it('keeps each company’s people to itself', async () => {
    const mine = await newClient(A, { contactName: 'One', email: 'one@v.example' });
    const theirs = await newClient(B, { contactName: 'Theirs', email: 't@v.example' });
    const contact = (await people(mine.id))[0]!.id;
    expect((await B.c.get(`${base}/clients/${mine.id}/contacts`)).status).toBeGreaterThanOrEqual(403);
    expect((await B.c.get(`${B.base}/clients/${mine.id}/contacts`)).status).toBe(404);
    expect((await B.c.post(`${B.base}/clients/${mine.id}/contacts`, { name: 'Sly' })).status).toBe(404);
    // Their client, my contact; and one client's contact under another client.
    expect((await B.c.put(`${B.base}/clients/${theirs.id}/contacts/${contact}`, { name: 'Sly' })).status).toBe(404);
    const second = await newClient(A);
    expect((await A.c.post(`${base}/clients/${second.id}/contacts/${contact}/archive`)).status).toBe(404);
    // By SQL: nothing read or changed; a row naming another company, or another company's client, is refused.
    await asApp(kit, B.companyId, B.userId, async (q) => {
      expect((await q(`select 1 from client_contacts where client_id = $1`, [mine.id])).rows).toEqual([]);
      expect((await q(`update client_contacts set name = 'Sly' where id = $1 returning id`, [contact])).rows).toEqual([]);
    });
    expect((await sql(B.userId, add, [A.companyId, mine.id, 'Sly', null, false, B.userId], B.companyId))?.code).toBe('42501');
    expect((await sql(B.userId, add, [B.companyId, mine.id, 'Sly', null, false, B.userId], B.companyId))?.code).toBe('23503');
    expect((await people(mine.id)).map((p) => p.name)).toEqual(['One']);
  });
});

describe('files on clients, invoices, quotes, bills and suppliers', () => {
  const PARENTS = ['client', 'invoice', 'quote', 'bill', 'supplier'] as const;
  type P = (typeof PARENTS)[number];
  const MODULE: Record<P, [string, string]> = { client: ['clients', 'edit'], invoice: ['invoices', 'create'], quote: ['invoices', 'create'], bill: ['bills', 'create'], supplier: ['bills', 'create'] };
  // What the standard roles hold of each area.
  const HOLDS: Record<string, string[]> = {
    Accountant: ['clients:view', 'clients:edit', 'invoices:view', 'invoices:create', 'invoices:edit', 'bills:view', 'bills:create', 'bills:edit'],
    Billing: ['clients:view', 'invoices:view', 'invoices:create'],
    Purchases: ['bills:view', 'bills:create'],
    Viewer: ['clients:view', 'invoices:view', 'bills:view'],
    Employee: [],
  };
  const id = {} as Record<P, string>;
  const label = {} as Record<P, string>;
  const data = Buffer.from('Signed copy').toString('base64');
  const upload = (m: { c: Mem['c'] }, on: string, onId: string, extra: object = {}, at = base) => m.c.post(`${at}/attachments`, { on, id: onId, name: `${on}.txt`, data, ...extra });
  const insert = (column: string) => `insert into attachments (id, company_id, ${column}, name, kind, mime, size_bytes, sha256, uploaded_by)
    values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $3)`;

  beforeAll(async () => {
    const c = await newClient(A, { name: 'Files Ltd', email: 'f@files.example' });
    id.client = c.id;
    label.client = 'Files Ltd';
    const ok = async (url: string, body: object) => {
      const res = await A.c.post(`${base}${url}`, body);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body;
    };
    const inv = await ok('/invoices', { clientId: c.id, issueDate: TODAY, termsDays: 30, lines: [line('Support', 1_000_00)] });
    [id.invoice, label.invoice] = [inv.id, inv.number];
    const quote = await ok('/quotes', { clientId: c.id, issueDate: TODAY, validDays: 30, lines: [line('Support', 1_000_00)] });
    [id.quote, label.quote] = [quote.id, quote.number];
    const sup = await ok('/suppliers', { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' });
    [id.supplier, label.supplier] = [sup.id, sup.name];
    const bill = await ok('/bills', { supplierId: sup.id, billDate: TODAY, dueDate: TODAY, supplierReference: 'PM-1', etimsInvoiceNumber: 'KRA-1', lines: [{ description: 'Paper', net: 100_00, vat: 'standard', expenseAccount: '6900' }] });
    [id.bill, label.bill] = [bill.id, bill.number];
  });

  it.each(PARENTS)('on a %s: seen, added and removed exactly as each role may, in the API and the database', async (on) => {
    const [module, addRight] = MODULE[on];
    const kept = on === 'invoice' || on === 'bill';
    const owners = await upload(A, on, id[on]);
    expect(owners.status, JSON.stringify(owners.body)).toBe(201);
    expect(owners.body).toMatchObject({ draft: false, canRemove: !kept, from: { type: on, id: id[on], label: label[on] } });
    const audit = (await kit.pg.query<{ detail: { on: string; onId: string } }>(`select detail from audit_log where action = 'attachment.uploaded' and target_id = $1`, [owners.body.id])).rows[0]!.detail;
    expect(audit).toMatchObject({ on, onId: id[on] });

    for (const [role, grants] of Object.entries(HOLDS)) {
      kit.clock.ms += 61_000;
      const m = who[role]!;
      const sees = grants.includes(`${module}:view`);
      const adds = sees && grants.includes(`${module}:${addRight}`);
      const edits = grants.includes(`${module}:edit`);
      const list = await m.c.get(`${base}/attachments?on=${on}&id=${id[on]}`);
      expect(list.status, role).toBe(sees ? 200 : 403);
      if (sees) expect([list.body.canAdd, list.body.drafts, list.body.files.find((f: { id: string }) => f.id === owners.body.id).canRemove], role).toEqual([adds, [], edits && !kept]);
      expect((await m.c.get(`${base}/attachments/${owners.body.id}/file`)).status, role).toBe(sees ? 200 : 404);
      expect((await m.c.get(`${base}/attachments/search?q=${on}.txt`)).body.some((f: { id: string }) => f.id === owners.body.id), role).toBe(sees);

      const own = await upload(m, on, id[on]);
      expect(own.status, role).toBe(adds ? 201 : 403);
      // Whoever added a file removes it, whatever else they may do; someone else's only with the edit right.
      // Files on invoices and bills are tax records: nobody removes them for 7 years (0050; document-store.test.ts).
      if (adds) expect((await m.c.req('DELETE', `${base}/attachments/${own.body.id}`)).status, role).toBe(kept ? 409 : 200);
      if (!edits && !kept) expect((await m.c.req('DELETE', `${base}/attachments/${owners.body.id}`)).status, role).toBe(sees ? 403 : 404);

      // The same answers from row-level security.
      expect((await sql(m.id, insert(`${on}_id`), [A.companyId, id[on], m.id]))?.code ?? 'added', role).toBe(adds ? 'added' : '42501');
      await asApp(kit, A.companyId, m.id, async (q) => {
        expect((await q(`select 1 from attachments where id = $1`, [owners.body.id])).rows, role).toHaveLength(sees ? 1 : 0);
        expect((await q(`select 1 from attachment_blobs where attachment_id = $1`, [owners.body.id])).rows, role).toHaveLength(sees ? 1 : 0);
        if (!edits) expect((await q(`update attachments set deleted_at = now(), deleted_by = $2 where id = $1 returning id`, [owners.body.id, m.id])).rows, role).toEqual([]);
      });
    }
    // The Accountant edits all three areas, and so removes the owner's.
    expect((await who.Accountant!.c.req('DELETE', `${base}/attachments/${owners.body.id}`)).status).toBe(kept ? 409 : 200);
    expect((await A.c.get(`${base}/attachments/${owners.body.id}/file`)).status).toBe(kept ? 200 : 404);
  }, 60_000);

  it('takes no drafts there, no file on nothing, and none on what isn’t there', async () => {
    for (const on of PARENTS) {
      expect((await upload(A, on, id[on], { draft: true })).body.error.code, on).toBe('INVALID_PARENT');
      expect((await upload(A, on, NONE)).status, on).toBe(404);
      expect((await sql(A.userId, insert(`draft, ${on}_id`).replace('$2,', 'true, $2,'), [A.companyId, id[on], A.userId]))?.code, on).toBe('23514');
    }
    for (const on of ['toString', '__proto__']) expect((await upload(A, on, NONE)).body.error.code, on).toBe('INVALID_PARENT');
    for (const column of ['ticket_id', 'ticket_message_id']) expect((await sql(A.userId, insert(column), [A.companyId, NONE, A.userId]))?.code, column).toBe('42501');
    // The library is for those who hold its area (0050).
    expect((await sql(who.Employee!.id, insert('in_library'), [A.companyId, true, who.Employee!.id]))?.code).toBe('42501');
  });

  it('hangs each file on exactly one record, which never changes', async () => {
    const two = `insert into attachments (id, company_id, client_id, invoice_id, name, kind, mime, size_bytes, sha256, uploaded_by)
      values (gen_random_uuid(), $1, $2, $3, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $4)`;
    expect((await sql(A.userId, two, [A.companyId, id.client, id.invoice, A.userId]))?.code).toBe('23514');
    // Checked past the policies too, as the tables' owner: none, two, and a record with the library flag.
    expect((await refusal(() => kit.pg.query(insert('client_id'), [A.companyId, null, A.userId])))?.message).toMatch(/attachments_one_parent/);
    expect((await refusal(() => kit.pg.query(two, [A.companyId, id.client, id.invoice, A.userId])))?.message).toMatch(/attachments_one_parent/);
    expect((await refusal(() => kit.pg.query(insert('in_library, client_id').replace('$2,', 'true, $2,'), [A.companyId, id.client, A.userId])))?.message).toMatch(/attachments_one_parent/);
    expect(await refusal(() => kit.pg.transaction(async (tx) => { await tx.query(insert('in_library'), [A.companyId, true, A.userId]); await tx.rollback(); }))).toBeNull();

    const f = (await upload(A, 'client', id.client)).body.id;
    expect((await sql(A.userId, `update attachments set client_id = null, invoice_id = $2 where id = $1`, [f, id.invoice]))?.code).toBe('42501');
    // The guard says so even where the column could be written.
    await kit.pg.exec(`grant update (client_id, invoice_id) on attachments to axyon_app`);
    try {
      expect((await sql(A.userId, `update attachments set client_id = null, invoice_id = $2 where id = $1`, [f, id.invoice]))?.message).toMatch(/stays on the record/);
    } finally {
      await kit.pg.exec(`revoke update (client_id, invoice_id) on attachments from axyon_app`);
    }
  });

  it('shows nothing to another company, and lets it add nothing', async () => {
    for (const on of PARENTS) {
      kit.clock.ms += 61_000;
      const f = (await upload(A, on, id[on])).body.id;
      expect((await B.c.get(`${B.base}/attachments?on=${on}&id=${id[on]}`)).status, on).toBe(404);
      expect((await upload(B, on, id[on], {}, B.base)).status, on).toBe(404);
      expect((await B.c.get(`${B.base}/attachments/${f}/file`)).status, on).toBe(404);
      expect((await B.c.req('DELETE', `${B.base}/attachments/${f}`)).status, on).toBe(404);
      // By SQL: another company's record can't be named, under either company's id.
      for (const co of [A.companyId, B.companyId]) expect((await sql(B.userId, insert(`${on}_id`), [co, id[on], B.userId], B.companyId))?.code, on).toBe('42501');
      expect((await refusal(() => kit.pg.query(insert(`${on}_id`), [B.companyId, id[on], B.userId])))?.code, on).toBe('23503');
    }
  });
});

describe('the ledger’s sources', () => {
  it('know fx_revaluation, and still refuse a source nobody agreed', async () => {
    const def = (await kit.pg.query<{ d: string }>(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'journal_entries_source_type_check'`)).rows[0]!.d;
    expect([...def.matchAll(/'([a-z_]+)'/g)]).toHaveLength(21);
    expect(def).toContain(`'fx_revaluation'`);
    expect(def).not.toContain(`'anything_else'`);
  });
});

import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { assertCan, type Actor } from './permissions.js';
import { EMAIL, isUuid, optionalText } from './validate.js';

// The people at a client (migration 0030). One is the main contact, and the client's own contact
// name, email and phone are that person's: the database keeps the two the same, both ways, so
// nothing here writes the client. Contacts are archived, never deleted. The database checks the same
// permissions again (guard_client_contact).

/** What a contact can be sent. */
export const CONTACT_GETS = ['quotes', 'invoices', 'statements', 'tickets'] as const;
export type ContactGets = (typeof CONTACT_GETS)[number];

export interface ContactInput {
  name?: unknown;
  email?: unknown;
  phone?: unknown;
  jobTitle?: unknown;
  gets?: unknown;
  /** Adding only: make them the main contact. Needs clients:edit. */
  primary?: unknown;
}

type Row = { id: string; name: string; email: string | null; phone: string | null; job_title: string | null; is_primary: boolean; gets: ContactGets[] };

const shape = (r: Row) => ({ id: r.id, name: r.name, email: r.email, phone: r.phone, jobTitle: r.job_title, primary: r.is_primary, gets: CONTACT_GETS.filter((g) => r.gets.includes(g)) });
export type Contact = ReturnType<typeof shape>;

/** One line: line breaks and other control characters never reach a name that may head a letter or an email. */
const line = (value: unknown, max: number, label: string): string | null => {
  if (value !== undefined && value !== null && typeof value !== 'string') throw badRequest('INVALID_FIELD', `${label} must be text`);
  // eslint-disable-next-line no-control-regex
  return optionalText(typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ') : value, max, label);
};

function clean(input: ContactInput, current?: Contact) {
  const pick = <K extends 'name' | 'email' | 'phone' | 'jobTitle' | 'gets'>(k: K): unknown => (input[k] === undefined && current ? current[k] : input[k]);
  const name = line(pick('name'), 120, 'Name');
  if (!name) throw badRequest('INVALID_CONTACT_NAME', 'Enter the person’s name');
  const email = line(pick('email'), 200, 'Email')?.toLowerCase() ?? null;
  if (email && !EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  const given = pick('gets') ?? [];
  if (!Array.isArray(given) || !given.every((g) => (CONTACT_GETS as readonly unknown[]).includes(g))) {
    throw badRequest('INVALID_GETS', 'Choose what they get from quotes, invoices, statements and support requests');
  }
  return { name, email, phone: line(pick('phone'), 40, 'Phone'), jobTitle: line(pick('jobTitle'), 120, 'Job title'), gets: CONTACT_GETS.filter((g) => given.includes(g)) };
}

/**
 * The client, held until this change is done, so two people changing its contacts take turns. Always
 * the client first and then its contacts, as a change to the client itself does.
 */
async function holdClient(sql: Sql, clientId: string): Promise<{ code: string }> {
  if (!isUuid(clientId)) throw notFound('Client');
  const { rows } = await sql.query<{ code: string }>(`select code from clients where id = $1::uuid for update`, [clientId]);
  if (!rows[0]) throw notFound('Client');
  return rows[0];
}

async function liveContacts(sql: Sql, clientId: string): Promise<Contact[]> {
  const { rows } = await sql.query<Row>(
    `select id, name, email, phone, job_title, is_primary, gets from client_contacts
      where client_id = $1::uuid and archived_at is null order by is_primary desc, lower(name), id`,
    [clientId],
  );
  return rows.map(shape);
}

async function contactOf(sql: Sql, clientId: string, contactId: string): Promise<Contact> {
  const found = isUuid(contactId) ? (await liveContacts(sql, clientId)).find((c) => c.id === contactId.toLowerCase()) : undefined;
  if (!found) throw notFound('Contact');
  return found;
}

/** Refuse an email another of the client's people already has. `except`: that contact, or the main one. */
export async function emailFree(sql: Sql, clientId: string, email: string, except: string | 'primary' | null): Promise<void> {
  const taken = (await liveContacts(sql, clientId)).find((c) => c.email === email && (except === 'primary' ? !c.primary : c.id !== except));
  if (taken) throw conflict('DUPLICATE_CONTACT_EMAIL', `${taken.name} already has that email address at this client${except === 'primary' ? '. Make them the main contact instead.' : ''}`);
}

/** The client's people, the main contact first. */
export async function listContacts(sql: Sql, actor: Actor, clientId: string) {
  assertCan(actor, 'clients', 'view');
  if (!isUuid(clientId)) throw notFound('Client');
  const { rows } = await sql.query(`select 1 from clients where id = $1::uuid`, [clientId]);
  if (!rows[0]) throw notFound('Client');
  return { contacts: await liveContacts(sql, clientId) };
}

/** Add someone. The first person at a client becomes the main contact, if whoever adds them may edit the client. */
export async function addContact(sql: Sql, deps: Deps, actor: Actor, clientId: string, input: ContactInput) {
  assertCan(actor, 'clients', 'create');
  const wanted = input?.primary;
  if (wanted === true && !actor.can('clients', 'edit')) throw forbidden('Your role does not allow choosing a client’s main contact.');
  // Where a client's papers go is for whoever may edit the client (review of W2-00, M1).
  if (Array.isArray(input?.gets) && input.gets.length > 0 && !actor.can('clients', 'edit')) throw forbidden('Your role does not allow choosing what someone at a client gets.');
  if (wanted !== undefined && typeof wanted !== 'boolean') throw badRequest('INVALID_FIELD', 'Main contact must be true or false');
  const c = clean(input ?? {});
  const client = await holdClient(sql, clientId);
  if (c.email) await emailFree(sql, clientId, c.email, null);
  const first = !(await liveContacts(sql, clientId)).some((x) => x.primary);
  const primary = wanted === true || (first && actor.can('clients', 'edit'));
  const id = deps.newId();
  await sql.query(
    `insert into client_contacts (id, company_id, client_id, name, email, phone, job_title, is_primary, gets, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::boolean, $9::text[], $10::uuid)`,
    [id, actor.companyId, clientId, c.name, c.email, c.phone, c.jobTitle, primary, c.gets, actor.userId],
  );
  await audit(sql, actor, 'client.contact_added', 'client', clientId, { code: client.code, contactId: id, name: c.name, email: c.email, phone: c.phone, primary, gets: c.gets });
  return { contact: await contactOf(sql, clientId, id), contacts: await liveContacts(sql, clientId) };
}

/** Change someone's details. Fields left out keep their value. The main contact's name, email and phone are the client's. */
export async function updateContact(sql: Sql, actor: Actor, clientId: string, contactId: string, input: ContactInput) {
  assertCan(actor, 'clients', 'edit');
  const client = await holdClient(sql, clientId);
  const current = await contactOf(sql, clientId, contactId);
  const c = clean(input ?? {}, current);
  if (c.email && c.email !== current.email) await emailFree(sql, clientId, c.email, current.id);
  const changes = Object.fromEntries((Object.keys(c) as (keyof typeof c)[])
    .filter((k) => JSON.stringify(current[k]) !== JSON.stringify(c[k]))
    .map((k) => [k, { from: current[k], to: c[k] }]));
  if (Object.keys(changes).length > 0) {
    await sql.query(
      `update client_contacts set name = $2, email = $3, phone = $4, job_title = $5, gets = $6::text[], updated_at = now() where id = $1::uuid`,
      [current.id, c.name, c.email, c.phone, c.jobTitle, c.gets],
    );
    await audit(sql, actor, 'client.contact_updated', 'client', clientId, { code: client.code, contactId: current.id, changes });
  }
  return { contact: await contactOf(sql, clientId, current.id), contacts: await liveContacts(sql, clientId) };
}

/** Make someone the main contact. The one before steps down and stays among the client's people. */
export async function makePrimaryContact(sql: Sql, actor: Actor, clientId: string, contactId: string) {
  assertCan(actor, 'clients', 'edit');
  const client = await holdClient(sql, clientId);
  const contact = await contactOf(sql, clientId, contactId);
  if (!contact.primary) {
    const before = (await liveContacts(sql, clientId)).find((c) => c.primary);
    await sql.query(`update client_contacts set is_primary = true, updated_at = now() where id = $1::uuid`, [contact.id]);
    await audit(sql, actor, 'client.main_contact_changed', 'client', clientId, {
      code: client.code, from: before ? { contactId: before.id, name: before.name, email: before.email, phone: before.phone } : null,
      to: { contactId: contact.id, name: contact.name, email: contact.email, phone: contact.phone },
    });
  }
  return { contacts: await liveContacts(sql, clientId) };
}

/** Archive someone who has left. The main contact goes last, and takes the client's contact name, email and phone with them. */
export async function archiveContact(sql: Sql, actor: Actor, clientId: string, contactId: string) {
  assertCan(actor, 'clients', 'edit');
  const client = await holdClient(sql, clientId);
  const contact = await contactOf(sql, clientId, contactId);
  if (contact.primary && (await liveContacts(sql, clientId)).length > 1) {
    throw conflict('MAIN_CONTACT', `${contact.name} is the main contact. Make someone else the main contact first.`);
  }
  await sql.query(`update client_contacts set archived_at = now(), updated_at = now() where id = $1::uuid`, [contact.id]);
  await audit(sql, actor, 'client.contact_archived', 'client', clientId, { code: client.code, contactId: contact.id, name: contact.name, primary: contact.primary });
  return { contacts: await liveContacts(sql, clientId) };
}

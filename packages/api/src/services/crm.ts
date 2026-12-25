import { startingVat } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound } from '../errors.js';
import { postDrafts } from './attachments.js';
import { audit, lockCompany } from './books.js';
import { createClient, type ClientInput } from './clients.js';
import { assertCan, type Actor } from './permissions.js';
import { createQuote, type QuoteInput } from './quotes.js';
import { EMAIL, assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// CRM: leads, deals on a pipeline of stages, and the activities logged against them.
// Every deal is visible to anyone with crm view (no "own deals only" scope yet).
// Amounts are cents (KES). A lead becomes a client only through createClient, so the client
// rules (CL number, KRA PIN for Kenyan clients, no duplicate PIN) are the same everywhere.

export const LEAD_SOURCES = ['referral', 'website', 'linkedin', 'event', 'other'] as const;
export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'disqualified'] as const;
export const ACTIVITY_KINDS = ['call', 'meeting', 'note', 'follow_up'] as const;

/** The pipeline every company starts with. Probability is the chance of winning, for the weighted total. */
export const DEFAULT_STAGES: { name: string; probability: number; outcome: 'open' | 'won' | 'lost' }[] = [
  { name: 'New', probability: 10, outcome: 'open' },
  { name: 'Qualified', probability: 25, outcome: 'open' },
  { name: 'Proposal sent', probability: 50, outcome: 'open' },
  { name: 'Negotiation', probability: 75, outcome: 'open' },
  { name: 'Won', probability: 100, outcome: 'won' },
  { name: 'Lost', probability: 0, outcome: 'lost' },
];

const MAX_STAGES = 20;

/** An open deal this many days in one stage, with no follow-up still to do, has gone cold. */
export const STUCK_DAYS = 30;

const dayNumber = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

type Body = Record<string, unknown>;
const obj = (v: unknown): Body => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Body) : {});

function oneOf<T extends string>(value: unknown, allowed: readonly T[], code: string, message: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw badRequest(code, message);
  return value as T;
}

/** Digits only, last nine: 0712 345 678, +254 712 345 678 and 254712345678 are one number. */
export function phoneKey(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return null;
  return digits.slice(-9);
}

/** Someone who can own a lead, deal or follow-up: an active member of this company. */
async function assertMember(sql: Sql, userId: unknown, label: string): Promise<string> {
  if (!isUuid(userId)) throw badRequest('INVALID_OWNER', `Choose who ${label}`);
  const { rows } = await sql.query(`select 1 from memberships where user_id = $1::uuid and status = 'active'`, [userId]);
  if (!rows[0]) throw badRequest('INVALID_OWNER', `Choose who ${label} from your team`);
  return userId;
}

/** Active members, for the owner pickers. Names only. */
export async function crmPeople(sql: Sql, actor: Actor) {
  assertCan(actor, 'crm', 'view');
  const { rows } = await sql.query<{ id: string; name: string }>(
    `select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id where m.status = 'active' order by lower(u.display_name)`,
  );
  return rows;
}

// ------------------------------------------------------------------ stages

type StageRow = { id: string; name: string; position: number; probability: number; outcome: 'open' | 'won' | 'lost'; archived: boolean };
const toStage = (r: StageRow) => ({ id: r.id, name: r.name, position: Number(r.position), probability: Number(r.probability), outcome: r.outcome, archived: r.archived });
export type Stage = ReturnType<typeof toStage>;

/** The company's stages; the six defaults are written the first time anyone opens the pipeline. */
async function stages(sql: Sql, deps: Deps, actor: Actor, withArchived = false): Promise<Stage[]> {
  const read = async () =>
    (
      await sql.query<StageRow>(
        `select id, name, position, probability, outcome, archived_at is not null as archived from crm_stages
          where archived_at is null or $1::boolean order by position, lower(name)`,
        [withArchived],
      )
    ).rows.map(toStage);
  let list = await read();
  if (list.some((s) => s.outcome === 'won')) return list;
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query(`select 1 from crm_stages where outcome = 'won'`);
  if (!rows[0]) {
    let position = 0;
    for (const s of DEFAULT_STAGES) {
      await sql.query(
        `insert into crm_stages (id, company_id, name, position, probability, outcome) values ($1::uuid, $2::uuid, $3, $4::int, $5::int, $6)`,
        [deps.newId(), actor.companyId, s.name, ++position, s.probability, s.outcome],
      );
    }
  }
  list = await read();
  return list;
}

export async function listStages(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'crm', 'view');
  return stages(sql, deps, actor, true);
}

function cleanStageName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > 60) throw badRequest('INVALID_STAGE', 'Give the stage a name (under 60 characters)');
  return name;
}

function cleanProbability(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) throw badRequest('INVALID_PROBABILITY', 'The chance of winning is a whole number from 0 to 100');
  return v;
}

const stageNameTaken = (err: unknown, name: string) =>
  pgCode(err) === '23505' ? conflict('DUPLICATE_STAGE', `There is already a stage called ${name}`) : err;

/** Add an open stage, just before Won. Owner (crm admin) only. */
export async function createStage(sql: Sql, deps: Deps, actor: Actor, input: unknown) {
  assertCan(actor, 'crm', 'admin');
  const b = obj(input);
  const name = cleanStageName(b.name);
  const probability = cleanProbability(b.probability);
  const list = await stages(sql, deps, actor);
  if (list.length >= MAX_STAGES) throw conflict('TOO_MANY_STAGES', `A pipeline has at most ${MAX_STAGES} stages`);
  const lastOpen = Math.max(0, ...list.filter((s) => s.outcome === 'open').map((s) => s.position));
  // Make room before Won and Lost.
  await sql.query(`update crm_stages set position = position + 1 where position > $1::int and archived_at is null`, [lastOpen]);
  const id = deps.newId();
  try {
    await sql.query(
      `insert into crm_stages (id, company_id, name, position, probability) values ($1::uuid, $2::uuid, $3, $4::int, $5::int)`,
      [id, actor.companyId, name, lastOpen + 1, probability],
    );
  } catch (err) {
    throw stageNameTaken(err, name);
  }
  await audit(sql, actor, 'crm.stage_created', 'crm_stage', id, { name, probability });
  return listStages(sql, deps, actor);
}

/** Rename, re-weight or archive a stage. Won and Lost can be renamed only. Owner (crm admin) only. */
export async function updateStage(sql: Sql, deps: Deps, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'admin');
  const b = obj(input);
  const current = (await stages(sql, deps, actor, true)).find((s) => s.id === id);
  if (!isUuid(id) || !current) throw notFound('Stage');
  const name = b.name === undefined ? current.name : cleanStageName(b.name);
  let probability = b.probability === undefined ? current.probability : cleanProbability(b.probability);
  const archived = optionalBool(b.archived, 'Archived') ?? current.archived;
  if (current.outcome !== 'open') {
    if (probability !== current.probability) throw badRequest('FIXED_PROBABILITY', `${current.name} is always ${current.probability}%`);
    if (archived) throw badRequest('STAGE_REQUIRED', `Every pipeline keeps its ${current.outcome === 'won' ? 'Won' : 'Lost'} stage. You can rename it.`);
    probability = current.probability;
  }
  if (archived && !current.archived) {
    const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from crm_deals where stage_id = $1::uuid`, [id]);
    if (rows[0]!.n > 0) throw conflict('STAGE_HAS_DEALS', `Move the ${rows[0]!.n === 1 ? 'deal' : `${rows[0]!.n} deals`} out of ${current.name} first`);
  }
  try {
    await sql.query(
      `update crm_stages set name = $2, probability = $3::int, archived_at = case when $4::boolean then coalesce(archived_at, now()) else null end where id = $1::uuid`,
      [id, name, probability, archived],
    );
  } catch (err) {
    throw stageNameTaken(err, name);
  }
  await audit(sql, actor, 'crm.stage_updated', 'crm_stage', id, { from: { name: current.name, probability: current.probability, archived: current.archived }, to: { name, probability, archived } });
  return listStages(sql, deps, actor);
}

/** Put the open stages in a new order. Won and Lost always come last. Owner (crm admin) only. */
export async function orderStages(sql: Sql, deps: Deps, actor: Actor, input: unknown) {
  assertCan(actor, 'crm', 'admin');
  const ids = obj(input).ids;
  const open = (await stages(sql, deps, actor)).filter((s) => s.outcome === 'open');
  if (!Array.isArray(ids) || ids.length !== open.length || new Set(ids).size !== ids.length || !ids.every((x) => open.some((s) => s.id === x))) {
    throw badRequest('INVALID_ORDER', 'List every open stage once, in the new order');
  }
  let position = 0;
  for (const sid of ids as string[]) await sql.query(`update crm_stages set position = $2::int where id = $1::uuid`, [sid, ++position]);
  await sql.query(`update crm_stages set position = $1::int + case outcome when 'won' then 1 else 2 end where outcome <> 'open'`, [position]);
  await audit(sql, actor, 'crm.stages_ordered', 'crm_stage', actor.companyId, { order: ids });
  return listStages(sql, deps, actor);
}

// ------------------------------------------------------------------- leads

type LeadRow = {
  id: string; person_name: string | null; company_name: string | null; email: string | null; phone: string | null; source: string;
  owner_id: string; owner_name: string; status: string; disqualified_reason: string | null; division: string | null; notes: string | null;
  client_id: string | null; client_code: string | null; client_name: string | null; converted_at: string | null; created_at: string;
};
const LEAD_COLUMNS = `l.id, l.person_name, l.company_name, l.email, l.phone, l.source, l.owner_id, u.display_name as owner_name, l.status,
  l.disqualified_reason, l.division, l.notes, l.client_id, c.code as client_code, c.name as client_name, l.converted_at::text as converted_at,
  l.created_at::text as created_at`;
const LEAD_FROM = `crm_leads l join users u on u.id = l.owner_id left join clients c on c.id = l.client_id`;

const toLead = (r: LeadRow) => ({
  id: r.id,
  personName: r.person_name,
  companyName: r.company_name,
  name: r.company_name ?? r.person_name ?? '',
  email: r.email,
  phone: r.phone,
  source: r.source,
  ownerId: r.owner_id,
  owner: r.owner_name,
  status: r.status,
  disqualifiedReason: r.disqualified_reason,
  division: r.division,
  notes: r.notes,
  client: r.client_id ? { id: r.client_id, code: r.client_code, name: r.client_name } : null,
  convertedAt: r.converted_at,
  createdAt: r.created_at,
});
export type Lead = ReturnType<typeof toLead>;

async function leadRecord(sql: Sql, id: string, forUpdate = false): Promise<Lead> {
  if (!isUuid(id)) throw notFound('Lead');
  const { rows } = await sql.query<LeadRow>(`select ${LEAD_COLUMNS} from ${LEAD_FROM} where l.id = $1::uuid${forUpdate ? ' for update of l' : ''}`, [id]);
  if (!rows[0]) throw notFound('Lead');
  return toLead(rows[0]);
}

interface LeadFields {
  personName: string | null; companyName: string | null; email: string | null; phone: string | null; source: string;
  ownerId: string; status: string; disqualifiedReason: string | null; division: string | null; notes: string | null;
}

async function cleanLead(sql: Sql, actor: Actor, input: Body, current?: Lead): Promise<LeadFields> {
  const pick = (k: string, cur: unknown) => (input[k] === undefined ? cur : input[k]);
  const personName = optionalText(pick('personName', current?.personName), 120, 'Name');
  const companyName = optionalText(pick('companyName', current?.companyName), 200, 'Company');
  if (!personName && !companyName) throw badRequest('INVALID_LEAD_NAME', "Enter the person's name or their company");
  const email = optionalText(pick('email', current?.email), 200, 'Email')?.toLowerCase() ?? null;
  if (email && !EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  const phone = optionalText(pick('phone', current?.phone), 40, 'Phone');
  if (phone && !/^[0-9+()\-\s.]+$/.test(phone)) throw badRequest('INVALID_PHONE', 'A phone number has digits, spaces and + only');
  const source = oneOf(pick('source', current?.source ?? 'other'), LEAD_SOURCES, 'INVALID_SOURCE', 'Choose where the lead came from');
  const status = oneOf(pick('status', current?.status ?? 'new'), LEAD_STATUSES, 'INVALID_STATUS', 'Choose the lead status');
  let disqualifiedReason = optionalText(pick('disqualifiedReason', current?.disqualifiedReason), 300, 'Reason');
  if (status === 'disqualified' && !disqualifiedReason) throw badRequest('REASON_REQUIRED', 'Say why the lead is disqualified');
  if (status !== 'disqualified') disqualifiedReason = null;
  const ownerInput = pick('ownerId', current?.ownerId) ?? actor.userId;
  const ownerId = ownerInput === current?.ownerId ? current.ownerId : await assertMember(sql, ownerInput, 'looks after this lead');
  return {
    personName, companyName, email, phone, source, ownerId, status, disqualifiedReason,
    division: optionalText(pick('division', current?.division), 100, 'Division'),
    notes: optionalText(pick('notes', current?.notes), 2000, 'Notes'),
  };
}

export interface Duplicate { kind: 'lead' | 'client'; id: string; name: string; match: 'email' | 'phone'; code?: string }

/** Other leads (and clients, for people who may see clients) with the same email or phone. */
async function findDuplicates(sql: Sql, actor: Actor, email: string | null, phone: string | null, exceptId?: string): Promise<Duplicate[]> {
  const key = phoneKey(phone);
  if (!email && !key) return [];
  const out: Duplicate[] = [];
  const { rows } = await sql.query<{ id: string; name: string; email_match: boolean }>(
    `select id, coalesce(company_name, person_name) as name, email = $1 as email_match from crm_leads
      where ((email = $1) or (phone_key = $2)) and ($3::uuid is null or id <> $3::uuid)
      order by created_at limit 5`,
    [email, key, exceptId ?? null],
  );
  for (const r of rows) out.push({ kind: 'lead', id: r.id, name: r.name, match: r.email_match ? 'email' : 'phone' });
  if (actor.can('clients', 'view')) {
    const { rows: cl } = await sql.query<{ id: string; code: string; name: string; email: string | null; phone: string | null }>(
      `select id, code, name, email, phone from clients
        where archived_at is null and (email = $1 or ($2::text is not null and phone is not null)) order by created_at limit 2000`,
      [email, key],
    );
    for (const c of cl) {
      if (email && c.email === email) out.push({ kind: 'client', id: c.id, code: c.code, name: c.name, match: 'email' });
      else if (key && phoneKey(c.phone) === key) out.push({ kind: 'client', id: c.id, code: c.code, name: c.name, match: 'phone' });
      if (out.length >= 10) break;
    }
  }
  return out;
}

const duplicateError = (dups: Duplicate[]) =>
  new ApiError(409, 'POSSIBLE_DUPLICATE', `${dups[0]!.name} has the same ${dups[0]!.match}. Add it anyway?`, { duplicates: dups });

/** The duplicate warning on its own, for the form to ask as someone types. */
export async function checkLeadDuplicates(sql: Sql, actor: Actor, q: { email?: string; phone?: string; except?: string }) {
  assertCan(actor, 'crm', 'view');
  const email = optionalText(q.email, 200, 'Email')?.toLowerCase() ?? null;
  const phone = optionalText(q.phone, 40, 'Phone');
  return { duplicates: await findDuplicates(sql, actor, email && EMAIL.test(email) ? email : null, phone, isUuid(q.except) ? q.except : undefined) };
}

export async function listLeads(sql: Sql, actor: Actor, opts: { status?: string; q?: string } = {}) {
  assertCan(actor, 'crm', 'view');
  const status = opts.status && (LEAD_STATUSES as readonly string[]).includes(opts.status) ? opts.status : null;
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const { rows } = await sql.query<LeadRow & { open_deals: number; open_value: string; next_due: string | null }>(
    `select ${LEAD_COLUMNS},
            (select count(*)::int from crm_deals d join crm_stages s on s.id = d.stage_id where d.lead_id = l.id and s.outcome = 'open') as open_deals,
            (select coalesce(sum(d.value_minor), 0)::text from crm_deals d join crm_stages s on s.id = d.stage_id where d.lead_id = l.id and s.outcome = 'open') as open_value,
            (select min(a.due_date)::text from crm_activities a where a.lead_id = l.id and a.done_at is null) as next_due
       from ${LEAD_FROM}
      where ($1::text is null or l.status = $1)
        and ($2::text is null or lower(coalesce(l.person_name, '') || ' ' || coalesce(l.company_name, '') || ' ' || coalesce(l.email, '')) like $2)
      order by l.created_at desc
      limit 1000`,
    [status, q],
  );
  return rows.map((r) => ({ ...toLead(r), openDeals: Number(r.open_deals), openValue: Number(r.open_value), nextDue: r.next_due }));
}

export async function getLead(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'crm', 'view');
  const lead = await leadRecord(sql, id);
  const deals = (await dealRows(sql, deps, actor, `d.lead_id = $1::uuid`, [id])).deals;
  const duplicates = await findDuplicates(sql, actor, lead.email, lead.phone, id);
  return { lead, deals, activities: await activityRows(sql, `a.lead_id = $1::uuid`, [id]), duplicates };
}

export async function createLead(sql: Sql, deps: Deps, actor: Actor, input: unknown) {
  assertCan(actor, 'crm', 'create');
  const b = obj(input);
  const l = await cleanLead(sql, actor, b);
  if (l.status === 'disqualified') throw badRequest('INVALID_STATUS', 'A new lead starts as new, contacted or qualified');
  const allowDuplicate = optionalBool(b.allowDuplicate, 'Add anyway') ?? false;
  const dups = await findDuplicates(sql, actor, l.email, l.phone);
  if (dups.length && !allowDuplicate) throw duplicateError(dups);
  const id = deps.newId();
  await sql.query(
    `insert into crm_leads (id, company_id, person_name, company_name, email, phone, phone_key, source, owner_id, status, disqualified_reason, division, notes, created_by)
     values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9::uuid, $10, $11, $12, $13, $14::uuid)`,
    [id, actor.companyId, l.personName, l.companyName, l.email, l.phone, phoneKey(l.phone), l.source, l.ownerId, l.status, l.disqualifiedReason, l.division, l.notes, actor.userId],
  );
  // Never the email or phone in the audit trail: a name and where it came from is enough.
  await audit(sql, actor, 'crm.lead_created', 'crm_lead', id, { name: l.companyName ?? l.personName, source: l.source, duplicateOf: dups.length ? dups.map((d) => `${d.kind}:${d.id}`) : undefined });
  return { lead: await leadRecord(sql, id), duplicates: dups };
}

export async function updateLead(sql: Sql, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  const b = obj(input);
  const current = await leadRecord(sql, id, true);
  const l = await cleanLead(sql, actor, b, current);
  if (current.client && l.status !== 'qualified') throw conflict('LEAD_CONVERTED', `This lead is already client ${current.client.code}; its status stays qualified`);
  const contactChanged = l.email !== current.email || phoneKey(l.phone) !== phoneKey(current.phone);
  const dups = contactChanged ? await findDuplicates(sql, actor, l.email, l.phone, id) : [];
  if (dups.length && !(optionalBool(b.allowDuplicate, 'Save anyway') ?? false)) throw duplicateError(dups);
  await sql.query(
    `update crm_leads set person_name = $2, company_name = $3, email = $4, phone = $5, phone_key = $6, source = $7, owner_id = $8::uuid, status = $9,
            disqualified_reason = $10, division = $11, notes = $12, updated_at = now() where id = $1::uuid`,
    [id, l.personName, l.companyName, l.email, l.phone, phoneKey(l.phone), l.source, l.ownerId, l.status, l.disqualifiedReason, l.division, l.notes],
  );
  const changed = (['personName', 'companyName', 'source', 'ownerId', 'status', 'disqualifiedReason', 'division'] as const)
    .filter((k) => current[k] !== l[k])
    .map((k): [string, unknown] => [k, { from: current[k], to: l[k] }]);
  // Contact details changed: said, never copied into the audit trail.
  if (contactChanged) changed.push(['contact', 'changed']);
  await audit(sql, actor, 'crm.lead_updated', 'crm_lead', id, { changes: Object.fromEntries(changed) });
  return { lead: await leadRecord(sql, id), duplicates: dups };
}

/**
 * A qualified lead becomes a client: a new client record (CL number; a Kenyan client needs a KRA
 * PIN), filled from the lead, with whatever the person adds. The lead keeps a link to the client,
 * and the lead's deals gain it too.
 */
export async function convertLead(sql: Sql, deps: Deps, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  assertCan(actor, 'clients', 'create');
  await lockCompany(sql, actor.companyId);
  const lead = await leadRecord(sql, id, true);
  if (lead.client) throw conflict('LEAD_CONVERTED', `This lead is already client ${lead.client.code}`);
  if (lead.status !== 'qualified') throw conflict('LEAD_NOT_QUALIFIED', 'Only a qualified lead can become a client. Mark it qualified first.');
  const b = obj(input);
  const allowed: (keyof ClientInput)[] = ['name', 'country', 'kraPin', 'taxId', 'email', 'phone', 'address', 'contactName', 'paymentTermsDays', 'defaultDivision', 'withholdsIncomeTax', 'withholdsVat', 'notes'];
  const given = Object.fromEntries(allowed.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])) as ClientInput;
  const client = await createClient(sql, deps, actor, {
    name: lead.companyName ?? lead.personName ?? undefined,
    email: lead.email,
    phone: lead.phone,
    contactName: lead.companyName ? lead.personName : null,
    defaultDivision: lead.division,
    ...given,
  });
  await sql.query(`update crm_leads set client_id = $2::uuid, converted_at = now(), updated_at = now() where id = $1::uuid`, [id, client.id]);
  await sql.query(`update crm_deals set client_id = $2::uuid, updated_at = now() where lead_id = $1::uuid and client_id is null`, [id, client.id]);
  await audit(sql, actor, 'crm.lead_converted', 'crm_lead', id, { client: client.code, clientId: client.id });
  return { lead: await leadRecord(sql, id), client };
}

// ------------------------------------------------------------------- deals

type DealRow = {
  id: string; title: string; lead_id: string | null; lead_name: string | null; client_id: string | null; client_code: string | null; client_name: string | null;
  value_minor: string; expected_close: string | null; owner_id: string; owner_name: string; division: string | null; stage_id: string;
  lost_reason: string | null; closed_at: string | null; quote_id: string | null; quote_number: string | null; notes: string | null; created_at: string; updated_at: string;
  stage_since: string; next_due: string | null;
  project_id: string | null; project_code: string | null; project_name: string | null;
};
const DEAL_SQL = `
  select d.id, d.title, d.lead_id, coalesce(l.company_name, l.person_name) as lead_name, d.client_id, c.code as client_code, c.name as client_name,
         d.value_minor::text as value_minor, d.expected_close::text as expected_close, d.owner_id, u.display_name as owner_name, d.division,
         d.stage_id, d.lost_reason, d.closed_at::text as closed_at, d.quote_id, q.number as quote_number, d.notes,
         d.created_at::text as created_at, d.updated_at::text as updated_at, to_json(d.stage_since)#>>'{}' as stage_since,
         (select min(a.due_date) from crm_activities a where a.deal_id = d.id and a.done_at is null and a.due_date is not null)::text as next_due,
         pj.id as project_id, pj.code as project_code, pj.name as project_name
    from crm_deals d
    join users u on u.id = d.owner_id
    left join crm_leads l on l.id = d.lead_id
    left join clients c on c.id = d.client_id
    left join quotes q on q.id = d.quote_id
    -- The project started from a won deal (migration 0021). Row-level security shows it only to
    -- people who may see that project.
    left join projects pj on pj.deal_id = d.id`;

async function dealRows(sql: Sql, deps: Deps, actor: Actor, where: string, params: unknown[]) {
  const all = await stages(sql, deps, actor, true);
  const byId = new Map(all.map((s) => [s.id, s]));
  const { rows } = await sql.query<DealRow>(`${DEAL_SQL} where ${where} order by d.expected_close nulls last, d.created_at limit 2000`, params);
  const today = dayNumber(kenyaDate(deps.now()));
  const deals = rows.map((r) => {
    const s = byId.get(r.stage_id)!;
    const value = Number(r.value_minor);
    return {
      id: r.id,
      title: r.title,
      lead: r.lead_id ? { id: r.lead_id, name: r.lead_name } : null,
      client: r.client_id ? { id: r.client_id, code: r.client_code, name: r.client_name } : null,
      // Who the deal is with, as people say it: the client if there is one, else the lead.
      with: r.client_name ?? r.lead_name ?? '',
      value,
      weighted: Math.round((value * s.probability) / 100),
      expectedClose: r.expected_close,
      ownerId: r.owner_id,
      owner: r.owner_name,
      division: r.division,
      stage: { id: s.id, name: s.name, probability: s.probability, outcome: s.outcome },
      lostReason: r.lost_reason,
      closedAt: r.closed_at,
      quote: r.quote_id ? { id: r.quote_id, number: r.quote_number } : null,
      project: r.project_id ? { id: r.project_id, code: r.project_code, name: r.project_name } : null,
      notes: r.notes,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      // When it reached this stage, and how many days ago that was, counted in Kenyan days.
      stageSince: r.stage_since,
      daysInStage: Math.max(0, today - dayNumber(kenyaDate(new Date(r.stage_since)))),
      // The earliest follow-up still to do on it, if any.
      nextDue: r.next_due,
    };
  });
  return { stages: all, deals };
}
export type Deal = Awaited<ReturnType<typeof dealRows>>['deals'][number];

/** Every deal by stage, with each stage's total and the weighted total (value × chance of winning). */
export async function pipeline(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'crm', 'view');
  const { stages: all, deals } = await dealRows(sql, deps, actor, 'true', []);
  const live = all.filter((s) => !s.archived);
  // Totals come from every deal, in SQL, never from the list (which stops at 2,000). Weighted is
  // rounded per deal, as each deal shows it, so the column adds up to the total.
  const { rows } = await sql.query<{ stage_id: string; n: number; value: string; weighted: string }>(
    `select d.stage_id, count(*)::int as n, sum(d.value_minor)::text as value, sum(round(d.value_minor * s.probability / 100.0))::text as weighted
       from crm_deals d join crm_stages s on s.id = d.stage_id group by d.stage_id`,
  );
  const totals = live.map((s) => {
    const r = rows.find((x) => x.stage_id === s.id);
    return { stageId: s.id, count: r?.n ?? 0, value: Number(r?.value ?? 0), weighted: Number(r?.weighted ?? 0) };
  });
  const openTotals = totals.filter((t) => live.find((s) => s.id === t.stageId)?.outcome === 'open');
  return {
    today: kenyaDate(deps.now()),
    stuckDays: STUCK_DAYS,
    stages: live,
    deals,
    cut: deals.length >= 2000,
    totals,
    open: {
      count: openTotals.reduce((t, x) => t + x.count, 0),
      value: openTotals.reduce((t, x) => t + x.value, 0),
      weighted: openTotals.reduce((t, x) => t + x.weighted, 0),
    },
  };
}

async function dealRecord(sql: Sql, deps: Deps, actor: Actor, id: string, forUpdate = false): Promise<Deal> {
  if (!isUuid(id)) throw notFound('Deal');
  if (forUpdate) await sql.query(`select 1 from crm_deals where id = $1::uuid for update`, [id]);
  const d = (await dealRows(sql, deps, actor, `d.id = $1::uuid`, [id])).deals[0];
  if (!d) throw notFound('Deal');
  return d;
}

export async function getDeal(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'crm', 'view');
  const deal = await dealRecord(sql, deps, actor, id);
  return { deal, activities: await activityRows(sql, `a.deal_id = $1::uuid`, [id]) };
}

async function pickStage(sql: Sql, deps: Deps, actor: Actor, stageId: unknown): Promise<Stage> {
  const list = await stages(sql, deps, actor);
  if (stageId === undefined || stageId === null) return list.find((s) => s.outcome === 'open') ?? list[0]!;
  const s = list.find((x) => x.id === stageId);
  if (!s) throw badRequest('INVALID_STAGE', 'Choose a stage from the pipeline');
  return s;
}

async function dealParty(sql: Sql, leadId: unknown, clientId: unknown) {
  if ((leadId === undefined || leadId === null) && (clientId === undefined || clientId === null)) {
    throw badRequest('DEAL_PARTY_REQUIRED', 'Choose the lead or client this deal is with');
  }
  let lead: { id: string; client_id: string | null; status: string } | null = null;
  if (leadId !== undefined && leadId !== null) {
    if (!isUuid(leadId)) throw badRequest('INVALID_LEAD', 'Choose the lead');
    const { rows } = await sql.query<{ id: string; client_id: string | null; status: string }>(`select id, client_id, status from crm_leads where id = $1::uuid`, [leadId]);
    if (!rows[0]) throw badRequest('INVALID_LEAD', 'Choose the lead');
    if (rows[0].status === 'disqualified') throw badRequest('LEAD_DISQUALIFIED', 'This lead is disqualified. Change its status before adding a deal.');
    lead = rows[0];
  }
  let client: string | null = lead?.client_id ?? null;
  if (clientId !== undefined && clientId !== null) {
    if (!isUuid(clientId)) throw badRequest('INVALID_CLIENT', 'Choose the client');
    const { rows } = await sql.query<{ id: string; archived: boolean }>(`select id, archived_at is not null as archived from clients where id = $1::uuid`, [clientId]);
    if (!rows[0]) throw badRequest('INVALID_CLIENT', 'Choose the client');
    if (rows[0].archived) throw badRequest('CLIENT_ARCHIVED', 'This client is archived');
    if (lead?.client_id && lead.client_id !== clientId) throw badRequest('INVALID_CLIENT', 'This lead is already a different client');
    client = rows[0].id;
  }
  return { leadId: lead?.id ?? null, clientId: client };
}

function dealValue(v: unknown): number {
  return assertAmount(v, 'Deal value', true);
}

export async function createDeal(sql: Sql, deps: Deps, actor: Actor, input: unknown) {
  assertCan(actor, 'crm', 'create');
  const b = obj(input);
  const title = optionalText(b.title, 200, 'Title');
  if (!title) throw badRequest('INVALID_TITLE', 'Give the deal a title');
  const party = await dealParty(sql, b.leadId, b.clientId);
  const value = dealValue(b.value ?? 0);
  const expectedClose = b.expectedClose === undefined || b.expectedClose === null || b.expectedClose === '' ? null : assertDate(b.expectedClose, 'Expected close');
  const ownerId = b.ownerId === undefined || b.ownerId === null ? await assertMember(sql, actor.userId, 'looks after this deal') : await assertMember(sql, b.ownerId, 'looks after this deal');
  const stage = await pickStage(sql, deps, actor, b.stageId);
  const lostReason = stage.outcome === 'lost' ? optionalText(b.lostReason, 300, 'Reason') : null;
  if (stage.outcome === 'lost' && !lostReason) throw badRequest('REASON_REQUIRED', 'Say why the deal was lost');
  const id = deps.newId();
  await sql.query(
    `insert into crm_deals (id, company_id, title, lead_id, client_id, value_minor, expected_close, owner_id, division, stage_id, lost_reason, closed_at, notes, created_by)
     values ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6::bigint, $7::date, $8::uuid, $9, $10::uuid, $11, case when $12::boolean then now() end, $13, $14::uuid)`,
    [id, actor.companyId, title, party.leadId, party.clientId, value, expectedClose, ownerId, optionalText(b.division, 100, 'Division'), stage.id, lostReason,
      stage.outcome !== 'open', optionalText(b.notes, 2000, 'Notes'), actor.userId],
  );
  await audit(sql, actor, 'crm.deal_created', 'crm_deal', id, { title, value, stage: stage.name });
  return dealRecord(sql, deps, actor, id);
}

export async function updateDeal(sql: Sql, deps: Deps, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  const b = obj(input);
  const current = await dealRecord(sql, deps, actor, id, true);
  const title = b.title === undefined ? current.title : optionalText(b.title, 200, 'Title');
  if (!title) throw badRequest('INVALID_TITLE', 'Give the deal a title');
  if (b.leadId !== undefined && b.leadId !== (current.lead?.id ?? null)) throw badRequest('INVALID_LEAD', 'A deal stays with its lead; add a new deal instead');
  let clientId = current.client?.id ?? null;
  if (b.clientId !== undefined && b.clientId !== clientId) {
    if (current.quote) throw conflict('DEAL_HAS_QUOTE', `This deal already has quote ${current.quote.number}; its client stays`);
    clientId = (await dealParty(sql, current.lead?.id ?? null, b.clientId)).clientId;
    if (!clientId && !current.lead) throw badRequest('DEAL_PARTY_REQUIRED', 'Choose the lead or client this deal is with');
  }
  const value = b.value === undefined ? current.value : dealValue(b.value);
  const expectedClose = b.expectedClose === undefined ? current.expectedClose : b.expectedClose === null || b.expectedClose === '' ? null : assertDate(b.expectedClose, 'Expected close');
  const ownerId = b.ownerId === undefined || b.ownerId === current.ownerId ? current.ownerId : await assertMember(sql, b.ownerId, 'looks after this deal');
  const division = b.division === undefined ? current.division : optionalText(b.division, 100, 'Division');
  const notes = b.notes === undefined ? current.notes : optionalText(b.notes, 2000, 'Notes');
  if (b.stageId !== undefined && b.stageId !== current.stage.id) throw badRequest('USE_MOVE', 'Move the deal to another stage with Move');
  await sql.query(
    `update crm_deals set title = $2, client_id = $3::uuid, value_minor = $4::bigint, expected_close = $5::date, owner_id = $6::uuid, division = $7, notes = $8,
            updated_at = now() where id = $1::uuid`,
    [id, title, clientId, value, expectedClose, ownerId, division, notes],
  );
  await audit(sql, actor, 'crm.deal_updated', 'crm_deal', id, { title, value: { from: current.value, to: value } });
  return dealRecord(sql, deps, actor, id);
}

/** Move a deal to another stage. Lost needs a reason; Won and Lost record when; reopening clears both. */
export async function moveDeal(sql: Sql, deps: Deps, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  const b = obj(input);
  const current = await dealRecord(sql, deps, actor, id, true);
  if (!isUuid(b.stageId)) throw badRequest('INVALID_STAGE', 'Choose a stage from the pipeline');
  const stage = await pickStage(sql, deps, actor, b.stageId);
  let lostReason: string | null = null;
  if (stage.outcome === 'lost') {
    lostReason = optionalText(b.lostReason, 300, 'Reason');
    if (!lostReason) throw badRequest('REASON_REQUIRED', 'Say why the deal was lost');
  }
  if (current.quote && stage.outcome !== 'won') throw conflict('DEAL_HAS_QUOTE', `Quote ${current.quote.number} was started from this won deal, so it stays won`);
  if (stage.id === current.stage.id && lostReason === current.lostReason) return current;
  await sql.query(
    `update crm_deals set stage_id = $2::uuid, lost_reason = $3,
            closed_at = case when $4::text = 'open' then null when $5::boolean then closed_at else now() end, updated_at = now(),
            stage_since = case when stage_id = $2::uuid then stage_since else now() end
      where id = $1::uuid`,
    [id, stage.id, lostReason, stage.outcome, stage.outcome === current.stage.outcome],
  );
  const event = stage.outcome === 'won' ? 'crm.deal_won' : stage.outcome === 'lost' ? 'crm.deal_lost' : 'crm.deal_moved';
  await audit(sql, actor, event, 'crm_deal', id, { title: current.title, from: current.stage.name, to: stage.name, value: current.value, ...(lostReason ? { reason: lostReason } : {}) });
  return dealRecord(sql, deps, actor, id);
}

/** What the quote editor is filled with when a won deal starts a quote: the client and the deal value as one line. */
export async function dealQuoteDraft(sql: Sql, deps: Deps, actor: Actor, id: string) {
  // The same rights as making the quote: linking it to the deal is a change to the deal.
  assertCan(actor, 'crm', 'edit');
  assertCan(actor, 'invoices', 'create');
  const deal = await dealRecord(sql, deps, actor, id);
  assertQuotable(deal);
  return {
    dealId: deal.id,
    clientId: deal.client!.id,
    client: deal.client,
    lines: [{ description: deal.title, quantity: 1, rate: deal.value, vat: startingVat(actor.vatRegistered), ...(deal.division ? { division: deal.division } : {}) }],
  };
}

function assertQuotable(deal: Deal) {
  if (deal.stage.outcome !== 'won') throw conflict('DEAL_NOT_WON', 'Only a won deal can start a quote');
  if (deal.quote) throw conflict('DEAL_HAS_QUOTE', `This deal already has quote ${deal.quote.number}`);
  if (!deal.client) throw conflict('CLIENT_REQUIRED', 'Turn the lead into a client first; a quote needs a client with a KRA PIN');
}

/**
 * The quote for a won deal, from the ordinary quote editor. The client is always the deal's,
 * whatever was sent; the quote is made by createQuote (its own checks and numbering) and linked.
 */
export async function createDealQuote(sql: Sql, deps: Deps, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  assertCan(actor, 'invoices', 'create');
  const deal = await dealRecord(sql, deps, actor, id, true);
  assertQuotable(deal);
  const quote = await createQuote(sql, deps, actor, { ...(obj(input) as unknown as QuoteInput), clientId: deal.client!.id });
  await sql.query(`update crm_deals set quote_id = $2::uuid, updated_at = now() where id = $1::uuid`, [id, quote.id]);
  await audit(sql, actor, 'crm.deal_quoted', 'crm_deal', id, { title: deal.title, quote: quote.number });
  return quote;
}

// -------------------------------------------------------------- activities

type ActivityRow = {
  id: string; kind: string; subject: string; notes: string | null; due_date: string | null; done_at: string | null; lead_id: string | null; deal_id: string | null;
  owner_id: string; owner_name: string; on_name: string | null; created_at: string;
};
const toActivity = (r: ActivityRow) => ({
  id: r.id,
  kind: r.kind,
  subject: r.subject,
  notes: r.notes,
  dueDate: r.due_date,
  done: r.done_at !== null,
  doneAt: r.done_at,
  leadId: r.lead_id,
  dealId: r.deal_id,
  on: r.on_name,
  ownerId: r.owner_id,
  owner: r.owner_name,
  createdAt: r.created_at,
});

async function activityRows(sql: Sql, where: string, params: unknown[]) {
  const { rows } = await sql.query<ActivityRow>(
    `select a.id, a.kind, a.subject, a.notes, a.due_date::text as due_date, a.done_at::text as done_at, a.lead_id, a.deal_id, a.owner_id,
            u.display_name as owner_name, coalesce(d.title, l.company_name, l.person_name) as on_name, a.created_at::text as created_at
       from crm_activities a join users u on u.id = a.owner_id
       left join crm_deals d on d.id = a.deal_id left join crm_leads l on l.id = a.lead_id
      where ${where}
      order by a.done_at is not null, a.due_date nulls last, a.created_at desc
      limit 500`,
    params,
  );
  return rows.map(toActivity);
}

/** Follow-ups not yet done, due on or before a date (default today): everyone's, or one person's. */
export async function listDueActivities(sql: Sql, deps: Deps, actor: Actor, opts: { mine?: boolean } = {}) {
  assertCan(actor, 'crm', 'view');
  const today = kenyaDate(deps.now());
  return activityRows(sql, `a.done_at is null and a.due_date <= $1::date and ($2::uuid is null or a.owner_id = $2::uuid)`, [today, opts.mine ? actor.userId : null]);
}

export async function createActivity(sql: Sql, deps: Deps, actor: Actor, input: unknown) {
  assertCan(actor, 'crm', 'create');
  const b = obj(input);
  const kind = oneOf(b.kind, ACTIVITY_KINDS, 'INVALID_KIND', 'Choose call, meeting, note or follow-up');
  const subject = optionalText(b.subject, 200, 'Subject');
  if (!subject) throw badRequest('INVALID_SUBJECT', 'Say what it is about');
  const hasLead = b.leadId !== undefined && b.leadId !== null;
  const hasDeal = b.dealId !== undefined && b.dealId !== null;
  if (hasLead === hasDeal) throw badRequest('ACTIVITY_TARGET', 'Add it to one lead or one deal');
  const target = hasLead ? b.leadId : b.dealId;
  if (!isUuid(target)) throw badRequest('ACTIVITY_TARGET', hasLead ? 'Choose the lead' : 'Choose the deal');
  const { rows } = await sql.query(`select 1 from ${hasLead ? 'crm_leads' : 'crm_deals'} where id = $1::uuid`, [target]);
  if (!rows[0]) throw badRequest('ACTIVITY_TARGET', hasLead ? 'Choose the lead' : 'Choose the deal');
  const dueDate = b.dueDate === undefined || b.dueDate === null || b.dueDate === '' ? null : assertDate(b.dueDate, 'Due date');
  if (kind === 'follow_up' && !dueDate) throw badRequest('DUE_DATE_REQUIRED', 'A follow-up needs a date');
  const ownerId = b.ownerId === undefined || b.ownerId === null ? await assertMember(sql, actor.userId, 'does this') : await assertMember(sql, b.ownerId, 'does this');
  // A call, meeting or note with no date is a record of something done.
  const done = optionalBool(b.done, 'Done') ?? (kind !== 'follow_up' && !dueDate);
  const id = deps.newId();
  await sql.query(
    `insert into crm_activities (id, company_id, kind, subject, notes, due_date, done_at, lead_id, deal_id, owner_id, created_by)
     values ($1::uuid, $2::uuid, $3, $4, $5, $6::date, case when $7::boolean then now() end, $8::uuid, $9::uuid, $10::uuid, $11::uuid)`,
    [id, actor.companyId, kind, subject, optionalText(b.notes, 2000, 'Notes'), dueDate, done, hasLead ? target : null, hasDeal ? target : null, ownerId, actor.userId],
  );
  // Files added as drafts while writing it (see attachments.ts) go onto it in the same transaction.
  const files = await postDrafts(sql, actor, b.attachmentIds, { leadId: hasLead ? target : null, dealId: hasDeal ? target : null, activityId: id });
  await audit(sql, actor, 'crm.activity_added', 'crm_activity', id, { kind, on: hasLead ? 'lead' : 'deal', target, ...(files ? { files } : {}) });
  return (await activityRows(sql, `a.id = $1::uuid`, [id]))[0]!;
}

/** Tick an activity done, or not done again. */
export async function completeActivity(sql: Sql, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'crm', 'edit');
  if (!isUuid(id)) throw notFound('Activity');
  const done = optionalBool(obj(input).done, 'Done');
  if (done === undefined) throw badRequest('INVALID_FIELD', 'Done must be true or false');
  const { rows } = await sql.query(
    `update crm_activities set done_at = case when $2::boolean then coalesce(done_at, now()) else null end where id = $1::uuid returning id`,
    [id, done],
  );
  if (!rows[0]) throw notFound('Activity');
  await audit(sql, actor, done ? 'crm.activity_done' : 'crm.activity_reopened', 'crm_activity', id, {});
  return (await activityRows(sql, `a.id = $1::uuid`, [id]))[0]!;
}

/** For Home's "Needs attention": this person's follow-ups due today or earlier and not done. */
export async function crmFollowUpsDue(sql: Sql, actor: Actor, today: string) {
  if (!actor.can('crm', 'view')) return null;
  const { rows } = await sql.query<{ n: number; overdue: number }>(
    `select count(*)::int as n, count(*) filter (where due_date < $1::date)::int as overdue
       from crm_activities where done_at is null and due_date <= $1::date and owner_id = $2::uuid`,
    [today, actor.userId],
  );
  const { n, overdue } = rows[0]!;
  if (!n) return null;
  return { kind: 'crm_followups', tone: overdue ? 'critical' : 'warning', count: n, overdue };
}

import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { assertCan, type Actor, type Module } from './permissions.js';
import { OPS, type Condition, type Field } from './rule-conditions.js';
import { assertAmount, assertDate, isUuid } from './validate.js';

// Rules (migration 0066): "when this happens, if this is true, tell these people". Written, changed and
// switched here; run by the background worker (rule-runner.ts). A rule acts as its author, and never with
// more than they have. Whoever changes a rule becomes its author, and it goes off until they switch it on.
// The database holds all of it again (guard_automation_rule, guard_rule_version).

export type RuleStatus = 'off' | 'on' | 'stopped';
interface Trigger { type: string; module: Module; subject_type: string; days_min: number | null; days_max: number | null; outsider: boolean; fields: Record<string, Field> }
interface Step { kind: 'tell'; members: string[]; roles: string[] }
interface RuleRow {
  id: string; author_id: string; author: string | null; version: number; status: RuleStatus; stopped_reason: string | null; name: string; trigger_type: string; trigger_days: number | null;
  match: 'all' | 'any'; conditions: Condition[]; steps: Step[]; updated_at: Date; last_at: Date | null; last_status: string | null; last_code: string | null;
}

/** Someone with nothing to do with rules is refused before anything is read. */
function assertRules(actor: Actor): void {
  if (!(['view', 'create', 'edit', 'admin'] as const).some((a) => actor.can('automation', a))) throw forbidden('Your role does not allow you to see rules. Ask your company admin.');
}
const seesAll = (a: Actor) => a.can('automation', 'view') || a.can('automation', 'edit') || a.can('automation', 'admin');

const triggers = async (sql: Sql) => (await sql.query<Trigger>(`select type, module, subject_type, days_min, days_max, outsider, fields from automation_triggers order by type`)).rows;

const SELECT = `select r.id, r.author_id, u.display_name as author, r.version, r.status, r.stopped_reason, v.name, v.trigger_type, v.trigger_days, v.match, v.conditions, v.steps, r.updated_at,
    l.at as last_at, l.status as last_status, l.code as last_code
  from automation_rules r join automation_rule_versions v on v.rule_id = r.id and v.version = r.version left join users u on u.id = r.author_id
  left join lateral (select x.queued_at as at, x.status, x.code from automation_runs x where x.rule_id = r.id order by x.queued_at desc, x.id limit 1) l on true`;

/** Names for the ids a rule mentions: people and roles for anyone who sees the rule; clients, suppliers and stages only for someone who may see those. */
async function namesFor(sql: Sql, actor: Actor, rows: RuleRow[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const add = async (ids: string[], text: string) => {
    const wanted = [...new Set(ids)].filter(isUuid);
    if (wanted.length) for (const r of (await sql.query<{ id: string; name: string }>(text, [wanted])).rows) names.set(r.id, r.name);
  };
  await add(rows.flatMap((r) => r.steps[0]!.members), `select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id where m.user_id = any($1::uuid[])`);
  await add(rows.flatMap((r) => r.steps[0]!.roles), `select id, name from roles where id = any($1::uuid[])`);
  const ids = (field: string) => rows.flatMap((r) => r.conditions.filter((c) => c.field === field).flatMap((c) => [c.value].flat() as string[]));
  if (actor.can('clients', 'view')) await add(ids('client'), `select id, name from clients where id = any($1::uuid[])`);
  if (actor.can('bills', 'view')) await add(ids('supplier'), `select id, name from suppliers where id = any($1::uuid[])`);
  if (actor.can('crm', 'view')) await add(ids('stage'), `select id, name from crm_stages where id = any($1::uuid[])`);
  return names;
}

function view(actor: Actor, r: RuleRow, names: Map<string, string>, list: Trigger[]) {
  const t = list.find((x) => x.type === r.trigger_type)!;
  const mine = r.author_id === actor.userId;
  const step = r.steps[0]!;
  return {
    id: r.id, name: r.name, version: r.version, status: r.status, stoppedReason: r.stopped_reason, updatedAt: new Date(r.updated_at).toISOString(),
    author: { id: r.author_id, name: r.author ?? 'Someone who has left' }, mine,
    trigger: r.trigger_type, days: r.trigger_days, outsider: t.outsider,
    match: r.match,
    conditions: r.conditions.map((c) => ({
      ...c,
      // What an id stands for, where this person may know. Null: a record they can't see.
      ...(t.fields[c.field]?.type === 'id' && c.op !== 'is_empty' ? { names: ([c.value].flat() as string[]).map((id) => names.get(id) ?? null) } : {}),
    })),
    tell: { members: step.members.map((id) => ({ id, name: names.get(id) ?? 'Someone who has left' })), roles: step.roles.map((id) => ({ id, name: names.get(id) ?? 'A role that is gone' })) },
    lastRun: r.last_at ? { at: new Date(r.last_at).toISOString(), status: r.last_status, code: r.last_code } : null,
    canChange: (mine && actor.can('automation', 'create')) || actor.can('automation', 'edit'),
    canSwitchOn: mine && actor.can('automation', 'create') && actor.can(t.module, 'view'),
    canSwitchOff: mine || actor.can('automation', 'edit') || actor.can('automation', 'admin'),
  };
}

const paused = async (sql: Sql) => (await sql.query<{ p: boolean }>(`select coalesce((select all_paused from automation_settings), false) as p`)).rows[0]!.p;

/** The rules this person may see: their own, or everyone's with automation:view. */
export async function listRules(sql: Sql, deps: Deps, actor: Actor) {
  assertRules(actor);
  const { rows } = await sql.query<RuleRow>(`${SELECT} order by (r.status = 'stopped') desc, (r.status = 'on') desc, lower(v.name), r.id limit 200`);
  const [names, list] = [await namesFor(sql, actor, rows), await triggers(sql)];
  return {
    rules: rows.map((r) => view(actor, r, names, list)),
    everyones: seesAll(actor), paused: await paused(sql), running: deps.rules,
    canMake: actor.can('automation', 'create'), canPause: actor.can('automation', 'admin'),
  };
}

async function ruleRow(sql: Sql, id: string): Promise<RuleRow> {
  if (!isUuid(id)) throw notFound('Rule');
  const { rows } = await sql.query<RuleRow>(`${SELECT} where r.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Rule');
  return rows[0];
}

export async function getRule(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertRules(actor);
  const r = await ruleRow(sql, id);
  return { ...view(actor, r, await namesFor(sql, actor, [r]), await triggers(sql)), paused: await paused(sql), running: deps.rules };
}

/** Where a record's own name or number is, by what it is. The person's rows only: a run on a record they can't open has no event here at all. */
const NAMED: Record<string, string> = {
  invoice: `select id, number as label from invoices where id = any($1::uuid[])`,
  quote: `select id, number as label from quotes where id = any($1::uuid[])`,
  bill: `select id, number as label from bills where id = any($1::uuid[])`,
  deal: `select id, title as label from crm_deals where id = any($1::uuid[])`,
  ticket: `select id, number as label from tickets where id = any($1::uuid[])`,
};

/** A rule's last fifty runs. A record is named only to someone who may open it: the database leaves out the rest (events_seen). */
export async function ruleRuns(sql: Sql, actor: Actor, id: string) {
  assertRules(actor);
  const r = await ruleRow(sql, id);
  const { rows } = await sql.query<{ id: string; at: Date; status: string; code: string | null; told: number; type: string | null; subject_type: string | null; subject_id: string | null }>(
    `select x.id, x.queued_at as at, x.status, x.code, x.told, e.type, e.subject_type, e.subject_id
       from automation_runs x left join automation_events e on e.id = x.event_id where x.rule_id = $1::uuid order by x.queued_at desc, x.id limit 50`, [r.id]);
  const labels = new Map<string, string>();
  for (const [type, text] of Object.entries(NAMED)) {
    const ids = rows.filter((x) => x.subject_type === type).map((x) => x.subject_id!);
    if (ids.length) for (const l of (await sql.query<{ id: string; label: string }>(text, [ids])).rows) labels.set(l.id, l.label);
  }
  return {
    runs: rows.map((x) => ({
      id: x.id, at: new Date(x.at).toISOString(), status: x.status, code: x.code, told: x.told,
      about: x.subject_id ? { type: x.subject_type!, id: x.subject_id, label: labels.get(x.subject_id) ?? null } : null,
    })),
  };
}

/** What this person can make a rule from: only what they may see. */
export async function ruleChoices(sql: Sql, actor: Actor) {
  if (!actor.can('automation', 'create') && !actor.can('automation', 'edit')) assertCan(actor, 'automation', 'create');
  const pick = async (text: string) => (await sql.query<{ id: string; name: string }>(text)).rows;
  const list = (await triggers(sql)).filter((t) => actor.can(t.module, 'view'));
  return {
    triggers: list.map((t) => ({ type: t.type, daysMin: t.days_min, daysMax: t.days_max, outsider: t.outsider, fields: Object.fromEntries(Object.entries(t.fields).map(([k, f]) => [k, { ...f, ops: OPS[f.type] }])) })),
    people: await pick(`select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id where m.status = 'active' and not m.is_agent and (m.expires_at is null or m.expires_at > now()) order by lower(u.display_name), u.id`),
    roles: await pick(`select r.id, r.name from roles r where exists (select 1 from memberships m where m.role_id = r.id and m.status = 'active' and not m.is_agent) order by lower(r.name)`),
    clients: actor.can('clients', 'view') ? await pick(`select id, name from clients where archived_at is null order by lower(name) limit 2000`) : [],
    suppliers: actor.can('bills', 'view') ? await pick(`select id, name from suppliers order by lower(name) limit 2000`) : [],
    stages: actor.can('crm', 'view') ? await pick(`select id, name from crm_stages where archived_at is null order by position`) : [],
  };
}

export interface RuleInput { name?: unknown; trigger?: unknown; days?: unknown; match?: unknown; conditions?: unknown; tell?: unknown; version?: unknown }

/** The rule as asked for, checked against what there is. Anything else in the request (an author, a company, a status) is not looked at. */
async function clean(sql: Sql, actor: Actor, input: RuleInput) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120 || /[\p{Cc}\p{Cf}]/u.test(name)) throw badRequest('INVALID_NAME', 'Give the rule a name of up to 120 letters');
  const t = (await triggers(sql)).find((x) => x.type === input.trigger);
  if (!t) throw badRequest('INVALID_TRIGGER', 'Choose what the rule waits for');
  if (!actor.can(t.module, 'view')) throw forbidden('A rule can only wait for things you can see yourself.');
  let days: number | null = null;
  if (t.days_min !== null) {
    if (typeof input.days !== 'number' || !Number.isInteger(input.days) || input.days < t.days_min || input.days > t.days_max!) throw badRequest('INVALID_DAYS', `Choose from ${t.days_min} to ${t.days_max} days`);
    days = input.days;
  }
  const match = input.match ?? 'all';
  if (match !== 'all' && match !== 'any') throw badRequest('INVALID_MATCH', 'Choose “all” or “any”');
  const given = input.conditions ?? [];
  if (!Array.isArray(given) || given.length > 10) throw badRequest('INVALID_CONDITION', 'A rule has up to 10 conditions');
  const conditions: Condition[] = [];
  for (const c of given as Record<string, unknown>[]) {
    const f = c && typeof c === 'object' && typeof c.field === 'string' && Object.hasOwn(t.fields, c.field) ? t.fields[c.field]! : null;
    if (!f || !OPS[f.type].includes(c.op as never)) throw badRequest('INVALID_CONDITION', 'Choose each condition from the list');
    const op = c.op as Condition['op'];
    const one = (v: unknown): unknown => {
      if (f.type === 'amount') return assertAmount(v, 'The amount', true);
      if (f.type === 'date') return assertDate(v, 'The date');
      if (f.type === 'code' ? !f.values!.includes(v as string) : !isUuid(v)) throw badRequest('INVALID_CONDITION', 'Choose each condition from the list');
      return f.type === 'id' ? (v as string).toLowerCase() : v;
    };
    let value: unknown = null;
    if (op === 'one_of') {
      if (!Array.isArray(c.value) || c.value.length < 1 || c.value.length > 50) throw badRequest('INVALID_CONDITION', 'Choose from 1 to 50');
      value = c.value.map(one);
    } else if (op !== 'is_empty') value = one(c.value);
    conditions.push({ field: c.field as string, op, value });
  }
  // An id must be a record this person may see, so that a rule can't be used to ask whether one is there.
  const tables = { client: ['clients', 'clients'], supplier: ['suppliers', 'bills'], stage: ['crm_stages', 'crm'] } as const;
  for (const [field, [table, module]] of Object.entries(tables)) {
    const ids = [...new Set(conditions.filter((c) => c.field === field && c.op !== 'is_empty').flatMap((c) => [c.value].flat() as string[]))];
    if (!ids.length) continue;
    if (!actor.can(module, 'view')) throw forbidden('A rule can only look at things you can see yourself.');
    const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from ${table} where id = any($1::uuid[])`, [ids]);
    if (rows[0]!.n !== ids.length) throw badRequest('INVALID_CONDITION', 'Choose each condition from the list');
  }
  const tell = (input.tell ?? {}) as { members?: unknown; roles?: unknown };
  const list = (v: unknown) => {
    const a = v ?? [];
    if (!Array.isArray(a) || !a.every(isUuid)) throw badRequest('INVALID_PEOPLE', 'Choose who to tell');
    return [...new Set((a as string[]).map((x) => x.toLowerCase()))];
  };
  const [members, roles] = [list(tell.members), list(tell.roles)];
  if (members.length + roles.length < 1) throw badRequest('INVALID_PEOPLE', 'Choose who to tell');
  if (members.length + roles.length > 20) throw badRequest('INVALID_PEOPLE', 'A rule tells up to 20 people');
  const { rows: here } = await sql.query<{ m: number; r: number }>(
    `select (select count(*)::int from memberships m where m.user_id = any($1::uuid[]) and m.status = 'active' and not m.is_agent and (m.expires_at is null or m.expires_at > now())) as m,
            (select count(*)::int from roles r where r.id = any($2::uuid[])) as r`, [members, roles]);
  if (here[0]!.m !== members.length || here[0]!.r !== roles.length) throw badRequest('INVALID_PEOPLE', 'Choose people and roles in this company');
  return { name, type: t.type, days, match, conditions, steps: [{ kind: 'tell', members, roles }] };
}

const writeVersion = (sql: Sql, actor: Actor, id: string, version: number, v: Awaited<ReturnType<typeof clean>>) => sql.query(
  `insert into automation_rule_versions (rule_id, version, company_id, name, trigger_type, trigger_days, match, conditions, steps, created_by)
   values ($1::uuid, $2::int, $3::uuid, $4, $5, $6::int, $7, $8::jsonb, $9::jsonb, $10::uuid)`,
  [id, version, actor.companyId, v.name, v.type, v.days, v.match, JSON.stringify(v.conditions), JSON.stringify(v.steps), actor.userId]);

export async function createRule(sql: Sql, deps: Deps, actor: Actor, input: RuleInput) {
  assertCan(actor, 'automation', 'create');
  const v = await clean(sql, actor, input);
  const id = deps.newId();
  await sql.query(`insert into automation_rules (id, company_id, author_id, created_by) values ($1::uuid, $2::uuid, $3::uuid, $3::uuid)`, [id, actor.companyId, actor.userId]);
  await writeVersion(sql, actor, id, 1, v);
  await audit(sql, actor, 'rule.created', 'automation_rule', id, { trigger: v.type });
  return getRule(sql, deps, actor, id);
}

/** A new version, by its author or by whoever may change everyone's. It becomes theirs, and goes off. */
export async function updateRule(sql: Sql, deps: Deps, actor: Actor, id: string, input: RuleInput) {
  if (!actor.can('automation', 'create') && !actor.can('automation', 'edit')) assertCan(actor, 'automation', 'edit');
  const r = await ruleRow(sql, id);
  if (r.author_id !== actor.userId || !actor.can('automation', 'create')) assertCan(actor, 'automation', 'edit');
  const v = await clean(sql, actor, input);
  if (input.version !== r.version) throw changed();
  try {
    await writeVersion(sql, actor, r.id, r.version + 1, v);
    await sql.query(`update automation_rules set version = $2::int, author_id = $3::uuid where id = $1::uuid`, [r.id, r.version + 1, actor.userId]);
  } catch (err) {
    if (pgCode(err) === '23505') throw changed();
    throw err;
  }
  await audit(sql, actor, 'rule.changed', 'automation_rule', r.id, { version: r.version + 1, trigger: v.type, ...(r.author_id !== actor.userId ? { authorWas: r.author_id } : {}) });
  return getRule(sql, deps, actor, r.id);
}
const changed = () => conflict('RULE_CHANGED', 'Someone else changed this rule while you had it open. Open it again to see what it says now.');

/** On: its author, for something they may still see. */
export async function switchRuleOn(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'automation', 'create');
  const r = await ruleRow(sql, id);
  if (r.author_id !== actor.userId) throw forbidden('Only the person whose rule it is can switch it on. Change it to make it yours.');
  const t = (await triggers(sql)).find((x) => x.type === r.trigger_type)!;
  if (!actor.can(t.module, 'view')) throw forbidden('A rule can only wait for things you can see yourself.');
  if (r.status === 'on') return getRule(sql, deps, actor, id);
  if (await paused(sql)) throw conflict('RULES_PAUSED', 'Every rule is paused. Switch this one on once they run again.');
  try {
    await sql.query(`update automation_rules set status = 'on' where id = $1::uuid`, [r.id]);
  } catch (err) {
    if (pgCode(err) === 'P0066') {
      throw (err as { detail?: string }).detail === 'PAUSED' ? conflict('RULES_PAUSED', 'Every rule is paused. Switch this one on once they run again.')
        : conflict('TOO_MANY_RULES', 'A company can have 25 rules on. Switch one off first.');
    }
    throw err;
  }
  await audit(sql, actor, 'rule.on', 'automation_rule', r.id, { version: r.version });
  return getRule(sql, deps, actor, id);
}

/** Off, at once and for what it had waiting: its author, or whoever looks after everyone's. */
export async function switchRuleOff(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertRules(actor);
  const r = await ruleRow(sql, id);
  if (r.author_id !== actor.userId && !actor.can('automation', 'edit') && !actor.can('automation', 'admin')) throw forbidden('Your role does not allow you to switch off someone else’s rule.');
  if (r.status !== 'off') {
    await sql.query(`update automation_rules set status = 'off' where id = $1::uuid`, [r.id]);
    await audit(sql, actor, 'rule.off', 'automation_rule', r.id, { version: r.version, was: r.status });
  }
  return getRule(sql, deps, actor, id);
}

/** "Pause every rule", and running them again. What happens meanwhile is not made up for later. */
export async function pauseRules(sql: Sql, deps: Deps, actor: Actor, pause: boolean) {
  assertCan(actor, 'automation', 'admin');
  if ((await paused(sql)) !== pause) {
    await sql.query(`insert into automation_settings (company_id, all_paused) values ($1::uuid, $2) on conflict (company_id) do update set all_paused = excluded.all_paused`, [actor.companyId, pause]);
    await audit(sql, actor, pause ? 'rules.paused' : 'rules.resumed', 'company', actor.companyId, {});
  }
  return listRules(sql, deps, actor);
}

import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import type { JobSpec } from '../worker.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid } from './validate.js';

// Settings › AI agents (part AG-1; migration 0072; docs/DECISIONS.md, 25 Dec 2026). An agent is a member of the
// company that is no person: it can read what the owner ticked, with a token, and do nothing. What it may see
// is never more than whoever set it up may see. The database holds all of that; this file asks first, in
// words people understand. Every line about agents in the audit log is the database's own.

/** What an agent may be let see: agent_areas() in the database (a test holds the two together). */
export const AGENT_AREAS = ['clients', 'invoices', 'bills', 'payments'] as const;
export const MAX_AGENTS = 10;
export const MAX_TOKENS = 3;
export const TOKEN_DAYS = { usual: 30, most: 90 } as const;
export const ROWS_PER_DAY = { least: 100, most: 20_000 } as const;
export const AGENT_TOKEN = /^axy_[A-Za-z0-9_-]{43}$/;
/** The same letters a role's name may have (roles.ts): no look-alike or invisible characters. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9 .,'&()/-]{0,59}$/;

const OWNER = 'Only the company’s owner can do that.';
function ownerOnly(actor: Actor): void {
  if (!actor.isOwner) throw forbidden(OWNER);
}
/** Whoever runs the agents: may switch off, stop, revoke and rename. */
const runs = (actor: Actor) => assertCan(actor, 'agents', 'admin');

function cleanName(input: unknown, what: string): string {
  const name = typeof input === 'string' ? input.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  if (!NAME.test(name)) throw badRequest('INVALID_NAME', `Give the ${what} a short name, in letters, numbers and simple punctuation`);
  return name;
}
function cleanAreas(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) throw badRequest('INVALID_AREAS', 'Choose what the agent may see');
  if (input.length > 20 || !input.every((x) => (AGENT_AREAS as readonly unknown[]).includes(x))) throw badRequest('INVALID_AREAS', 'Choose what the agent may see from the list');
  return [...new Set(input as string[])].sort();
}
function cleanRows(input: unknown): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < ROWS_PER_DAY.least || input > ROWS_PER_DAY.most) {
    throw badRequest('INVALID_ROWS', `Choose from ${ROWS_PER_DAY.least} to 20,000 records a day`);
  }
  return input;
}

/** What the database refused, in words. (A race, or a rule only it can hold.) */
const REFUSALS: Record<string, () => Error> = {
  NAME: () => conflict('NAME_TAKEN', 'Someone on your team has that name. Give the agent one nobody could take for a person’s.'),
  TOO_MANY: () => conflict('TOO_MANY', 'That is as many as there can be. Stop or revoke one first.'),
  STOPPED: () => conflict('AGENT_STOPPED', 'This agent is stopped. Make it ready again first.'),
  SCOPE: () => badRequest('INVALID_SCOPES', 'A token can only open what its agent may see'),
  EXPIRY: () => badRequest('INVALID_EXPIRY', `A token lasts ${TOKEN_DAYS.most} days at most`),
  AREAS: () => badRequest('INVALID_AREAS', 'Choose what the agent may see from the list'),
};
async function said<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('NAME_TAKEN', 'There is already an agent with that name');
    if (pgCode(err) === 'P0072') throw REFUSALS[(err as { detail?: string }).detail ?? '']?.() ?? conflict('AGENT_CHANGED', 'This agent has changed since. Open the page again.');
    throw err;
  }
}

interface AgentRow {
  id: string; name: string; status: 'off' | 'on' | 'stopped'; sees: string[]; rows_per_day: number; set_up_by: string; set_up_by_name: string; made: string;
  stopped_at: string | null; stopped_by: string | null; stopped_reason: string | null; requests_today: number; rows_today: number;
}
const SELECT = `select a.id, a.name, a.status, a.rows_per_day, a.set_up_by, u.display_name as set_up_by_name, a.created_at::text as made, a.stopped_at::text as stopped_at, s.display_name as stopped_by, a.stopped_reason,
    coalesce((select array_agg(p.module order by p.module) from role_permissions p where p.role_id = a.role_id), '{}') as sees,
    coalesce((select sum(d.requests)::int from agent_usage d where d.agent_id = a.id and d.day = agent_day()), 0) as requests_today,
    coalesce((select sum(d.rows_read)::int from agent_usage d where d.agent_id = a.id and d.day = agent_day()), 0) as rows_today
  from agents a join users u on u.id = a.set_up_by left join users s on s.id = a.stopped_by`;

interface TokenRow { id: string; agent_id: string; name: string; prefix: string; scopes: string[]; expires_at: string; made: string; last_used_at: string | null; last_address: string | null; revoked_at: string | null; over: boolean }
const TOKENS = `select id, agent_id, name, prefix, scopes, expires_at::text as expires_at, created_at::text as made, last_used_at::text as last_used_at, last_address, revoked_at::text as revoked_at, expires_at <= now() as over from api_tokens`;
const tokenOut = (t: TokenRow) => ({
  id: t.id, name: t.name, prefix: t.prefix, sees: t.scopes.map((s) => s.replace(/^read:/, '')), endsAt: t.expires_at, madeAt: t.made, lastUsedAt: t.last_used_at, lastAddress: t.last_address,
  state: t.revoked_at ? ('revoked' as const) : t.over ? ('ended' as const) : ('live' as const), revokedAt: t.revoked_at,
});
const agentOut = (a: AgentRow, actor: Actor, tokens: TokenRow[]) => ({
  id: a.id, name: a.name, status: a.status, sees: a.sees, rowsPerDay: a.rows_per_day, setUpBy: a.set_up_by_name, madeAt: a.made,
  stopped: a.stopped_at ? { at: a.stopped_at, by: a.stopped_by, reason: a.stopped_reason } : null,
  today: { requests: a.requests_today, rows: a.rows_today },
  tokens: tokens.filter((t) => t.agent_id === a.id).map(tokenOut),
  canRun: actor.can('agents', 'admin'), canOwn: actor.isOwner && a.set_up_by === actor.userId,
});

async function allStopped(sql: Sql): Promise<boolean> {
  return (await sql.query<{ s: boolean }>(`select all_stopped as s from agent_settings`)).rows[0]?.s ?? false;
}

export async function listAgents(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'agents', 'view');
  const { rows } = await sql.query<AgentRow>(`${SELECT} order by a.status = 'stopped', lower(a.name)`);
  const { rows: tokens } = await sql.query<TokenRow>(`${TOKENS} where revoked_at is null and expires_at > now() order by created_at desc`);
  return {
    agents: rows.map((a) => agentOut(a, actor, tokens)), allStopped: await allStopped(sql), running: deps.agents,
    canMake: actor.isOwner, canStopAll: actor.can('agents', 'admin'), canStart: actor.isOwner, areas: AGENT_AREAS, most: MAX_AGENTS,
  };
}

async function agentRow(sql: Sql, id: string): Promise<AgentRow> {
  if (!isUuid(id)) throw notFound('Agent');
  const { rows } = await sql.query<AgentRow>(`${SELECT} where a.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Agent');
  return rows[0];
}

/** One agent: its tokens, what it read each day for 30 days, and its last 100 requests. */
export async function getAgent(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'agents', 'view');
  const a = await agentRow(sql, id);
  const { rows: tokens } = await sql.query<TokenRow>(`${TOKENS} where agent_id = $1::uuid order by created_at desc limit 50`, [a.id]);
  const { rows: days } = await sql.query<{ day: string; requests: number; rows: number }>(
    `select day::text as day, sum(requests)::int as requests, sum(rows_read)::int as rows from agent_usage where agent_id = $1::uuid and day > agent_day() - 30 group by day order by day desc`, [a.id]);
  const { rows: requests } = await sql.query<{ at: string; list: string; asked: Record<string, string>; rows: number; address: string | null; token: string }>(
    `select r.at::text as at, r.list, r.asked, r.rows_given as rows, r.address, t.name as token from agent_requests r join api_tokens t on t.id = r.token_id where r.agent_id = $1::uuid order by r.at desc, r.id desc limit 100`, [a.id]);
  return { ...agentOut(a, actor, tokens), days, requests, allStopped: await allStopped(sql), running: deps.agents, areas: AGENT_AREAS, tokenDays: TOKEN_DAYS, tokensMost: MAX_TOKENS };
}

export async function makeAgent(sql: Sql, deps: Deps, actor: Actor, input: { name?: unknown; sees?: unknown; rowsPerDay?: unknown }) {
  ownerOnly(actor);
  const name = cleanName(input?.name, 'agent');
  const areas = cleanAreas(input?.sees);
  const rows = input?.rowsPerDay === undefined ? ROWS_PER_DAY.most : cleanRows(input.rowsPerDay);
  const { rows: made } = await said(() => sql.query<{ id: string }>(`select agent_make($1, $2::text[], $3::int) as id`, [name, areas, rows]));
  return getAgent(sql, deps, actor, made[0]!.id);
}

/** Its name, what it sees, how much it reads in a day. Letting it do more is the owner's. */
export async function updateAgent(sql: Sql, deps: Deps, actor: Actor, id: string, input: { name?: unknown; sees?: unknown; rowsPerDay?: unknown }) {
  runs(actor);
  if (input?.sees !== undefined) ownerOnly(actor);
  const name = input?.name === undefined ? null : cleanName(input.name, 'agent');
  const areas = input?.sees === undefined ? null : cleanAreas(input.sees);
  const rows = input?.rowsPerDay === undefined ? null : cleanRows(input.rowsPerDay);
  const a = await agentRow(sql, id);
  if (rows !== null && rows > a.rows_per_day) ownerOnly(actor);
  await said(async () => {
    if ((name !== null && name !== a.name) || (rows !== null && rows !== a.rows_per_day)) {
      await sql.query(`update agents set name = coalesce($2, name), rows_per_day = coalesce($3::int, rows_per_day) where id = $1::uuid`, [a.id, name, rows]);
    }
    if (areas) await sql.query(`select agent_sees($1::uuid, $2::text[])`, [a.id, areas]);
  });
  return getAgent(sql, deps, actor, a.id);
}

/** `ready`: a stopped agent made usable again, switched off and with no token. */
export async function switchAgent(sql: Sql, deps: Deps, actor: Actor, id: string, to: 'on' | 'off' | 'stopped' | 'ready') {
  if (to === 'on' || to === 'ready') ownerOnly(actor);
  else runs(actor);
  const a = await agentRow(sql, id);
  if ((a.status === 'stopped') !== (to === 'ready') && !(a.status === 'stopped' && to === 'stopped')) {
    throw a.status === 'stopped' ? conflict('AGENT_STOPPED', 'This agent is stopped. Make it ready again first.') : conflict('NOT_STOPPED', 'This agent isn’t stopped');
  }
  const status = to === 'ready' ? 'off' : to;
  if (status !== a.status) await said(() => sql.query(`update agents set status = $2 where id = $1::uuid`, [a.id, status]));
  return getAgent(sql, deps, actor, a.id);
}

/** Every agent of the company at once. Stopping takes every token away; starting brings none back. */
export async function stopAllAgents(sql: Sql, deps: Deps, actor: Actor, stop: boolean) {
  if (stop) runs(actor);
  else ownerOnly(actor);
  await sql.query(`update agent_settings set all_stopped = $1::boolean where all_stopped <> $1::boolean`, [stop]);
  return listAgents(sql, deps, actor);
}

interface NewToken { name?: unknown; sees?: unknown; days?: unknown }
/** What can be known before the authenticator code is spent: whose agent it is, and that what is asked makes sense. */
export async function checkNewToken(sql: Sql, deps: Deps, actor: Actor, id: string, input: NewToken): Promise<{ agentId: string; name: string; sees: string[]; days: number }> {
  ownerOnly(actor);
  const a = await agentRow(sql, id);
  if (!deps.agents) throw conflict('AGENTS_OFF', 'AI agents are switched off on this server, so a token would open nothing.');
  if (a.set_up_by !== actor.userId) throw forbidden(OWNER);
  if (a.status === 'stopped' || (await allStopped(sql))) throw conflict('AGENT_STOPPED', 'This agent is stopped. Make it ready again first.');
  const name = cleanName(input?.name, 'token');
  const sees = input?.sees === undefined ? a.sees : cleanAreas(input.sees);
  if (!sees.every((x) => a.sees.includes(x))) throw badRequest('INVALID_SCOPES', 'A token can only open what its agent may see');
  const days = input?.days === undefined ? TOKEN_DAYS.usual : input.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > TOKEN_DAYS.most) throw badRequest('INVALID_EXPIRY', `A token lasts from 1 to ${TOKEN_DAYS.most} days`);
  const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from api_tokens where agent_id = $1::uuid and revoked_at is null and expires_at > now()`, [a.id]);
  if (rows[0]!.n >= MAX_TOKENS) throw conflict('TOO_MANY', `An agent has ${MAX_TOKENS} tokens at most. Revoke one first.`);
  return { agentId: a.id, name, sees, days };
}

/**
 * The token itself is in this one answer and nowhere else: not kept, not sealed, not logged. The database
 * keeps its hash. Call only after the owner's authenticator code was checked (routes/agents.ts).
 */
export async function makeToken(sql: Sql, deps: Deps, actor: Actor, id: string, input: NewToken) {
  const c = await checkNewToken(sql, deps, actor, id, input);
  const token = `axy_${newToken()}`;
  await said(() => sql.query(
    `insert into api_tokens (company_id, agent_id, name, token_hash, prefix, scopes, expires_at) values ($1::uuid, $2::uuid, $3, decode($4, 'hex'), $5, $6::text[], now() + make_interval(days => $7::int))`,
    [actor.companyId, c.agentId, c.name, tokenHash(token).toString('hex'), token.slice(0, 8), c.sees.map((a) => `read:${a}`), c.days],
  ));
  return { token, agent: await getAgent(sql, deps, actor, c.agentId) };
}

export async function revokeToken(sql: Sql, deps: Deps, actor: Actor, id: string, tokenId: string) {
  runs(actor);
  const a = await agentRow(sql, id);
  const { rows } = isUuid(tokenId) ? await sql.query<{ revoked: boolean }>(`select revoked_at is not null as revoked from api_tokens where id = $1::uuid and agent_id = $2::uuid for update`, [tokenId, a.id]) : { rows: [] };
  if (!rows[0]) throw notFound('Token');
  if (!rows[0].revoked) await sql.query(`update api_tokens set revoked_at = now() where id = $1::uuid`, [tokenId]);
  return getAgent(sql, deps, actor, a.id);
}

/** Agents' requests are remembered for a year (agent_requests), and then forgotten. */
export const agentsForgetJob: JobSpec = {
  name: 'agents.forget',
  everySeconds: 24 * 3600,
  due: async (sql) => (await sql.query<{ id: string }>(`select agent_forget_companies() as id limit 1`)).rows.map((r) => ({ companyId: r.id })),
  // Whoever's they are: a few thousand at a time, oldest first.
  handle: async (deps, companyId) => {
    const n = await deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query<{ n: number }>(`select agent_requests_forget() as n`)).rows[0]!.n);
    return { changed: n };
  },
};

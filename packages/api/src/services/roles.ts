import type { Sql } from '../db.js';
import { pgCode } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit, lockCompany } from './books.js';
import {
  conflictsOf, DUTY_CONFLICTS, EDITABLE_GRANTS, GRANT_NEEDS, GOODS_MODULES, MODULES, RESERVED_GRANTS, SYSTEM_ROLES,
  type Action, type Actor, type Module,
} from './permissions.js';
import { isUuid } from './validate.js';

// Settings › Roles: what each role may do, changed by the company's owner alone (the super
// administrator). Every change is audited with what was added and removed, takes effect on the
// holders' next click (loadActor reads the grants on every request), and is guarded twice: here, and
// by the database, which refuses any change to roles or their grants by anyone but the owner, and
// any change to the Owner role (migration 0024).

const NAME_MAX = 40;
/** A role's access is reviewed at least this often (ISO 27001 A.5.18, SOC 2 CC6.3, CIS Controls 6.1 and 6.8). */
export const REVIEW_EVERY_DAYS = 90;

function ownerOnly(actor: Actor) {
  if (!actor.isOwner) throw forbidden('Only the company owner can change what roles can do.');
}

interface RoleRow { id: string; name: string; is_system: boolean; members: number; invited: number }

async function roleRows(sql: Sql): Promise<RoleRow[]> {
  const { rows } = await sql.query<RoleRow>(
    `select r.id, r.name, r.is_system,
            (select count(*)::int from memberships m where m.role_id = r.id and m.status = 'active' and not m.is_agent) as members,
            (select count(*)::int from invitations i where i.role_id = r.id and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()) as invited
       from roles r where not r.for_agents
      order by (r.name = 'Owner') desc, r.is_system desc, r.name`,
  );
  return rows;
}

async function grantsOf(sql: Sql, roleId?: string): Promise<Map<string, string[]>> {
  const { rows } = await sql.query<{ role_id: string; g: string }>(
    `select role_id, module || ':' || action as g from role_permissions where scope = 'all'${roleId ? ' and role_id = $1::uuid' : ''} order by module, action`,
    roleId ? [roleId] : [],
  );
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.role_id, [...(out.get(r.role_id) ?? []), r.g]);
  return out;
}

const recommended = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)?.grants.map(([m, a]) => `${m}:${a}`) ?? null;
const isOwnerRole = (r: { name: string; is_system: boolean }) => r.is_system && r.name === 'Owner';

/** Every role, what it may do, who holds it, the duties it joins, and when access was last reviewed. */
export async function listRoles(sql: Sql, actor: Actor) {
  ownerOnly(actor);
  const roles = await roleRows(sql);
  const grants = await grantsOf(sql);
  const goods = (await sql.query<{ on: boolean }>(`select coalesce((select enabled from stock_settings), false) as on`)).rows[0]!.on;
  const { rows: review } = await sql.query<{ at: string; by: string | null }>(
    `select a.at::text as at, u.display_name as by
       from audit_log a left join users u on u.id = a.actor_id
      where a.action = 'roles.reviewed' order by a.at desc limit 1`,
  );
  return {
    roles: roles.map((r) => {
      const g = grants.get(r.id) ?? [];
      const rec = r.is_system ? recommended(r.name) : null;
      return {
        id: r.id,
        name: r.name,
        isSystem: r.is_system,
        locked: isOwnerRole(r),
        members: r.members,
        invited: r.invited,
        grants: g,
        conflicts: isOwnerRole(r) ? [] : conflictsOf(g),
        // A standard role the owner has changed: "Reset to recommended" puts the starting point back.
        changed: rec ? !sameSet(g, rec) : false,
      };
    }),
    // Stock and purchase orders are offered only once the company holds goods (migration 0028).
    editable: Object.fromEntries(MODULES.filter((m) => goods || !GOODS_MODULES.has(m)).map((m) => [m, EDITABLE_GRANTS[m]])),
    grantNeeds: GRANT_NEEDS,
    // So the editor can show, as boxes are ticked, which duties a role would join.
    conflictRules: DUTY_CONFLICTS.filter((c) => goods || !c.needs.some((n) => GOODS_MODULES.has(n.split(':')[0]!))),
    lastReview: review[0] ? { at: review[0].at, by: review[0].by ?? 'Someone who has left' } : null,
    reviewEveryDays: REVIEW_EVERY_DAYS,
  };
}

const sameSet = (a: string[], b: string[]) => a.length === new Set(b).size && a.every((x) => b.includes(x));

/** The grants asked for, checked against what Axyon offers. Duplicates are dropped; anything else is refused. */
function cleanGrants(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 100) throw badRequest('INVALID_GRANTS', 'Choose what the role can do');
  const out = new Set<string>();
  for (const g of input) {
    if (typeof g !== 'string') throw badRequest('INVALID_GRANTS', 'Choose what the role can do');
    const [m, a, extra] = g.split(':');
    if (extra !== undefined || !m || !a || !(MODULES as readonly string[]).includes(m) || !EDITABLE_GRANTS[m as Module].includes(a as Action)) {
      throw badRequest('INVALID_GRANTS', `“${g.slice(0, 40)}” isn’t something a role can be given`);
    }
    out.add(g);
  }
  // Doing anything in an area means seeing it: a grant without "view" would open actions on records
  // the person can't look at. Settings has no "view" (everyone sees the company's details).
  for (const g of out) {
    const m = g.split(':')[0] as Module;
    if (EDITABLE_GRANTS[m].includes('view') && !out.has(`${m}:view`)) {
      throw badRequest('INVALID_GRANTS', `A role that can do things in ${AREA[m]} must also be able to see it`);
    }
  }
  for (const [g, needs] of Object.entries(GRANT_NEEDS)) {
    if (out.has(g) && !out.has(needs)) throw badRequest('INVALID_GRANTS', g === 'payouts:create'
      ? 'A role that records Paystack payouts must also be able to see money received'
      : 'A role that imports statements, or says how they are read, must also be able to see bank statement lines');
  }
  return [...out].sort();
}

const AREA: Record<Module, string> = {
  invoices: 'Sales', payments: 'Money in', clients: 'Clients', bills: 'Spend', pettycash: 'Petty cash', claims: 'Claims',
  crm: 'Pipeline', projects: 'Projects', hr: 'People', payroll: 'Payroll', reports: 'Reports', journals: 'Journals',
  settings: 'Settings', users: 'Team', controls: 'Approval limits', banking: 'Bank and money accounts', statements: 'Bank statements', payouts: 'Paystack payouts',
  inventory: 'Stock', purchasing: 'Purchase orders', assets: 'Assets', desk: 'Help desk', automation: 'Rules', agents: 'AI agents', documents: 'Documents',
};

/** Plain Latin letters, digits, spaces and simple punctuation: no look-alike or invisible characters (review of PR 38, L2). */
const ROLE_NAME = /^[A-Za-z0-9][A-Za-z0-9 .,'&()/-]*$/;
const STANDARD_NAMES = new Set(SYSTEM_ROLES.map((r) => r.name.toLowerCase()));

function cleanName(input: unknown): string {
  const name = typeof input === 'string' ? input.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > NAME_MAX) throw badRequest('INVALID_NAME', `Give the role a name of 2 to ${NAME_MAX} characters`);
  if (!ROLE_NAME.test(name)) throw badRequest('INVALID_NAME', 'Use letters, numbers, spaces and simple punctuation in the name');
  if (name.toLowerCase() === 'owner') throw badRequest('INVALID_NAME', 'There is only one Owner role');
  if (STANDARD_NAMES.has(name.toLowerCase())) throw badRequest('INVALID_NAME', 'That is the name of a standard role. Choose another.');
  return name;
}

async function roleFor(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('Role');
  const { rows } = await sql.query<{ id: string; name: string; is_system: boolean }>(`select id, name, is_system from roles where id = $1::uuid and not for_agents for update`, [id]);
  if (!rows[0]) throw notFound('Role');
  return rows[0];
}

/** Write a role's grants: the editable ones as asked, any reserved ones it held kept as they were. */
async function writeGrants(sql: Sql, actor: Actor, roleId: string, grants: string[]) {
  const before = (await grantsOf(sql, roleId)).get(roleId) ?? [];
  const keep = before.filter((g) => RESERVED_GRANTS.includes(g));
  const after = [...new Set([...grants, ...keep])].sort();
  const added = after.filter((g) => !before.includes(g));
  const removed = before.filter((g) => !after.includes(g));
  if (removed.length) {
    await sql.query(
      `delete from role_permissions where role_id = $1::uuid and module || ':' || action = any($2::text[])`,
      [roleId, removed],
    );
  }
  for (const g of added) {
    const [m, a] = g.split(':');
    await sql.query(
      `insert into role_permissions (company_id, role_id, module, action) values ($1::uuid, $2::uuid, $3, $4)`,
      [actor.companyId, roleId, m, a],
    );
  }
  return { added, removed, after };
}

/** A new role of the owner's own, empty or starting from another role's grants. */
export async function createRole(sql: Sql, deps: Deps, actor: Actor, input: { name?: unknown; copyFrom?: unknown; grants?: unknown }) {
  ownerOnly(actor);
  const name = cleanName(input?.name);
  await lockCompany(sql, actor.companyId);
  let grants: string[] = [];
  if (input?.grants !== undefined) grants = cleanGrants(input.grants);
  else if (input?.copyFrom !== undefined && input.copyFrom !== null) {
    const from = await roleFor(sql, String(input.copyFrom));
    if (isOwnerRole(from)) throw badRequest('INVALID_ROLE', 'Start from any role but Owner');
    grants = ((await grantsOf(sql, from.id)).get(from.id) ?? []).filter((g) => {
      const [m, a] = g.split(':');
      return EDITABLE_GRANTS[m as Module]?.includes(a as Action);
    });
  }
  const id = deps.newId();
  try {
    await sql.query(`insert into roles (id, company_id, name, is_system) values ($1::uuid, $2::uuid, $3, false)`, [id, actor.companyId, name]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ROLE_EXISTS', `There is already a role called ${name}`);
    throw err;
  }
  const w = await writeGrants(sql, actor, id, grants);
  await audit(sql, actor, 'role.created', 'role', id, { name, grants: w.after });
  return roleOut(sql, id);
}

/** Change a role's name (the owner's own roles) or what it can do (any role but Owner). */
export async function updateRole(sql: Sql, actor: Actor, id: string, input: { name?: unknown; grants?: unknown }) {
  ownerOnly(actor);
  await lockCompany(sql, actor.companyId);
  const role = await roleFor(sql, id);
  if (isOwnerRole(role)) throw forbidden('The Owner role can always do everything. It can’t be changed.');
  if (input?.name !== undefined) {
    const name = cleanName(input.name);
    if (name !== role.name) {
      // The standard roles keep their names, so the words for them everywhere stay true.
      if (role.is_system) throw badRequest('INVALID_NAME', 'The standard roles keep their names. Add a role of your own to use another name.');
      try {
        await sql.query(`update roles set name = $2 where id = $1::uuid`, [id, name]);
      } catch (err) {
        if (pgCode(err) === '23505') throw conflict('ROLE_EXISTS', `There is already a role called ${name}`);
        throw err;
      }
      await audit(sql, actor, 'role.renamed', 'role', id, { from: role.name, to: name });
    }
  }
  if (input?.grants !== undefined) {
    const w = await writeGrants(sql, actor, id, cleanGrants(input.grants));
    if (w.added.length || w.removed.length) {
      await audit(sql, actor, 'role.changed', 'role', id, { name: role.name, added: w.added, removed: w.removed, conflicts: conflictsOf(w.after).map((c) => c.id) });
    }
  }
  return roleOut(sql, id);
}

/** Put a standard role back to its recommended grants. */
export async function resetRole(sql: Sql, actor: Actor, id: string) {
  ownerOnly(actor);
  await lockCompany(sql, actor.companyId);
  const role = await roleFor(sql, id);
  if (isOwnerRole(role)) throw forbidden('The Owner role can always do everything. It can’t be changed.');
  const rec = role.is_system ? recommended(role.name) : null;
  if (!rec) throw badRequest('NOT_STANDARD', 'Only the standard roles have a recommended setting');
  const before = (await grantsOf(sql, id)).get(id) ?? [];
  const removed = before.filter((g) => !rec.includes(g));
  const added = rec.filter((g) => !before.includes(g));
  if (removed.length) await sql.query(`delete from role_permissions where role_id = $1::uuid and module || ':' || action = any($2::text[])`, [id, removed]);
  for (const g of added) {
    const [m, a] = g.split(':');
    await sql.query(`insert into role_permissions (company_id, role_id, module, action) values ($1::uuid, $2::uuid, $3, $4)`, [actor.companyId, id, m, a]);
  }
  if (added.length || removed.length) await audit(sql, actor, 'role.reset', 'role', id, { name: role.name, added, removed });
  return roleOut(sql, id);
}

/** Remove one of the owner's own roles, once nobody holds it and no invitation waits on it. */
export async function deleteRole(sql: Sql, actor: Actor, id: string) {
  ownerOnly(actor);
  await lockCompany(sql, actor.companyId);
  const role = await roleFor(sql, id);
  if (role.is_system) throw badRequest('STANDARD_ROLE', 'The standard roles stay. Change what one can do, or reset it, instead.');
  const r = (await roleRows(sql)).find((x) => x.id === id)!;
  if (r.members > 0 || r.invited > 0) {
    throw conflict('ROLE_IN_USE', `${role.name} is held by ${r.members + r.invited} ${r.members + r.invited === 1 ? 'person' : 'people'}. Give them another role first.`);
  }
  // Someone held it, or was invited with it, before: the role stays on their record, so the history
  // of who could do what stays true. Taking everything away from it does the same job.
  const { rows: history } = await sql.query<{ n: number }>(
    `select (select count(*) from memberships where role_id = $1::uuid)::int + (select count(*) from invitations where role_id = $1::uuid)::int as n`,
    [id],
  );
  if (history[0]!.n > 0) {
    throw conflict('ROLE_HAS_HISTORY', `${role.name} was given to someone before, so it stays on their record. Untick everything it can do instead.`);
  }
  const before = (await grantsOf(sql, id)).get(id) ?? [];
  await sql.query(`delete from role_permissions where role_id = $1::uuid`, [id]);
  await sql.query(`delete from roles where id = $1::uuid`, [id]);
  await audit(sql, actor, 'role.deleted', 'role', id, { name: role.name, grants: before });
  return { id, deleted: true };
}

/** The owner confirms they have looked over every role and who holds it (an access review). */
export async function markRolesReviewed(sql: Sql, actor: Actor, input: { confirm?: unknown }) {
  ownerOnly(actor);
  if (input?.confirm !== true) throw badRequest('CONFIRM', 'Confirm that you have looked over every role and who holds it');
  const roles = await roleRows(sql);
  const grants = await grantsOf(sql);
  await audit(sql, actor, 'roles.reviewed', 'company', actor.companyId, {
    roles: roles.map((r) => ({ name: r.name, members: r.members, grants: (grants.get(r.id) ?? []).length })),
  });
  return listRoles(sql, actor);
}

async function roleOut(sql: Sql, id: string) {
  const r = (await roleRows(sql)).find((x) => x.id === id)!;
  const g = (await grantsOf(sql, id)).get(id) ?? [];
  const rec = r.is_system ? recommended(r.name) : null;
  return { id: r.id, name: r.name, isSystem: r.is_system, locked: isOwnerRole(r), members: r.members, invited: r.invited, grants: g, conflicts: conflictsOf(g), changed: rec ? !sameSet(g, rec) : false };
}

/** For Home: the owner's reminder when roles haven't been reviewed in REVIEW_EVERY_DAYS. */
export async function rolesReviewDue(sql: Sql, deps: Deps, actor: Actor): Promise<{ lastAt: string | null } | null> {
  if (!actor.isOwner) return null;
  const { rows } = await sql.query<{ at: string | null; members: number }>(
    `select (select max(at)::text from audit_log where action = 'roles.reviewed') as at,
            (select count(*)::int from memberships where status = 'active' and not is_agent) as members`,
  );
  const r = rows[0]!;
  // Nobody to review while the owner works alone.
  if (r.members < 2) return null;
  if (r.at && deps.now().getTime() - new Date(r.at).getTime() < REVIEW_EVERY_DAYS * 86_400_000) return null;
  return { lastAt: r.at };
}

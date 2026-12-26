import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '../src/services/permissions.js';

// The upgrade to 0057 (security review of pull request 78, M1): a database that was open to forged
// invitations keeps the real ones and calls off the rest, each with a line in the audit log. Run as
// production runs it, by a role that owns the schema and is no superuser.

const pg = new PGlite();
afterAll(async () => { await pg.close(); });
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [OWNER, PARTNER, STAFF, GONE, INVITER, HERE] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];
const C = id(100);

it('calls off every open invitation today’s rules would refuse, says why, and leaves the real ones', async () => {
  await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
    alter schema public owner to axyon_owner; set role axyon_owner;`);
  for (const m of migrations().filter((f) => f.name < '0057')) await pg.exec(m.sql);
  await pg.exec('reset role');

  for (const [n, name] of [[OWNER, 'ian'], [PARTNER, 'partner'], [STAFF, 'staff'], [GONE, 'gone'], [INVITER, 'inviter'], [HERE, 'here']]) await q(`insert into users (id, email, display_name) values ($1, $2, $2)`, [n, `${name}@old.example`]);
  await q(`insert into workspaces (id, name) values ($1, 'Old')`, [id(101)]);
  await q(`insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at) values ($1, $2, 'business', 'trialing', 'ian@old.example', current_date + 9)`, [id(102), id(101)]);
  await q(`insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ($1, $2, $3, 'Old Ltd', $4)`, [C, id(101), id(102), OWNER]);
  const role: Record<string, string> = {};
  for (const [i, r] of [...SYSTEM_ROLES, { name: 'Greeter', grants: [['users', 'create']] as const }].entries()) {
    role[r.name] = id(200 + i);
    await q(`insert into roles (id, company_id, name, is_system) values ($1, $2, $3, $4)`, [role[r.name], C, r.name, r.name !== 'Greeter']);
    for (const [m, a] of r.grants) await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [C, role[r.name], m, a]);
  }
  for (const [u, r, s] of [[OWNER, 'Owner', 'active'], [PARTNER, 'Owner', 'active'], [STAFF, 'Employee', 'active'], [GONE, 'Owner', 'removed'], [INVITER, 'Greeter', 'active'], [HERE, 'Employee', 'active']]) {
    await q(`insert into memberships (company_id, user_id, role_id, status) values ($1, $2, $3, $4)`, [C, u, role[r!], s]);
  }

  // By, to which role, and whatever else is odd about it. `logged`: the line inviting has always written.
  const made: Record<string, { by: string; role: string; email?: string; days?: number; logged?: boolean; state?: string; why: string | null }> = {
    'the owner’s own': { by: OWNER, role: 'Accountant', why: null },
    'the owner’s, to an Owner': { by: OWNER, role: 'Owner', why: null },
    'a partner’s, within reach': { by: PARTNER, role: 'Employee', why: null },
    'someone who may only invite, to a plain role': { by: INVITER, role: 'Employee', why: null },
    'an Employee’s, to the Owner role': { by: STAFF, role: 'Owner', days: 365, logged: false, why: 'the person it is from may not invite people' },
    'someone who has left': { by: GONE, role: 'Accountant', why: 'the person it is from may not invite people' },
    'in the owner’s name, never sent by them': { by: OWNER, role: 'Owner', logged: false, why: 'nothing records that it was sent' },
    'a partner’s, to the Owner role': { by: PARTNER, role: 'Owner', why: 'only the company owner invites an Owner' },
    'beyond its sender': { by: INVITER, role: 'Viewer', why: 'its role can do things the person it is from can not' },
    'a year long': { by: OWNER, role: 'Employee', days: 365, why: 'it lasts longer than seven days' },
    'two addresses': { by: OWNER, role: 'Employee', email: 'a@b.example,c@d.example', why: 'it is not to one plain email address' },
    'someone here already': { by: OWNER, role: 'Employee', email: 'here@old.example.', why: 'that person is already in the company' },
    // Nothing waits here, so nothing is touched.
    'run out': { by: STAFF, role: 'Owner', logged: false, state: 'expired', why: null },
    'already accepted': { by: STAFF, role: 'Owner', logged: false, state: 'accepted', why: null },
  };
  const ids: Record<string, string> = {};
  for (const [i, [name, m]] of Object.entries(made).entries()) {
    const n = (ids[name] = id(300 + i));
    await q(`insert into invitations (id, company_id, email, role_id, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_user_id)
             values ($1, $2, $3, $4, sha256($5::bytea), $6, now() - make_interval(days => $7), now() - make_interval(days => $7) + make_interval(days => $8), $9::timestamptz, $10)`,
      [n, C, m.email ?? `p${i}@new.example`, role[m.role], Buffer.from(name), m.by, m.state === 'expired' ? 30 : 0, m.days ?? 7, m.state === 'accepted' ? '2026-12-01' : null, m.state === 'accepted' ? STAFF : null]);
    if (m.logged !== false) await q(`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'team.invited', 'invitation', $3)`, [C, m.by, n]);
  }

  await pg.exec('set role axyon_owner');
  await pg.exec(migrations().find((f) => f.name.startsWith('0057'))!.sql);
  await pg.exec('reset role');

  const log = new Map((await q<{ target_id: string; detail: Record<string, string>; actor_id: string | null }>(`select target_id, detail, actor_id from audit_log where action = 'team.invitation_revoked'`)).map((r) => [r.target_id, r]));
  for (const [name, m] of Object.entries(made)) {
    const [row] = await q<{ off: boolean }>(`select revoked_at is not null as off from invitations where id = $1`, [ids[name]]);
    expect({ name, off: row!.off, why: log.get(ids[name]!)?.detail.reason ?? null }).toEqual({ name, off: m.why !== null, why: m.why });
  }
  expect(log.size).toBe(8);
  expect([...log.values()].every((r) => r.actor_id === null && r.detail.by === 'Axyon\'s upgrade (0057)')).toBe(true);
  // And every table is held to its policies again.
  expect(await q(`select relname from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity and not relforcerowsecurity`)).toEqual([]);
}, 60_000);

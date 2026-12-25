import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIONS, MODULES } from '../src/services/permissions.js';
import { asApp, makeKit, member, onboard, type Kit } from './gate2-kit.js';

/**
 * An AI agent is never the second person: not one who approves, co-signs, is given work or is counted as
 * one of the team. First every place in the code that reads who is in a company is looked at; then a
 * company whose owner works alone with an agent that holds everything is tried.
 */
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
const agent = randomUUID();
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const bare = (s: string) => s.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@alone.co.ke', 'Alone Ltd');
  const role = randomUUID();
  await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'Busy agent', true)`, [agent, `agent-${agent}@agents.invalid`]);
  await q(`insert into roles (id, company_id, name) values ($1, $2, 'Everything')`, [role, A.companyId]);
  for (const m of MODULES) for (const a of ACTIONS) if (!(m === 'pettycash' && a === 'admin')) await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, role, m, a]);
  await q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [A.companyId, agent, role]);
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('every place that reads who is in a company', () => {
  /** Those that don't leave agents out, each with why that is right. A new one fails here until it is read. */
  const FUNCTIONS: Record<string, string> = {
    app_is_member: 'Whether the one signed in belongs here. Who asks it is listed below.',
    assert_roles_owner: 'Whether a new company has anybody in it yet.',
    desk_rating_mail: 'Whether a client’s address is one of the team’s, so that no rating is asked for: an agent’s address is nobody’s.',
    desk_ratings_due: 'The same.',
    file_to_erase: 'Whether whoever asked for a file to go is still here: agents have no right over files, and write nothing.',
    guard_audit_line: 'The joining role’s two lines, about someone it has just brought in.',
    guard_invitation: 'Whether an address is here already, and the one inviting, who needs users:create.',
    guard_membership: 'Whether a new company has anybody in it yet.',
    guard_notice: 'Whom a notice is for. One for an agent is read by nobody.',
    guard_request_time: 'Whose time is written down: one’s own, or somebody’s on the team, by a person who may.',
    rule_names: 'Whether a rule names this person: member_can(), which leaves agents out, is asked with it.',
    rules_begin: 'A rule’s author, whom guard_rule_version holds to a person; and how many a role would tell.',
    tell_owner: 'The company’s owner, by name.',
  };
  it('in the database leaves agents out, or says why not', async () => {
    const rows = await q<{ n: string; s: string }>(`select proname as n, prosrc as s from pg_proc where pronamespace = 'public'::regnamespace`);
    const reads = rows.filter((r) => /\bmemberships\b/.test(bare(r.s)) && !/is_agent/.test(bare(r.s))).map((r) => r.n);
    expect(reads.sort()).toEqual(Object.keys(FUNCTIONS).sort());
    // This one counts an agent as somebody who is here. What rests on it: a line in the log, and two counters. An agent writes none of them.
    expect(rows.filter((r) => /\bapp_is_member\s*\(/.test(bare(r.s))).map((r) => r.n).sort()).toEqual(['guard_audit_line', 'guard_counter']);
    expect(await q(`select polname from pg_policy where coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') ~ 'app_is_member'`)).toEqual([]);
  });

  const QUERIES: [file: string, part: RegExp, why: string][] = [
    ['auth.ts', /where m\.user_id = \$1::uuid and m\.status = 'active'/, 'The companies of someone signed in: an agent never is.'],
    ['connections.ts', /select u\.display_name as name, u\.email, r\.name as role, m\.status/, 'The account an employee’s record is linked to, by its id: agents can’t be linked (people.ts).'],
    ['roles.ts', /select \(select count\(\*\) from memberships where role_id = \$1::uuid\)::int \+/, 'Whether a role is in use, before it is removed: an agent’s is.'],
    ['rule-runner.ts', /member_can\(m\.company_id, m\.user_id, \$3, 'view'\)/, 'member_can() leaves agents out.'],
    ['rules.ts', /where m\.user_id = any\(\$1::uuid\[\]\)/, 'Names for ids that a rule holds already.'],
    ['team.ts', /where rtrim\(u\.email, '\.'\) = \$1/, 'Whether an address is here already.'],
  ];
  it('in the API leaves agents out, or says why not', () => {
    const dir = new URL('../src/services/', import.meta.url);
    const open: string[] = [];
    const used = new Set<number>();
    let seen = 0;
    for (const f of readdirSync(dir)) {
      for (const [query] of readFileSync(new URL(f, dir), 'utf8').matchAll(/`[^`]*`/g)) {
        if (!/\b(from|join) memberships\b/.test(query)) continue;
        seen += 1;
        if (/is_agent/.test(query)) continue;
        const n = QUERIES.findIndex(([file, part]) => file === f && part.test(query));
        if (n < 0) open.push(`${f}: ${query.replace(/\s+/g, ' ').slice(0, 160)}`);
        else used.add(n);
      }
    }
    expect(open, 'Who does this count? Leave agents out (“and not m.is_agent”), or add it here with why not').toEqual([]);
    expect(used.size).toBe(QUERIES.length);
    expect(seen).toBeGreaterThan(20);
  });
});

describe('an owner alone with an agent that holds everything', () => {
  it('is alone: the database counts nobody else who could approve', async () => {
    await asApp(kit, A.companyId, A.userId, async (sql) => {
      expect((await sql(`select app_other_limit_cosigners() as limits, app_other_order_approvers() as orders, app_other_payout_approvers() as payouts`)).rows).toEqual([{ limits: 0, orders: 0, payouts: 0 }]);
      for (const m of MODULES) for (const a of ACTIONS) expect((await sql(`select member_can($1, $2, $3, $4) as y`, [A.companyId, agent, m, a])).rows[0]!.y, `${m}:${a}`).toBe(false);
    });
  });
  it('changes a limit alone, and it is marked so; with a second person, not', async () => {
    const alone = await A.c.post(`${A.base}/approval-limits/journal/changes`, { amount: 30_000_000, reason: 'Growing a little' });
    expect(alone.body.history[0]).toMatchObject({ status: 'applied', soleSigner: true });
    await member(kit, A.companyId, 'partner@alone.co.ke', 'Owner');
    expect((await A.c.post(`${A.base}/approval-limits/journal/changes`, { amount: 35_000_000, reason: 'And a little more' })).body.pending).toHaveLength(1);
  });
  it('finds the agent in no list of people to choose from, and can’t choose it by its id', async () => {
    for (const path of ['/crm/people', '/team', '/rules/choices', '/desk/people', '/custody/people', '/tasks', '/home', '/settings/brand', '/roles']) {
      const r = await A.c.get(`${A.base}${path}`);
      expect(r.status, path).toBe(200);
      expect(JSON.stringify(r.body), path).not.toContain(agent);
      expect(JSON.stringify(r.body), path).not.toContain('Busy agent');
    }
    expect((await A.c.post(`${A.base}/crm/leads`, { personName: 'Wanjiru', companyName: 'Jaribio', email: 'w@jaribio.co.ke', source: 'referral', ownerId: agent })).body.error?.code).toBe('INVALID_OWNER');
    expect((await A.c.put(`${A.base}/team/members/${agent}/role`, { roleId: randomUUID() })).status).toBe(404);
    expect((await A.c.req('DELETE', `${A.base}/team/members/${agent}`)).status).toBe(404);
  });
  it('is counted without it, on Roles', async () => {
    const roles = (await A.c.get(`${A.base}/roles`)).body.roles as { name: string; members: number }[];
    expect(roles.find((r) => r.name === 'Everything')!.members).toBe(0);
  });
});

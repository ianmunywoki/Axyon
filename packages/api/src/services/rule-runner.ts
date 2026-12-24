import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { JobSpec } from '../worker.js';
import { audit } from './books.js';
import { notify, type NoticeKind } from './notices.js';
import type { Actor } from './permissions.js';
import { BrokenRule, meets, type Condition, type Field } from './rule-conditions.js';
import { kenyaDate } from './validate.js';

// Running a company's rules (migration 0066), as two jobs of the background worker. Off unless the server
// has AXYON_RULES=on.
//
// The database does the work that matters: it notes what happened, queues, takes and ends runs, holds the
// limits, and stops a rule. Here a run is only carried from one step to the next:
//
//   1. taken, as axyon_worker (rules_claim): what happened, and what the rule says;
//   2. judged, with no database: are its conditions met?
//   3. done, in one transaction as axyon_rules, as the rule's author. rules_begin asks everything again
//      under the rules' lock; then the notices; then one line of the audit log; then rules_finish.
//
// If anything goes wrong in 3, all of it is undone, and rules_failed says whether to try again. So a run is
// done once or not at all, wherever this process dies. That role can write a notice and that one line, and
// nothing else, whatever the code here were to ask of it.

interface Taken {
  run: string; token: string; rule: string; author: string; event: string; type: string;
  payload: Record<string, unknown>; match: 'all' | 'any'; conditions: Condition[]; fields: Record<string, Field>;
  module: string; step: { kind: string; members: string[]; roles: string[] };
}

/** An actor for a rule: in its author's name, and allowed nothing. A step that needs more is given it here, and by app_ceiling() in the database, in the part that adds it. */
export const ruleActor = (companyId: string, authorId: string): Actor => ({
  userId: authorId, companyId, granted: [], isOwner: false, canBrand: false, holdsGoods: false, can: () => false,
});

/** The step "tell": a notice to each person it names, by themselves or by their role, who may open the record and has had fewer than fifty today. */
export async function tell(sql: Sql, companyId: string, t: Taken): Promise<number> {
  const { rows } = await sql.query<{ user_id: string }>(
    `with named as materialized (
       select m.user_id from memberships m
        where m.company_id = app_company_id() and m.status = 'active' and (m.user_id = any($1::uuid[]) or m.role_id = any($2::uuid[]))
          and member_can(m.company_id, m.user_id, $3, 'view'))
     select user_id from named where rule_notices_lately(user_id) < rule_limit('person') order by user_id`,
    [t.step.members, t.step.roles, t.module],
  );
  const { rows: about } = await sql.query<{ kind: string; subject_type: string; subject_id: string }>(
    `select g.notice_kind as kind, e.subject_type, e.subject_id from automation_events e join automation_triggers g on g.type = e.type where e.id = $1::uuid`, [t.event]);
  const a = about[0]!;
  const extra = Object.fromEntries((['number', 'days'] as const).filter((k) => t.payload[k] !== undefined).map((k) => [k, t.payload[k] as string | number]));
  for (const r of rows) {
    await notify(sql, { userId: r.user_id, kind: a.kind as NoticeKind, subject: { type: a.subject_type, id: a.subject_id }, params: { run: t.run, by: t.author, ...extra } });
  }
  return rows.length;
}

/** What a failure means for the rule. Refused for want of a right: it stops. A broken rule: it stops. Anything else is tried again. */
function codeOf(err: unknown): 'NOT_ALLOWED' | 'BROKEN_RULE' | 'ERROR' {
  if (err instanceof BrokenRule) return 'BROKEN_RULE';
  if (pgCode(err) === '42501' || (err as { status?: number } | null)?.status === 403) return 'NOT_ALLOWED';
  return 'ERROR';
}

export type RunEnd = 'done' | 'skip' | 'stop' | 'nobody' | 'again' | 'failed' | 'stopped' | 'lost';

/** One run, from taken to over. `act` is the step; tests pass their own. */
export async function runOne(deps: Deps, companyId: string, t: Taken, act: typeof tell = tell): Promise<RunEnd> {
  const asWorker = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_worker', { companyId }, fn);
  try {
    if (!meets(t.match, t.conditions, t.fields, t.payload)) {
      await asWorker((sql) => sql.query(`select rules_skip($1::uuid, $2::uuid)`, [t.run, t.token]));
      return 'skip';
    }
    if (t.step?.kind !== 'tell') throw new BrokenRule('A step Axyon does not know');
    return await deps.db.run('axyon_rules', { companyId, userId: t.author, runId: t.run }, async (sql) => {
      const { rows } = await sql.query<{ v: 'go' | 'skip' | 'stop' }>(`select rules_begin($1::uuid, $2::uuid) as v`, [t.run, t.token]);
      if (rows[0]!.v !== 'go') return rows[0]!.v;
      const told = await act(sql, companyId, t);
      if (told > 0) await audit(sql, ruleActor(companyId, t.author), 'rule.ran', 'automation_rule', t.rule, { run: t.run, event: t.event, told });
      await sql.query(`select rules_finish($1::uuid, $2::uuid)`, [t.run, t.token]);
      return told > 0 ? 'done' : 'nobody';
    });
  } catch (err) {
    // Nothing of it was kept. If this can't be written either, its two minutes run out and it is taken again.
    return asWorker(async (sql) => (await sql.query<{ v: RunEnd }>(`select rules_failed($1::uuid, $2::uuid, $3) as v`, [t.run, t.token, codeOf(err)])).rows[0]!.v);
  }
}

/** The most one company's events, and runs, in one pass: so companies take turns. */
export const RULES_BATCH = 50;

export const rulesRunJob: JobSpec = {
  name: 'rules.run',
  everySeconds: 60,
  off: (deps) => !deps.rules,
  due: async (sql) => (await sql.query<{ id: string }>(`select rules_companies_due() as id`)).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId, _items, _inCompany, budget) => {
    const asWorker = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_worker', { companyId }, fn);
    await asWorker((sql) => sql.query(`select rules_dispatch($1::int)`, [RULES_BATCH]));
    let changed = 0;
    let errors = 0;
    for (let i = 0; i < RULES_BATCH && !budget.expired(); i++) {
      const taken = await asWorker(async (sql) => (await sql.query<{ t: Taken | null }>(`select rules_claim() as t`)).rows[0]?.t ?? null);
      if (!taken) break;
      const end = await runOne(deps, companyId, taken);
      if (end === 'done') changed += 1;
      if (end === 'again' || end === 'failed' || end === 'lost') errors += 1;
    }
    return { changed, errors };
  },
};

export const rulesScanJob: JobSpec = {
  name: 'rules.scan',
  everySeconds: 6 * 3600,
  leaseSeconds: 600,
  off: (deps) => !deps.rules,
  due: async (sql) => (await sql.query<{ id: string }>(`select rules_scan_companies() as id`)).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId) => {
    const n = await deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query<{ n: number }>(`select rules_scan($1::date) as n`, [kenyaDate(deps.now())])).rows[0]!.n);
    return { changed: n };
  },
};

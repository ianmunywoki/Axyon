import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { rulesRunJob, rulesScanJob } from '../src/services/rule-runner.js';
import { addDays, kenyaDate } from '../src/services/validate.js';
import { runJobBody } from '../src/worker.js';
import { line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/** What the tests of Rules share (migration 0066): a company with people in it, on a database migrated as production is, with rules switched on. */
export async function rulesKit(domain: string) {
  // The database's own clock judges leases, hours and days, so the app's starts beside it.
  const kit = await makeKit(Date.now(), { rules: true }, { ordinaryOwner: true });
  const A = await onboard(kit, `ian@${domain}`, 'Rules Ltd');
  const join = (name: string, role: string) => member(kit, A.companyId, `${name}@${domain}`, role);
  const accountant = await join('faith', 'Accountant');
  const pm = await join('peter', 'Project manager');
  const viewer = await join('vera', 'Viewer');
  const employee = await join('eve', 'Employee');
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
  const today = () => kenyaDate(new Date(kit.clock.ms));
  const client = (await A.c.post(`${A.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id as string;
  const roleId = async (name: string) => (await q<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [A.companyId, name]))[0]!.id;
  const ok = <T extends { status: number; body: unknown }>(r: T, status = 200): T['body'] => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };

  /** SQL as one of the app's roles, for one person of one company, in one transaction; undone unless `keep`. */
  async function as<T>(role: string, ctx: { person?: string | null; company?: string; run?: string; keep?: boolean; isolation?: string }, fn: (sql: typeof q) => Promise<T>): Promise<T> {
    await kit.pg.exec(ctx.isolation ? `begin isolation level ${ctx.isolation}` : 'begin');
    let done = false;
    try {
      await kit.pg.exec(`set local role ${role}`);
      await kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.run_id', $3, true)`, [ctx.company ?? A.companyId, ctx.person ?? '', ctx.run ?? '']);
      const v = await fn(q);
      done = ctx.keep === true;
      return v;
    } finally {
      await kit.pg.exec(done ? 'commit' : 'rollback');
    }
  }
  const refused = (role: string, ctx: Parameters<typeof as>[1], sql: string, params: unknown[] = []) => refusal(() => as(role, ctx, (x) => x(sql, params)));

  const rule = (over: Record<string, unknown> = {}) => ({ name: 'Tell Vera', trigger: 'invoice.issued', tell: { members: [viewer.id] }, ...over });
  /** A rule, written and switched on through the API. */
  async function makeRule(who: { c: typeof A.c }, over: Record<string, unknown> = {}, on = true): Promise<string> {
    // One person may change twenty rules a minute: the clock keeps up with a test that makes many.
    kit.clock.ms += 7_000;
    const r = ok(await who.c.post(`${A.base}/rules`, rule(over)), 201) as { id: string };
    if (on) ok(await who.c.post(`${A.base}/rules/${r.id}/on`));
    return r.id;
  }
  let n = 0;
  const invoice = async (over: Record<string, unknown> = {}, rate = 100_000) => {
    n += 1;
    return ok(await A.c.post(`${A.base}/invoices`, { clientId: client, issueDate: today(), termsDays: 14, lines: [line(`Support ${n}`, rate)], ...over }), 201) as { id: string; number: string; gross: number };
  };
  const pass = () => runJobBody(kit.deps, rulesRunJob);
  const scan = () => runJobBody(kit.deps, rulesScanJob);
  const notices = (user: string) => q<{ kind: string; subject_id: string; params: Record<string, unknown>; created_by: string }>(`select kind, subject_id, params, created_by from notices where user_id = $1 order by created_at, id`, [user]);
  const runs = (ruleId: string) => q<{ id: string; status: string; code: string | null; tries: number; told: number }>(`select id, status, code, tries, told from automation_runs where rule_id = $1 order by queued_at, id`, [ruleId]);
  const status = async (ruleId: string) => (await q<{ status: string; stopped_reason: string | null }>(`select status, stopped_reason from automation_rules where id = $1`, [ruleId]))[0]!;
  /** Take the next run, as the worker does, and leave it taken. */
  const take = () => as('axyon_worker', { keep: true }, async (x) => {
    await x(`select rules_dispatch(50)`);
    return (await x<{ t: Taken | null }>(`select rules_claim() as t`))[0]!.t;
  });
  /** No rules, runs or notices: a test starts from here. */
  const wipe = async () => {
    kit.clock.ms += 61_000;
    await kit.pg.exec(`set session_replication_role = replica; delete from notices; delete from automation_runs; delete from automation_events; delete from automation_rule_versions; delete from automation_rules; delete from automation_settings; set session_replication_role = origin`);
  };
  return { kit, A, accountant, pm, viewer, employee, client, q, as, refused, rule, makeRule, invoice, pass, scan, notices, runs, status, take, wipe, roleId, today, day: (d: number) => addDays(today(), d), ok, join, uuid: randomUUID };
}
export interface Taken { run: string; token: string; rule: string; author: string; event: string; type: string; payload: Record<string, unknown>; match: 'all' | 'any'; conditions: never[]; fields: never; module: string; step: { kind: string; members: string[]; roles: string[] } }
export type RulesKit = Awaited<ReturnType<typeof rulesKit>>;
export type { Kit };

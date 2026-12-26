import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOne, tell } from '../src/services/rule-runner.js';
import { line } from './gate2-kit.js';
import { rulesKit, type RulesKit } from './rules-kit.js';

/** Running rules (migration 0066): that a run is its author's at the moment it acts, every limit and stop, loops, and what fails. */
let k: RulesKit;
const TRANSIENT = Object.assign(new Error('gone'), { code: '40P01' });
beforeAll(async () => { k = await rulesKit('runner.co.ke'); }, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(async () => { await k.wipe(); });

const kinds = async (user: string) => (await k.notices(user)).map((n) => n.kind);
const ends = async (id: string) => (await k.runs(id)).map((r) => `${r.status} ${r.code ?? ''}`.trim()).sort();
/** Past the guards, as only a test may. */
const force = async (sql: string, params: unknown[] = []) => {
  await k.kit.pg.exec(`set session_replication_role = replica`);
  await k.q(sql, params);
  await k.kit.pg.exec(`set session_replication_role = origin`);
};
const without = async (person: string, module: string, action: string, fn: () => Promise<void>) => {
  const [r] = await k.q<{ r: string }>(`select role_id as r from memberships where user_id = $1`, [person]);
  await k.q(`delete from role_permissions where role_id = $1 and module = $2 and action = $3`, [r!.r, module, action]);
  try { await fn(); } finally { await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [k.A.companyId, r!.r, module, action]); }
};

describe('as its author, at the moment it runs', () => {
  for (const [module, action] of [['invoices', 'view'], ['automation', 'create']] as const) {
    it(`stops when its author has lost ${module}:${action} since; nobody is told what happened, and author and owner are told once`, async () => {
      const id = await k.makeRule(k.accountant);
      await k.invoice();
      await k.pass();
      expect(await kinds(k.viewer.id)).toEqual(['rule_invoice_issued']);
      await k.invoice();
      await k.invoice();
      await without(k.accountant.id, module, action, async () => { await k.pass(); await k.pass(); });
      expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: 'NOT_ALLOWED' });
      expect(await ends(id)).toEqual(['done', 'failed NOT_ALLOWED', 'skipped RULE_OFF']);
      expect(await kinds(k.viewer.id)).toEqual(['rule_invoice_issued']);
      expect([await kinds(k.accountant.id), await kinds(k.A.userId)]).toEqual([['rule_stopped'], ['rule_stopped']]);
      expect(await k.q(`select actor_id, via_kind, detail->>'reason' as reason, target_id from audit_log where action = 'rule.stopped' and target_id = $1`, [id])).toEqual([{ actor_id: null, via_kind: 'automation', reason: 'NOT_ALLOWED', target_id: id }]);
      // It has its right back, and its rule waits for them to switch it on.
      await k.invoice();
      await k.pass();
      expect(await kinds(k.viewer.id)).toHaveLength(1);
      expect(k.ok(await k.accountant.c.post(`${k.A.base}/rules/${id}/on`))).toMatchObject({ status: 'on', stoppedReason: null });
    });
  }

  it('someone taken out has their rules stopped in that transaction, by the API and by SQL, and is told nothing themselves', async () => {
    const [one, two] = [await k.join('gone1', 'Accountant'), await k.join('gone2', 'Accountant')];
    const [a, b] = [await k.makeRule(one, { tell: { members: [two.id] } }), await k.makeRule(two)];
    const kept = await k.makeRule(k.accountant);
    await k.invoice();
    k.ok(await k.A.c.req('DELETE', `${k.A.base}/team/members/${one.id}`));
    expect(await k.status(a)).toEqual({ status: 'stopped', stopped_reason: 'AUTHOR_LEFT' });
    await k.as('axyon_app', { person: k.A.userId, keep: true }, async (q) => {
      await q(`update memberships set status = 'removed' where user_id = $1`, [two.id]);
      expect(await q(`select status, stopped_reason from automation_rules where id = $1`, [b])).toEqual([{ status: 'stopped', stopped_reason: 'AUTHOR_LEFT' }]);
    });
    await k.pass();
    expect([await kinds(one.id), await kinds(two.id)]).toEqual([[], []]);
    // The owner hears of each.
    expect((await k.notices(k.A.userId)).map((n) => [n.kind, n.subject_id]).sort()).toEqual([['rule_stopped', a], ['rule_stopped', b]].sort());
    expect(await k.status(kept)).toMatchObject({ status: 'on' });
    // Taken back, a rule stays stopped: nobody else can switch on what is not theirs.
    expect((await k.A.c.post(`${k.A.base}/rules/${a}/on`)).status).toBe(403);
    // Someone with a rule is never deleted outright: the rule names them.
    await expect(k.q(`delete from memberships where user_id = $1`, [two.id])).rejects.toMatchObject({ code: '23503' });
  });

  it('telling can go wrong and the stop still holds; someone whose time here runs out stops too', async () => {
    const temp = await k.join('temp', 'Accountant');
    const id = await k.makeRule(temp);
    await k.kit.pg.exec(`create function no_news() returns trigger language plpgsql as $$ begin raise exception 'no news today' using errcode = '23514'; end $$; create trigger notices_broken before insert on notices for each row when (new.kind = 'rule_stopped') execute function no_news()`);
    try {
      await force(`update memberships set expires_at = now() - interval '1 second' where user_id = $1`, [temp.id]);
      // (Set past the trigger that would have stopped it: found at the next run.)
      await k.invoice();
      await k.pass();
      expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: 'AUTHOR_LEFT' });
      expect(await kinds(k.A.userId)).toEqual([]);
    } finally {
      await k.kit.pg.exec(`drop trigger notices_broken on notices; drop function no_news()`);
    }
    const again = await k.join('temp2', 'Accountant');
    const other = await k.makeRule(again);
    await k.q(`update memberships set expires_at = now() - interval '1 second' where user_id = $1`, [again.id]);
    expect(await k.status(other)).toEqual({ status: 'stopped', stopped_reason: 'AUTHOR_LEFT' });
  });

  it('each way a rule ends itself is written down from the rules role, though its run is over', async () => {
    // Must 7a, for every reason rules_begin() stops with.
    const stopsWith = async (reason: string, before: () => Promise<void>, after: () => Promise<void> = async () => undefined) => {
      await k.wipe();
      const id = await k.makeRule(k.accountant, { tell: { roles: [await k.roleId('Viewer')] } });
      await k.invoice();
      await k.take().then(async (t) => {
        await before();
        await k.as('axyon_rules', { person: k.accountant.id, run: t!.run, keep: true }, async (q) => expect((await q<{ v: string }>(`select rules_begin($1, $2) as v`, [t!.run, t!.token]))[0]!.v, reason).toBe('stop'));
      });
      await after();
      expect(await k.status(id), reason).toEqual({ status: 'stopped', stopped_reason: reason });
      expect(await k.q(`select via_kind, detail->>'reason' as reason from audit_log where action = 'rule.stopped' and target_id = $1`, [id]), reason).toEqual([{ via_kind: 'automation', reason }]);
    };
    const [r] = await k.q<{ r: string }>(`select role_id as r from memberships where user_id = $1`, [k.accountant.id]);
    await stopsWith('NOT_ALLOWED', async () => { await k.q(`delete from role_permissions where role_id = $1 and module = 'automation'`, [r!.r]); }, async () => { await k.q(`insert into role_permissions (company_id, role_id, module, action) select $1, $2, 'automation', a from unnest(array['view', 'create']) a`, [k.A.companyId, r!.r]); });
    await stopsWith('AUTHOR_LEFT', () => force(`update memberships set status = 'removed' where user_id = $1`, [k.accountant.id]), () => force(`update memberships set status = 'active' where user_id = $1`, [k.accountant.id]));
    const crowd = Array.from({ length: 20 }, () => k.uuid());
    await stopsWith('TOO_MANY', async () => {
      const role = await k.roleId('Viewer');
      for (const u of crowd) { await k.q(`insert into users (id, email, display_name) values ($1, $2, 'Crowd')`, [u, `${u}@crowd.test`]); await k.q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [k.A.companyId, u, role]); }
    }, () => force(`update memberships set status = 'removed' where user_id = any($1::uuid[])`, [crowd]));
    for (const [reason, col, unit] of [['HOUR_LIMIT', 'hour_full', 'hour'], ['DAY_LIMIT', 'day_full', 'day']] as const) {
      await stopsWith(reason, async () => {
        const at = unit === 'hour' ? `date_trunc('hour', now()) - interval '1 hour'` : `date_trunc('day', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi' - interval '1 day'`;
        await force(`update automation_rules set ${col} = 2, ${col}_at = ${at}`);
        await fill(unit === 'hour' ? 60 : 500, unit === 'day');
      });
    }
    expect((await k.notices(k.accountant.id)).length).toBeGreaterThan(0);
  });
});

/** That many runs that acted, this hour: of the one rule there is, or of another in the company. */
async function fill(n: number, ofAnother = false) {
  const [r] = await k.q<{ id: string }>(`select id from automation_rules limit 1`);
  await k.kit.pg.exec(`set session_replication_role = replica`);
  const rule = ofAnother ? k.uuid() : r!.id;
  await k.q(`with e as (insert into automation_events (company_id, type, subject_type, subject_id, payload, dealt_with_at, outcome) select $1, 'invoice.issued', 'invoice', gen_random_uuid(), '{}', now(), 'sent' from generate_series(1, $4::int) returning id)
             insert into automation_runs (company_id, rule_id, version, event_id, author_id, status, told, finished_at) select $1, $2, 1, e.id, $3, 'done', 1, now() from e`, [k.A.companyId, rule, k.accountant.id, n]);
  await k.kit.pg.exec(`set session_replication_role = origin`);
}

describe('limits', () => {
  for (const [code, n, another] of [['HOUR_LIMIT', 60, false], ['DAY_LIMIT', 500, true]] as const) {
    it(`${n}: one under runs; at it the rule waits and says so once, and three in a row stop it`, async () => {
      const id = await k.makeRule(k.accountant);
      await fill(n - 1, another);
      await k.invoice();
      await k.pass();
      expect(await kinds(k.viewer.id)).toEqual(['rule_invoice_issued']);
      await k.invoice();
      await k.invoice();
      await k.pass();
      expect((await ends(id)).filter((e) => e.startsWith('skipped'))).toEqual([`skipped ${code}`, `skipped ${code}`]);
      expect(await k.status(id)).toMatchObject({ status: 'on' });
      expect([await kinds(k.accountant.id), await kinds(k.A.userId)]).toEqual([['rule_held'], ['rule_held']]);
      const col = code === 'HOUR_LIMIT' ? 'hour_full' : 'day_full';
      const back = code === 'HOUR_LIMIT' ? '1 hour' : '1 day';
      // Read, and held once more the same day: not said again.
      await force(`update notices set read_at = now() where kind = 'rule_held'`);
      await k.invoice();
      await k.pass();
      expect(await kinds(k.accountant.id)).toEqual(['rule_held']);
      // The window before counted too, but not one with a gap between.
      await force(`update automation_rules set ${col}_at = ${col}_at - interval '${back}' * 2, ${col} = 2`);
      await k.invoice();
      await k.pass();
      expect(await k.status(id)).toMatchObject({ status: 'on' });
      await force(`update automation_rules set ${col}_at = ${col}_at - interval '${back}', ${col} = 2`);
      await k.invoice();
      await k.pass();
      expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: code });
      // Told of the limit once in the day, however many it held.
      expect(await kinds(k.accountant.id)).toEqual(['rule_held', 'rule_stopped']);
    });
  }

  it('the same record and rule: once in an hour', async () => {
    const { A } = k;
    const id = await k.makeRule(A, { trigger: 'deal.moved', tell: { members: [k.pm.id] } });
    const stages = k.ok(await A.c.get(`${A.base}/crm/stages`)) as { id: string }[];
    const deal = k.ok(await A.c.post(`${A.base}/crm/deals`, { title: 'Fibre', clientId: k.client, value: 5_000_000, stageId: stages[0]!.id }), 201) as { id: string };
    for (const s of [1, 2, 3]) k.ok(await A.c.post(`${A.base}/crm/deals/${deal.id}/move`, { stageId: stages[s]!.id }));
    await k.pass();
    expect(await ends(id)).toEqual(['done', 'skipped LATELY', 'skipped LATELY']);
    await force(`update automation_runs set finished_at = finished_at - interval '61 minutes'`);
    k.ok(await A.c.post(`${A.base}/crm/deals/${deal.id}/move`, { stageId: stages[1]!.id }));
    await k.pass();
    expect(await kinds(k.pm.id)).toHaveLength(2);
  });

  it('one person who has had fifty is left out, told so once, and the others hear; the rule stays on', async () => {
    const id = await k.makeRule(k.accountant, { tell: { members: [k.viewer.id, k.A.userId, k.accountant.id] } });
    await force(`insert into notices (company_id, user_id, kind, params) select $1, $2, 'rule_invoice_paid', jsonb_build_object('run', gen_random_uuid()) from generate_series(1, 49)`, [k.A.companyId, k.viewer.id]);
    await k.invoice();
    await k.pass();
    expect((await kinds(k.viewer.id)).slice(49)).toEqual(expect.arrayContaining(['rule_invoice_issued', 'rules_full']));
    await k.invoice();
    await k.pass();
    expect((await kinds(k.viewer.id))).toHaveLength(51);
    // One of the fifty is a day old: there is room for one more, and being full is not said twice in a day.
    await force(`update notices set created_at = now() - interval '25 hours' where id = (select id from notices where user_id = $1 and kind = 'rule_invoice_paid' limit 1)`, [k.viewer.id]);
    await k.invoice();
    await k.pass();
    expect((await kinds(k.viewer.id)).filter((x) => x !== 'rule_invoice_paid').sort()).toEqual(['rule_invoice_issued', 'rule_invoice_issued', 'rules_full']);
    expect((await k.runs(id)).map((r) => [r.status, r.told]).sort()).toEqual([['done', 2], ['done', 3], ['done', 3]]);
    expect(await k.status(id)).toMatchObject({ status: 'on' });
  });

  it('nobody left to tell is said, and is no fault of the rule', async () => {
    // Named, and not allowed to see invoices.
    const id = await k.makeRule(k.accountant, { tell: { members: [k.employee.id, k.pm.id] } });
    for (let i = 0; i < 6; i++) await k.invoice();
    await k.pass();
    expect(await ends(id)).toEqual(Array(6).fill('skipped NOBODY_TO_TELL'));
    expect([await k.notices(k.employee.id), await k.notices(k.pm.id), await k.status(id)]).toEqual([[], [], { status: 'on', stopped_reason: null }]);
  });

  it('a thousand of one kind waiting: no more of it are written, other kinds are, and the invoice is issued all the same (review, A-L1)', async () => {
    await k.makeRule(k.accountant);
    await k.makeRule(k.A, { trigger: 'request.opened' });
    await force(`insert into automation_events (company_id, type, subject_type, subject_id, payload) select $1, 'invoice.issued', 'invoice', gen_random_uuid(), '{}' from generate_series(1, 999)`, [k.A.companyId]);
    await k.invoice();
    await k.invoice();
    expect(await k.q(`select count(*)::int as n from automation_events`)).toEqual([{ n: 1000 }]);
    k.ok(await k.A.c.post(`${k.A.base}/desk/requests`, { subject: 'Printer', clientId: k.client, priority: 'high' }), 201);
    expect(await k.q(`select type, count(*)::int as n from automation_events group by 1 order by 1`)).toEqual([{ type: 'invoice.issued', n: 1000 }, { type: 'request.opened', n: 1 }]);
  });
});

describe('rules that set rules off', () => {
  /** A step only a test has: it moves a deal on, from inside the run, as a later part's step will. */
  const mover = async (deal: string, stages: string[]) => {
    await k.kit.pg.exec(`create or replace function test_move(p_deal uuid, p_stage uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin update crm_deals set stage_id = p_stage where id = p_deal; end $$; alter function test_move(uuid, uuid) owner to axyon_owner; grant execute on function test_move(uuid, uuid) to axyon_rules`);
    let n = 0;
    return (async (sql, companyId, t) => {
      n += 1;
      await sql.query(`select test_move($1::uuid, $2::uuid)`, [deal, stages[1 + (n % 3)]]);
      return tell(sql, companyId, t);
    }) as typeof tell;
  };
  const set = async (rules: number) => {
    const { A } = k;
    const stages = (k.ok(await A.c.get(`${A.base}/crm/stages`)) as { id: string }[]).map((s) => s.id);
    const deal = (k.ok(await A.c.post(`${A.base}/crm/deals`, { title: 'Loop', clientId: k.client, value: 100, stageId: stages[0] }), 201) as { id: string }).id;
    const ids: string[] = [];
    for (let i = 0; i < rules; i++) ids.push(await k.makeRule(A, { trigger: 'deal.moved', name: `R${i}`, tell: { members: [k.pm.id] } }));
    k.ok(await A.c.post(`${A.base}/crm/deals/${deal}/move`, { stageId: stages[1] }));
    const act = await mover(deal, stages);
    /** Everything there is to do, until there is nothing: the guard of once an hour set aside, so only the path holds. */
    const drain = async () => {
      let acted = 0;
      for (let i = 0; i < 400; i++) {
        const t = await k.take();
        if (!t) return acted;
        if (await runOne(k.kit.deps, A.companyId, t, act) === 'done') acted += 1;
        await force(`update automation_runs set finished_at = finished_at - interval '2 hours' where finished_at > now() - interval '1 hour'`);
      }
      throw new Error('it never ends');
    };
    return { ids, drain };
  };
  it('a rule is never set off by what it did itself', async () => {
    const { ids, drain } = await set(1);
    expect(await drain()).toBe(1);
    expect(await ends(ids[0]!)).toEqual(['done']);
    expect(await k.q(`select outcome, cardinality(path) as n from automation_events order by cardinality(path)`)).toEqual([{ outcome: 'sent', n: 0 }, { outcome: 'nobody', n: 1 }]);
  });
  it('two that set each other off end, and so does a chain of five: the fourth step is too deep', async () => {
    const two = await set(2);
    // Each once from the first move, and once from the other's.
    expect(await two.drain()).toBe(4);
    await k.wipe();
    const five = await set(5);
    await five.drain();
    // Every one ran and ended. (After fifty notices the person they tell is left out: the limit holds here too.)
    expect(await k.q(`select count(*)::int as n from automation_runs where status in ('done', 'skipped')`)).toEqual([{ n: 5 + 5 * 4 + 5 * 4 * 3 + 5 * 4 * 3 * 2 }]);
    expect(await kinds(k.pm.id)).toHaveLength(51);
    const [deepest] = await k.q<{ d: number; deep: number }>(`select max(cardinality(path))::int as d, count(*) filter (where outcome = 'too_deep')::int as deep from automation_events`);
    expect(deepest).toEqual({ d: 4, deep: 120 });
  }, 120_000);
  it('through the system’s own work the chain begins again, and once an hour holds it', async () => {
    const { ids } = await set(1);
    await k.pass();
    // desk_watch, a payment provider: no run is named, so no path. The same record is still not told twice.
    const [d] = await k.q<{ subject_id: string }>(`select subject_id from automation_events`);
    await force(`update crm_deals set updated_at = now() where id = $1`, [d!.subject_id]);
    await k.q(`update crm_deals set stage_id = (select id from crm_stages where name = 'Negotiation') where id = $1`, [d!.subject_id]);
    await k.pass();
    expect(await ends(ids[0]!)).toEqual(['done', 'skipped LATELY']);
  });
});

describe('what happened', () => {
  it('is written only while a rule waits for it, and says no name', async () => {
    await k.invoice();
    expect(await k.q(`select 1 from automation_events`)).toEqual([]);
    const id = await k.makeRule(k.accountant);
    const inv = await k.invoice();
    const [e] = await k.q<{ payload: object }>(`select payload from automation_events`);
    expect(e!.payload).toEqual({ number: inv.number, amount: inv.gross, currency: 'KES', client: k.client, due: k.day(14) });
    k.ok(await k.accountant.c.post(`${k.A.base}/rules/${id}/off`));
    await k.invoice();
    expect(await k.q(`select 1 from automation_events`)).toHaveLength(1);
    await k.pass();
    expect(await k.q(`select outcome from automation_events`)).toEqual([{ outcome: 'nobody' }]);
  });
  it('can never stop what it notes: with the noting broken, everything is still done, and the log says which and no more', async () => {
    const { A } = k;
    for (const t of ['invoice.issued', 'invoice.paid', 'quote.declined', 'bill.recorded', 'deal.moved', 'request.opened']) await k.makeRule(A, { trigger: t });
    const [def] = await k.q<{ d: string }>(`select pg_get_functiondef('rule_event(uuid,text,text,uuid,jsonb,integer,date)'::regprocedure) as d`);
    await k.kit.pg.exec(`create or replace function rule_event(p_company uuid, p_type text, p_subject_type text, p_subject uuid, p_payload jsonb, p_days int, p_fits_on date) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin raise exception 'Jaribio Clinic owes 1,160' using errcode = '22P02'; end $$`);
    const said: string[] = [];
    const listen = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const inv = await k.invoice();
      k.ok(await A.c.post(`${A.base}/invoices/${inv.id}/receipts`, { date: k.today(), channel: 'bank', amount: inv.gross, reference: `FT B${Date.now()}`, requestKey: k.uuid() }), 201);
      const quote = k.ok(await A.c.post(`${A.base}/quotes`, { clientId: k.client, issueDate: k.today(), lines: [line('x', 100)] }), 201) as { id: string };
      k.ok(await A.c.post(`${A.base}/quotes/${quote.id}/response`, { accept: false }));
      k.ok(await A.c.post(`${A.base}/desk/requests`, { subject: 'Printer' }), 201);
      const stages = k.ok(await A.c.get(`${A.base}/crm/stages`)) as { id: string }[];
      const deal = k.ok(await A.c.post(`${A.base}/crm/deals`, { title: 'x', clientId: k.client, value: 1, stageId: stages[0]!.id }), 201) as { id: string };
      k.ok(await A.c.post(`${A.base}/crm/deals/${deal.id}/move`, { stageId: stages[1]!.id }));
      await k.kit.pg.exec('begin');
      await k.kit.pg.query(`update invoices set status = 'paid' where false`, [], { onNotice: (n) => said.push(n.message ?? '') });
      await k.kit.pg.exec('rollback');
    } finally {
      listen.mockRestore();
      await k.kit.pg.exec(def!.d);
    }
    expect(await k.q(`select 1 from automation_events`)).toEqual([]);
    expect(said.join()).not.toContain('Jaribio');
    // Each of the five holds its whole body in a block that catches everything, and says a kind and a code.
    for (const f of ['invoice', 'quote', 'bill', 'deal', 'ticket']) {
      const [src] = await k.q<{ s: string }>(`select prosrc as s from pg_proc where proname = $1`, [`note_${f}_event`]);
      expect(src!.s.trim(), f).toMatch(/^begin\s+perform rule_event\([\s\S]*\);\s+return null;\s+exception when others then\s+raise warning 'Axyon: an event for rules was not noted \(\w+, %\)', sqlstate;\s+return null;\s+end$/);
    }
  });
  it('is dealt with within a day or not at all, and a rule never reaches back to before it was on', async () => {
    const id = await k.makeRule(k.accountant);
    await k.invoice();
    await k.invoice();
    await force(`update automation_events set happened_at = now() - interval '24 hours 1 minute' where id = (select id from automation_events limit 1)`);
    await k.makeRule(k.A, { name: 'Later', tell: { members: [k.accountant.id] } });
    await k.pass();
    expect((await k.q<{ outcome: string }>(`select outcome from automation_events order by happened_at`)).map((e) => e.outcome)).toEqual(['too_late', 'sent']);
    expect(await ends(id)).toEqual(['done']);
    expect(await k.notices(k.accountant.id)).toEqual([]);
  });
  it('the daily look: once for each record, from the day it was switched on, and up to a week late', async () => {
    const { A } = k;
    const late = await k.invoice({ issueDate: k.day(-40), termsDays: 0 });
    const id = await k.makeRule(k.accountant, { trigger: 'invoice.overdue', days: 3 });
    // Long late already when it was switched on; comes to three days late today; tomorrow; and paid.
    const today = await k.invoice({ issueDate: k.day(-3), termsDays: 0 });
    const soon = await k.invoice({ issueDate: k.day(-2), termsDays: 0 });
    const paid = await k.invoice({ issueDate: k.day(-3), termsDays: 0 });
    k.ok(await A.c.post(`${A.base}/invoices/${paid.id}/receipts`, { date: k.today(), channel: 'bank', amount: paid.gross, reference: `FT P${Date.now()}`, requestKey: k.uuid() }), 201);
    await k.scan();
    await k.scan();
    await k.pass();
    expect((await k.notices(k.viewer.id)).map((n) => n.subject_id)).toEqual([today.id]);
    // The server was off for three days: what came meanwhile is found, once.
    k.kit.clock.ms += 3 * 86_400_000;
    await k.scan();
    await k.scan();
    k.kit.clock.ms -= 3 * 86_400_000;
    await k.pass();
    expect((await k.notices(k.viewer.id)).map((n) => n.subject_id).sort()).toEqual([today.id, soon.id].sort());
    expect((await k.notices(k.viewer.id)).some((n) => n.subject_id === late.id)).toBe(false);
    // Another rule for as many days, switched on later, isn't given an old day.
    await force(`update automation_rules set switched_on_at = now() + interval '2 days' where id = $1`, [id]);
    await force(`delete from automation_events; `);
    await k.scan();
    expect(await k.q(`select 1 from automation_events`)).toEqual([]);
  });
});

describe('when something fails', () => {
  const t0 = async () => { const id = await k.makeRule(k.accountant); await k.invoice(); return { id, t: (await k.take())! }; };
  const soon = () => force(`update automation_runs set next_at = now(), lease_until = case when lease_until is not null then now() end`);

  it('part way through: nothing of it is kept, and it is tried again after a minute and after five, then given up', async () => {
    const { id, t } = await t0();
    const half: typeof tell = async (sql, c, x) => { await tell(sql, c, x); throw TRANSIENT; };
    expect(await runOne(k.kit.deps, k.A.companyId, t, half)).toBe('again');
    expect([await kinds(k.viewer.id), await k.runs(id)]).toMatchObject([[], [{ status: 'queued', tries: 1 }]]);
    const wait = async () => (await k.q<{ s: number }>(`select round(extract(epoch from next_at - now()))::int as s from automation_runs`))[0]!.s;
    expect(await wait()).toBeGreaterThan(50);
    expect(await wait()).toBeLessThanOrEqual(60);
    expect(await k.take()).toBeNull();
    await soon();
    expect(await runOne(k.kit.deps, k.A.companyId, (await k.take())!, half)).toBe('again');
    expect(await wait()).toBeGreaterThan(290);
    await soon();
    expect(await runOne(k.kit.deps, k.A.companyId, (await k.take())!, half)).toBe('failed');
    expect(await ends(id)).toEqual(['failed ERROR']);
    expect([await k.status(id), await kinds(k.viewer.id), await k.q(`select 1 from audit_log where action = 'rule.ran' and target_id = $1`, [id])]).toEqual([{ status: 'on', stopped_reason: null }, [], []]);
  });

  it('five in a row stop the rule; one that worked between starts the count again', async () => {
    const id = await k.makeRule(k.accountant);
    const history = (list: string[]) => force(`with x as (select s, n from unnest($3::text[]) with ordinality as u(s, n)), e as (insert into automation_events (id, company_id, type, subject_type, subject_id, payload, dealt_with_at, outcome) select ('00000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, $1, 'invoice.issued', 'invoice', gen_random_uuid(), '{}', now(), 'sent' from x)
      insert into automation_runs (company_id, rule_id, version, event_id, author_id, status, code, finished_at) select $1, $2, 1, ('00000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, $4, s, case s when 'failed' then 'ERROR' end, now() - interval '1 day' + n * interval '1 minute' from x`, [k.A.companyId, id, list, k.accountant.id]);
    const failOnce = async () => { await k.invoice(); for (let i = 0; i < 3; i++) { await soon(); await runOne(k.kit.deps, k.A.companyId, (await k.take())!, async () => { throw TRANSIENT; }); } };
    await history(['failed', 'done', 'failed', 'failed', 'failed']);
    await failOnce();
    expect(await k.status(id)).toMatchObject({ status: 'on' });
    await failOnce();
    expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: 'KEEPS_FAILING' });
    expect(await kinds(k.accountant.id)).toEqual(['rule_stopped']);
  });

  it('refused for want of a right, or a rule that makes no sense: it stops at once, and is never tried again', async () => {
    for (const [err, reason] of [[Object.assign(new Error('no'), { code: '42501' }), 'NOT_ALLOWED'], [Object.assign(new Error('no'), { status: 403 }), 'NOT_ALLOWED']] as const) {
      await k.wipe();
      const { id, t } = await t0();
      expect(await runOne(k.kit.deps, k.A.companyId, t, async () => { throw err; })).toBe('stopped');
      expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: reason });
    }
    await k.wipe();
    const { id, t } = await t0();
    expect(await runOne(k.kit.deps, k.A.companyId, { ...t, conditions: [{ field: 'x', op: 'is', value: 1 }] as never })).toBe('stopped');
    expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: 'BROKEN_RULE' });
    // The backstop's own codes say that Axyon slipped, not that the author lost a right.
    await k.wipe();
    const again = await t0();
    expect(await runOne(k.kit.deps, k.A.companyId, again.t, async (sql) => { await sql.query(`insert into notices (company_id, user_id, kind) values ($1, $2, 'rule_invoice_issued')`, [k.A.companyId, k.pm.id]); return 1; })).toBe('again');
    expect(await k.status(again.id)).toMatchObject({ status: 'on' });
  });

  it('a runner that dies: the run is taken again after its two minutes, and what the first one then tries is refused', async () => {
    const { id, t } = await t0();
    expect(await k.take()).toBeNull();
    await soon();
    // Its time is up, though nobody has taken the run again yet: it may be begun by whoever takes it next, not by this one.
    expect(await k.refused('axyon_rules', { person: t.author, run: t.run }, `select rules_begin($1, $2)`, [t.run, t.token])).toMatchObject({ code: 'P0066', message: expect.stringMatching(/not yours to begin/) });
    // Nor can one without the run's token of now say that it is over.
    expect(await k.as('axyon_worker', {}, (q) => q(`select rules_skip($1, $2) as mine`, [t.run, k.uuid()]))).toEqual([{ mine: false }]);
    expect(await k.as('axyon_worker', {}, (q) => q(`select rules_skip($1, $2) as mine`, [t.run, t.token]))).toEqual([{ mine: true }]);
    const second = (await k.take())!;
    expect(second.run).toBe(t.run);
    expect(second.token).not.toBe(t.token);
    expect(await runOne(k.kit.deps, k.A.companyId, t)).toBe('lost');
    expect(await kinds(k.viewer.id)).toEqual([]);
    expect(await runOne(k.kit.deps, k.A.companyId, second)).toBe('done');
    // It died after it was done: nothing opens with that token any more.
    expect(await runOne(k.kit.deps, k.A.companyId, second)).toBe('lost');
    expect(await kinds(k.viewer.id)).toEqual(['rule_invoice_issued']);
    expect(await ends(id)).toEqual(['done']);
  });

  it('three that died one after another: given up as lost', async () => {
    const { id } = await t0();
    for (let i = 0; i < 2; i++) { await soon(); expect(await k.take()).not.toBeNull(); }
    await soon();
    expect(await k.take()).toBeNull();
    expect(await ends(id)).toEqual(['failed LOST']);
  });

  it('what waits ends with the switch itself, before any runner looks', async () => {
    for (const [path, who, code] of [['off', k.accountant, 'RULE_OFF'], ['', k.A, 'PAUSED']] as const) {
      await k.wipe();
      const id = await k.makeRule(k.accountant);
      await k.invoice();
      await k.as('axyon_worker', { keep: true }, (q) => q(`select rules_dispatch(50)`));
      expect(await ends(id)).toEqual(['queued']);
      k.ok(await who.c.post(path ? `${k.A.base}/rules/${id}/off` : `${k.A.base}/rules/pause`));
      expect(await ends(id), code).toEqual([`skipped ${code}`]);
    }
  });

  it('changed, or switched off, while it waited or was taken: it does nothing', async () => {
    for (const how of ['off', 'changed', 'paused'] as const) {
      await k.wipe();
      const { id, t } = await t0();
      if (how === 'off') k.ok(await k.accountant.c.post(`${k.A.base}/rules/${id}/off`));
      if (how === 'changed') { k.ok(await k.accountant.c.put(`${k.A.base}/rules/${id}`, { ...k.rule({ name: 'Again' }), version: 1 })); k.ok(await k.accountant.c.post(`${k.A.base}/rules/${id}/on`)); }
      if (how === 'paused') k.ok(await k.A.c.post(`${k.A.base}/rules/pause`));
      expect(await runOne(k.kit.deps, k.A.companyId, t)).toBe('skip');
      expect(await ends(id)).toEqual([how === 'paused' ? 'skipped PAUSED' : 'skipped RULE_OFF']);
      expect(await k.notices(k.viewer.id)).toEqual([]);
    }
  });

  it('not in a transaction with one old picture of the data', async () => {
    const { t } = await t0();
    await k.kit.pg.exec('begin isolation level repeatable read');
    try {
      await k.kit.pg.exec('set local role axyon_rules');
      await k.q(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.run_id', $3, true)`, [k.A.companyId, k.accountant.id, t.run]);
      await expect(k.q(`select rules_begin($1, $2)`, [t.run, t.token])).rejects.toMatchObject({ code: '0A000' });
    } finally { await k.kit.pg.exec('rollback'); }
  });
});

describe('companies take turns', () => {
  it('whoever was served longest ago goes first, and a busy one gives way after its fifty', async () => {
    const { onboard } = await import('./gate2-kit.js');
    const B = await onboard(k.kit, 'ian@turns.co.ke', 'Turns Ltd');
    await k.makeRule(k.accountant);
    k.ok(await B.c.post(`${B.base}/rules/${(k.ok(await B.c.post(`${B.base}/rules`, k.rule({ trigger: 'request.opened', tell: { members: [B.userId] } })), 201) as { id: string }).id}/on`));
    await force(`insert into automation_events (company_id, type, subject_type, subject_id, payload, happened_at) select $1, 'invoice.issued', 'invoice', gen_random_uuid(), '{}', now() + interval '1 second' from generate_series(1, 1000)`, [k.A.companyId]);
    k.ok(await B.c.post(`${B.base}/desk/requests`, { subject: 'Printer' }), 201);
    // The busy one first in the list, as if it had waited longer.
    await force(`insert into automation_settings (company_id, served_at) values ($1, now() - interval '2 hours'), ($2, now() - interval '1 hour') on conflict (company_id) do update set served_at = excluded.served_at`, [k.A.companyId, B.companyId]);
    const order = async () => (await k.as('axyon_worker', {}, (q) => q<{ id: string }>(`select rules_companies_due() as id`))).map((r) => r.id);
    expect(await order()).toEqual([k.A.companyId, B.companyId]);
    await k.pass();
    expect(await k.q(`select count(*)::int as n from automation_events where company_id = $1 and dealt_with_at is not null`, [k.A.companyId])).toEqual([{ n: 50 }]);
    expect((await k.notices(B.userId)).map((n) => n.kind)).toEqual(['rule_request_opened']);
    k.ok(await B.c.post(`${B.base}/desk/requests`, { subject: 'Printer again' }), 201);
    expect(await order()).toEqual([k.A.companyId, B.companyId]);
    await force(`update automation_settings set served_at = now() where company_id = $1`, [k.A.companyId]);
    expect(await order()).toEqual([B.companyId, k.A.companyId]);
  }, 60_000);
});

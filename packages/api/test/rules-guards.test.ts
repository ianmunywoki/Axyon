import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rulesKit, type RulesKit } from './rules-kit.js';

/** Rules held by the database, past the API: plain SQL as the app's own role (migration 0066). */
let k: RulesKit;
let partner: Awaited<ReturnType<RulesKit['join']>>;
/** automation:create and nothing else of rules: sees and changes only their own. */
let own: Awaited<ReturnType<RulesKit['join']>>;
/** automation:admin's opposite number: may change everyone's, may not make one. */
let editor: Awaited<ReturnType<RulesKit['join']>>;
beforeAll(async () => {
  k = await rulesKit('guards.co.ke');
  partner = await k.join('pat', 'Owner');
  for (const [name, grants] of [['Own only', ['automation:create', 'invoices:view']], ['Changes all', ['automation:edit', 'invoices:view']]] as const) {
    const id = k.uuid();
    await k.q(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [id, k.A.companyId, name]);
    for (const g of grants) await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, split_part($3, ':', 1), split_part($3, ':', 2))`, [k.A.companyId, id, g]);
  }
  own = await k.join('olive', 'Own only');
  editor = await k.join('ed', 'Changes all');
}, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(async () => { await k.wipe(); });

const app = (person: string | null, sql: string, params: unknown[] = []) => k.refused('axyon_app', { person }, sql, params);
const step = (over: object = {}) => JSON.stringify([{ kind: 'tell', members: [k.viewer.id], roles: [], ...over }]);
const VERSION = `insert into automation_rule_versions (rule_id, version, company_id, name, trigger_type, trigger_days, conditions, steps, created_by) values ($1, $2, $3, 'By hand', $4, $5, $6::jsonb, $7::jsonb, $8)`;
/** A rule and its first version by SQL, at commit too. */
const write = (person: string, over: { author?: string; by?: string; trigger?: string; days?: number | null; conditions?: unknown; steps?: string; version?: number; writer?: string } = {}) => k.refused('axyon_app', { person }, `select 1`).then(async () => {
  try {
    await k.as('axyon_app', { person }, async (q) => {
      const id = k.uuid();
      await q(`insert into automation_rules (id, company_id, author_id, created_by) values ($1, $2, $3, $4)`, [id, k.A.companyId, over.author ?? person, over.by ?? person]);
      await q(VERSION, [id, over.version ?? 1, k.A.companyId, over.trigger ?? 'invoice.issued', over.days ?? null, JSON.stringify(over.conditions ?? []), over.steps ?? step(), over.writer ?? person]);
      await q('set constraints all immediate');
    });
    return null;
  } catch (err) { return { code: (err as { code: string }).code, message: (err as Error).message }; }
});

describe('writing one', () => {
  it('as oneself, allowed to, about what one may see', async () => {
    expect(await write(k.accountant.id)).toBeNull();
    for (const [what, r] of Object.entries({
      'a viewer': await write(k.viewer.id), 'an employee': await write(k.employee.id), 'who may only change': await write(editor.id),
      'in the owner’s name': await write(k.accountant.id, { author: k.A.userId }), 'made by the owner': await write(k.accountant.id, { by: k.A.userId }), 'its version by the owner': await write(k.accountant.id, { writer: k.A.userId }),
      // By someone who may change everyone's as well: the version alone would not stop them.
      'by the owner, in another’s name': await write(k.A.userId, { author: k.accountant.id }), 'by the owner, made by another': await write(k.A.userId, { by: k.accountant.id }),
      'of what they can’t see': await write(k.pm.id), 'at a second version': await write(k.accountant.id, { version: 2 }),
    })) expect(r?.code, what).toBe('42501');
    expect((await app(null, `insert into automation_rules (company_id, author_id, created_by) values ($1, $2, $2)`, [k.A.companyId, k.A.userId]))?.code).toBe('42501');
    // A rule with no version is no rule.
    expect((await k.refused('axyon_app', { person: k.accountant.id }, `with r as (insert into automation_rules (company_id, author_id, created_by) values ($1, $2, $2) returning 1) select 1 from r`, [k.A.companyId, k.accountant.id]))).toBeNull();
    await expect(k.as('axyon_app', { person: k.accountant.id }, async (q) => {
      await q(`insert into automation_rules (company_id, author_id, created_by) values ($1, $2, $2)`, [k.A.companyId, k.accountant.id]);
      await q('set constraints all immediate');
    })).rejects.toMatchObject({ code: '23503' });
    // Another company's: the row policy.
    expect((await app(k.A.userId, `insert into automation_rules (company_id, author_id, created_by) values ($1, $2, $2)`, [k.uuid(), k.A.userId]))?.code).toMatch(/42501|23503/);
  });

  it('holds nothing Axyon doesn’t have: no other step, field, comparison or value', async () => {
    const someone = k.uuid();
    const cond = (field: string, op: string, value: unknown) => ({ conditions: [{ field, op, value }] });
    const bad: Record<string, Parameters<typeof write>[1]> = {
      'another step': { steps: JSON.stringify([{ kind: 'pay', members: [k.viewer.id], roles: [] }]) }, 'two steps': { steps: JSON.stringify([...JSON.parse(step()), ...JSON.parse(step())]) }, 'no step': { steps: '[]' }, 'not a list': { steps: '{}' },
      'one key more': { steps: step({ then: 'pay' }) }, 'nobody': { steps: step({ members: [] }) }, 'not an id': { steps: step({ members: ['everyone'] }) }, 'twenty-one': { steps: step({ members: Array.from({ length: 21 }, () => k.viewer.id) }) },
      'someone who isn’t here': { steps: step({ members: [someone] }) }, 'a role that isn’t': { steps: step({ members: [], roles: [someone] }) },
      'days where there are none': { days: 3 }, 'no days': { trigger: 'invoice.overdue' }, 'too many': { trigger: 'invoice.overdue', days: 181 },
      'another field': cond('supplier', 'is', someone), 'another comparison': cond('amount', 'contains', 1), 'another kind of value': cond('amount', 'is', '1'), 'below nothing': cond('amount', 'is', -1), 'part of a cent': cond('amount', 'is', 1.5),
      'an unknown code': { trigger: 'request.opened', ...cond('priority', 'is', 'asap') }, 'an empty list': cond('client', 'one_of', []), 'a value for “empty”': cond('client', 'is_empty', 1), 'a condition with more to it': { conditions: [{ field: 'amount', op: 'is', value: 1, sql: 'x' }] },
      'words': { conditions: ['amount > 1'] }, 'eleven': { conditions: Array.from({ length: 11 }, () => ({ field: 'amount', op: 'is', value: 1 })) },
    };
    for (const [what, over] of Object.entries(bad)) expect((await write(k.A.userId, over))?.code, what).toBe('23514');
    expect((await write(k.A.userId, { trigger: 'invoice.deleted' }))?.code).toMatch(/42501|23503|23514/);
    expect(await write(k.A.userId, { conditions: [{ field: 'client', op: 'one_of', value: [k.client] }, { field: 'due', op: 'more_than', value: '2026-01-01' }, { field: 'client', op: 'is_empty', value: null }] })).toBeNull();
    // Names of up to 120 letters, one line, none hidden.
    for (const name of ['', 'x'.repeat(121), 'a\nb', 'a\u202eb']) expect((await app(k.A.userId, `insert into automation_rule_versions (rule_id, version, company_id, name, trigger_type, steps, created_by) select $1, 1, $2, $3, 'invoice.issued', $4::jsonb, $5`, [k.uuid(), k.A.companyId, name, step(), k.A.userId]))?.code).toMatch(/23514|42501/);
  });
});

describe('changing one', () => {
  const next = async (person: string, id: string, set = `version = version + 1, author_id = '${person}'`, from = 2) => {
    try {
      await k.as('axyon_app', { person }, async (q) => {
        await q(VERSION, [id, from, k.A.companyId, 'invoice.issued', null, '[]', step(), person]);
        const r = await q(`update automation_rules set ${set} where id = $1 returning status, author_id`, [id]);
        if (!r.length) throw Object.assign(new Error('no row'), { code: 'NONE' });
        await q('set constraints all immediate');
        expect(r[0]).toMatchObject({ status: 'off', author_id: person });
      });
      return null;
    } catch (err) { return (err as { code: string }).code ?? (err as Error).message; }
  };
  it('makes one its author, always, and switches it off', async () => {
    const id = await k.makeRule(k.accountant);
    expect(await next(k.accountant.id, id)).toBeNull();
    expect(await next(partner.id, id)).toBeNull();
    expect(await next(editor.id, id)).toBeNull();
    for (const who of [k.pm, own, k.viewer, k.employee]) expect(await next(who.id, id), who.id).toBe('42501');
    // Not in another's name, not keeping the first author, not skipping a version, not staying on.
    expect(await next(partner.id, id, `version = version + 1`)).toBe('42501');
    expect(await next(partner.id, id, `version = version + 1, author_id = '${k.accountant.id}'`)).toBe('42501');
    expect(await next(partner.id, id, `version = version + 2, author_id = '${partner.id}'`)).toBe('42501');
    expect(await next(partner.id, id, `version = version + 1, author_id = '${partner.id}', status = 'on'`)).toBeNull();
    expect(await next(partner.id, id, undefined, 3)).toBe('42501');
  });
  it('is not done to the author, the version or the past by themselves', async () => {
    const id = await k.makeRule(k.accountant);
    for (const [set, code] of [[`author_id = '${k.A.userId}'`, '42501'], [`version = 1`, '42501'], [`version = 2`, '42501'], [`status = 'stopped'`, '42501'], [`status = 'gone'`, '42501'], [`switched_on_at = now()`, '42501'], [`stopped_reason = null`, '42501'], [`trigger_type = 'bill.recorded'`, '42501'], [`created_by = '${k.A.userId}'`, '42501'], [`hour_full = 0`, '42501']] as const) {
      expect((await app(k.A.userId, `update automation_rules set ${set} where id = $1`, [id]))?.code, set).toBe(code);
    }
    for (const sql of [`delete from automation_rules`, `delete from automation_rule_versions`, `update automation_rule_versions set name = 'x'`, `truncate automation_rules cascade`, `delete from automation_runs`, `update automation_runs set status = 'done'`, `delete from automation_events`, `update automation_events set outcome = null`,
      `insert into automation_runs (company_id, rule_id, version, event_id, author_id) values ('${k.A.companyId}', '${id}', 1, '${id}', '${k.A.userId}')`,
      `insert into automation_events (company_id, type, subject_type, subject_id, payload) values ('${k.A.companyId}', 'invoice.issued', 'invoice', '${id}', '{}')`,
      `insert into automation_triggers (type, module, subject_type, notice_kind, outsider, fields) values ('a.b', 'invoices', 'x', 'mail_failed', false, '{}')`, `update automation_triggers set module = 'documents'`]) {
      expect((await app(k.A.userId, sql))?.message, sql).toMatch(/permission denied/);
    }
    // Not even by the schema's owner by accident.
    for (const sql of [`truncate automation_runs cascade`, `delete from automation_rules`, `update automation_rule_versions set name = 'x'`]) await expect(k.q(sql), sql).rejects.toThrow(/not allowed/);
  });
  it('by “on conflict” too', async () => {
    const id = await k.makeRule(k.accountant);
    expect((await app(k.pm.id, `insert into automation_rules (id, company_id, author_id, created_by) values ($1, $2, $3, $3) on conflict (id) do update set status = 'off'`, [id, k.A.companyId, k.pm.id]))?.code).toBe('42501');
    expect((await app(k.A.userId, `insert into automation_rules (id, company_id, author_id, created_by) values ($1, $2, $3, $3) on conflict (id) do update set author_id = excluded.author_id`, [id, k.A.companyId, k.A.userId]))?.code).toBe('42501');
  });
});

describe('on, off and paused', () => {
  it('on: its author alone, allowed to make rules and to see what it waits for', async () => {
    const id = await k.makeRule(k.accountant, {}, false);
    const on = `update automation_rules set status = 'on' where id = $1`;
    for (const who of [k.A.userId, partner.id, editor.id, k.pm.id]) expect((await app(who, on, [id]))?.code, who).toBe('42501');
    // Someone who may not see it changes no row.
    expect(await k.as('axyon_app', { person: k.viewer.id }, (q) => q(`${on} returning 1`, [id]))).toEqual([]);
    expect(await k.status(id)).toMatchObject({ status: 'off' });
    expect(await app(k.accountant.id, on, [id])).toBeNull();
    const [r] = await k.q<{ r: string }>(`select role_id as r from memberships where user_id = $1`, [k.accountant.id]);
    for (const [m, a] of [['invoices', 'view'], ['automation', 'create']] as const) {
      await k.q(`delete from role_permissions where role_id = $1 and module = $2 and action = $3`, [r!.r, m, a]);
      expect((await app(k.accountant.id, on, [id]))?.code, m).toBe('42501');
      await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [k.A.companyId, r!.r, m, a]);
    }
    // The twenty-sixth, whoever has the others.
    for (let i = 0; i < 25; i++) await k.makeRule(i % 2 ? k.A : k.pm, i % 2 ? {} : { trigger: 'deal.moved' });
    expect(await app(k.accountant.id, on, [id])).toMatchObject({ code: 'P0066' });
  });
  it('off: its author, automation:edit or automation:admin', async () => {
    const id = await k.makeRule(k.accountant);
    const off = `update automation_rules set status = 'off' where id = $1`;
    expect((await app(k.pm.id, off, [id]))?.code).toBe('42501');
    expect((await app(null, off, [id]))?.code ?? 'nothing').toMatch(/nothing|42501/);
    for (const who of [k.accountant.id, k.A.userId, partner.id, editor.id]) expect(await app(who, off, [id])).toBeNull();
    // Someone who sees only their own doesn't find it.
    expect(await k.as('axyon_app', { person: own.id }, (q) => q(`${off} returning 1`, [id]))).toEqual([]);
    expect(await k.as('axyon_app', { person: own.id }, (q) => q(`select 1 from automation_rules union all select 1 from automation_rule_versions union all select 1 from automation_runs`))).toEqual([]);
  });
  it('paused: automation:admin, in their own name; nothing else in that row is anyone’s', async () => {
    const pause = `insert into automation_settings (company_id, all_paused) values ('${k.A.companyId}', true) on conflict (company_id) do update set all_paused = true`;
    for (const who of [k.accountant.id, editor.id, k.viewer.id, null]) expect((await app(who, pause))?.code, String(who)).toBe('42501');
    await k.as('axyon_app', { person: partner.id, keep: true }, (q) => q(pause));
    expect(await k.q(`select all_paused, changed_by from automation_settings`)).toEqual([{ all_paused: true, changed_by: partner.id }]);
    for (const who of [k.accountant.id, editor.id, null]) expect((await app(who, `update automation_settings set all_paused = false`))?.code).toBe('42501');
    expect((await app(partner.id, `update automation_settings set served_at = null`))?.message).toMatch(/permission denied/);
    const id = await k.makeRule(k.accountant, {}, false);
    expect(await app(k.accountant.id, `update automation_rules set status = 'on' where id = $1`, [id])).toMatchObject({ code: 'P0066' });
  });
});

describe('another company', () => {
  it('sees, writes and names nothing of this one', async () => {
    const { onboard } = await import('./gate2-kit.js');
    const B = await onboard(k.kit, 'ian@guards-b.co.ke', 'Guards B Ltd');
    const id = await k.makeRule(k.A);
    await k.invoice();
    await k.pass();
    const b = <T>(sql: string, params: unknown[] = []) => k.as('axyon_app', { person: B.userId, company: B.companyId }, (q) => q<T>(sql, params));
    for (const t of ['automation_rules', 'automation_rule_versions', 'automation_settings']) expect(await b(`select 1 from ${t}`), t).toEqual([]);
    expect(await b(`select id from automation_runs`)).toEqual([]);
    expect(await b(`select id from automation_events`)).toEqual([]);
    expect(await b(`update automation_rules set status = 'off' where id = $1 returning 1`, [id])).toEqual([]);
    const role = await k.roleId('Accountant');
    await expect(b(`insert into automation_rule_versions (rule_id, version, company_id, name, trigger_type, steps, created_by) values ($1, 2, $2, 'x', 'invoice.issued', $3::jsonb, $4)`, [id, B.companyId, step(), B.userId])).rejects.toMatchObject({ code: '42501' });
    // Its people and roles can't be told by a rule of the other.
    k.kit.clock.ms += 61_000;
    for (const tell of [{ members: [k.viewer.id] }, { roles: [role] }]) expect((await B.c.post(`${B.base}/rules`, k.rule({ tell }))).status).toBe(400);
    expect((await B.c.post(`${B.base}/rules`, k.rule({ tell: { members: [B.userId] }, conditions: [{ field: 'client', op: 'is', value: k.client }] }))).status).toBe(400);
  });
});

describe('someone who sees only their own', () => {
  it('reads no rule, version or run of another’s, by SQL', async () => {
    const theirs = await k.makeRule(k.accountant);
    const mine = await k.makeRule(own);
    await k.invoice();
    await k.pass();
    const seen = (t: string, col: string) => k.as('axyon_app', { person: own.id }, (q) => q<{ id: string }>(`select distinct ${col} as id from ${t}`)).then((r) => r.map((x) => x.id));
    expect([await seen('automation_rules', 'id'), await seen('automation_rule_versions', 'rule_id'), await seen('automation_runs', 'rule_id')]).toEqual([[mine], [mine], [mine]]);
    expect((await k.runs(theirs)).length).toBe(1);
  });
});

describe('a version left hanging (review, A-L2)', () => {
  it('can’t be: it is written with the change that moves its rule to it, or not at all', async () => {
    const id = await k.makeRule(k.accountant);
    for (const who of [k.A.userId, k.accountant.id]) {
      await expect(k.as('axyon_app', { person: who, keep: true }, (q) => q(`insert into automation_rule_versions (rule_id, version, company_id, name, trigger_type, steps, created_by) values ($1, 2, $2, 'Left', 'invoice.issued', $3::jsonb, $4)`, [id, k.A.companyId, step(), who])), who).rejects.toMatchObject({ code: '23514' });
    }
    expect(k.ok(await k.accountant.c.put(`${k.A.base}/rules/${id}`, { ...k.rule({ name: 'Still hers' }), version: 1 }))).toMatchObject({ version: 2, name: 'Still hers' });
  });
});

describe('a transaction with one old picture of the data (review, A-L5)', () => {
  it('changes no rule: how many are on is counted from what others have just done', async () => {
    const id = await k.makeRule(k.accountant, {}, false);
    for (const level of ['repeatable read', 'serializable']) {
      expect(await k.refused('axyon_app', { person: k.accountant.id, isolation: level }, `update automation_rules set status = 'on' where id = $1`, [id]), level).toMatchObject({ code: '0A000' });
    }
  });
});

describe('handing a rule on', () => {
  it('is refused in the statement that switches it on, so nobody finds a running rule in their name', async () => {
    const id = await k.makeRule(k.accountant, {}, false);
    expect(await app(k.accountant.id, `update automation_rules set status = 'on', author_id = $2 where id = $1`, [id, k.A.userId])).toMatchObject({ code: '42501' });
  });
});

describe('whoever runs the server', () => {
  const doc = readFileSync(new URL('../../../docs/DEPLOY.md', import.meta.url), 'utf8');
  it('pauses every company with the statement of docs/DEPLOY.md, as the schema’s owner', async () => {
    const id = await k.makeRule(k.accountant);
    await k.invoice();
    const statement = doc.slice(doc.indexOf('-- pause-every-company')).split('```')[0]!;
    await k.kit.pg.exec(`set session authorization axyon_owner`);
    try { await k.kit.pg.exec(statement); } finally { await k.kit.pg.exec(`set session authorization postgres`); }
    expect((await k.A.c.get(`${k.A.base}/rules`)).body).toMatchObject({ paused: true });
    await k.invoice();
    await k.pass();
    expect(await k.notices(k.viewer.id)).toEqual([]);
    expect(await k.status(id)).toMatchObject({ status: 'on' });
    expect((await k.q(`select 1 from automation_events where dealt_with_at is null`))).toEqual([]);
  });

  it('stops them all at once by taking the role’s rights: the run is refused, and the rule stops and says so', async () => {
    const id = await k.makeRule(k.accountant);
    await k.invoice();
    const block = doc.slice(doc.indexOf('revoke insert on notices from axyon_rules;')).split('```')[0]!;
    await k.kit.pg.exec(block);
    try { await k.pass(); } finally {
      await k.kit.pg.exec(`grant insert (id, company_id, user_id, kind, subject_type, subject_id, params) on notices to axyon_rules;
        grant execute on function rules_begin(uuid, uuid), rules_finish(uuid, uuid), rule_notices_lately(uuid) to axyon_rules`);
    }
    expect(await k.status(id)).toEqual({ status: 'stopped', stopped_reason: 'NOT_ALLOWED' });
    expect([(await k.notices(k.viewer.id)).length, (await k.notices(k.accountant.id)).map((n) => n.kind)]).toEqual([0, ['rule_stopped']]);
  });

  it('as the schema’s owner sees no rule, run or event but inside the functions here', async () => {
    await k.makeRule(k.accountant);
    await k.invoice();
    await k.pass();
    await k.kit.pg.exec(`set session authorization axyon_owner`);
    try {
      for (const t of ['automation_rules', 'automation_rule_versions', 'automation_events', 'automation_runs', 'automation_settings', 'notices']) expect(await k.q(`select 1 from ${t}`), t).toEqual([]);
    } finally { await k.kit.pg.exec(`set session authorization postgres`); }
  });
});

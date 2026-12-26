import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rulesKit, type RulesKit, type Taken } from './rules-kit.js';

/**
 * What a rule may never do, held by the database and not by the code that runs it (part AU-1): the rules
 * role's rights, read from the catalogue, are exactly the few it needs; and with the company's owner as the
 * author, in the middle of a real run, every other thing is refused.
 */
let k: RulesKit;
beforeAll(async () => { k = await rulesKit('never.co.ke'); }, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(async () => { await k.wipe(); });

/** All the role holds: by table, right and column. A step that comes later adds its own line here, read by its reviewer. */
const HOLDS = [
  'automation_events SELECT company_id,id,path,payload,subject_id,subject_type,type',
  'automation_rule_versions SELECT company_id,rule_id,steps,trigger_days,trigger_type,version',
  'automation_runs SELECT author_id,company_id,event_id,id,rule_id,status,tries,version',
  'automation_triggers SELECT *',
  'memberships SELECT *',
  'notice_kinds SELECT *',
  'notices INSERT company_id,id,kind,params,subject_id,subject_type,user_id',
  'role_permissions SELECT *',
];
/** Never written by a rule, in this part or a later one. */
const NEVER = ['journal_entries', 'journal_lines', 'journal_requests', 'invoices', 'credit_notes', 'receipts', 'bills', 'bill_payments', 'arrivals', 'arrival_allocations', 'arrival_decisions', 'payment_attempts', 'provider_settlements',
  'client_credits', 'client_credit_uses', 'petty_cash_vouchers', 'petty_cash_movements', 'expense_claims', 'pay_runs', 'pay_run_items', 'pay_run_lines', 'payroll_payments', 'employees', 'employee_pay', 'leave_requests',
  'purchase_orders', 'stock_counts', 'stock_movements', 'fixed_assets', 'asset_disposals', 'depreciation_runs', 'accounts', 'period_locks', 'month_end_steps', 'account_reviews',
  'outbound_messages', 'mail_settings', 'document_links', 'payment_settings', 'etims_settings', 'etims_submissions', 'money_accounts', 'company_branding', 'companies', 'clients', 'client_contacts', 'suppliers',
  'roles', 'role_permissions', 'memberships', 'invitations', 'users', 'approval_limits', 'approval_limit_changes', 'masked_fields', 'fx_rates', 'company_currencies',
  'automation_rules', 'automation_rule_versions', 'automation_events', 'automation_runs', 'automation_settings', 'automation_triggers', 'worker_jobs', 'worker_runs', 'notice_kinds', 'message_kinds', 'activity_events', 'document_events'];

describe('the rights of the rules role, from the catalogue', () => {
  it('are exactly these', async () => {
    const rows = await k.q<{ t: string; p: string; c: string }>(
      `select c.relname as t, p.p, case when has_table_privilege('axyon_rules', c.oid, p.p) then '*' else
              (select string_agg(a.attname, ',' order by a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and has_column_privilege('axyon_rules', c.oid, a.attnum, p.p)) end as c
         from pg_class c cross join unnest(array['SELECT', 'INSERT', 'UPDATE']) as p(p)
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_any_column_privilege('axyon_rules', c.oid, p.p) order by 1, 2`);
    expect(rows.map((r) => `${r.t} ${r.p} ${r.c}`)).toEqual(HOLDS);
    // Nothing to remove, empty, count with, or reach through everyone's rights.
    expect(await k.q(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
                        and (has_table_privilege('axyon_rules', c.oid, 'DELETE') or has_table_privilege('axyon_rules', c.oid, 'TRUNCATE') or has_table_privilege('axyon_rules', c.oid, 'TRIGGER') or has_table_privilege('axyon_rules', c.oid, 'REFERENCES'))`)).toEqual([]);
    expect(await k.q(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and (has_sequence_privilege('axyon_rules', c.oid, 'USAGE') or has_sequence_privilege('axyon_rules', c.oid, 'SELECT') or has_sequence_privilege('axyon_rules', c.oid, 'UPDATE'))`)).toEqual([]);
    expect(await k.q(`select c.relname from pg_class c, aclexplode(c.relacl) a where c.relnamespace = 'public'::regnamespace and a.grantee = 0`)).toEqual([]);
    expect(await k.q(`select 1 where has_schema_privilege('axyon_rules', 'public', 'CREATE') or has_database_privilege('axyon_rules', current_database(), 'CREATE')`)).toEqual([]);
  });
  it('write none of the tables on the “never” list, which are all really there', async () => {
    const there = await k.q<{ t: string }>(`select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname = any($1::text[])`, [NEVER]);
    expect(NEVER.filter((t) => !there.some((x) => x.t === t))).toEqual([]);
    const writes = HOLDS.filter((h) => !h.includes(' SELECT ')).map((h) => h.split(' ')[0]!);
    expect(writes.filter((t) => NEVER.includes(t))).toEqual([]);
  });
  it('call four functions that run with their owner’s rights, and no other, granted or left open to everyone', async () => {
    const may = await k.q<{ f: string }>(`select p.oid::regprocedure::text as f from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('axyon_rules', p.oid, 'execute') order by 1`);
    expect(may.map((r) => r.f)).toEqual(['app_rules_live()', 'rule_notices_lately(uuid)', 'rules_begin(uuid,uuid)', 'rules_finish(uuid,uuid)']);
    // Everything 0065 and 0066 made that runs with its owner's rights was taken from everyone.
    expect(await k.q(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.proname ~ 'rule|note_' and has_function_privilege('public', p.oid, 'execute')`)).toEqual([]);
    for (const [role, n] of [['axyon_app', 0], ['axyon_public', 0], ['axyon_auth', 0], ['axyon_provisioner', 0]] as const) {
      expect(await k.q(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and p.proname ~ 'rule' and has_function_privilege($1, p.oid, 'execute')`, [role]), role).toHaveLength(n);
    }
  });
  it('are nobody else’s: no role is a member of it, and it is a member of none', async () => {
    expect(await k.q(`select 1 from pg_auth_members where 'axyon_rules'::regrole in (member, roleid)`)).toEqual([]);
    expect(await k.q(`select rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'axyon_rules'`)).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false }]);
  });
});

describe('in the middle of a real run, with the company’s owner as its author', () => {
  let t: Taken;
  let ruleId: string;
  beforeEach(async () => {
    ruleId = await k.makeRule(k.A, { tell: { members: [k.viewer.id, k.employee.id] } });
    await k.invoice();
    t = (await k.take())!;
  });
  /** Each statement in its own begun run, undone. */
  const during = (sql: string, params: unknown[] = []) => k.refused('axyon_rules', { person: k.A.userId, run: t.run }, `select 1`, []).then(() => k.as('axyon_rules', { person: k.A.userId, run: t.run }, async (q) => {
    expect((await q<{ v: string }>(`select rules_begin($1, $2) as v`, [t.run, t.token]))[0]!.v).toBe('go');
    try { await q(sql, params); return null; } catch (err) { return { code: (err as { code: string }).code, message: (err as Error).message, detail: (err as { detail?: string }).detail }; }
  }));
  const tell = (over: { user?: string; kind?: string; type?: string; subject?: string; params?: object } = {}) => {
    const subject = over.subject ?? null;
    return during(`insert into notices (company_id, user_id, kind, subject_type, subject_id, params)
      select $1, $2, $3, $4, coalesce($5::uuid, e.subject_id), coalesce($6::jsonb, jsonb_build_object('run', $7::text, 'by', $8::text, 'number', e.payload->>'number')) from automation_events e where e.id = $9`,
    [k.A.companyId, over.user ?? k.viewer.id, over.kind ?? 'rule_invoice_issued', over.type ?? 'invoice', subject, over.params ? JSON.stringify(over.params) : null, t.run, k.A.userId, t.event]);
  };

  it('writes to no table but one, whatever the statement', async () => {
    const tables = await k.q<{ t: string }>(`select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname <> 'notices' order by 1`);
    expect(tables.length).toBeGreaterThan(110);
    const open: string[] = [];
    await k.as('axyon_rules', { person: k.A.userId, run: t.run }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      for (const x of tables) {
        for (const s of [`insert into ${x.t} default values`, `delete from ${x.t}`]) {
          await k.kit.pg.exec('savepoint s');
          try { await q(s); open.push(s); } catch (err) { if (!/^permission denied for table/.test((err as Error).message)) open.push(`${s}: ${(err as Error).message}`); }
          await k.kit.pg.exec('rollback to s');
        }
        const [col] = await k.q<{ c: string }>(`select attname as c from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attidentity = '' and attgenerated = '' order by attnum limit 1`, [x.t]);
        await k.kit.pg.exec('savepoint s');
        try { await q(`update ${x.t} set ${col!.c} = ${col!.c}`); open.push(`update ${x.t}`); } catch (err) { if (!/^permission denied for table/.test((err as Error).message)) open.push(`update ${x.t}: ${(err as Error).message}`); }
        await k.kit.pg.exec('rollback to s');
      }
    });
    expect(open).toEqual([]);
  }, 60_000);

  it('posts, approves, pays, sends and changes nobody’s rights: each by name', async () => {
    const c = k.A.companyId;
    const o = k.A.userId;
    const tries: [string, string, unknown[]][] = [
      ['a journal', `insert into journal_entries (company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, 999, current_date, 'x', 'journal', 'x', $2)`, [c, o]],
      ['a payment received', `insert into receipts (company_id, invoice_id, receipt_date, channel, amount_minor, match_kind, journal_entry_id, created_by) select $1, id, current_date, 'bank', 1, 'part', journal_entry_id, $2 from invoices limit 1`, [c, o]],
      ['paying a bill', `update bills set status = 'paid'`, []],
      ['approving a journal', `update journal_requests set status = 'approved'`, []],
      ['an email', `insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, 'statement', 'a@b.co', 'x', 'x', 'queued')`, [c]],
      ['a client link', `insert into document_links (company_id, doc_type, created_by) values ($1, 'invoice', $2)`, [c, o]],
      ['a grant', `insert into role_permissions (company_id, role_id, module, action) select company_id, role_id, 'users', 'admin' from memberships where user_id = $1`, [k.employee.id]],
      ['a role given', `update memberships set role_id = (select role_id from memberships where user_id = $1) where user_id = $2`, [o, k.employee.id]],
      ['an invitation', `insert into invitations (company_id, email, invited_by) values ($1, 'a@b.co', $2)`, [c, o]],
      ['a limit', `insert into approval_limits (company_id, key, amount_minor) values ($1, 'journal', 1)`, [c]],
      ['a rule', `update automation_rules set status = 'on'`, []],
      ['the pause', `update automation_settings set all_paused = false`, []],
      ['another run', `update automation_runs set status = 'queued'`, []],
      ['an event', `insert into automation_events (company_id, type, subject_type, subject_id, payload) values ($1, 'invoice.paid', 'invoice', $2, '{}')`, [c, o]],
      ['an email through the worker’s function', `select mail_claim(now(), $1, '{}')`, [t.token]],
      ['an event through the database’s', `select rule_event($1, 'invoice.paid', 'invoice', $2, '{}', null, null)`, [c, o]],
      ['another run, taken', `select rules_claim()`, []],
      ['stopping a rule', `select rules_stop($1, $2, 'NOT_ALLOWED', null)`, [c, ruleId]],
      ['a client’s name', `select name from clients`, []], ['an invoice', `select * from invoices`, []], ['somebody’s pay', `select * from employee_pay`, []], ['a password', `select * from user_credentials`, []],
      ['the token', `select token from automation_runs`, []],
    ];
    for (const [what, sql, params] of tries) expect(await during(sql, params), what).toMatchObject({ code: '42501', message: expect.stringMatching(/^permission denied/) });
    expect((await k.as('axyon_rules', { person: o, run: t.run }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      return q(`select app_can('journals', 'create') as j, app_can('automation', 'view') as a, app_rules_live() as live`);
    }))).toEqual([{ j: false, a: false, live: true }]);
    // Nor is it the owner, whoever wrote the rule: a plain no, since an error would read as "its author lost a right" and stop it.
    expect(await k.as('axyon_rules', { person: o, run: t.run }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      return q(`select app_is_company_owner() as owner, app_is_brand_keeper(app_company_id()) as brand`);
    })).toEqual([{ owner: false, brand: false }]);
  });

  it('writes nothing in the audit log: the database does, once, as the run ends, with a count of its own (review, A-L3)', async () => {
    const line = `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1, $2, $3, 'automation_rule', $4, $5::jsonb)`;
    const with_ = (action: string, told: unknown) => [k.A.companyId, k.A.userId, action, ruleId, JSON.stringify({ run: t.run, event: t.event, told })];
    expect(await during(line, with_('rule.ran', 1))).toMatchObject({ code: '42501', message: expect.stringMatching(/^permission denied/) });
    // Were the right given by a slip, the log refuses the role still, whatever the line.
    await k.kit.pg.exec(`grant insert on audit_log to axyon_rules`);
    try {
      for (const action of ['rule.ran', 'rule.stopped', 'bill.approved']) expect(await during(line, with_(action, 999_999)), action).toMatchObject({ code: '42501', message: expect.stringMatching(/writes nothing in the log itself/) });
    } finally {
      await k.kit.pg.exec(`revoke insert on audit_log from axyon_rules`);
    }
    await k.as('axyon_rules', { person: k.A.userId, run: t.run, keep: true }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      await q(`insert into notices (company_id, user_id, kind, subject_type, subject_id, params) select $1, $2, 'rule_invoice_issued', 'invoice', e.subject_id, jsonb_build_object('run', $3::text, 'by', $4::text, 'number', e.payload->>'number') from automation_events e where e.id = $5`, [k.A.companyId, k.viewer.id, t.run, k.A.userId, t.event]);
      // Another's token doesn't end it.
      await q('savepoint s');
      await expect(q(`select rules_finish($1, $2)`, [t.run, k.uuid()])).rejects.toMatchObject({ code: 'P0066', message: expect.stringMatching(/not yours to end/) });
      await q('rollback to s');
      expect(await q(`select rules_finish($1, $2) as n`, [t.run, t.token])).toEqual([{ n: 1 }]);
    });
    expect(await k.q(`select actor_id, via_kind, via_id, detail from audit_log where action = 'rule.ran' and target_id = $1`, [ruleId])).toEqual([{ actor_id: k.A.userId, via_kind: 'automation', via_id: t.run, detail: { run: t.run, event: t.event, told: 1 } }]);
  });

  it('raises no notice of another kind, with or without a run, and whoever is set or nobody (review, A-M1)', async () => {
    const kinds = (await k.q<{ kind: string }>(`select kind from notice_kinds where not is_run_notice(kind) order by 1`)).map((r) => r.kind);
    expect(kinds.length).toBeGreaterThan(9);
    const one = `insert into notices (company_id, user_id, kind, subject_type, subject_id, params) values ($1, $2, $3, 'invoice', gen_random_uuid(), '{}')`;
    const open: string[] = [];
    for (const kind of kinds) {
      for (const [what, ctx] of Object.entries({ nobody: {}, 'nobody, with a run named': { run: t.run }, 'its author': { person: k.A.userId, run: t.run } })) {
        if (!(await k.refused('axyon_rules', ctx, one, [k.A.companyId, k.A.userId, kind]))) open.push(`${kind}: ${what}`);
      }
      if (await during(one, [k.A.companyId, k.A.userId, kind]) === null) open.push(`${kind}: while one runs`);
    }
    // And in the middle of one, with the person taken away.
    await k.as('axyon_rules', { person: k.A.userId, run: t.run }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      await q(`select set_config('app.user_id', '', true)`);
      for (const kind of [...kinds, 'rule_invoice_issued']) {
        await q('savepoint s');
        await q(one, [k.A.companyId, k.A.userId, kind]).then(() => open.push(`${kind}: the person taken away`), () => undefined);
        await q('rollback to s');
      }
    });
    expect(open).toEqual([]);
  });

  it('tells only whom its step names, who may see the record, what happened, in its own words, once', async () => {
    expect(await tell()).toBeNull();
    // A company's employee is named, and may not see invoices.
    expect(await tell({ user: k.employee.id })).toMatchObject({ code: 'P0066', detail: 'MAY_NOT_SEE' });
    expect(await tell({ user: k.accountant.id })).toMatchObject({ code: 'P0066', detail: 'NOT_NAMED' });
    const own = { code: 'P0066', detail: 'NOT_ITS_OWN' };
    expect(await tell({ kind: 'rule_bill_recorded' })).toMatchObject(own);
    expect(await tell({ subject: k.client })).toMatchObject(own);
    expect(await tell({ params: { run: t.run, by: k.accountant.id, number: 'INV-1' } })).toMatchObject(own);
    expect(await tell({ params: { run: t.run, by: k.A.userId, number: 'Call 0700000000' } })).not.toBeNull();
    // A kind that is not a rule's: only the database raises those, or the person themselves by doing something.
    for (const kind of ['rule_stopped', 'rule_held', 'mail_failed', 'request_assigned']) expect(await tell({ kind }), kind).toMatchObject({ code: '42501' });
    // The fifty-first in a day.
    await k.kit.pg.exec(`set session_replication_role = replica`);
    await k.q(`insert into notices (company_id, user_id, kind, params) select $1, $2, 'rule_invoice_paid', jsonb_build_object('run', gen_random_uuid()) from generate_series(1, 50)`, [k.A.companyId, k.viewer.id]);
    await k.kit.pg.exec(`set session_replication_role = origin`);
    expect(await tell()).toMatchObject({ code: 'P0066', detail: 'PERSON_LIMIT' });
    // And no person writes one by hand.
    expect(await k.refused('axyon_app', { person: k.A.userId }, `insert into notices (company_id, user_id, kind) values ($1, $2, 'rule_invoice_issued')`, [k.A.companyId, k.viewer.id])).toMatchObject({ code: '42501', message: expect.stringMatching(/Only a rule raises/) });
    expect(await k.refused('axyon_app', { person: null }, `insert into notices (company_id, user_id, kind) values ($1, $2, 'rule_invoice_issued')`, [k.A.companyId, k.viewer.id])).toMatchObject({ code: '42501' });
  });
});

describe('without a run that is under way', () => {
  it('that role writes nothing: knowing the run, its author and even its token opens nothing in another transaction', async () => {
    await k.makeRule(k.A);
    await k.invoice();
    const t = (await k.take())!;
    const ctx = { person: k.A.userId, run: t.run };
    const notice = [`insert into notices (company_id, user_id, kind) values ($1, $2, 'rule_invoice_issued')`, [k.A.companyId, k.viewer.id]] as const;
    const none = async (what: string) => {
      expect(await k.refused('axyon_rules', ctx, notice[0], [...notice[1]]), what).toMatchObject({ code: 'P0066' });
      expect(await k.refused('axyon_rules', ctx, `select rules_finish($1, $2)`, [t.run, t.token]), what).toMatchObject({ code: 'P0066' });
      expect(await k.refused('axyon_rules', ctx, `select rule_notices_lately($1)`, [k.viewer.id]), what).toMatchObject({ code: 'P0066' });
    };
    await none('taken, not begun');
    // Begun and left so by a transaction that is over: as a second connection would find it.
    await k.as('axyon_rules', { ...ctx, keep: true }, async (q) => { expect((await q<{ v: string }>(`select rules_begin($1, $2) as v`, [t.run, t.token]))[0]!.v).toBe('go'); });
    await none('begun elsewhere');
    // In the very transaction it was begun in, and for its author alone: named as someone else, nothing is live.
    await k.kit.pg.exec(`update automation_runs set begun_in = null`);
    await k.as('axyon_rules', ctx, async (q) => {
      const live = async (who: string) => { await q(`select set_config('app.user_id', $1, true)`, [who]); return (await q<{ l: boolean }>(`select app_rules_live() as l`))[0]!.l; };
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      expect([await live(k.A.userId), await live(k.accountant.id), await live(k.A.userId)]).toEqual([true, false, true]);
    });
    await k.as('axyon_rules', { ...ctx, keep: true }, (q) => q(`select rules_begin($1, $2)`, [t.run, t.token]));
    // Begun twice.
    expect(await k.refused('axyon_rules', ctx, `select rules_begin($1, $2)`, [t.run, t.token])).toMatchObject({ code: 'P0066', message: expect.stringMatching(/not yours to begin/) });
  });

  it('nor once it was told to skip, or stopped, or has ended, in that same transaction', async () => {
    for (const [what, before] of [['skip', async () => { await k.q(`update automation_rules set status = 'off', trigger_type = null, switched_on_at = null`); }], ['stop', async () => { await k.q(`delete from role_permissions where module = 'automation' and role_id = (select role_id from memberships where user_id = $1)`, [k.accountant.id]); }]] as const) {
      await k.wipe();
      const id = await k.makeRule(k.accountant);
      await k.invoice();
      const t = (await k.take())!;
      await k.kit.pg.exec(`set session_replication_role = replica`);
      await before();
      await k.kit.pg.exec(`set session_replication_role = origin`);
      for (const sql of [`insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ('${k.A.companyId}', '${k.accountant.id}', 'rule.ran', 'automation_rule', '${id}', '{"run": "${t.run}", "event": "${t.event}", "told": 1}')`,
        `insert into notices (company_id, user_id, kind) values ('${k.A.companyId}', '${k.viewer.id}', 'rule_invoice_issued')`, `select rules_begin('${t.run}', '${t.token}')`, `select rules_finish('${t.run}', '${t.token}')`]) {
        await k.as('axyon_rules', { person: k.accountant.id, run: t.run }, async (q) => {
          expect((await q<{ v: string }>(`select rules_begin($1, $2) as v`, [t.run, t.token]))[0]!.v).toBe(what);
          await expect(q(sql), `${what}: ${sql.slice(0, 40)}`).rejects.toThrow(/no rule is running|not yours to begin|permission denied for table audit_log/);
        });
      }
    }
    await k.q(`insert into role_permissions (company_id, role_id, module, action) select company_id, role_id, 'automation', a from memberships, unnest(array['view', 'create']) a where user_id = $1`, [k.accountant.id]);
  });

  it('each function works on one’s own run alone: not another company’s, another author’s, or one that is over', async () => {
    await k.makeRule(k.A);
    await k.invoice();
    const t = (await k.take())!;
    const { onboard } = await import('./gate2-kit.js');
    const B = await onboard(k.kit, 'ian@never-b.co.ke', 'Never B Ltd');
    const calls = [`select rules_begin('${t.run}', '${t.token}')`, `select rules_finish('${t.run}', '${t.token}')`, `select rule_notices_lately('${k.viewer.id}')`];
    for (const sql of calls) {
      for (const [who, ctx] of Object.entries({
        'another company': { person: B.userId, company: B.companyId, run: t.run }, 'the same person, elsewhere': { person: k.A.userId, company: B.companyId, run: t.run },
        'another author': { person: k.accountant.id, run: t.run }, 'another run named': { person: k.A.userId, run: k.uuid() }, 'none named': { person: k.A.userId },
      })) expect(await k.refused('axyon_rules', ctx, sql), `${who}: ${sql.slice(0, 26)}`).toMatchObject({ code: 'P0066' });
      // Nor by another of the app's roles.
      for (const role of ['axyon_app', 'axyon_worker', 'axyon_public']) expect(await k.refused(role, { person: k.A.userId, run: t.run }, sql), role).toMatchObject({ code: '42501' });
    }
    expect(await k.refused('axyon_rules', { person: k.A.userId, run: t.run }, `select rules_begin($1, $2)`, [t.run, k.uuid()])).toMatchObject({ code: 'P0066' });
    // Someone its step doesn't name is not asked about.
    await k.as('axyon_rules', { person: k.A.userId, run: t.run }, async (q) => {
      await q(`select rules_begin($1, $2)`, [t.run, t.token]);
      await expect(q(`select rule_notices_lately($1)`, [k.accountant.id])).rejects.toThrow(/not about them/);
    });
    await k.q(`update automation_runs set status = 'done', token = null, lease_until = null, finished_at = now() where id = $1`, [t.run]);
    for (const sql of calls) expect(await k.refused('axyon_rules', { person: k.A.userId, run: t.run }, sql)).toMatchObject({ code: 'P0066' });
    // It sees its own run and event, and no other's.
    expect(await k.as('axyon_rules', { person: k.A.userId, run: t.run }, (q) => q(`select (select count(*)::int from automation_runs) as runs, (select count(*)::int from automation_events) as events`))).toEqual([{ runs: 1, events: 1 }]);
    expect(await k.as('axyon_rules', { person: k.accountant.id, run: t.run }, (q) => q(`select (select count(*)::int from automation_runs) as runs, (select count(*)::int from automation_events) as events`))).toEqual([{ runs: 0, events: 0 }]);
  });
});

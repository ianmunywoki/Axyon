import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rulesFromEnv } from '../src/rules-switch.js';
import { meets } from '../src/services/rule-conditions.js';
import { rulesKit, type RulesKit } from './rules-kit.js';

/**
 * Rules through the API (part AU-1): who may write, change, switch and pause them; that each thing a rule
 * can wait for is noted from its real route; what a colleague is told; and what the log shows to whom.
 */
let k: RulesKit;
beforeAll(async () => { k = await rulesKit('rules.co.ke'); }, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(async () => { await k.wipe(); });

describe('writing a rule', () => {
  it('is for those who may make rules, about what they may see; it starts off, and is its writer’s', async () => {
    const { A, accountant, pm, viewer, employee } = k;
    for (const who of [viewer, employee]) {
      expect((await who.c.post(`${A.base}/rules`, k.rule())).status).toBe(403);
      expect((await who.c.get(`${A.base}/rules`)).status).toBe(403);
      expect((await who.c.get(`${A.base}/rules/choices`)).status).toBe(403);
    }
    // Whatever else the request says is not looked at.
    const made = k.ok(await accountant.c.post(`${A.base}/rules`, { ...k.rule(), author: A.userId, authorId: A.userId, status: 'on', companyId: k.uuid(), version: 9 }), 201);
    expect(made).toMatchObject({ status: 'off', version: 1, mine: true, author: { id: accountant.id }, trigger: 'invoice.issued', tell: { members: [{ id: viewer.id, name: 'vera' }], roles: [] }, canChange: true, canSwitchOn: true });
    // A project manager doesn't see invoices, so can't be told of them by a rule; the pipeline they see.
    expect((await pm.c.post(`${A.base}/rules`, k.rule())).status).toBe(403);
    k.ok(await pm.c.post(`${A.base}/rules`, k.rule({ trigger: 'deal.moved' })), 201);
    expect((await pm.c.get(`${A.base}/rules/choices`)).body.triggers.map((t: { type: string }) => t.type)).toEqual(['deal.moved', 'request.late', 'request.opened']);
    expect((await pm.c.get(`${A.base}/rules/choices`)).body.suppliers).toEqual([]);
    expect(JSON.stringify(await k.q(`select detail from audit_log where action = 'rule.created'`))).not.toContain('Tell Vera');
  });

  it('refuses what there is not', async () => {
    const { A } = k;
    const other = k.uuid();
    const bad: Record<string, Record<string, unknown>> = {
      'no name': { name: ' ' }, 'a hidden letter': { name: 'Tell\u202eVera' }, 'an unknown trigger': { trigger: 'invoice.deleted' }, 'days where there are none': { trigger: 'invoice.overdue' }, 'too many days': { trigger: 'invoice.overdue', days: 181 },
      'nobody': { tell: {} }, 'someone else’s': { tell: { members: [other] } }, 'an unknown role': { tell: { roles: [other] } }, 'neither all nor any': { match: 'some' },
      'a field from elsewhere': { conditions: [{ field: 'supplier', op: 'is', value: other }] }, 'a field that is not one': { conditions: [{ field: '__proto__', op: 'is', value: 1 }] },
      'an operator from elsewhere': { conditions: [{ field: 'amount', op: 'one_of', value: [1] }] }, 'words for an amount': { conditions: [{ field: 'amount', op: 'more_than', value: '1; drop' }] },
      'a client that is not here': { conditions: [{ field: 'client', op: 'is', value: other }] }, 'eleven': { conditions: Array.from({ length: 11 }, () => ({ field: 'amount', op: 'more_than', value: 1 })) },
      'twenty-one people': { tell: { members: Array.from({ length: 21 }, () => k.uuid()) } },
    };
    for (const [what, over] of Object.entries(bad)) expect((await A.c.post(`${A.base}/rules`, k.rule(over))).status, what).toBe(400);
    expect(await k.q(`select 1 from automation_rules`)).toEqual([]);
  });

  it('someone who changes another’s becomes its author, and it goes off; two at once don’t both win', async () => {
    const { A, accountant, pm } = k;
    const id = await k.makeRule(accountant);
    expect((await pm.c.put(`${A.base}/rules/${id}`, { ...k.rule({ trigger: 'deal.moved' }), version: 1 })).status).toBe(403);
    const now = k.ok(await A.c.put(`${A.base}/rules/${id}`, { ...k.rule({ name: 'Mine now' }), version: 1 }));
    expect(now).toMatchObject({ version: 2, status: 'off', author: { id: A.userId }, mine: true, name: 'Mine now' });
    expect((await accountant.c.put(`${A.base}/rules/${id}`, { ...k.rule(), version: 1 })).status).toBe(403);
    expect((await accountant.c.post(`${A.base}/rules/${id}/on`)).status).toBe(403);
    expect((await A.c.put(`${A.base}/rules/${id}`, { ...k.rule(), version: 1 }))).toMatchObject({ status: 409, body: { error: { code: 'RULE_CHANGED' } } });
    expect(await k.q(`select version, name, created_by from automation_rule_versions where rule_id = $1 order by 1`, [id])).toEqual([{ version: 1, name: 'Tell Vera', created_by: accountant.id }, { version: 2, name: 'Mine now', created_by: A.userId }]);
  });

  it('is on or off by its author; off by whoever looks after everyone’s; and 25 at most are on', async () => {
    const { A, accountant, pm, viewer } = k;
    const id = await k.makeRule(accountant);
    expect((await pm.c.post(`${A.base}/rules/${id}/off`)).status).toBe(403);
    expect((await viewer.c.post(`${A.base}/rules/${id}/off`)).status).toBe(403);
    expect(k.ok(await A.c.post(`${A.base}/rules/${id}/off`))).toMatchObject({ status: 'off' });
    expect((await A.c.post(`${A.base}/rules/${id}/on`)).status).toBe(403);
    k.ok(await accountant.c.post(`${A.base}/rules/${id}/on`));
    for (let i = 0; i < 24; i++) await k.makeRule(i % 2 ? accountant : A);
    const last = await k.makeRule(A, {}, false);
    expect(await A.c.post(`${A.base}/rules/${last}/on`)).toMatchObject({ status: 409, body: { error: { code: 'TOO_MANY_RULES' } } });
  });
});

describe('what a person sees', () => {
  it('everyone’s with automation:view, one’s own without; another company’s never', async () => {
    const { A, accountant, pm } = k;
    const id = await k.makeRule(accountant);
    expect((await pm.c.get(`${A.base}/rules`)).body.rules.map((r: { id: string }) => r.id)).toEqual([id]);
    await k.q(`delete from role_permissions where module = 'automation' and action = 'view' and role_id = (select role_id from memberships where user_id = $1)`, [pm.id]);
    expect((await pm.c.get(`${A.base}/rules`)).body).toMatchObject({ rules: [], everyones: false });
    for (const [m, path] of [['get', ''], ['get', '/runs'], ['post', '/off']] as const) expect((await pm.c[m](`${A.base}/rules/${id}${path}`)).status, path).toBe(404);
    expect((await pm.c.put(`${A.base}/rules/${id}`, { ...k.rule({ trigger: 'deal.moved' }), version: 1 })).status).toBe(404);
    await k.q(`insert into role_permissions (company_id, role_id, module, action) select company_id, role_id, 'automation', 'view' from memberships where user_id = $1`, [pm.id]);
    const { onboard } = await import('./gate2-kit.js');
    const B = await onboard(k.kit, 'other@else.co.ke', 'Else Ltd');
    expect((await B.c.get(`${A.base}/rules`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/rules/${id}`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/rules`)).body.rules).toEqual([]);
  });

  it('a record is named in the log, and a client in a condition, only to someone who may open it', async () => {
    const { A, accountant, pm } = k;
    const id = await k.makeRule(accountant, { conditions: [{ field: 'client', op: 'one_of', value: [k.client] }] });
    const inv = await k.invoice();
    await k.pass();
    expect((await accountant.c.get(`${A.base}/rules/${id}/runs`)).body.runs).toMatchObject([{ status: 'done', told: 1, about: { type: 'invoice', id: inv.id, label: inv.number } }]);
    const seen = await pm.c.get(`${A.base}/rules/${id}/runs`);
    expect(seen.body.runs).toMatchObject([{ status: 'done', about: null }]);
    expect(JSON.stringify(seen.body)).not.toContain(inv.id);
    // By SQL too: the database leaves the event out.
    expect(await k.as('axyon_app', { person: pm.id }, (q) => q(`select 1 from automation_events`))).toEqual([]);
    expect(await k.as('axyon_app', { person: accountant.id }, (q) => q(`select 1 from automation_events`))).toHaveLength(1);
    expect((await k.refused('axyon_app', { person: A.userId }, `select payload from automation_events`))?.message).toMatch(/permission denied/);
    expect((await accountant.c.get(`${A.base}/rules/${id}`)).body.conditions[0].names).toEqual(['Jaribio Clinic']);
    // A project manager sees clients. Take that away, and the name goes.
    const [r] = await k.q<{ r: string }>(`select role_id as r from memberships where user_id = $1`, [pm.id]);
    await k.q(`delete from role_permissions where role_id = $1 and module = 'clients'`, [r!.r]);
    expect((await pm.c.get(`${A.base}/rules/${id}`)).body.conditions[0].names).toEqual([null]);
    await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'clients', 'view')`, [A.companyId, r!.r]);
  });

  it('is told on Home, apart from other news and at most five, with whose rule it was', async () => {
    const { A, accountant, viewer } = k;
    await k.makeRule(accountant);
    const first = await k.invoice();
    for (let i = 0; i < 6; i++) await k.invoice();
    await k.pass();
    const home = k.ok(await viewer.c.get(`${A.base}/home`));
    const mine = home.forYou.filter((n: { kind: string }) => n.kind === 'rule_invoice_issued');
    expect(mine).toHaveLength(5);
    expect(home.moreFromRules).toBe(2);
    expect(mine[0]).toMatchObject({ by: 'faith', subject: { type: 'invoice' }, params: { by: accountant.id } });
    const all = await k.notices(viewer.id);
    expect(all).toHaveLength(7);
    expect(all.find((n) => n.subject_id === first.id)!.params).toEqual({ run: expect.any(String), by: accountant.id, number: first.number });
    // Eleven others stay where they were: ten shown, none pushed off by a rule.
    for (let i = 0; i < 11; i++) await k.q(`insert into notices (company_id, user_id, kind) values ($1, $2, 'mail_failed')`, [A.companyId, viewer.id]);
    expect((await viewer.c.get(`${A.base}/home`)).body.forYou.map((n: { kind: string }) => n.kind)).toEqual([...Array(10).fill('mail_failed'), ...Array(5).fill('rule_invoice_issued')]);
  });
});

describe('what a rule can wait for', () => {
  it('each is noted from its own route, opened with the right its module names, and told in its own words', async () => {
    const { A } = k;
    // Whoever is told can open all of it; whoever holds everything but that one right can't (should 15).
    const opens: Record<string, (id: string) => string> = { invoice: (id) => `/invoices/${id}`, quote: (id) => `/quotes/${id}`, bill: (id) => `/bills/${id}`, deal: (id) => `/crm/deals/${id}`, ticket: (id) => `/desk/requests/${id}` };
    const list = await k.q<{ type: string; module: string; subject_type: string; notice_kind: string; days_min: number | null }>(`select * from automation_triggers order by type`);
    for (const t of list) await k.makeRule(A, { trigger: t.type, name: t.type, ...(t.days_min === null ? {} : { days: t.type === 'bill.due' ? 5 : 1 }), tell: { members: [A.userId] } });

    const lines = [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }];
    const inv = await k.invoice();
    k.ok(await A.c.post(`${A.base}/invoices/${inv.id}/receipts`, { date: k.today(), channel: 'bank', amount: inv.gross, reference: 'FT RULES 1', requestKey: k.uuid() }), 201);
    const quote = async () => k.ok(await A.c.post(`${A.base}/quotes`, { clientId: k.client, issueDate: k.today(), validDays: 14, lines }), 201) as { id: string };
    const yes = await quote();
    const no = await quote();
    // By the client, through their link: no person of the company is there, and no service of ours decides it.
    const link = k.ok(await A.c.post(`${A.base}/documents/quote/${yes.id}/link`)) as { token: string };
    k.ok(await A.c.post(`/v1/public/documents/${link.token}/response`, { accept: true, name: 'Mteja', authorised: true }));
    k.ok(await A.c.post(`${A.base}/quotes/${no.id}/response`, { accept: false }));
    const supplier = k.ok(await A.c.post(`${A.base}/suppliers`, { name: 'Kabelo Ltd', kraPin: 'P051400013C' }), 201) as { id: string };
    k.ok(await A.c.post(`${A.base}/bills`, { supplierId: supplier.id, billDate: k.today(), dueDate: k.day(5), supplierReference: 'K1', etimsExclusion: 'Below the limit', lines: [{ description: 'Cable', net: 50_000, vat: 'exempt', account: '6130' }] }), 201);
    const stages = k.ok(await A.c.get(`${A.base}/crm/stages`)) as { id: string; outcome: string }[];
    const deal = k.ok(await A.c.post(`${A.base}/crm/deals`, { title: 'Fibre', clientId: k.client, value: 5_000_000, stageId: stages[0]!.id }), 201) as { id: string };
    k.ok(await A.c.post(`${A.base}/crm/deals/${deal.id}/move`, { stageId: stages.find((s) => s.outcome === 'won')!.id }));
    const req = (k.ok(await A.c.post(`${A.base}/desk/requests`, { subject: 'Printer', clientId: k.client, priority: 'high' }), 201) as { request: { id: string } }).request;
    // The help desk's own watch marks a target missed, inside the database.
    await k.kit.pg.exec(`set session_replication_role = replica`);
    await k.q(`update tickets set resolution_due = now() - interval '1 minute' where id = $1`, [req.id]);
    await k.kit.pg.exec(`set session_replication_role = origin`);
    await k.as('axyon_worker', { keep: true }, (q) => q(`select desk_watch(now(), 50)`));
    // Late by a day tomorrow, seen by the daily look.
    const late = await k.invoice({ termsDays: 0 });
    await k.q(`update automation_rules set switched_on_at = switched_on_at - interval '2 days'`);
    k.kit.clock.ms += 86_400_000;
    await k.scan();
    k.kit.clock.ms -= 86_400_000;

    await k.pass();
    const told = (await k.notices(A.userId)).filter((n) => n.kind.startsWith('rule_'));
    expect([...new Set(told.map((n) => n.kind))].sort()).toEqual(list.map((t) => t.notice_kind).sort());
    expect(told.find((n) => n.kind === 'rule_invoice_overdue')).toMatchObject({ subject_id: late.id, params: { number: late.number, days: 1 } });
    expect(told.find((n) => n.kind === 'rule_quote_accepted')!.subject_id).toBe(yes.id);
    expect(await k.q(`select distinct via_kind, action from audit_log where via_kind is not null`)).toEqual([{ via_kind: 'automation', action: 'rule.ran' }]);

    // The module each names is the one its page asks for.
    const role = k.uuid();
    await k.q(`insert into roles (id, company_id, name) values ($1, $2, 'One right')`, [role, A.companyId]);
    const [was] = await k.q<{ role_id: string }>(`select role_id from memberships where user_id = $1`, [k.employee.id]);
    await k.q(`update memberships set role_id = $2 where user_id = $1`, [k.employee.id, role]);
    for (const t of list) {
      const id = (await k.notices(A.userId)).find((n) => n.kind === t.notice_kind)!.subject_id;
      const url = `${A.base}${opens[t.subject_type]!(id)}`;
      await k.q(`delete from role_permissions where role_id = $1`, [role]);
      await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, 'view')`, [A.companyId, role, t.module]);
      expect((await k.employee.c.get(url)).status, `${t.type} with ${t.module}:view`).toBe(200);
      await k.q(`delete from role_permissions where role_id = $1`, [role]);
      await k.q(`insert into role_permissions (company_id, role_id, module, action) select $1, $2, m, 'view' from unnest(array['invoices', 'clients', 'payments', 'reports', 'bills', 'crm', 'projects', 'desk', 'documents', 'journals']) m where m <> $3`, [A.companyId, role, t.module]);
      expect([403, 404], `${t.type} without ${t.module}:view`).toContain((await k.employee.c.get(url)).status);
    }
    await k.q(`update memberships set role_id = $2 where user_id = $1`, [k.employee.id, was!.role_id]);
  }, 120_000);

  it('an invoice brought in from earlier records is not one that was issued', async () => {
    const { A } = k;
    await k.makeRule(A);
    const csv = 'number,client,issue_date,due_date,description,net,vat\nOLD-1,Jaribio Clinic,' + `${k.day(-40)},${k.day(-10)},Old work,1000.00,160.00\n`;
    const url = `${A.base}/imports/invoices`;
    const check = await A.c.post(`${url}/preview`, { csv });
    if (check.status === 200) await A.c.post(`${url}`, { csv, fingerprint: check.body.fingerprint });
    // However it was brought in, the trigger leaves out a row with a batch behind it.
    const [def] = await k.q<{ d: string }>(`select pg_get_triggerdef(oid) as d from pg_trigger where tgname = 'invoices_rule_event'`);
    expect(def!.d).toMatch(/import_batch_id IS NULL/);
    expect(await k.q(`select 1 from automation_events`)).toEqual([]);
  });
});

describe('conditions', () => {
  const fields = { amount: { type: 'amount' }, due: { type: 'date' }, client: { type: 'id' }, priority: { type: 'code', values: ['low', 'high'] } } as const;
  const met = (field: string, op: string, value: unknown, payload: Record<string, unknown> = { amount: 100, due: '2026-12-10', client: 'a', priority: 'high' }) => meets('all', [{ field, op, value } as never], fields as never, payload);
  it('every comparison, and what is not there', () => {
    expect([met('amount', 'is', 100), met('amount', 'is', 99), met('amount', 'more_than', 99), met('amount', 'more_than', 100), met('amount', 'less_than', 101), met('amount', 'less_than', 100)]).toEqual([true, false, true, false, true, false]);
    expect([met('due', 'more_than', '2026-12-09'), met('due', 'less_than', '2026-12-10'), met('due', 'is', '2026-12-10')]).toEqual([true, false, true]);
    expect([met('client', 'is', 'a'), met('client', 'is_not', 'a'), met('client', 'one_of', ['b', 'a']), met('client', 'one_of', ['b']), met('client', 'is_empty', null), met('client', 'is_empty', null, {})]).toEqual([true, false, true, false, false, true]);
    expect([met('priority', 'is', 'high'), met('priority', 'is_not', 'low'), met('priority', 'one_of', ['low'])]).toEqual([true, true, false]);
    // An invoice in dollars says no amount in shillings, so nothing about an amount is true of it.
    expect([met('amount', 'more_than', 1, {}), met('amount', 'less_than', 1, {}), met('client', 'is_not', 'a', {})]).toEqual([false, false, true]);
    expect([meets('all', [], fields as never, {}), meets('any', [], fields as never, {})]).toEqual([true, true]);
    const two = [{ field: 'amount', op: 'is', value: 100 }, { field: 'amount', op: 'is', value: 1 }] as never;
    expect([meets('all', two, fields as never, { amount: 100 }), meets('any', two, fields as never, { amount: 100 })]).toEqual([false, true]);
  });
  it('anything it does not know is a broken rule, never a guess', () => {
    for (const [f, op, v] of [['x', 'is', 1], ['constructor', 'is', 1], ['amount', 'contains', 1], ['amount', 'is', '100'], ['client', 'one_of', 'a'], ['amount', 'is_empty', null]] as const) expect(() => met(f, op, v), `${f} ${op}`).toThrow(/A condition/);
  });
  it('decide whether anyone is told', async () => {
    const id = await k.makeRule(k.A, { match: 'any', conditions: [{ field: 'amount', op: 'more_than', value: 1_000_000 }, { field: 'client', op: 'is_not', value: k.client }] });
    await k.invoice();
    await k.invoice({}, 2_000_000);
    await k.pass();
    expect((await k.runs(id)).map((r) => `${r.status} ${r.code}`).sort()).toEqual(['done null', 'skipped CONDITION']);
    expect(await k.notices(k.viewer.id)).toHaveLength(1);
  });
});

describe('pausing', () => {
  it('is for automation:admin; nothing is noted meanwhile, and nothing is made up for after', async () => {
    const { A, accountant } = k;
    const id = await k.makeRule(accountant);
    expect((await accountant.c.post(`${A.base}/rules/pause`)).status).toBe(403);
    await k.invoice();
    expect(k.ok(await A.c.post(`${A.base}/rules/pause`))).toMatchObject({ paused: true });
    expect(await k.q(`select outcome from automation_events`)).toEqual([{ outcome: 'nobody' }]);
    await k.invoice();
    expect(await k.q(`select 1 from automation_events`)).toHaveLength(1);
    expect(await accountant.c.post(`${A.base}/rules/${await k.makeRule(accountant, {}, false)}/on`)).toMatchObject({ status: 409, body: { error: { code: 'RULES_PAUSED' } } });
    expect((await accountant.c.post(`${A.base}/rules/resume`)).status).toBe(403);
    k.ok(await A.c.post(`${A.base}/rules/resume`));
    await k.pass();
    expect(await k.notices(k.viewer.id)).toEqual([]);
    expect(await k.status(id)).toMatchObject({ status: 'on' });
    await k.invoice();
    await k.pass();
    expect(await k.notices(k.viewer.id)).toHaveLength(1);
    expect((await k.q<{ action: string }>(`select action from audit_log where action like 'rules.%' order by id`)).map((a) => a.action)).toEqual(['rules.paused', 'rules.resumed']);
  });
  it('AXYON_RULES: off unless it says on, and a slip stops the server; while off nothing runs', async () => {
    for (const v of [undefined, '', 'off']) expect(rulesFromEnv({ AXYON_RULES: v })).toBe(false);
    expect(rulesFromEnv({ AXYON_RULES: 'on' })).toBe(true);
    for (const v of ['On', 'yes', '1', 'on ']) expect(() => rulesFromEnv({ AXYON_RULES: v })).toThrow(/AXYON_RULES must be/);
    const { defaultDeps } = await import('../src/deps.js');
    expect(defaultDeps(k.kit.deps.db, k.kit.deps.box).rules).toBe(false);
    await k.makeRule(k.A);
    await k.invoice();
    k.kit.deps.rules = false;
    try {
      expect(await k.pass()).toMatchObject({ skipped: true });
      expect(await k.scan()).toMatchObject({ skipped: true });
      expect((await k.A.c.get(`${k.A.base}/rules`)).body.running).toBe(false);
    } finally {
      k.kit.deps.rules = true;
    }
    expect(await k.notices(k.viewer.id)).toEqual([]);
  });
});

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MigrationClient } from '../src/migrator.js';
import type { ProvisionIo } from '../src/provision-run.js';
import { PLANS_KEPT_MS } from '../src/services/plans.js';
import { PLANS_PER_MINUTE } from '../src/routes/plans.js';
import { PriceListProblem, readPriceList, readTerms, runPlans } from '../src/services/price-list.js';
import { asApp, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';
import { publish, TEST_LIST } from './plan-kit.js';

// The price list, publishing it, and what a company is on (part TB-1). The figures are made up.
let kit: Kit;
let n = 0;
type Co = { c: Client; companyId: string; userId: string; base: string };
const company = async (): Promise<Co> => onboard(kit, `owner${++n}@plans.example`, `Plans ${n} Ltd`);
const version = async (plan = 'growth') => (await kit.pg.query<{ v: number }>(`select version as v from live_plans() where code = $1`, [plan])).rows[0]!.v;
const choose = async (o: Co, body: object, c: Client = o.c) => c.post(`${o.base}/plan/choice`, body);
const terms = async (o: Co) => (await kit.pg.query<Record<string, unknown>>(`select seq, plan_code, plan_version, cycle, how, by_user from subscription_terms where company_id = $1 order by seq`, [o.companyId])).rows;
let before: Co;
const example = readFileSync(new URL('../../../deploy/prices.example.json', import.meta.url), 'utf8');
const filled = (change: (f: Record<string, never> & { plans: Record<string, Record<string, unknown>> }) => void = () => undefined) => {
  const f = JSON.parse(example);
  Object.assign(f, { startsOn: '2030-01-01', vatIncluded: false, payrollPerPersonKes: 7 });
  for (const [code, [y, m, s]] of Object.entries(TEST_LIST)) f.plans[code] = { yearlyKes: y / 100, monthlyKes: m / 100, people: s };
  change(f);
  return JSON.stringify(f);
};
const problems = (run: () => unknown) => {
  try { run(); } catch (err) { if (err instanceof PriceListProblem) return err.problems; throw err; }
  return [];
};

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
});
afterAll(async () => { await kit?.close(); });

describe('with no price list', () => {
  it('sign-up works, nothing is priced and nothing is limited', async () => {
    expect((await kit.app.inject({ method: 'GET', url: '/v1/plans' })).json()).toEqual([]);
    before = await company();
    expect(await terms(before)).toEqual([{ seq: 1, plan_code: 'business', plan_version: null, cycle: null, how: 'sign_up', by_user: null }]);
    const p = (await before.c.get(`${before.base}/plan`)).body;
    expect(p).toMatchObject({ plan: { code: 'business', version: null, cycle: null, yearly: null }, neverCharged: false, closed: null, seats: { used: 1, limit: null }, offers: [], canChoose: true });
    expect((await choose(before, { plan: 'growth', cycle: 'yearly', version: 1 })).status).toBe(400);
  });
});

describe('the file Ian fills in', () => {
  it('can’t be published as it stands: every empty figure is named', () => {
    const p = problems(() => readPriceList(example));
    expect(p).toHaveLength(12);
    expect(p.join('\n')).toMatch(/startsOn[\s\S]*vatIncluded[\s\S]*payrollPerPersonKes[\s\S]*Starter, for a year: fill it in[\s\S]*Business, people: fill it in/);
  });

  it('is read in shillings, whole, with nothing worked out from anything else', () => {
    expect(readPriceList(filled())).toEqual([
      ...Object.entries(TEST_LIST).map(([plan, [yearlyMinor, monthlyMinor, seats]]) => ({ plan, yearlyMinor, monthlyMinor, seats, payrollPersonMinor: 700, vatIncluded: false, effectiveFrom: '2030-01-01' })),
      { plan: 'enterprise', yearlyMinor: null, monthlyMinor: null, seats: null, payrollPersonMinor: 700, vatIncluded: false, effectiveFrom: '2030-01-01' },
    ]);
  });

  it('refuses what isn’t a price: text, a third of a cent, nothing, too much, a day that isn’t one, a word it doesn’t know', () => {
    for (const v of ['4900', 0, -1, 1.005, 1e12, Number.MAX_SAFE_INTEGER, null, [1], true]) expect(problems(() => readPriceList(filled((f) => { f.plans.growth!.yearlyKes = v; }))), String(v)).toHaveLength(1);
    for (const v of [0, 1.5, '3', 10_001]) expect(problems(() => readPriceList(filled((f) => { f.plans.growth!.people = v; }))), String(v)).toHaveLength(1);
    for (const v of ['2027-02-30', '1/1/2027', 20270101]) expect(problems(() => readPriceList(filled((f) => { Object.assign(f, { startsOn: v }); }))), String(v)).toHaveLength(1);
    expect(problems(() => readPriceList(filled((f) => { Object.assign(f, { discount: 20 }); f.plans.gold = {}; })))).toHaveLength(2);
    expect(problems(() => readPriceList('{'))).toHaveLength(1);
    expect(problems(() => readPriceList('[]'))).toHaveLength(1);
  });
});

describe('the command', () => {
  const say = (answers: string[], interactive = true) => {
    const said: string[] = [];
    const io: ProvisionIo = { interactive, ask: async () => answers.shift() ?? '', say: (l) => said.push(l) };
    return { io, said };
  };
  const db = (): MigrationClient => ({ query: (t, p) => kit.pg.query(t, p) as never, exec: (s) => kit.pg.exec(s) });
  const versions = async () => (await kit.pg.query(`select 1 from plan_versions`)).rows.length;

  it('shows the list and publishes nothing until a name and the word are typed, at a terminal', async () => {
    for (const [answers, interactive] of [[['Ian Munywoki', 'yes'], true], [['', 'publish'], true], [['Ian Munywoki', 'publish'], false]] as const) {
      const { io } = say([...answers], interactive);
      expect(await runPlans(io, db(), { kind: 'publish', text: filled(), check: false })).toBe(1);
    }
    const { io, said } = say([], false);
    expect(await runPlans(io, db(), { kind: 'publish', text: filled(), check: true })).toBe(0);
    expect(said.join('\n')).toContain('Growth: KES 2,400 for a year, or KES 220 for a month. 5 people.');
    expect(said.join('\n')).toContain('VAT is added on top');
    expect(await versions()).toBe(0);
  });

  it('points at a year that looks like a month, and the other way round', async () => {
    const { io, said } = say([], false);
    await runPlans(io, db(), { kind: 'publish', check: true, text: filled((f) => { f.plans.starter!.yearlyKes = 100; f.plans.growth!.yearlyKes = 9_999; f.plans.business!.yearlyKes = 9_999; }) });
    expect(said.filter((l) => l.includes('Look again'))).toHaveLength(3);
  });

  it('publishes, for a day to come: nothing changes until then', async () => {
    const { io } = say(['A Tester', 'publish']);
    expect(await runPlans(io, db(), { kind: 'publish', text: filled(), check: false })).toBe(0);
    expect(await versions()).toBe(4);
    expect((await kit.pg.query(`select published_by from plan_versions group by 1`)).rows).toEqual([{ published_by: 'A Tester' }]);
    expect((await before.c.get(`${before.base}/plan`)).body.offers).toEqual([]);
  });

  it('refuses a list that starts before the last, or where a bigger plan costs less; and names no plan twice', async () => {
    const { io, said } = say(['A Tester', 'publish']);
    expect(await runPlans(io, db(), { kind: 'publish', check: false, text: filled((f) => { Object.assign(f, { startsOn: '2029-01-01' }); }) })).toBe(1);
    expect(said.join('\n')).toContain('not before the one it follows');
    const cheap = say(['A Tester', 'publish']);
    expect(await runPlans(cheap.io, db(), { kind: 'publish', check: false, text: filled((f) => { f.plans.business!.yearlyKes = 1; }) })).toBe(1);
    expect(await refusal(() => kit.pg.query(`select publish_plans('[{"plan":"starter"},{"plan":"starter"}]'::jsonb, 'X')`))).toMatchObject({ code: 'PPLAN' });
    expect(await versions()).toBe(4);
  });

  it('agrees terms with one company, which its owner sees', async () => {
    const o = await company();
    const text = JSON.stringify({ companyId: o.companyId, plan: 'enterprise', cycle: 'yearly', people: 40, priceKes: 9_000, discountPercent: 12.5, discountUntil: '2028-01-01' });
    const { io, said } = say(['A Tester', 'agree']);
    expect(await runPlans(io, db(), { kind: 'agree', text, check: false }), said.join('\n')).toBe(0);
    expect(said[0]).toMatch(/^Plans \d+ Ltd: enterprise, paid yearly, for 40 people, at KES 9,000 a year, less 12.5% until 2028-01-01\.$/);
    const p = (await o.c.get(`${o.base}/plan`)).body;
    expect(p).toMatchObject({ plan: { code: 'enterprise', how: 'agreed', agreedPrice: 900_000 }, seats: { limit: 40 }, canChoose: false });
    expect((await kit.pg.query(`select detail->>'by' as by, actor_id from audit_log where company_id = $1 and action = 'plan.agreed'`, [o.companyId])).rows).toEqual([{ by: 'A Tester', actor_id: null }]);
    expect((await kit.pg.query(`select plan from subscriptions s join companies c on c.subscription_id = s.id where c.id = $1`, [o.companyId])).rows).toEqual([{ plan: 'enterprise' }]);
    const gone = say(['A Tester', 'agree']);
    expect(await runPlans(gone.io, db(), { kind: 'agree', check: false, text: text.replace(o.companyId, '00000000-0000-4000-8000-000000000000') })).toBe(1);
    expect(problems(() => readTerms('{}')).length).toBeGreaterThan(3);
    expect(problems(() => readTerms(JSON.stringify({ companyId: o.companyId, plan: 'enterprise', cycle: 'yearly', people: 4 })))).toEqual([expect.stringContaining('priceKes')]);
  });
});

describe('a live list', () => {
  beforeAll(async () => {
    // Today's list. (The one above starts in 2030, and a list can't start before the last: that one is cleared as only the tests can.)
    await kit.pg.exec(`set session_replication_role = replica; delete from plan_versions where not exists (select 1 from subscription_terms t where t.plan_code = plan_versions.plan_code and t.plan_version = plan_versions.version); set session_replication_role = origin`);
    await publish(kit.pg);
    kit.clock.ms += PLANS_KEPT_MS;
  });

  it('is there for anyone, without who published it, kept five minutes, and so many times a minute', async () => {
    const get = (ip: string) => kit.app.inject({ method: 'GET', url: '/v1/plans', remoteAddress: ip });
    const list = (await get('203.0.113.7')).json() as Record<string, unknown>[];
    expect(list.map((p) => p.code)).toEqual(['starter', 'growth', 'business', 'enterprise']);
    expect(Object.keys(list[0]!).sort()).toEqual(['code', 'monthly', 'name', 'payrollPerson', 'seats', 'selfServe', 'vatIncluded', 'version', 'yearly']);
    expect(list[1]).toMatchObject({ name: 'Growth', yearly: 240_000, monthly: 22_000, seats: 5, vatIncluded: false, payrollPerson: 700 });
    for (let i = 1; i < PLANS_PER_MINUTE; i++) expect((await get('203.0.113.7')).statusCode).toBe(200);
    expect((await get('203.0.113.7')).statusCode).toBe(429);
    expect((await get('203.0.113.8')).statusCode).toBe(200);
  });

  it('changes nobody by itself: a company from before has no price and no limit, and a new one is held to its plan’s seats', async () => {
    expect((await before.c.get(`${before.base}/plan`)).body).toMatchObject({ plan: { version: null }, seats: { limit: null } });
    const o = await company();
    expect((await o.c.get(`${o.base}/plan`)).body).toMatchObject({ plan: { code: 'business', version: await version('business'), cycle: null }, seats: { used: 1, limit: 10 } });
  });

  it('is chosen by the owner, at the price that was on the screen, and only what is read is read', async () => {
    const o = await company();
    const v = await version();
    const r = await choose(o, { plan: 'growth', cycle: 'monthly', version: v, yearly: 1, seats: 999, price: 1, companyId: before.companyId, no_charge: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ plan: { code: 'growth', cycle: 'monthly', version: v, monthly: 22_000, how: 'chosen' }, seats: { limit: 5 } });
    expect(await terms(o)).toMatchObject([{ seq: 1 }, { seq: 2, plan_code: 'growth', plan_version: v, cycle: 'monthly', how: 'chosen', by_user: o.userId }]);
    expect((await terms(before)).length).toBe(1);
    // The same again writes nothing; another way to pay is a new choice.
    expect((await choose(o, { plan: 'growth', cycle: 'monthly', version: v })).status).toBe(200);
    expect((await terms(o)).length).toBe(2);
    expect((await choose(o, { plan: 'growth', cycle: 'yearly', version: v })).status).toBe(200);
    expect((await terms(o)).length).toBe(3);
    expect((await kit.pg.query(`select count(*)::int as n from audit_log where company_id = $1 and action = 'plan.chosen'`, [o.companyId])).rows).toEqual([{ n: 2 }]);
  });

  it('is refused at a price that has changed since, for a plan too small, or one that isn’t offered', async () => {
    const o = await company();
    const v = await version();
    await publish(kit.pg, { growth: [250_000, 23_000, 5] });
    expect((await choose(o, { plan: 'growth', cycle: 'yearly', version: v })).body.error.code).toBe('PRICES_CHANGED');
    for (const body of [{ plan: 'enterprise', cycle: 'yearly', version: 1 }, { plan: 'gold', cycle: 'yearly', version: 1 }, { plan: 'growth', cycle: 'weekly', version: v }, { plan: 'growth', cycle: 'yearly' }, { plan: ['growth'], cycle: 'yearly', version: v }, {}]) {
      expect((await choose(o, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (let i = 0; i < 3; i++) await member(kit, o.companyId, `m${i}-${n}@plans.example`, 'Billing');
    const small = await choose(o, { plan: 'starter', cycle: 'yearly', version: await version('starter') });
    expect(small.body.error).toMatchObject({ code: 'PLAN_TOO_SMALL', message: expect.stringContaining('Starter has 3 seats') });
    expect((await terms(o)).length).toBe(1);
  });

  it('is the owner’s alone, a partner in the Owner role included; and seen by whoever keeps the settings', async () => {
    const o = await company();
    const partner = await member(kit, o.companyId, `partner${n}@plans.example`, 'Owner');
    const viewer = await member(kit, o.companyId, `viewer${n}@plans.example`, 'Viewer');
    const body = { plan: 'growth', cycle: 'yearly', version: await version() };
    for (const who of [partner, viewer]) expect((await choose(o, body, who.c)).status).toBe(403);
    expect((await partner.c.get(`${o.base}/plan`)).body).toMatchObject({ canChoose: false });
    expect((await viewer.c.get(`${o.base}/plan`)).status).toBe(403);
    expect((await before.c.get(`${o.base}/plan`)).status).toBe(404);
    expect((await choose(o, body, before.c)).status).toBe(404);
    expect((await terms(o)).length).toBe(1);
  });

  it('leaves whoever chose before at what they chose', async () => {
    const o = await company();
    const v = await version();
    await choose(o, { plan: 'growth', cycle: 'yearly', version: v });
    await publish(kit.pg, { growth: [300_000, 30_000, 5] });
    const p = (await o.c.get(`${o.base}/plan`)).body;
    expect(p.plan).toMatchObject({ version: v, yearly: 250_000 });
    expect(p.offers.find((x: { code: string }) => x.code === 'growth')).toMatchObject({ yearly: 300_000 });
  });
});

describe('by SQL, as the roles of the app', () => {
  const as = (role: string, o: Co | null, user: string, sql: string, params: unknown[] = []) => refusal(() => kit.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o?.companyId ?? '', user]);
    await tx.query(sql, params);
  }));

  it('nothing writes the price list, the terms, the seats or what payroll used', async () => {
    const o = await company();
    for (const role of ['axyon_app', 'axyon_provisioner', 'axyon_auth', 'axyon_public', 'axyon_worker', 'axyon_rules']) {
      for (const t of ['plans', 'plan_versions', 'subscription_terms', 'company_seats', 'usage_payroll']) {
        for (const sql of [`insert into ${t} default values`, `delete from ${t}`, `truncate ${t}`]) expect(await as(role, o, o.userId, sql), `${role} ${sql}`).toMatchObject({ code: '42501' });
      }
      for (const [sql, params] of [[`select publish_plans('[]'::jsonb, 'X')`, []], [`select agree_terms($1::uuid, '{}'::jsonb, 'X')`, [o.companyId]], [`update subscriptions set no_charge = true`, []]] as const) {
        expect(await as(role, o, o.userId, sql, [...params]), `${role} ${sql}`).toMatchObject({ code: '42501' });
      }
    }
    // Nor does the owner of the schema change or remove a list or a term once it is there.
    for (const t of ['plan_versions', 'subscription_terms', 'usage_payroll']) for (const verb of [`delete from ${t}`, `truncate ${t} cascade`]) {
      const r = await refusal(() => kit.pg.query(verb));
      if (t !== 'usage_payroll' || verb.startsWith('truncate')) expect(r, verb).not.toBeNull();
    }
  });

  it('an Employee reads neither what the company pays nor where its bills go, and nobody another company’s', async () => {
    const o = await company();
    const staff = await member(kit, o.companyId, `staff${n}@plans.example`, 'Employee');
    const rows = (co: Co, user: string, sql: string) => asApp(kit, co.companyId, user, async (q) => (await q(sql)).rows.length);
    expect(await rows(o, staff.id, `select * from subscription_terms`)).toBe(0);
    expect(await rows(o, staff.id, `select * from my_plan()`)).toBe(0);
    expect(await rows(o, o.userId, `select * from subscription_terms`)).toBe(1);
    expect(await rows(o, o.userId, `select * from subscription_terms where company_id <> '${o.companyId}'`)).toBe(0);
    for (const who of [staff.id, o.userId]) expect(await as('axyon_app', o, who, `select billing_email from subscriptions`)).toMatchObject({ code: '42501' });
    expect(await as('axyon_app', o, staff.id, `select choose_plan('growth', 'yearly', 1)`)).toMatchObject({ code: '42501' });
    // Someone else's company, by setting it: the owner is asked of that company.
    expect(await as('axyon_app', before, o.userId, `select choose_plan('growth', 'yearly', 1)`)).toMatchObject({ code: '42501' });
  });

  it('every column of a subscription but the billing address is there for the app to read', async () => {
    const { rows } = await kit.pg.query<{ c: string; ok: boolean }>(`select attname as c, has_column_privilege('axyon_app', 'subscriptions', attname, 'select') as ok from pg_attribute where attrelid = 'subscriptions'::regclass and attnum > 0 and not attisdropped`);
    expect(rows.filter((r) => !r.ok).map((r) => r.c)).toEqual(['billing_email']);
  });
});

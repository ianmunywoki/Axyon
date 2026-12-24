import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addWorkingMinutes, DEFAULT_HOURS, workingMinutesBetween } from '../src/services/desk-clock.js';
import { deskWatchJob, getDeskSetup, STARTING_TARGETS } from '../src/services/desk-plans.js';
import { loadActor } from '../src/services/permissions.js';
import { registerJob, runJobBody } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Targets, support plans and the worker's watch (SD-2, migration 0045). Run as an ordinary database owner,
// as production is. Each refusal is tried through the API and by plain SQL as the app's role.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Mem = Awaited<ReturnType<typeof member>>;
type Co = Awaited<ReturnType<typeof onboard>>;
let kit: Kit;
let A: Co;
let B: Co;
let base: string;
let agent: Mem;
let pm: Mem;
let employee: Mem;
let other: Mem;
let kilima: string;
let simba: string;
let theirs: string;

const all = async <T = any>(text: string, params: unknown[] = []) => (await kit.pg.query<T>(text, params)).rows;
const code = async (user: string | null, text: string, params: unknown[] = [], company = A.companyId) => (await refusal(() => asApp(kit, company, user, (q) => q(text, params))))?.code;
/** Move the past: as the database's own superuser, with the triggers off. Nothing in the app can. */
const rewrite = (id: string, set: string, params: unknown[] = []) => kit.pg.transaction(async (tx) => {
  await tx.query(`set local session_replication_role = replica`);
  await tx.query(`update tickets set ${set} where id = $1`, [id, ...params]);
});
let n = 0;
const raise = async (fields: object = {}, as: { c: Mem['c'] } = agent) => {
  const res = await as.c.post(`${base}/desk/requests`, { subject: `Printer ${++n}`, ...fields });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request;
};
const post = (id: string, what: string, body: object, as: { c: Mem['c'] } = agent) => as.c.post(`${base}/desk/requests/${id}/${what}`, body);
const see = async (id: string, as: { c: Mem['c'] } = agent) => (await as.c.get(`${base}/desk/requests/${id}`)).body;
const row = async (id: string) => (await all(`select * from tickets where id = $1`, [id]))[0];
/** Let the worker look, `at` a moment. */
const watch = async (at: Date | number) => { kit.clock.ms = +at; return runJobBody(kit.deps, deskWatchJob); };
const told = async () => (await all(`select u.email, x.kind, x.params->>'number' as number from notices x join users u on u.id = x.user_id order by x.kind, u.email`)).map((x) => `${x.email.split('@')[0]} ${x.kind} ${x.number}`);
const setup = async (as: { c: Mem['c'] } = A) => (await as.c.get(`${base}/desk/setup`)).body;
const plan = (fields: object = {}) => ({ clientId: kilima, name: 'Managed IT', startsOn: '2026-01-01', ...fields });
const TIGHT = { urgent: { firstReply: 10, resolve: 20 }, high: { firstReply: 30, resolve: 60 }, normal: { firstReply: 60, resolve: 120 }, low: { firstReply: 60, resolve: 600 } };

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  agent = await member(kit, A.companyId, 'agent@duka.example', 'Support agent');
  pm = await member(kit, A.companyId, 'pm@duka.example', 'Project manager');
  employee = await member(kit, A.companyId, 'employee@duka.example', 'Employee');
  other = await member(kit, A.companyId, 'accountant@duka.example', 'Accountant');
  const client = async (co: Co, name: string, pin: string) => (await co.c.post(`${co.base}/clients`, { name, kraPin: pin })).body.id as string;
  kilima = await client(A, 'Kilima', 'P051000001A');
  simba = await client(A, 'Simba', 'P051000002A');
  theirs = await client(B, 'Theirs', 'P051000003A');
  registerJob(deskWatchJob);
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(async () => {
  kit.clock.ms = Math.max(kit.clock.ms, Date.now()) + 61_000;
  await kit.pg.exec(`set session_replication_role = replica; delete from notices; delete from ticket_events; delete from ticket_messages; delete from tickets; delete from desk_targets; delete from support_plans; delete from desk_settings; set session_replication_role = origin;`);
});

describe('what is promised', () => {
  it('starts as decision W2-D10 says, and is worked out by the database as a request is raised', async () => {
    expect(await setup()).toMatchObject({ hours: DEFAULT_HOURS, autoCloseDays: 7, targets: STARTING_TARGETS, plans: [] });
    for (const priority of ['urgent', 'high', 'normal', 'low'] as const) {
      const r = await raise({ priority });
      const t = await row(r.id);
      const { firstReply, resolve } = STARTING_TARGETS[priority];
      expect([t.first_response_minutes, t.resolution_minutes]).toEqual([firstReply, resolve]);
      expect(t.first_response_due).toEqual(addWorkingMinutes(t.opened_at, firstReply, DEFAULT_HOURS));
      expect(t.resolution_due).toEqual(addWorkingMinutes(t.opened_at, resolve, DEFAULT_HOURS));
      expect(t.first_response_warn_at).toEqual(addWorkingMinutes(t.opened_at, firstReply * 0.75, DEFAULT_HOURS));
      expect(r.timing).toMatchObject({ next: 'first_reply', dueAt: t.first_response_due.toISOString(), left: firstReply, paused: false, late: false });
      expect(r.missed).toEqual({ firstReply: false, resolution: false });
    }
  });

  it('follows the company’s own hours and targets, then a plan’s, and not one that has ended or not begun', async () => {
    const week = [null, null, null, null, null, { opens: 540, closes: 1020 }, { opens: 540, closes: 1020 }];
    expect((await A.c.put(`${base}/desk/settings`, { hours: week, autoCloseDays: 3 })).body).toMatchObject({ hours: week, autoCloseDays: 3 });
    expect((await setup(agent)).hours).toEqual(week);
    const mine = { ...STARTING_TARGETS, normal: { firstReply: 45, resolve: 90 } };
    expect((await A.c.put(`${base}/desk/targets`, { targets: mine })).body.targets).toEqual(mine);
    const a = await row((await raise({ clientId: kilima })).id);
    expect([a.first_response_minutes, a.plan_id]).toEqual([45, null]);
    expect(a.first_response_due).toEqual(addWorkingMinutes(a.opened_at, 45, week));

    const made = await A.c.post(`${base}/desk/plans`, plan({ targets: TIGHT }));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.plans[0].id;
    const b = await row((await raise({ clientId: kilima })).id);
    expect([b.first_response_minutes, b.resolution_minutes, b.plan_id]).toEqual([60, 120, id]);
    expect((await row((await raise({ clientId: simba })).id)).first_response_minutes).toBe(45);
    // A plan without targets of its own covers the client by the company's.
    expect((await A.c.put(`${base}/desk/plans/${id}`, plan({ targets: null }))).body.plans[0].targets).toBeNull();
    const c = await row((await raise({ clientId: kilima })).id);
    expect([c.first_response_minutes, c.plan_id]).toEqual([45, id]);
    await A.c.put(`${base}/desk/plans/${id}`, plan({ targets: TIGHT }));

    // Not begun; its last day passed; ended by hand.
    for (const dates of [{ startsOn: '2199-01-01' }, { startsOn: '2026-01-01', endsOn: '2026-01-31' }]) {
      expect((await A.c.put(`${base}/desk/plans/${id}`, plan({ targets: TIGHT, ...dates }))).status).toBe(200);
      expect((await row((await raise({ clientId: kilima })).id)).plan_id, JSON.stringify(dates)).toBeNull();
    }
    await A.c.put(`${base}/desk/plans/${id}`, plan({ targets: TIGHT }));
    expect((await A.c.post(`${base}/desk/plans/${id}/end`)).body.plans[0].state).toBe('ended');
    expect(await row((await raise({ clientId: kilima })).id)).toMatchObject({ plan_id: null, first_response_minutes: 45 });
    // The one raised under it keeps what it was promised.
    expect(await row(b.id)).toMatchObject({ plan_id: id, first_response_minutes: 60 });
  });

  it('is worked out again when the priority or client changes, from when it was raised', async () => {
    await A.c.post(`${base}/desk/plans`, plan({ clientId: simba, targets: TIGHT }));
    const r = await raise({ priority: 'low', clientId: kilima });
    const before = await row(r.id);
    await agent.c.put(`${base}/desk/requests/${r.id}`, { priority: 'high' });
    const high = await row(r.id);
    expect(high.first_response_due).toEqual(addWorkingMinutes(before.opened_at, 240, DEFAULT_HOURS));
    expect(high.resolution_due).toEqual(addWorkingMinutes(before.opened_at, 480, DEFAULT_HOURS));
    // Once answered, only resolving is worked out again.
    await post(r.id, 'messages', { kind: 'reply', body: 'Hello' });
    await agent.c.put(`${base}/desk/requests/${r.id}`, { clientId: simba });
    const moved = await row(r.id);
    expect([moved.first_response_minutes, moved.resolution_minutes]).toEqual([240, 60]);
    expect(moved.plan_id).not.toBeNull();
    // A change of anything else leaves it alone.
    await agent.c.put(`${base}/desk/requests/${r.id}`, { category: 'Email' });
    expect((await row(r.id)).resolution_due).toEqual(moved.resolution_due);
  });

  it('is written by nobody: not a due time, a miss, a mark or a plan, by any role', async () => {
    const r = await raise();
    for (const set of ['first_response_due = null', `resolution_due = now() + interval '1 year'`, 'first_response_minutes = 9', 'resolution_minutes = 9', 'paused_minutes = 900', 'paused_since = now()', 'breached_response = false', 'breached_resolution = false',
      'escalation_level = 0', 'warned_response = true', 'warned_resolution = true', 'told_unassigned = true', 'told_late_response = true', 'told_late_resolution = true', `paused_time = '1 day'`, 'clock_opens = null', 'clock_closes = null', 'first_response_warn_at = null', 'resolution_warn_at = null', 'unassigned_warn_at = null', 'plan_id = null']) {
      expect(await code(A.userId, `update tickets set ${set} where id = $1`, [r.id]), set).toBe('42501');
    }
    for (const col of ['first_response_due', 'paused_since', 'resolution_warn_at']) expect(await code(A.userId, `insert into tickets (company_id, subject, created_by, ${col}) values ($1, 'x', $2, now())`, [A.companyId, A.userId]), col).toBe('42501');
    for (const kind of ['target_missed', 'escalation']) expect(await code(A.userId, `insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values ($1, $2, $3, 'x', $4)`, [A.companyId, r.id, kind, A.userId])).toBe('42501');
    // The worker's functions are the worker's.
    for (const user of [A.userId, agent.id, null]) for (const call of [`select desk_watch(now(), 10)`, `select desk_watch_companies(now())`, `select desk_tell(t, 'request_late', null) from tickets t`]) expect(await code(user, call), call).toBe('42501');
    for (const kind of ['request_reply_soon', 'request_due_soon', 'request_reply_late', 'request_late', 'request_unassigned']) {
      expect(await code(A.userId, `insert into notices (company_id, user_id, kind, subject_type, subject_id, params) values ($1, $2, $3, 'ticket', $4, '{}')`, [A.companyId, agent.id, kind, r.id]), kind).toBe('42501');
    }
    // Opening the policy they use by hand shows nobody more.
    const seen = await asApp(kit, A.companyId, employee.id, async (q) => { await q(`select set_config('app.desk_watch', 'on', true)`); return (await q(`select id from tickets`)).rows; });
    expect(seen).toEqual([]);
    expect(await code(A.userId, `delete from kenya_holidays`)).toBe('42501');
  });
});

describe('the clock on a request', () => {
  it('stands still while waiting for the client, and once resolved', async () => {
    const r = await raise({ priority: 'normal' });
    // Raised three weeks ago, answered, and waiting since two weeks ago.
    const [opened, since] = [new Date(Date.now() - 21 * 86_400_000), new Date(Date.now() - 14 * 86_400_000)];
    await post(r.id, 'messages', { kind: 'reply', body: 'Which printer?' });
    await rewrite(r.id, `opened_at = $2, resolution_due = $3`, [opened, new Date(Date.now() + 86_400_000)]);
    await post(r.id, 'status', { status: 'waiting_client' });
    expect((await row(r.id)).paused_since).not.toBeNull();
    await rewrite(r.id, `paused_since = $2`, [since]);
    const waiting = await see(r.id);
    expect(waiting.request.timing).toMatchObject({ next: 'resolution', paused: true, dueAt: null });
    // From waiting to resolved it stays still, and starts again when reopened.
    await post(r.id, 'status', { status: 'resolved' });
    expect((await row(r.id)).paused_since).toEqual(since);
    await post(r.id, 'status', { status: 'open' });
    const t = await row(r.id);
    const stood = workingMinutesBetween(since, new Date(), DEFAULT_HOURS);
    expect(Math.abs(t.paused_minutes - stood)).toBeLessThanOrEqual(1);
    expect(t.paused_since).toBeNull();
    expect(Math.abs(t.resolution_due.getTime() - addWorkingMinutes(opened, 1440 + t.paused_minutes, DEFAULT_HOURS).getTime())).toBeLessThan(60_000);
  });

  it('gains nothing from being flicked to waiting and back (review, M1)', async () => {
    const r = await raise({ priority: 'urgent' });
    await post(r.id, 'messages', { kind: 'reply', body: 'Hello' });
    const before = await row(r.id);
    const started = Date.now();
    for (let i = 0; i < 40; i++) for (const s of ['waiting_client', 'open']) await asApp(kit, A.companyId, agent.id, (q) => q(`update tickets set status = $2 where id = $1`, [r.id, s]));
    const after = await row(r.id);
    // No more than the time that really went by, where a minute for each used to be forty.
    const gained = after.resolution_due.getTime() - before.resolution_due.getTime();
    expect(gained).toBeGreaterThanOrEqual(0);
    expect(gained).toBeLessThanOrEqual(Date.now() - started);
    expect(after.resolution_warn_at.getTime() - before.resolution_warn_at.getTime()).toBeLessThanOrEqual(Date.now() - started);
    expect(after.paused_minutes).toBeLessThanOrEqual(1);
  });

  it('keeps a miss that was due before the priority or client changed, though nobody had marked it (review, L1)', async () => {
    await A.c.post(`${base}/desk/plans`, plan({ clientId: simba, targets: { ...STARTING_TARGETS, urgent: { firstReply: 9000, resolve: 14_400 } } }));
    const past = new Date(Date.now() - 60_000);
    for (const change of [{ priority: 'low' }, { clientId: simba }]) {
      const r = await raise({ priority: 'urgent', clientId: kilima });
      await rewrite(r.id, 'first_response_due = $2, resolution_due = $2', [past]);
      const res = await agent.c.put(`${base}/desk/requests/${r.id}`, change);
      expect(res.body.request.missed, JSON.stringify(change)).toEqual({ firstReply: true, resolution: true });
      expect(res.body.events.filter((e: any) => e.kind === 'target_missed')).toHaveLength(2);
      expect((await row(r.id)).first_response_due.getTime()).toBeGreaterThan(Date.now());
    }
    // One lowered in good time has missed nothing.
    const ok = await raise({ priority: 'urgent' });
    expect((await agent.c.put(`${base}/desk/requests/${ok.id}`, { priority: 'low' })).body.request.missed).toEqual({ firstReply: false, resolution: false });
  });

  it('keeps the hours it was raised under, whatever they become (review, L2)', async () => {
    const always = Array.from({ length: 7 }, () => ({ opens: 0, closes: 1440 }));
    await A.c.put(`${base}/desk/settings`, { hours: always, autoCloseDays: 7 });
    const r = await raise();
    await post(r.id, 'messages', { kind: 'reply', body: 'Hello' });
    const before = await row(r.id);
    await A.c.put(`${base}/desk/settings`, { hours: DEFAULT_HOURS, autoCloseDays: 7 });
    for (const status of ['waiting_client', 'open']) await post(r.id, 'status', { status });
    const after = await row(r.id);
    expect(after.resolution_due.getTime() - before.resolution_due.getTime()).toBeLessThan(5000);
    await agent.c.put(`${base}/desk/requests/${r.id}`, { priority: 'high' });
    const high = await row(r.id);
    // Round the clock, but for public holidays: raised the evening before one, it is due after it.
    expect(Math.abs(high.resolution_due.getTime() - addWorkingMinutes(high.opened_at, 480, always).getTime())).toBeLessThan(5000);
    expect((await see(r.id)).request.timing.left).toBeGreaterThan(470);
    // One raised from now on has the new ones.
    const next = await row((await raise()).id);
    expect(next.first_response_due).toEqual(addWorkingMinutes(next.opened_at, 480, DEFAULT_HOURS));
  });

  it('marks a miss as it happens, once, and a later change never clears it', async () => {
    const r = await raise({ priority: 'urgent' });
    const past = new Date(Date.now() - 60_000);
    await rewrite(r.id, `first_response_due = $2`, [past]);
    const answered = (await post(r.id, 'messages', { kind: 'reply', body: 'Sorry for the wait' })).body;
    expect(answered.request.missed).toEqual({ firstReply: true, resolution: false });
    expect(answered.events.map((e: any) => [e.kind, e.to]).slice(-3)).toEqual([['status', 'open'], ['target_missed', 'first_reply'], ['escalation', '2']]);
    await agent.c.put(`${base}/desk/requests/${r.id}`, { priority: 'low' });
    await rewrite(r.id, `resolution_due = $2`, [past]);
    const closed = (await post(r.id, 'status', { status: 'closed' })).body;
    expect(closed.request).toMatchObject({ missed: { firstReply: true, resolution: true }, timing: null });
    expect(closed.events.filter((e: any) => e.kind === 'target_missed').map((e: any) => e.to)).toEqual(['first_reply', 'resolution']);
    expect(closed.events.filter((e: any) => e.kind === 'escalation')).toHaveLength(1);
    // Resolved in time, then closed long after: no miss.
    const ok = await raise();
    await post(ok.id, 'messages', { kind: 'reply', body: 'Done' });
    await post(ok.id, 'status', { status: 'resolved' });
    await rewrite(ok.id, `resolution_due = $2`, [past]);
    expect((await post(ok.id, 'status', { status: 'closed' })).body.request.missed).toEqual({ firstReply: false, resolution: false });
  });
});

describe('the worker’s watch', () => {
  it('warns the assignee at 75% and tells the help desk of a miss, each once', async () => {
    const r = await raise({ priority: 'high', assigneeId: employee.id });
    await kit.pg.exec(`set session_replication_role = replica; delete from notices; set session_replication_role = origin`);
    const t = await row(r.id);
    const tag = r.number;
    expect(await watch(t.first_response_warn_at.getTime() - 1000)).toMatchObject({ companies: 0, changed: 0 });
    await watch(t.first_response_warn_at);
    expect(await told()).toEqual([`employee request_reply_soon ${tag}`]);
    expect(await row(r.id)).toMatchObject({ escalation_level: 1, breached_response: false });
    expect(await watch(t.first_response_warn_at.getTime() + 60_000)).toMatchObject({ companies: 0 });
    await watch(t.first_response_due);
    // Everyone whose role runs the help desk: the owner and the support agent. Not the Project manager, who only looks.
    expect(await told()).toEqual([`agent request_reply_late ${tag}`, `ian request_reply_late ${tag}`, `employee request_reply_soon ${tag}`]);
    expect(await row(r.id)).toMatchObject({ escalation_level: 2, breached_response: true });
    await watch(t.first_response_due.getTime() + 600_000);
    expect(await told()).toHaveLength(3);
    // And the second target, the same way.
    await watch(t.resolution_warn_at);
    await watch(t.resolution_due);
    await watch(t.resolution_due.getTime() + 600_000);
    expect(await told()).toEqual([`employee request_due_soon ${tag}`, `agent request_late ${tag}`, `ian request_late ${tag}`, `agent request_reply_late ${tag}`, `ian request_reply_late ${tag}`, `employee request_reply_soon ${tag}`]);
    expect((await see(r.id)).events.slice(-4).map((e: any) => [e.kind, e.from, e.to, e.by])).toEqual([['escalation', '0', '1', null], ['target_missed', null, 'first_reply', null], ['escalation', '1', '2', null], ['target_missed', null, 'resolution', null]]);
  });

  it('does not warn of what is already missed, chase a request that waits for the client, or one answered', async () => {
    const late = await raise({ assigneeId: agent.id }, A);
    const waits = await raise({ assigneeId: agent.id }, A);
    await post(waits.id, 'messages', { kind: 'reply', body: 'Which one?' });
    await post(waits.id, 'status', { status: 'waiting_client' });
    await kit.pg.exec(`set session_replication_role = replica; delete from notices; set session_replication_role = origin`);
    const t = await row(late.id);
    await watch(t.first_response_due);
    expect(await told()).toEqual([`agent request_reply_late ${late.number}`, `ian request_reply_late ${late.number}`]);
    await watch((await row(waits.id)).resolution_due.getTime() + 86_400_000);
    expect((await told()).filter((x) => x.endsWith(waits.number))).toEqual([]);
    expect(await row(waits.id)).toMatchObject({ escalation_level: 0, breached_resolution: false });
  });

  it('tells of every miss once, whoever marked it, and of one on a request closed since (review, M2)', async () => {
    const past = new Date(Date.now() - 60_000);
    const clear = () => kit.pg.exec(`set session_replication_role = replica; delete from notices; set session_replication_role = origin`);
    // Marked by a change of subject; by the late reply itself; by raising the priority late; by closing it.
    const [edited, replied, raised, closed] = [await raise({ assigneeId: employee.id }), await raise({ assigneeId: employee.id }), await raise({ assigneeId: employee.id, priority: 'low' }), await raise({ assigneeId: employee.id })];
    for (const r of [edited, replied, closed]) await rewrite(r.id, 'first_response_due = $2', [past]);
    await rewrite(raised.id, 'opened_at = $2', [new Date(Date.now() - 21 * 86_400_000)]);
    await agent.c.put(`${base}/desk/requests/${edited.id}`, { subject: 'Edited' });
    await post(replied.id, 'messages', { kind: 'reply', body: 'Late' }, employee);
    await agent.c.put(`${base}/desk/requests/${raised.id}`, { priority: 'urgent' });
    await post(closed.id, 'status', { status: 'closed' });
    for (const r of [edited, replied, closed]) expect(await row(r.id), r.number).toMatchObject({ breached_response: true, told_late_response: false });
    await clear();
    await watch(Date.now());
    const want = (r: any, kind: string) => [`agent ${kind} ${r.number}`, `ian ${kind} ${r.number}`];
    const expected = [...want(edited, 'request_reply_late'), ...want(replied, 'request_reply_late'), ...want(raised, 'request_reply_late'), ...want(raised, 'request_late'), ...want(closed, 'request_reply_late')].sort();
    expect((await told()).sort()).toEqual(expected);
    for (let i = 1; i <= 3; i++) expect(await watch(Date.now() + i * 1000)).toMatchObject({ companies: 0 });
    expect(await told()).toHaveLength(expected.length);
    expect((await see(closed.id)).request.status).toBe('closed');
  });

  it('tells only people who can open the request', async () => {
    const [role] = await all(`insert into roles (company_id, name, is_system) values ($1, 'Editor only', false) returning id`, [A.companyId]);
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'desk', 'edit')`, [A.companyId, role.id]);
    await member(kit, A.companyId, 'editor@duka.example', 'Editor only');
    const r = await raise();
    await watch((await row(r.id)).first_response_due);
    expect((await told()).filter((x) => x.includes('late')).map((x) => x.split(' ')[0])).toEqual(['agent', 'ian']);
  });

  it('says once that a request has lain with nobody for 30 working minutes', async () => {
    const r = await raise({ priority: 'low' });
    const t = await row(r.id);
    expect(t.unassigned_warn_at).toEqual(addWorkingMinutes(t.opened_at, 30, DEFAULT_HOURS));
    await watch(t.unassigned_warn_at);
    await watch(t.unassigned_warn_at.getTime() + 60_000);
    expect(await told()).toEqual([`agent request_unassigned ${r.number}`, `ian request_unassigned ${r.number}`]);
    const taken = await raise({ priority: 'low', assigneeId: agent.id }, A);
    expect((await row(taken.id)).unassigned_warn_at).toBeNull();
  });

  it('closes what has stayed resolved for the company’s own number of days', async () => {
    await A.c.put(`${base}/desk/settings`, { hours: DEFAULT_HOURS, autoCloseDays: 3 });
    const r = await raise();
    await post(r.id, 'messages', { kind: 'reply', body: 'Done' });
    await post(r.id, 'status', { status: 'resolved' });
    const at = (await row(r.id)).resolved_at.getTime();
    await watch(at + 3 * 86_400_000 - 1000);
    expect((await row(r.id)).status).toBe('resolved');
    await watch(at + 3 * 86_400_000);
    const seen = await see(r.id);
    expect(seen.request.status).toBe('closed');
    expect(seen.events.at(-1)).toMatchObject({ kind: 'status', from: 'resolved', to: 'closed', by: null });
    expect(await told()).toEqual([]);
  });

  it('looks after each company apart, tells nobody who has left, and gets through more than one batch', async () => {
    const theirOwn = (await B.c.post(`${B.base}/desk/requests`, { subject: 'Ours' })).body.request;
    const gone = await member(kit, A.companyId, 'gone@duka.example', 'Support agent');
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [gone.id]);
    await asApp(kit, A.companyId, A.userId, (q) => q(`insert into tickets (company_id, subject, assignee_id, created_by) select $1, 'x' || i, $2, $2 from generate_series(1, 30) i`, [A.companyId, A.userId]));
    await kit.pg.query(`update tickets set created_at = created_at - interval '2 hours'`);
    const due = (await row(theirOwn.id)).first_response_due;
    const res = await watch(due.getTime() + 60_000);
    expect(res).toMatchObject({ companies: 2, errors: 0 });
    const names = await told();
    expect(names.filter((x) => x.includes(theirOwn.number) && x.startsWith('boss'))).toHaveLength(2); // late, and with nobody
    expect(names.some((x) => x.startsWith('gone'))).toBe(false);
    expect(await all(`select count(*)::int as n from notices n join tickets t on t.id = n.subject_id where t.company_id <> n.company_id`)).toEqual([{ n: 0 }]);
    expect(await all(`select count(*)::int as n from tickets where not breached_response`)).toEqual([{ n: 0 }]);
  });
});

describe('Home', () => {
  it('lists what is past its target: everything for whoever runs the desk, one’s own for everyone else', async () => {
    const late = async (who: { c: Mem['c'] }) => (await who.c.get(`${base}/home`)).body.attention.find((a: any) => a.kind === 'requests_late');
    const [mine, notMine] = [await raise({ assigneeId: employee.id }), await raise()];
    for (const who of [A, agent, pm, employee]) expect(await late(who)).toBeUndefined();
    const past = new Date(Date.now() - 60_000);
    for (const r of [mine, notMine]) await rewrite(r.id, 'first_response_due = $2', [past]);
    expect(await late(A)).toMatchObject({ tone: 'critical', count: 2, mine: false });
    expect(await late(agent)).toMatchObject({ count: 2, mine: false });
    expect(await late(employee)).toEqual({ kind: 'requests_late', tone: 'critical', count: 1, mine: true, request: { id: mine.id, number: mine.number } });
    // Whoever only looks, or has nothing to do with it, is not chased.
    for (const who of [pm, other]) expect(await late(who)).toBeUndefined();
    // Not while it waits for the client, once answered.
    await post(mine.id, 'messages', { kind: 'reply', body: 'Which one?' }, employee);
    await post(mine.id, 'status', { status: 'waiting_client' });
    await rewrite(mine.id, 'resolution_due = $2', [past]);
    expect(await late(employee)).toBeUndefined();
  });
});

describe('setting it up', () => {
  it('is for desk:admin, in the API and the database; seeing it for desk:view', async () => {
    for (const who of [agent, pm]) {
      expect((await setup(who)).can).toEqual({ change: false });
      for (const [m, path, body] of [['put', '/settings', {}], ['put', '/targets', {}], ['post', '/plans', {}], ['put', `/plans/${kilima}`, {}], ['post', `/plans/${kilima}/end`, {}], ['get', `/plans/choices?client=${kilima}`, undefined]] as const) {
        expect((await (who.c as any)[m](`${base}/desk${path}`, body)).status, `${m} ${path}`).toBe(403);
      }
    }
    for (const who of [employee, other]) expect((await who.c.get(`${base}/desk/setup`)).status).toBe(403);
    const PLAN = `insert into support_plans (company_id, client_id, name, starts_on, created_by) values ($1, $2, 'P', '2026-01-01', $3)`;
    for (const who of [agent, pm, employee]) {
      expect(await code(who.id, `insert into desk_settings (company_id, opens, closes) values ($1, array_fill(0, array[7]), array_fill(1440, array[7]))`, [A.companyId])).toBe('42501');
      expect(await code(who.id, `insert into desk_targets (company_id, priority, first_response_minutes, resolution_minutes) values ($1, 'low', 14400, 14400)`, [A.companyId])).toBe('42501');
      expect(await code(who.id, PLAN, [A.companyId, kilima, who.id])).toBe('42501');
    }
    // The owner may, but not in another's name, for another company's client, or into another company.
    expect(await code(A.userId, PLAN, [A.companyId, kilima, agent.id])).toBe('42501');
    expect(await code(A.userId, PLAN, [A.companyId, theirs, A.userId])).toBe('42501');
    expect(await code(A.userId, PLAN, [B.companyId, theirs, A.userId])).toBe('42501');
    expect(await code(A.userId, PLAN, [A.companyId, kilima, A.userId])).toBeUndefined();
    const [p] = await all(`select id from support_plans`);
    for (const who of [agent, pm]) expect(await code(who.id, `update support_plans set name = 'x' where id = $1`, [p.id])).toBe('42501');
    // The plan is out of sight of people with nothing to do with the help desk, and of another company.
    for (const who of [employee, other]) expect((await asApp(kit, A.companyId, who.id, (q) => q(`select 1 from support_plans`))).rows).toEqual([]);
    expect((await asApp(kit, B.companyId, B.userId, (q) => q(`select 1 from support_plans`))).rows).toEqual([]);
    expect(await code(A.userId, `delete from support_plans`)).toBe('42501');
    expect(await code(A.userId, `update support_plans set client_id = $1`, [simba])).toBe('42501');
    expect((await refusal(() => kit.pg.query(`truncate support_plans cascade`)))?.code).toBe('P0001');
  });

  it('says how far the public holidays are known, and warns before they run out (review, L5)', async () => {
    const on = (day: string) => kit.deps.db.run('axyon_app', { companyId: A.companyId, userId: A.userId }, async (sql) =>
      (await getDeskSetup(sql, { ...kit.deps, now: () => new Date(`${day}T09:00:00Z`) }, await loadActor(sql, A.companyId, A.userId))).holidays);
    expect(await on('2027-09-30')).toEqual({ through: 2027, runningOut: false });
    for (const day of ['2027-10-01', '2028-06-01']) expect(await on(day), day).toEqual({ through: 2027, runningOut: true });
  });

  it('refuses what makes no sense', async () => {
    const bad = async (m: 'put' | 'post', path: string, body: object, want: string) => {
      const res = await (A.c as any)[m](`${base}/desk${path}`, body);
      expect([res.status, res.body.error?.code], JSON.stringify(body)).toEqual([400, want]);
    };
    const one = (d: object | null) => [d, null, null, null, null, null, null];
    for (const hours of [undefined, [], one(null), one({ opens: 480, closes: 600 }), one({ opens: 900, closes: 480 }), one({ opens: -1, closes: 900 }), one({ opens: 0, closes: 1441 }), one({ opens: '8', closes: 900 })]) await bad('put', '/settings', { hours, autoCloseDays: 7 }, 'INVALID_HOURS');
    for (const autoCloseDays of [0, 91, 1.5, '7', undefined]) await bad('put', '/settings', { hours: DEFAULT_HOURS, autoCloseDays }, 'INVALID_DAYS');
    for (const urgent of [undefined, { firstReply: 4, resolve: 60 }, { firstReply: 60, resolve: 59 }, { firstReply: 60, resolve: 14_401 }, { firstReply: '60', resolve: 90 }]) await bad('put', '/targets', { targets: { ...STARTING_TARGETS, urgent } }, 'INVALID_TARGET');
    await bad('post', '/plans', plan({ name: ' ' }), 'INVALID_NAME');
    await bad('post', '/plans', plan({ clientId: theirs }), 'INVALID_CLIENT');
    await bad('post', '/plans', plan({ startsOn: '2026-02-30' }), 'INVALID_DATE');
    await bad('post', '/plans', plan({ endsOn: '2025-12-31' }), 'INVALID_DATE');
    for (const hoursIncluded of [0, -1, 1001, 1.234, '5']) await bad('post', '/plans', plan({ hoursIncluded }), 'INVALID_HOURS_INCLUDED');
    await bad('post', '/plans', plan({ projectId: kilima }), 'INVALID_PROJECT');
    await bad('post', '/plans', plan({ recurringInvoiceId: kilima }), 'INVALID_INVOICE');
  });

  it('keeps one active plan for a client, points only at that client’s own invoice and project, and ends for good', async () => {
    const project = async (clientId: string, name: string) => (await A.c.post(`${base}/projects`, { name, clientId })).body.id as string;
    const [ours, not] = [await project(kilima, 'Support'), await project(simba, 'Elsewhere')];
    expect((await A.c.post(`${base}/desk/plans`, plan({ projectId: not }))).body.error.code).toBe('INVALID_PROJECT');
    const made = await A.c.post(`${base}/desk/plans`, plan({ projectId: ours, hoursIncluded: 7.5 }));
    expect(made.body.plans[0]).toMatchObject({ client: { id: kilima, name: 'Kilima' }, project: { id: ours, name: 'Support' }, hoursIncluded: 7.5, state: 'active', targets: null });
    const id = made.body.plans[0].id;
    expect(await code(A.userId, `update support_plans set project_id = $1 where id = $2`, [not, id])).toBe('42501');
    expect((await A.c.get(`${base}/desk/plans/choices?client=${kilima}`)).body.projects).toEqual([{ id: ours, name: 'Support' }]);
    expect((await A.c.post(`${base}/desk/plans`, plan())).body.error.code).toBe('PLAN_EXISTS');
    expect(await code(A.userId, `insert into support_plans (company_id, client_id, name, starts_on, created_by) values ($1, $2, 'P', '2026-01-01', $3)`, [A.companyId, kilima, A.userId])).toBe('23505');
    // One whose last day has passed makes room.
    await A.c.put(`${base}/desk/plans/${id}`, plan({ endsOn: '2026-01-31' }));
    expect((await setup()).plans[0]).toMatchObject({ state: 'ended', endedOn: '2026-01-31' });
    expect((await A.c.post(`${base}/desk/plans`, plan({ name: 'Next' }))).status).toBe(201);
    expect((await A.c.put(`${base}/desk/plans/${id}`, plan())).body.error.code).toBe('PLAN_ENDED');
    for (const set of [`status = 'active'`, `name = 'x'`]) expect(await code(A.userId, `update support_plans set ${set} where id = $1`, [id]), set).toBe('42501');
  });

  it('says on a request what covers it, and that the client owes late, and refuses nothing (W2-D9)', async () => {
    const inv = async (daysAgo: number) => {
      const issueDate = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
      const res = await A.c.post(`${base}/invoices`, { clientId: kilima, issueDate, dueDate: issueDate, lines: [{ description: 'Care', quantity: 1, rate: 500_000, vat: 'standard' }] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    };
    await A.c.post(`${base}/desk/plans`, plan());
    const r = await raise({ clientId: kilima });
    expect((await see(r.id)).request.plan).toEqual({ name: 'Managed IT', invoiceRepeats: null, owesLate: false });
    await inv(5);
    expect((await see(r.id)).request.plan.owesLate).toBe(false);
    await inv(70);
    expect((await see(r.id)).request.plan.owesLate).toBe(true);
    expect((await raise({ clientId: kilima })).plan.owesLate).toBe(true);
    // Whoever only has the request to do is not told what the client owes.
    await post(r.id, 'assign', { assigneeId: employee.id });
    expect((await see(r.id, employee)).request).toMatchObject({ plan: null, timing: { next: 'first_reply' } });
  });
});

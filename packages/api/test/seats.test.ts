import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';
import { agree, publish } from './plan-kit.js';

// Seats (part TB-1): who takes one, that none is added past the plan's in any of the three places one can
// appear, for every role of the database that can write there, and that nobody is ever put out.
let kit: Kit;
let n = 0;
type Co = { c: Client; companyId: string; userId: string; base: string };
const company = async (): Promise<Co> => onboard(kit, `owner${++n}@seats.example`, `Seats ${n} Ltd`);
const used = async (o: Co) => (await asApp(kit, o.companyId, o.userId, async (q) => (await q(`select app_seats_used() as n`)).rows[0]!.n)) as number;
const roleId = async (o: Co, name: string) => (await kit.pg.query<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [o.companyId, name])).rows[0]!.id;
const newRole = async (o: Co, name: string, grants: string[]) => {
  const id = randomUUID();
  await kit.pg.query(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [id, o.companyId, name]);
  for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [o.companyId, id, ...g.split(':')]);
  return id;
};
const join = (o: Co, role: string) => member(kit, o.companyId, `p${++n}@seats.example`, role);
const invite = async (o: Co, role: string, c: Client = o.c) => c.post(`${o.base}/team/invitations`, { email: `i${++n}@seats.example`, roleId: await roleId(o, role) });
/** SQL as one of the app's database roles, inside a company or none. */
const as = (role: string, o: Co | null, sql: string, params: unknown[] = []) => refusal(() => kit.pg.transaction(async (tx) => {
  await tx.query(`set local role ${role}`);
  await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o?.companyId ?? '', o?.userId ?? '']);
  await tx.query(sql, params);
}));

beforeAll(async () => {
  // As production runs it: the functions' owner is no superuser.
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  await publish(kit.pg);
});
afterAll(async () => { await kit?.close(); });

describe('who takes a seat', () => {
  it('each standard role: everyone but the Employee, and one Viewer free', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, 100);
    expect(await used(o)).toBe(1);
    const roles = (await kit.pg.query<{ name: string }>(`select name from roles where company_id = $1 and name <> 'Owner' order by name`, [o.companyId])).rows.map((r) => r.name);
    const took: Record<string, number> = {};
    for (const r of roles) {
      const before = await used(o);
      await join(o, r);
      took[r] = (await used(o)) - before;
    }
    expect(took).toEqual(Object.fromEntries(roles.map((r) => [r, r === 'Employee' || r === 'Viewer' ? 0 : 1])));
    // A second person who only views takes one.
    const before = await used(o);
    await join(o, 'Viewer');
    expect((await used(o)) - before).toBe(1);
  });

  it('a role of one’s own by what it can do, whatever it is called; a grant over one’s own records is none', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, 100);
    await newRole(o, 'Free seat', ['tasks_unknown:view'.replace('tasks_unknown', 'projects'), 'desk:create']);
    await join(o, 'Free seat');
    expect(await used(o)).toBe(2);
    const own = await newRole(o, 'Own only', []);
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action, scope) values ($1, $2, 'claims', 'view', 'own')`, [o.companyId, own]);
    await join(o, 'Own only');
    expect(await used(o)).toBe(2);
    // "Only views" is every grant a view: `admin` covers every action.
    await newRole(o, 'Looks harmless', ['reports:view', 'desk:admin']);
    await join(o, 'Looks harmless');
    expect(await used(o)).toBe(3);
  });

  it('an open invitation holds its seat; one called off, run out or taken up does not', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, 100);
    const a = await invite(o, 'Accountant');
    expect(a.status).toBe(201);
    expect(await used(o)).toBe(2);
    expect((await o.c.req('DELETE', `${o.base}/team/invitations/${a.body.id}`)).status).toBe(200);
    expect(await used(o)).toBe(1);
    const b = await invite(o, 'Accountant');
    await kit.pg.query(`update invitations set expires_at = now() - interval '1 second', created_at = now() - interval '8 days' where id = $1`, [b.body.id]);
    expect(await used(o)).toBe(1);
    const c = await invite(o, 'Accountant');
    const joined = await kit.app.inject({ method: 'POST', url: `/v1/public/invitations/${c.body.token}/accept`, payload: { name: 'New Person', password: 'A long enough sentence 9' } });
    expect(joined.statusCode, joined.body).toBe(201);
    expect(await used(o)).toBe(2);
    // An invitation to only view counts on both sides of the one that is free.
    await invite(o, 'Viewer');
    expect(await used(o)).toBe(2);
    await invite(o, 'Viewer');
    expect(await used(o)).toBe(3);
  });

  it('someone with an end date still to come takes one, someone past it or gone does not; switching goods on adds nobody', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, 100);
    await kit.pg.query(`set session_replication_role = replica`);
    const later = await join(o, 'Accountant');
    const past = await join(o, 'Accountant');
    await kit.pg.query(`update memberships set expires_at = now() + interval '10 years' where user_id = $1`, [later.id]);
    await kit.pg.query(`update memberships set expires_at = now() - interval '1 day' where user_id = $1`, [past.id]);
    await kit.pg.query(`set session_replication_role = origin`);
    expect(await used(o)).toBe(2);
    const keeper = await join(o, 'Storekeeper');
    expect(await used(o)).toBe(3);
    expect((await o.c.put(`${o.base}/stock/settings`, { enabled: true })).status).toBe(200);
    expect(await used(o)).toBe(3);
    expect((await o.c.req('DELETE', `${o.base}/team/members/${keeper.id}`)).status).toBe(200);
    expect(await used(o)).toBe(2);
  });

  it('the Plan page names them one by one, and agrees with the count', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, 100);
    for (const r of ['Accountant', 'Viewer', 'Viewer', 'Employee']) await join(o, r);
    await invite(o, 'Billing');
    await invite(o, 'Employee');
    const p = (await o.c.get(`${o.base}/plan`)).body;
    expect(p.seats).toMatchObject({ used: 4, limit: 100 });
    expect(p.seats.people.filter((x: { why: string }) => x.why === 'seat')).toHaveLength(p.seats.used);
    expect(p.seats.people.map((x: { role: string; why: string; invited: boolean }) => [x.role, x.why, x.invited])).toEqual([
      ['Owner', 'seat', false], ['Accountant', 'seat', false], ['Viewer', 'view_only', false], ['Viewer', 'seat', false], ['Employee', 'nothing', false], ['Billing', 'seat', true], ['Employee', 'nothing', true],
    ]);
  });
});

describe('a full company', () => {
  let o: Co;
  let acc: { c: Client; id: string };
  let staff: { c: Client; id: string };
  let gone: { c: Client; id: string };
  beforeAll(async () => {
    o = await company();
    acc = await join(o, 'Accountant');
    staff = await join(o, 'Employee');
    gone = await join(o, 'Billing');
    await o.c.req('DELETE', `${o.base}/team/members/${gone.id}`);
    await agree(kit.pg, o.companyId, 3);
    expect((await invite(o, 'Billing')).status).toBe(201);
    expect(await used(o)).toBe(3);
  });

  it('says so in words, wherever someone is added, and changes nothing', async () => {
    const refused = [
      await invite(o, 'Billing'),
      await o.c.put(`${o.base}/team/members/${staff.id}`, { roleId: await roleId(o, 'Billing') }),
      await o.c.put(`${o.base}/roles/${await roleId(o, 'Employee')}`, { grants: ['invoices:view', 'invoices:create'] }),
    ];
    for (const r of refused) {
      expect([r.status, r.body.error.code]).toEqual([409, 'NO_SEAT']);
      expect(r.body.error.message).toMatch(/Every seat .* is in use/);
    }
    expect(await used(o)).toBe(3);
    // Those who take none still come in.
    expect((await invite(o, 'Employee')).status).toBe(201);
    expect((await invite(o, 'Viewer')).status).toBe(201);
    expect((await invite(o, 'Viewer')).status).toBe(409);
  });

  it('refuses each event by SQL, as the app’s own role', async () => {
    const billing = await roleId(o, 'Billing');
    const employee = await roleId(o, 'Employee');
    const own = randomUUID();
    await kit.pg.query(`insert into roles (id, company_id, name) values ($1, $2, 'Own')`, [own, o.companyId]);
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action, scope) values ($1, $2, 'reports', 'edit', 'own')`, [o.companyId, own]);
    await kit.pg.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [o.companyId, (await kit.pg.query<{ id: string }>(`insert into users (email, display_name) values ('own@seats.example', 'Own') returning id`)).rows[0]!.id, own]);
    const open = (await kit.pg.query<{ id: string }>(`select id from invitations where company_id = $1 and role_id = $2 and revoked_at is null`, [o.companyId, employee])).rows[0]!.id;
    const tries: Record<string, [string, unknown[]]> = {
      'an invitation': [`insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) values ($1, 'x@seats.example', $2, $3, $4, now() + interval '7 days')`, [o.companyId, billing, randomBytes(32), o.userId]],
      'two in one statement': [`insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) select $1, e, $2, decode(md5(e) || md5(e), 'hex'), $3, now() + interval '7 days' from unnest(array['y@seats.example', 'z@seats.example']) e`, [o.companyId, billing, o.userId]],
      'a role with rights given to someone without': [`update memberships set role_id = $2 where company_id = $1 and user_id = $3`, [o.companyId, billing, staff.id]],
      'someone who left coming back': [`update memberships set status = 'active' where company_id = $1 and user_id = $2`, [o.companyId, gone.id]],
      'a first grant to a role people hold': [`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'reports', 'edit')`, [o.companyId, employee]],
      'a grant over one’s own records widened to all': [`update role_permissions set scope = 'all' where company_id = $1 and role_id = $2`, [o.companyId, own]],
      'an invitation moved to a role with rights': [`update invitations set role_id = $2 where id = $1`, [open, billing]],
    };
    const ELSEWHERE = ['an invitation moved to a role with rights', 'a grant over one’s own records widened to all', 'someone who left coming back'];
    for (const [what, [sql, params]] of Object.entries(tries)) {
      const r = await as('axyon_app', o, sql, params);
      // Some never reach the count: the role has no right to change that column at all.
      expect(['PSEAT', '42501'], `${what}: ${JSON.stringify(r)}`).toContain(r?.code);
      if (!ELSEWHERE.includes(what)) expect(r?.code, what).toBe('PSEAT');
    }
    expect(await used(o)).toBe(3);
  });

  it('refuses the joining role too, and both of them with no company set', async () => {
    const billing = await roleId(o, 'Billing');
    const stranger = (await kit.pg.query<{ id: string }>(`insert into users (email, display_name) values ('stranger@seats.example', 'S') returning id`)).rows[0]!.id;
    const membership = `insert into memberships (company_id, user_id, role_id) values ($1, $2, $3) on conflict (company_id, user_id) do update set status = 'active', role_id = excluded.role_id`;
    const writes: [string, unknown[]][] = [
      [membership, [o.companyId, stranger, billing]],
      // Someone who left comes back by the joining statement itself.
      [membership, [o.companyId, gone.id, billing]],
      [`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'reports', 'edit')`, [o.companyId, await roleId(o, 'Employee')]],
      [`insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) values ($1, 'q@seats.example', $2, $3, $4, now() + interval '7 days')`, [o.companyId, billing, randomBytes(32), o.userId]],
    ];
    const got: string[] = [];
    for (const role of ['axyon_app', 'axyon_provisioner']) for (const co of [o, null]) for (const [i, [sql, params]] of writes.entries()) {
      const r = await as(role, co, sql, params);
      got.push(`${role} ${co ? 'set' : 'none'} ${i}: ${r ? 'refused' : 'LET IN'}`);
    }
    expect(got.filter((g) => g.endsWith('LET IN'))).toEqual([]);
    expect(await used(o)).toBe(3);
  });

  it('counts by itself, on each event and for whoever writes, with every other guard on the three tables out of the way', async () => {
    const billing = await roleId(o, 'Billing');
    const own = (await kit.pg.query<{ id: string }>(`select id from roles where company_id = $1 and name = 'Own'`, [o.companyId])).rows[0]!.id;
    const open = (await kit.pg.query<{ id: string }>(`select i.id from invitations i join roles r on r.id = i.role_id where i.company_id = $1 and r.name = 'Employee' and i.revoked_at is null`, [o.companyId])).rows[0]!.id;
    const alone = (role: string, sql: string, params: unknown[]) => refusal(() => kit.pg.transaction(async (tx) => {
      const { rows } = await tx.query<{ t: string; n: string }>(`select tgrelid::regclass::text as t, tgname as n from pg_trigger where not tgisinternal and tgname not like '%_seats_%' and tgrelid in ('memberships'::regclass, 'invitations'::regclass, 'role_permissions'::regclass)`);
      for (const r of rows) await tx.exec(`alter table ${r.t} disable trigger ${r.n}`);
      await tx.exec(`grant select, insert, update, delete on memberships, invitations, role_permissions to axyon_app, axyon_provisioner; create policy probe on role_permissions to axyon_app, axyon_provisioner using (true) with check (true); create policy probe on memberships to axyon_app, axyon_provisioner using (true) with check (true); create policy probe on invitations to axyon_app, axyon_provisioner using (true) with check (true)`);
      await tx.query(`set local role ${role}`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.companyId, o.userId]);
      await tx.query(sql, params);
      // Let through: undo it all the same.
      throw Object.assign(new Error('let in'), { code: 'LET IN' });
    }));
    const events: Record<string, [string, unknown[]]> = {
      'a member added': [`insert into memberships (company_id, user_id, role_id) select $1, id, $2 from users where email = 'stranger@seats.example'`, [o.companyId, billing]],
      'someone who left coming back': [`update memberships set status = 'active' where company_id = $1 and user_id = $2`, [o.companyId, gone.id]],
      'coming back by the joining statement': [`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3) on conflict (company_id, user_id) do update set status = 'active', role_id = excluded.role_id`, [o.companyId, gone.id, billing]],
      'a role changed': [`update memberships set role_id = $2 where company_id = $1 and user_id = $3`, [o.companyId, billing, staff.id]],
      'an invitation moved to a role with rights': [`update invitations set role_id = $2 where id = $1`, [open, billing]],
      'a grant over one’s own records widened to all': [`update role_permissions set scope = 'all' where company_id = $1 and role_id = $2`, [o.companyId, own]],
      'the free view-only person given more': [`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'invoices', 'create' from roles where company_id = $1 and name = 'Viewer'`, [o.companyId]],
      'a role with grants deleted from under nobody': [`delete from role_permissions where company_id = $1 and role_id = $2`, [o.companyId, billing]],
    };
    const got: Record<string, string | undefined> = {};
    for (const role of ['axyon_app', 'axyon_provisioner']) for (const [what, [sql, params]] of Object.entries(events)) got[`${role}: ${what}`] = (await alone(role, sql, params))?.code;
    expect(got).toEqual(Object.fromEntries(Object.keys(got).map((k) => [k, k.endsWith('from under nobody') ? 'LET IN' : 'PSEAT'])));
  });

  it('still lets the invitation that holds the last seat be taken up, once', async () => {
    const p = await company();
    await agree(kit.pg, p.companyId, 2);
    const inv = await invite(p, 'Billing');
    expect((await invite(p, 'Billing')).status).toBe(409);
    const accept = () => kit.app.inject({ method: 'POST', url: `/v1/public/invitations/${inv.body.token}/accept`, payload: { name: 'Last Seat', password: 'A long enough sentence 9' } });
    expect((await accept()).statusCode).toBe(201);
    expect((await accept()).statusCode).toBe(404);
    expect(await used(p)).toBe(2);
  });

  it('a person who joins when there is none is told what to do, not what is wrong with the plan', async () => {
    const p = await company();
    const inv = await invite(p, 'Employee');
    await agree(kit.pg, p.companyId, 1);
    // The role is given rights over the seats' heads: only the schema's owner can.
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'invoices', 'create')`, [p.companyId, await roleId(p, 'Employee')]);
    await kit.pg.query(`update invitations set expires_at = now() where false`);
    // Its seat is held already, so it goes through: over the limit, and nobody is stopped.
    const r = await kit.app.inject({ method: 'POST', url: `/v1/public/invitations/${inv.body.token}/accept`, payload: { name: 'Over Limit', password: 'A long enough sentence 9' } });
    expect(r.statusCode, r.body).toBe(201);
    expect(await used(p)).toBe(2);
  });
});

describe('over the limit', () => {
  it('puts nobody out: they work, roles are edited and people swapped, and only adding is refused', async () => {
    const o = await company();
    const people = [await join(o, 'Accountant'), await join(o, 'Billing'), await join(o, 'Sales')];
    await agree(kit.pg, o.companyId, 2);
    expect(await used(o)).toBe(4);
    for (const p of people) expect((await p.c.get(`${o.base}/access`)).status).toBe(200);
    // A role's grants are taken out and put back in one transaction.
    const sales = await roleId(o, 'Sales');
    const r = await o.c.put(`${o.base}/roles/${sales}`, { grants: ['crm:view', 'crm:create'] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await o.c.put(`${o.base}/team/members/${people[2]!.id}`, { roleId: await roleId(o, 'Billing') })).status).toBe(200);
    expect((await invite(o, 'Billing')).status).toBe(409);
    // One out: still over, still no room.
    expect((await o.c.req('DELETE', `${o.base}/team/members/${people[0]!.id}`)).status).toBe(200);
    expect((await invite(o, 'Billing')).status).toBe(409);
    expect((await o.c.req('DELETE', `${o.base}/team/members/${people[1]!.id}`)).status).toBe(200);
    expect((await o.c.req('DELETE', `${o.base}/team/members/${people[2]!.id}`)).status).toBe(200);
    expect((await invite(o, 'Billing')).status).toBe(201);
  });
});

describe('no limit', () => {
  it('for a company from before the price list, and one that is never charged', async () => {
    const o = await company();
    await agree(kit.pg, o.companyId, null);
    const free = await company();
    await kit.pg.query(`update subscriptions set no_charge = true, trial_ends_at = null, status = 'active' where id = (select subscription_id from companies where id = $1)`, [free.companyId]);
    for (const c of [o, free]) {
      for (let i = 0; i < 12; i++) expect((await invite(c, 'Billing')).status, `${c.companyId} ${i}`).toBe(201);
      expect((await c.c.get(`${c.base}/plan`)).body.seats).toMatchObject({ used: 13, limit: null });
    }
  });
});

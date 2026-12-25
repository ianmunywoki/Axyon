import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Who gets into a company, and as what (migration 0057). Until it, any member could write an
// invitation to any role by SQL as the app's own database role, with a link of their own, and
// accept it: an Employee became an Owner. The rules here are services/team.ts's own.

type Mem = Awaited<ReturnType<typeof member>>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
let B: Awaited<ReturnType<typeof onboard>>;
let employee: Mem;
let viewer: Mem;
let partner: Mem;
let inviter: Mem; // users: view and create, and the Viewer's grants
let changer: Mem; // users: view and edit, and the Viewer's grants
let remover: Mem; // users: view and delete, and the Viewer's grants

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const roleId = async (name: string, company = A.companyId) => (await one<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [company, name])).id;
const roleOf = async (id: string) => (await one<{ name: string }>(`select r.name from memberships m join roles r on r.id = m.role_id where m.company_id = $1 and m.user_id = $2`, [A.companyId, id])).name;
const app = (who: string | null, work: (q: Q) => Promise<unknown>) => refusal(() => asApp(kit, A.companyId, who, work));
const token = () => randomBytes(32).toString('base64url');
const hash = (t: string) => createHash('sha256').update(t).digest();

interface Inv { email?: string; role: string; by: string; token?: string; days?: number; id?: string; created?: string; accepted?: string | null; revoked?: string | null }
/** An invitation written by SQL. */
const write = (q: Q, i: Inv) => q(
  `insert into invitations (id, company_id, email, role_id, token_hash, invited_by, created_at, expires_at, accepted_at, revoked_at)
   values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), now() + make_interval(days => $8::int), $9::timestamptz, $10::timestamptz)`,
  [i.id ?? randomUUID(), A.companyId, i.email ?? `x${randomBytes(4).toString('hex')}@guard.example`, i.role, hash(i.token ?? token()), i.by, i.created ?? null, i.days ?? 7, i.accepted ?? null, i.revoked ?? null]);
const forge = (who: string, i: Omit<Inv, 'by'> & { by?: string }) => app(who, (q) => write(q, { by: who, ...i }));

/** Run SQL as the role that joins people to a company, as services/team.ts does: the company set, no person. */
const asProvisioner = (work: (q: Q) => Promise<unknown>) => refusal(() => kit.pg.transaction(async (tx) => {
  await tx.query(`set local role axyon_provisioner`);
  await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true)`, [A.companyId]);
  await work((sql, params) => tx.query(sql, params) as never);
}));

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@guard.example', 'Guard Ltd');
  B = await onboard(kit, 'other@guard.example', 'Other Ltd');
  employee = await member(kit, A.companyId, 'staff@guard.example', 'Employee');
  viewer = await member(kit, A.companyId, 'viewer@guard.example', 'Viewer');
  partner = await member(kit, A.companyId, 'partner@guard.example', 'Owner');
  const team = await A.c.get(`${A.base}/team`);
  const grants = (team.body.roles as { name: string; grants: string[] }[]).find((r) => r.name === 'Viewer')!.grants;
  const custom = async (name: string, action: string) => {
    const made = await A.c.post(`${A.base}/roles`, { name, grants: [...new Set([...grants, 'users:view'])] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    // The Roles page offers no change to who works here: the grant is put in as Axyon itself would.
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'users', $2 from roles where id = $1 on conflict do nothing`, [await roleId(name), action]);
    return member(kit, A.companyId, `${name.toLowerCase()}@guard.example`, name);
  };
  inviter = await custom('Inviter', 'create');
  changer = await custom('Changer', 'edit');
  remover = await custom('Remover', 'delete');
  expect((await A.c.post(`${A.base}/roles`, { name: 'Helper', grants: ['clients:view'] })).status).toBe(201);
}, 120_000);

afterAll(async () => {
  await kit?.close();
});

describe('inviting', () => {
  it('an Employee can’t invite themselves as Owner by SQL and accept it', async () => {
    const t = token();
    const refused = await forge(employee.id, { email: 'staff@guard.example', role: await roleId('Owner'), token: t });
    const joined = await employee.c.post(`/v1/public/invitations/${t}/accept`);
    expect({ code: refused?.code, joined: joined.status, role: await roleOf(employee.id) }).toEqual({ code: '42501', joined: 404, role: 'Employee' });
  });

  it('nobody without users:create invites anyone, to any role, as anyone', async () => {
    for (const who of [employee, viewer, changer, remover]) {
      for (const role of ['Employee', 'Viewer', 'Accountant', 'Owner']) {
        expect((await forge(who.id, { role: await roleId(role) }))?.code, role).toBe('42501');
      }
      // In the owner's name.
      expect((await forge(who.id, { role: await roleId('Owner'), by: A.userId }))?.code).toBe('42501');
      expect((await who.c.post(`${A.base}/team/invitations`, { email: 'new@guard.example', roleId: await roleId('Viewer') })).status).toBe(403);
    }
    // Nor work with no person set, nor someone from another company, nor someone who has left.
    const plain = await roleId('Employee');
    expect((await app(null, (q) => write(q, { role: plain, by: A.userId })))?.code).toBe('42501');
    expect((await forge(B.userId, { role: await roleId('Viewer') }))?.code).toBe('42501');
    const gone = await member(kit, A.companyId, 'gone@guard.example', 'Owner');
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [gone.id]);
    expect((await forge(gone.id, { role: await roleId('Viewer') }))?.code).toBe('42501');
  });

  it('someone who may invite stays within the API’s own rules, by SQL too', async () => {
    const api = async (who: Mem | typeof A, role: string) => (await who.c.post(`${A.base}/team/invitations`, { email: `r${randomBytes(4).toString('hex')}@guard.example`, roleId: await roleId(role) })).status;
    const all = (await kit.pg.query<{ name: string }>(`select name from roles where company_id = $1 order by name`, [A.companyId])).rows.map((r) => r.name);
    expect(all).toContain('Storekeeper');
    // Every role of the company, by three people: the database's answer is the API's. While the company
    // holds no goods, the stock grants count for nobody but the owner (loadActor), and so do they here.
    for (const goods of [false, true]) {
      await kit.pg.query(`insert into stock_settings (company_id, enabled, updated_by) values ($1, $2, $3) on conflict (company_id) do update set enabled = excluded.enabled`, [A.companyId, goods, A.userId]);
      for (const [label, who, id] of [['owner', A, A.userId], ['partner', partner, partner.id], ['inviter', inviter, inviter.id]] as const) {
        const seen: Record<string, string> = {};
        for (const role of all) {
          const status = await api(who as Mem, role);
          const db = await forge(id, { role: await roleId(role) });
          expect(db === null, `${label} invites ${role}: API ${status}, database ${db?.message ?? 'let it in'}`).toBe(status === 201);
          if (db) expect(db.code).toBe('42501');
          seen[role] = db ? 'no' : 'yes';
        }
        if (label === 'owner') expect(Object.values(seen)).not.toContain('no');
        if (label === 'partner') expect(seen).toMatchObject({ Owner: 'no', Billing: 'yes', Storekeeper: goods ? 'yes' : 'no', Accountant: goods ? 'yes' : 'no' });
        if (label === 'inviter') expect(seen).toMatchObject({ Owner: 'no', Accountant: 'no', Employee: 'yes' });
      }
    }
    await kit.pg.query(`update stock_settings set enabled = false`);
  }, 60_000);

  it('is written in the inviter’s own name, open, for seven days at most, to one plain address not already here', async () => {
    const role = await roleId('Employee');
    expect((await forge(inviter.id, { role, by: A.userId }))?.code).toBe('42501');
    expect((await forge(inviter.id, { role, days: 8 }))?.code).toBe('42501');
    expect((await forge(inviter.id, { role, accepted: '2026-12-01' }))?.code).toBe('42501');
    expect((await forge(inviter.id, { role, revoked: '2026-12-01' }))?.code).toBe('42501');
    expect((await forge(inviter.id, { role, email: 'a@b.example,c@d.example' }))?.code).toBe('23514');
    expect((await forge(inviter.id, { role, email: 'viewer@guard.example' }))?.code).toBe('23505');
    expect((await forge(inviter.id, { role: await roleId('Viewer', B.companyId) }))?.code).toMatch(/^(23503|42501)$/);
    // The time it was sent is the database's.
    const id = randomUUID();
    expect(await forge(inviter.id, { role, id, created: '2020-01-01' })).toBeNull();
    expect((await one<{ ok: boolean }>(`select created_at > now() - interval '1 hour' as ok from invitations where id = $1`, [id])).ok).toBe(true);
  });
});

describe('changing an invitation', () => {
  const open = async () => {
    const r = await inviter.c.post(`${A.base}/team/invitations`, { email: `o${randomBytes(4).toString('hex')}@guard.example`, roleId: await roleId('Employee') });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; token: string; email: string };
  };
  const live = async (id: string) => (await one<{ ok: boolean }>(`select revoked_at is null and accepted_at is null as ok from invitations where id = $1`, [id])).ok;

  it('is called off by whoever may invite, once, and never brought back', async () => {
    const i = await open();
    for (const who of [employee, viewer, changer, remover]) {
      expect((await app(who.id, (q) => q(`update invitations set revoked_at = now() where id = $1`, [i.id])))?.code).toBe('42501');
    }
    expect((await app(null, (q) => q(`update invitations set revoked_at = now() where id = $1`, [i.id])))?.code).toBe('42501');
    expect(await live(i.id)).toBe(true);
    expect((await inviter.c.req('DELETE', `${A.base}/team/invitations/${i.id}`)).status).toBe(200);
    // Bringing it back, by whoever may invite or by the owner.
    for (const who of [inviter.id, A.userId]) {
      expect((await app(who, (q) => q(`update invitations set revoked_at = null where id = $1`, [i.id])))?.code).toBe('42501');
    }
    expect(await live(i.id)).toBe(false);
    expect((await inviter.c.get(`/v1/public/invitations/${i.token}`)).status).toBe(404);
  });

  it('nothing else about it changes, and it is never deleted', async () => {
    const i = await open();
    for (const set of [`role_id = '${await roleId('Owner')}'`, `email = 'staff@guard.example'`, `expires_at = now() + interval '1 year'`, `accepted_at = now()`, `token_hash = sha256('x')`]) {
      expect((await app(A.userId, (q) => q(`update invitations set ${set} where id = $1`, [i.id])))?.code, set).toBe('42501');
    }
    expect((await app(A.userId, (q) => q(`delete from invitations where id = $1`, [i.id])))?.code).toBe('42501');
    expect((await app(A.userId, (q) => q(`truncate invitations`)))?.code).toBe('42501');
    // ON CONFLICT is an insert first.
    const plain = await roleId('Employee');
    expect((await app(employee.id, (q) => q(
      `insert into invitations (id, company_id, email, role_id, token_hash, invited_by, expires_at) values ($1, $2, 'c@guard.example', $3, $4, $5, now() + interval '1 day')
       on conflict (id) do update set revoked_at = now()`, [i.id, A.companyId, plain, hash(token()), employee.id])))?.code).toBe('42501');
  });

  it('sending it again replaces the one before', async () => {
    const i = await open();
    const again = await inviter.c.post(`${A.base}/team/invitations`, { email: i.email, roleId: await roleId('Employee') });
    expect(again.status).toBe(201);
    expect(await live(i.id)).toBe(false);
    expect(again.body.token).not.toBe(i.token);
  });

  it('what someone sent stops when their role changes or they leave, done by people who may not invite', async () => {
    const sentBy = async (email: string) => {
      const m = await member(kit, A.companyId, email, 'Inviter');
      const r = await m.c.post(`${A.base}/team/invitations`, { email: `by-${email}`, roleId: await roleId('Employee') });
      expect(r.status).toBe(201);
      return { m, id: r.body.id as string };
    };
    // Nobody changes someone who can do more than they can: the sender is put in a plain role first, by hand.
    for (const [who, change] of [[changer, 'role'], [remover, 'leave']] as const) {
      const s = await sentBy(`sender-${change}@guard.example`);
      await kit.pg.query(`update memberships set role_id = $2 where company_id = $1 and user_id = $3`, [A.companyId, await roleId('Employee'), s.m.id]);
      const r = change === 'role'
        ? await who.c.put(`${A.base}/team/members/${s.m.id}`, { roleId: await roleId('Helper') })
        : await who.c.req('DELETE', `${A.base}/team/members/${s.m.id}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await live(s.id), change).toBe(false);
    }
  });
});

describe('the security review of pull request 78', () => {
  it('L1: a membership update that changes nothing calls off nothing, and nobody junior calls off a senior’s invitation', async () => {
    const sent = await partner.c.post(`${A.base}/team/invitations`, { email: 'senior@guard.example', roleId: await roleId('Employee') });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const callOff = `update invitations set revoked_at = now() where id = $1`;
    for (const who of [changer, remover]) {
      for (const same of ['role_id = role_id', 'status = status']) {
        expect((await app(who.id, async (q) => { await q(`update memberships set ${same} where user_id = $1`, [partner.id]); await q(callOff, [sent.body.id]); }))?.code).toBe('42501');
      }
    }
    expect((await one<{ open: boolean }>(`select revoked_at is null as open from invitations where id = $1`, [sent.body.id])).open).toBe(true);
    // By the API: giving someone the role they have changes nothing, their invitations included.
    const m = await member(kit, A.companyId, 'same@guard.example', 'Inviter');
    const theirs = await m.c.post(`${A.base}/team/invitations`, { email: 'kept@guard.example', roleId: await roleId('Employee') });
    expect((await A.c.put(`${A.base}/team/members/${m.id}`, { roleId: await roleId('Inviter') })).status).toBe(200);
    expect((await one<{ open: boolean }>(`select revoked_at is null as open from invitations where id = $1`, [theirs.body.id])).open).toBe(true);
    expect((await A.c.put(`${A.base}/team/members/${m.id}`, { roleId: await roleId('Employee') })).status).toBe(200);
    expect((await one<{ open: boolean }>(`select revoked_at is null as open from invitations where id = $1`, [theirs.body.id])).open).toBe(false);
  });

  it('L3: an address is one account, whatever dot ends its domain', async () => {
    const New = B.c.constructor as new (a: unknown) => typeof B.c;
    const signUp = (email: string) => new New(kit.app).post('/v1/signup', { companyName: 'Twin', plan: 'business', ownerName: 'T', email, password: 'Long rains in Kisumu town' });
    expect((await signUp('ian@guard.example.')).body.error.code).toBe('EMAIL_TAKEN');
    expect((await asProvisioner((q) => q(`insert into users (email, display_name) values ('other@guard.example.', 'Twin')`)))?.code).toBe('23505');
    // Inviting: someone here is found, and one open invitation an address, both ways of writing it.
    const plain = await roleId('Employee');
    const invite = (email: string) => A.c.post(`${A.base}/team/invitations`, { email, roleId: plain });
    expect((await invite('viewer@guard.example.')).body.error.code).toBe('ALREADY_MEMBER');
    expect((await forge(A.userId, { role: plain, email: 'viewer@guard.example.' }))?.code).toBe('23505');
    const first = await invite('dotted@guard.example');
    expect((await forge(A.userId, { role: plain, email: 'dotted@guard.example.' }))?.code).toBe('23505');
    const second = await invite('dotted@guard.example.');
    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await one<{ open: boolean }>(`select revoked_at is null as open from invitations where id = $1`, [first.body.id])).open).toBe(false);
    // Someone whose account has no dot takes an invitation written with one.
    const known = await A.c.post(`${A.base}/team/invitations`, { email: 'other@guard.example.', roleId: plain });
    expect((await new New(kit.app).get(`/v1/public/invitations/${known.body.token}`)).body.hasAccount).toBe(true);
    expect((await B.c.post(`/v1/public/invitations/${known.body.token}/accept`)).status).toBe(200);
    expect((await A.c.req('DELETE', `${A.base}/team/members/${B.userId}`)).status).toBe(200);
  });

  it('L3: wrong passwords are counted for the address, however many dots end it', async () => {
    const c = new (B.c.constructor as new (a: unknown) => typeof B.c)(kit.app);
    const wrong = async (dots: number) => (await c.post('/v1/auth/login', { email: `counted@guard.example${'.'.repeat(dots)}`, password: 'Not the password 1!' })).status;
    const said: number[] = [];
    for (const dots of [0, 1, 0, 1, 0, 1]) said.push(await wrong(dots));
    expect(said).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('L3: accounts that already differ by that dot both sign in, and an invitation is for the one spelled like it', async () => {
    const New = B.c.constructor as new (a: unknown) => typeof B.c;
    const real = await member(kit, B.companyId, 'twin@guard.example', 'Viewer');
    const dotted = await member(kit, B.companyId, 'twin@guard.example.', 'Viewer');
    const lone = await member(kit, B.companyId, 'lone@guard.example.', 'Viewer');
    const me = async (email: string) => {
      const c = new New(kit.app);
      expect((await c.post('/v1/auth/login', { email, password: 'Team password 2026!' })).status, email).toBe(200);
      return (await one<{ id: string }>(`select user_id as id from sessions where user_id = any($1)`, [[real.id, dotted.id, lone.id]])).id;
    };
    const as = async (email: string) => { await kit.pg.query(`delete from sessions where user_id = any($1)`, [[real.id, dotted.id, lone.id]]); return me(email); };
    expect(await as('twin@guard.example')).toBe(real.id);
    expect(await as('Twin@Guard.example.')).toBe(dotted.id);
    // An account with the dot, its owner typing it with or without.
    expect(await as('lone@guard.example.')).toBe(lone.id);
    expect(await as('lone@guard.example')).toBe(lone.id);
    const i = await A.c.post(`${A.base}/team/invitations`, { email: 'twin@guard.example', roleId: await roleId('Employee') });
    const accept = `update invitations set accepted_at = now(), accepted_user_id = $2 where id = $1`;
    expect((await asProvisioner((q) => q(accept, [i.body.id, dotted.id])))?.code).toBe('42501');
    expect((await one<{ n: number }>(`select count(*)::int as n from users where id = $1`, [real.id])).n).toBe(1);
  });

  it('M1: one that lasts longer than seven days is not accepted, however it was written', async () => {
    const i = await A.c.post(`${A.base}/team/invitations`, { email: 'other@guard.example', roleId: await roleId('Employee') });
    await kit.pg.query(`update invitations set expires_at = now() + interval '1 year' where id = $1`, [i.body.id]);
    expect((await B.c.post(`/v1/public/invitations/${i.body.token}/accept`)).status).toBe(403);
    await kit.pg.query(`update invitations set revoked_at = now() where id = $1`, [i.body.id]);
  });
});

describe('joining', () => {
  const invited = async (email: string, role: string) => {
    const r = await A.c.post(`${A.base}/team/invitations`, { email, roleId: await roleId(role) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; token: string };
  };

  it('works as before: someone new, someone with an account, and someone coming back', async () => {
    const fresh = await invited('fresh@guard.example', 'Viewer');
    expect((await new (B.c.constructor as new (a: unknown) => typeof B.c)(kit.app).post(`/v1/public/invitations/${fresh.token}/accept`, { name: 'Fresh', password: 'Long rains in Kisumu town' })).status).toBe(201);
    const known = await invited('other@guard.example', 'Accountant');
    expect((await B.c.post(`/v1/public/invitations/${known.token}/accept`)).status).toBe(200);
    expect(await roleOf(B.userId)).toBe('Accountant');
    expect((await A.c.req('DELETE', `${A.base}/team/members/${B.userId}`)).status).toBe(200);
    const back = await invited('other@guard.example', 'Viewer');
    expect((await B.c.post(`/v1/public/invitations/${back.token}/accept`)).status).toBe(200);
    expect(await roleOf(B.userId)).toBe('Viewer');
    expect((await A.c.req('DELETE', `${A.base}/team/members/${B.userId}`)).status).toBe(200);
  });

  it('the role that joins people brings in only who was invited, as what they were invited to', async () => {
    const owner = await roleId('Owner');
    const join = `insert into memberships (company_id, user_id, role_id) values ($1, $2, $3) on conflict (company_id, user_id) do update set status = 'active', role_id = excluded.role_id`;
    // Nobody invited: a new person, one who left, and one who is here already.
    for (const id of [B.userId, employee.id]) expect((await asProvisioner((q) => q(join, [A.companyId, id, owner])))?.code).toBe('42501');
    expect((await asProvisioner((q) => q(`update memberships set role_id = $2 where user_id = $1`, [employee.id, owner])))?.code).toBe('42501');
    // Somebody else's invitation, and one's own for more than it gives.
    const i = await invited('cousin@guard.example', 'Accountant');
    const accept = `update invitations set accepted_at = now(), accepted_user_id = $2 where id = $1`;
    expect((await asProvisioner((q) => q(accept, [i.id, employee.id])))?.code).toBe('42501');
    const mine = await invited('other@guard.example', 'Viewer');
    expect((await asProvisioner(async (q) => { await q(accept, [mine.id, B.userId]); await q(join, [A.companyId, B.userId, owner]); }))?.code).toBe('42501');
    // One called off, run out or used is not accepted.
    await kit.pg.query(`update invitations set expires_at = now() - interval '1 minute' where id = $1`, [mine.id]);
    expect((await asProvisioner((q) => q(accept, [mine.id, B.userId])))?.code).toBe('42501');
    await kit.pg.query(`update invitations set expires_at = now() + interval '1 day', revoked_at = now() where id = $1`, [mine.id]);
    expect((await asProvisioner((q) => q(accept, [mine.id, B.userId])))?.code).toBe('42501');
    expect(await roleOf(employee.id)).toBe('Employee');
  });
});

describe('the neighbours', () => {
  it('a membership: no role one can’t give, no return, no joining date rewritten, by SQL', async () => {
    const owner = await roleId('Owner');
    const set = (who: string, what: string, id: string) => app(who, (q) => q(`update memberships set ${what} where user_id = $1`, [id]));
    expect((await set(employee.id, `role_id = '${owner}'`, employee.id))?.code).toBe('42501');
    expect((await set(employee.id, `role_id = '${owner}'`, viewer.id))?.code).toBe('42501');
    expect((await set(employee.id, `created_at = '2001-01-01'`, viewer.id))?.code).toBe('42501');
    expect((await set(A.userId, `created_at = '2001-01-01'`, viewer.id))?.code).toBe('42501');
    expect((await set(employee.id, `status = status`, viewer.id))?.code).toBe('42501');
    expect((await app(employee.id, (q) => q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [A.companyId, B.userId, owner])))?.code).toBe('42501');
    expect((await app(A.userId, (q) => q(`delete from memberships where user_id = $1`, [viewer.id])))?.code).toBe('42501');
  });

  it('roles and grants, the company’s owner, people and their sign-ins: none is the app’s to change this way', async () => {
    const tries: [string, unknown[]][] = [
      [`insert into roles (company_id, name, is_system) values ($1, 'Mine', false)`, [A.companyId]],
      [`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'users', 'admin')`, [A.companyId, await roleId('Employee')]],
      [`update roles set name = 'Boss' where id = $1`, [await roleId('Employee')]],
      [`update role_permissions set module = 'users' where role_id = $1`, [await roleId('Viewer')]],
      [`delete from role_permissions where role_id = $1`, [await roleId('Viewer')]],
      [`update companies set owner_user_id = $1`, [employee.id]],
      [`insert into users (email, display_name) values ('y@guard.example', 'Y')`, []],
      [`update users set email = 'ian2@guard.example' where id = $1`, [employee.id]],
      [`insert into sessions (token_hash, user_id, expires_at) values ('\\x00', $1, now())`, [A.userId]],
      [`update sessions set user_id = $1`, [employee.id]],
      [`select 1 from user_credentials`, []],
    ];
    for (const who of [employee.id, partner.id]) for (const [text, params] of tries) expect((await app(who, (q) => q(text, params)))?.code, text).toBe('42501');
  });
});

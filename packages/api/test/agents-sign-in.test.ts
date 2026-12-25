import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newToken, tokenHash } from '../src/security/crypto.js';
import { resolveSession } from '../src/services/auth.js';
import { Client, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/** An AI agent is never signed up, invited, given a password or a session, by the API or by any role (migration 0072). */
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
let person: Awaited<ReturnType<typeof member>>;
const agent = randomUUID();
const START = Date.parse('2026-12-10T08:00:00Z');
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
async function as(role: string, sql: string, params: unknown[] = []) {
  await kit.pg.exec('begin');
  try {
    await kit.pg.exec(`set local role ${role}`);
    await kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true)`, [A.companyId]);
    return (await kit.pg.query(sql, params)).rows;
  } finally {
    await kit.pg.exec('rollback');
  }
}

beforeAll(async () => {
  kit = await makeKit(START, {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@never.co.ke', 'Never Ltd');
  person = await member(kit, A.companyId, 'person@never.co.ke', 'Accountant');
  await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'Bank agent', true)`, [agent, `agent-${agent}@agents.invalid`]);
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('an address of an agent', () => {
  const addresses = [`agent-${agent}@agents.invalid`, 'someone@agents.invalid', 'Someone@AGENTS.invalid', 'someone@agents.invalid.'];
  it('is taken by nobody who signs up, is invited or signs in', async () => {
    const c = new Client(kit.app);
    for (const email of addresses) {
      expect((await c.post('/v1/signup', { companyName: 'X Ltd', ownerName: 'X', email, password: 'a long enough password 1', plan: 'business' })).body.error.code, email).toBe('INVALID_EMAIL');
      const role = (await q<{ id: string }>(`select id from roles where company_id = $1 and name = 'Viewer'`, [A.companyId]))[0]!.id;
      expect((await A.c.post(`${A.base}/team/invitations`, { email, roleId: role })).body.error.code, email).toBe('INVALID_EMAIL');
      expect((await c.post('/v1/auth/login', { email, password: 'a long enough password 1' })).status, email).toBe(401);
    }
    expect(await q(`select 1 from users where email like '%agents.invalid%' and id <> $1`, [agent])).toEqual([]);
  });
  it('goes with an agent and with nobody else, whoever writes it', async () => {
    const add = (email: string, isAgent: boolean) => `insert into users (id, email, display_name, is_agent) values (gen_random_uuid(), '${email}', 'X', ${isAgent})`;
    for (const sql of [add('x@agents.invalid', false), add('x@agents.invalid.', false)]) expect((await refusal(() => as('axyon_provisioner', sql)))?.code).toBe('23514');
    // Signing up makes no agent, with either address.
    for (const email of ['x@never.co.ke', 'x@agents.invalid']) expect(await refusal(() => as('axyon_provisioner', add(email, true)))).toMatchObject({ code: '42501', message: expect.stringMatching(/not signed up/) });
    expect((await refusal(() => q(add('x@never.co.ke', true))))?.code).toBe('23514');
    expect((await refusal(() => q(`update users set email = 'person@agents.invalid' where id = $1`, [person.id])))?.code).toBe('23514');
  });
});

describe('a password or a session for an agent', () => {
  const session = (id: string, hash: Buffer) => [`insert into sessions (token_hash, user_id, mfa_passed, expires_at, password_version) values (decode($1, 'hex'), $2, true, now() + interval '10 years', 1)`, [hash.toString('hex'), id]] as const;
  it('is written by no role, nor moved to it', async () => {
    const no = { code: '42501', message: expect.stringMatching(/never signs in/) };
    const hash = tokenHash(newToken());
    for (const role of ['axyon_auth', 'axyon_provisioner']) expect(await refusal(() => as(role, `insert into user_credentials (user_id, password_hash) values ($1, 'x')`, [agent])), role).toMatchObject(no);
    expect(await refusal(() => as('axyon_auth', ...session(agent, hash) as [string, unknown[]]))).toMatchObject(no);
    // Somebody else's, moved to it. (No role may change whose a session is; the database's owner would be asked too.)
    expect(await refusal(() => as('axyon_auth', `update user_credentials set user_id = $1 where user_id = $2`, [agent, person.id]))).toMatchObject(no);
    expect(await refusal(() => q(`update sessions set user_id = $1 where user_id = $2`, [agent, person.id]))).toMatchObject(no);
    expect(await refusal(() => as('axyon_auth', ...session(person.id, hash) as [string, unknown[]]))).toBeNull();
  });
  it('opens nothing, were it there', async () => {
    const token = newToken();
    await kit.pg.exec('alter table sessions disable trigger sessions_no_agent; alter table user_credentials disable trigger user_credentials_no_agent');
    try {
      await q(`insert into user_credentials (user_id, password_hash, totp_secret, totp_enabled) values ($1, 'x', 'x', true)`, [agent]);
      await q(`insert into sessions (token_hash, user_id, mfa_passed, created_at, last_seen_at, expires_at, password_version) select decode($1, 'hex'), $2, true, $3, $3, $3::timestamptz + interval '1 day', password_version from user_credentials where user_id = $2`,
        [tokenHash(token).toString('hex'), agent, new Date(START).toISOString()]);
      expect(await resolveSession(kit.deps, token)).toBeNull();
      // The same row, for a person, does open.
      await q(`update users set is_agent = false, email = 'was-agent@never.co.ke' where id = $1`, [agent]);
      expect((await resolveSession(kit.deps, token))?.userId).toBe(agent);
    } finally {
      await q(`delete from sessions where user_id = $1`, [agent]);
      await q(`delete from user_credentials where user_id = $1`, [agent]);
      await kit.pg.exec('alter table sessions enable trigger sessions_no_agent; alter table user_credentials enable trigger user_credentials_no_agent');
    }
  });
});

import type { Sql } from '../db.js';
import { pgCode } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import type { ClientAddress } from '../security/client-address.js';
import { hashPassword, passwordProblem } from '../security/password.js';
import { canonicalEmail, domainList, emailAllowed, emailIsOwnName, emailKey } from '../tenancy.js';
import { takePasswordCheckSlot } from '../security/throttle.js';
import { audit, lockCompany } from './books.js';
import { noSeatToJoin } from './plans.js';
import { assertCan, type Actor } from './permissions.js';
import { EMAIL, isUuid, optionalText } from './validate.js';

// The company's people: invite by link with a role, change roles, remove. An invitation link is a
// one-time, 7-day token; only its hash is stored. Joining always ends with the person setting up
// their authenticator app at first sign-in, like everyone else.

const INVITE_DAYS = 7;
const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;

export async function listTeam(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'users', 'view');
  const { rows: members } = await sql.query<{ id: string; name: string; email: string; role: string; role_id: string; status: string; joined: string; is_owner: boolean; is_brand_manager: boolean }>(
    `select u.id, u.display_name as name, u.email, r.name as role, r.id as role_id, m.status, m.created_at::text as joined,
            c.owner_user_id = u.id as is_owner, c.brand_manager_id is not distinct from u.id as is_brand_manager
       from memberships m join users u on u.id = m.user_id join roles r on r.id = m.role_id join companies c on c.id = m.company_id
      where not u.is_agent
      order by (m.status = 'active') desc, (c.owner_user_id = u.id) desc, u.display_name`,
  );
  const { rows: invites } = await sql.query<{ id: string; email: string; role: string; created_at: string; expires_at: string; by: string }>(
    `select i.id, i.email, r.name as role, i.created_at::text as created_at, i.expires_at::text as expires_at, u.display_name as by
       from invitations i join roles r on r.id = i.role_id join users u on u.id = i.invited_by
      where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
      order by i.created_at desc`,
  );
  const { rows: roles } = await sql.query<{ id: string; name: string; is_system: boolean }>(`select id, name, is_system from roles order by is_system desc, name`);
  // What each role may do, so the page can say it in words before anyone is given it. Only grants over
  // all records count (as in loadActor).
  const { rows: grants } = await sql.query<{ role_id: string; module: string; action: string }>(
    `select role_id, module, action from role_permissions where scope = 'all' order by module, action`,
  );
  return {
    members: members.map((m) => ({
      id: m.id, name: m.name, email: m.email, role: m.role, roleId: m.role_id, status: m.status, joined: m.joined,
      isOwner: m.is_owner, isBrandManager: m.is_brand_manager, isYou: m.id === actor.userId,
    })),
    invitations: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, createdAt: i.created_at, expiresAt: i.expires_at, by: i.by,
      // Its link answers "not found" (invitationForJoin): whoever sent it is told, since nobody else will.
      ...(emailAllowed(deps.tenancy, i.email) && emailIsOwnName(deps.tenancy, i.email) ? {} : { closed: true }) })),
    roles: roles.map((r) => ({ id: r.id, name: r.name, isSystem: r.is_system, grants: grants.filter((g) => g.role_id === r.id).map((g) => `${g.module}:${g.action}`) })),
    canInvite: actor.can('users', 'create'),
    canManage: actor.can('users', 'edit'),
  };
}

/** Invite someone by email with a role. Returns the one-time join token: show it once, then only its hash remains. */
export async function invite(sql: Sql, deps: Deps, actor: Actor, input: { email?: string; roleId?: string }) {
  assertCan(actor, 'users', 'create');
  await lockCompany(sql, actor.companyId);
  const email = canonicalEmail(deps.tenancy, input?.email);
  if (!EMAIL.test(email) || email.length > 200) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  // Checked before anything is looked up. The inviter is signed in, so the domains can be named.
  if (!emailAllowed(deps.tenancy, email)) {
    throw new ApiError(403, 'EMAIL_NOT_ALLOWED', `Only ${domainList(deps.tenancy)} addresses can be invited here. Use the person’s work address.`);
  }
  if (!emailIsOwnName(deps.tenancy, email)) {
    throw new ApiError(403, 'EMAIL_NOT_ALLOWED', 'Use the person’s address without the plus sign and what follows it: it is the same mailbox, and one person has one account.');
  }
  if (!isUuid(input.roleId)) throw badRequest('INVALID_ROLE', 'Choose a role');
  const { rows: role } = await sql.query<{ name: string }>(`select name from roles where id = $1::uuid`, [input.roleId]);
  if (!role[0]) throw badRequest('INVALID_ROLE', 'Choose a role');
  // Only the owner can bring in another Owner.
  if (role[0].name === 'Owner' && !actor.isOwner) throw forbidden('Only the company owner can invite another Owner.');
  await assertRoleWithinReach(sql, actor, input.roleId);
  const { rows: already } = await sql.query(
    `select 1 from memberships m join users u on u.id = m.user_id where rtrim(u.email, '.') = $1 and m.status = 'active'`,
    [emailKey(email)],
  );
  if (already[0]) throw conflict('ALREADY_MEMBER', `${email} is already in this company`);
  // A fresh invitation replaces any earlier one for the same email.
  await sql.query(`update invitations set revoked_at = now() where rtrim(email, '.') = $1 and accepted_at is null and revoked_at is null`, [emailKey(email)]);
  const token = newToken();
  const id = deps.newId();
  // The database stamps the expiry, because the database judges it (listTeam, joinCompany and
  // public_invitation all compare with its now()). One clock sets the 7 days and counts them down.
  await sql.query(
    `insert into invitations (id, company_id, email, role_id, token_hash, invited_by, expires_at)
     values ($1::uuid, $2::uuid, $3, $4::uuid, $5::bytea, $6::uuid, now() + make_interval(days => $7::int))`,
    [id, actor.companyId, email, input.roleId, tokenHash(token), actor.userId, INVITE_DAYS],
  );
  await audit(sql, actor, 'team.invited', 'invitation', id, { email, role: role[0].name });
  return { id, token, email, role: role[0].name, expiresInDays: INVITE_DAYS };
}

export async function revokeInvitation(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'users', 'create');
  if (!isUuid(id)) throw notFound('Invitation');
  const { rows } = await sql.query(`update invitations set revoked_at = now() where id = $1::uuid and accepted_at is null and revoked_at is null returning email`, [id]);
  if (!rows[0]) throw notFound('Invitation');
  await audit(sql, actor, 'team.invitation_revoked', 'invitation', id, {});
  return { ok: true };
}

/** Nobody hands out more than they hold: every permission in the role must be one the inviter has. */
async function assertRoleWithinReach(sql: Sql, actor: Actor, roleId: string) {
  if (actor.isOwner) return;
  const { rows } = await sql.query<{ module: string; action: string }>(`select module, action from role_permissions where role_id = $1::uuid`, [roleId]);
  const beyond = rows.filter((r) => !actor.can(r.module as never, r.action as never));
  if (beyond.length) throw forbidden('That role can do things your role cannot. Ask the owner to give it.');
}

/** Open invitations someone sent stop working when they leave or their role changes. */
async function revokeInvitationsBy(sql: Sql, userId: string) {
  await sql.query(`update invitations set revoked_at = now() where invited_by = $1::uuid and accepted_at is null and revoked_at is null`, [userId]);
}

async function memberRow(sql: Sql, userId: string) {
  if (!isUuid(userId)) throw notFound('Person');
  const { rows } = await sql.query<{ role: string; role_id: string; status: string; is_owner: boolean }>(
    `select r.name as role, r.id as role_id, m.status, c.owner_user_id = m.user_id as is_owner
       from memberships m join roles r on r.id = m.role_id join companies c on c.id = m.company_id where m.user_id = $1::uuid`,
    [userId],
  );
  if (!rows[0]) throw notFound('Person');
  return rows[0];
}

export async function changeRole(sql: Sql, actor: Actor, userId: string, input: { roleId?: string }) {
  assertCan(actor, 'users', 'edit');
  // One role change at a time, and none while the owner edits or removes a role (review of PR 38, L7).
  await lockCompany(sql, actor.companyId);
  const m = await memberRow(sql, userId);
  if (m.is_owner) throw forbidden('The owner’s role cannot be changed.');
  if (userId === actor.userId) throw forbidden('You cannot change your own role.');
  if (!isUuid(input?.roleId)) throw badRequest('INVALID_ROLE', 'Choose a role');
  const { rows: role } = await sql.query<{ name: string }>(`select name from roles where id = $1::uuid`, [input.roleId]);
  if (!role[0]) throw badRequest('INVALID_ROLE', 'Choose a role');
  if ((role[0].name === 'Owner' || m.role === 'Owner') && !actor.isOwner) throw forbidden('Only the company owner can give or take the Owner role.');
  await assertRoleWithinReach(sql, actor, input.roleId!);
  // Nor change someone who can do more than you.
  await assertRoleWithinReach(sql, actor, m.role_id);
  // The role they already have: nothing changes, so nothing is recorded and their invitations stay.
  if (m.role_id === input.roleId) return { ok: true };
  await sql.query(`update memberships set role_id = $2::uuid where user_id = $1::uuid`, [userId, input.roleId]);
  // Invitations they sent may give more than their new role can (review of PR 38, L4).
  await revokeInvitationsBy(sql, userId);
  await audit(sql, actor, 'team.role_changed', 'user', userId, { from: m.role, to: role[0].name });
  return { ok: true };
}

/** Take someone out of the company. Their sign-in still works for other companies; this one is closed to them at once. */
export async function removeMember(sql: Sql, actor: Actor, userId: string) {
  assertCan(actor, 'users', 'delete');
  await lockCompany(sql, actor.companyId);
  const m = await memberRow(sql, userId);
  if (m.is_owner) throw forbidden('The owner cannot be removed.');
  if (userId === actor.userId) throw forbidden('You cannot remove yourself.');
  if (m.role === 'Owner' && !actor.isOwner) throw forbidden('Only the company owner can remove another Owner.');
  await assertRoleWithinReach(sql, actor, m.role_id);
  if (m.status !== 'active') throw conflict('NOT_ACTIVE', 'This person has already left');
  await sql.query(`update memberships set status = 'removed' where user_id = $1::uuid`, [userId]);
  await revokeInvitationsBy(sql, userId);
  await audit(sql, actor, 'team.removed', 'user', userId, { role: m.role });
  return { ok: true };
}

// ------------------------------------------------------------- joining

export async function invitationForJoin(deps: Deps, token: string) {
  const db = deps.db;
  if (!TOKEN.test(token)) throw notFound('Invitation');
  const info = await db.run('axyon_public', {}, async (sql) => {
    const { rows } = await sql.query<{ v: Record<string, string> | null }>(`select public_invitation($1::bytea) as v`, [tokenHash(token)]);
    return rows[0]?.v ?? null;
  });
  // An invitation to an address this deployment no longer accepts reads as if it never existed.
  if (!info || !emailAllowed(deps.tenancy, info.email) || !emailIsOwnName(deps.tenancy, info.email)) throw notFound('Invitation');
  // Whether they already have an Axyon account decides between "sign in" and "create a password".
  const exists = await db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query(`select 1 from users where rtrim(email, '.') = $1`, [emailKey(info.email ?? '')]);
    return Boolean(rows[0]);
  });
  return { company: info.company, role: info.role, email: info.email, invitedBy: info.invitedBy, expiresAt: info.expiresAt, hasAccount: exists };
}

async function claim(deps: Deps, token: string) {
  if (!TOKEN.test(token)) throw notFound('Invitation');
  const info = await deps.db.run('axyon_provisioner', {}, async (sql) => {
    const { rows } = await sql.query<{ v: { id: string; companyId: string; email: string; roleId: string; role: string; company?: string } | null }>(`select public_invitation($1::bytea) as v`, [tokenHash(token)]);
    return rows[0]?.v ?? null;
  });
  // Every way of joining passes here: no account or membership comes from an address outside the allowed domains.
  if (!info || !emailAllowed(deps.tenancy, info.email) || !emailIsOwnName(deps.tenancy, info.email)) throw notFound('Invitation');
  return { ...info, email: canonicalEmail(deps.tenancy, info.email) };
}

async function joinCompany(db: Deps['db'], inv: { id: string; companyId: string; roleId: string; role: string; company?: string }, userId: string) {
  await db.run('axyon_provisioner', { companyId: inv.companyId }, async (sql) => {
    // The invitation is claimed in the same transaction as the membership, so a link works once.
    const { rows } = await sql.query(
      `update invitations set accepted_at = now(), accepted_user_id = $2::uuid where id = $1::uuid and accepted_at is null and revoked_at is null and expires_at > now() returning id`,
      [inv.id, userId],
    );
    if (!rows[0]) throw notFound('Invitation');
    await sql.query(
      `insert into memberships (company_id, user_id, role_id) values ($1::uuid, $2::uuid, $3::uuid)
       on conflict (company_id, user_id) do update set status = 'active', role_id = excluded.role_id`,
      [inv.companyId, userId, inv.roleId],
    );
    await sql.query(
      `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'team.joined', 'user', $2::text, $3::jsonb)`,
      [inv.companyId, userId, JSON.stringify({ role: inv.role })],
    );
  }).catch((err) => {
    // An open invitation holds its seat, so this is rare: the role was given more while the invitation was out.
    throw pgCode(err) === 'PSEAT' ? noSeatToJoin(inv.company ?? 'that company') : err;
  });
}

/** Someone new: create their account from the invitation. They then sign in and set up their authenticator app. */
export async function acceptAsNewUser(deps: Deps, token: string, input: { name?: string; password?: string }, client: ClientAddress) {
  const inv = await claim(deps, token);
  const name = optionalText(input?.name, 120, 'Name');
  if (!name) throw badRequest('INVALID_NAME', 'Enter your name');
  const password = String(input.password ?? '');
  const problem = passwordProblem(password, inv.email);
  if (problem) throw badRequest('WEAK_PASSWORD', problem);
  // A slow, memory-hard hash: it takes one of the process's password-check slots like sign-in does.
  const release = takePasswordCheckSlot(deps.signInThrottle, client);
  let hash: string;
  try {
    hash = await hashPassword(password, deps.passwordParams);
  } finally {
    release();
  }
  const userId = deps.newId();
  try {
    await deps.db.run('axyon_provisioner', {}, async (sql) => {
      await sql.query(`insert into users (id, email, display_name) values ($1::uuid, $2, $3)`, [userId, inv.email, name]);
      await sql.query(`insert into user_credentials (user_id, password_hash) values ($1::uuid, $2)`, [userId, hash]);
    });
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('HAS_ACCOUNT', 'You already have an Axyon account. Sign in, then open the invitation link again.');
    throw err;
  }
  await joinCompany(deps.db, inv, userId);
  return { email: inv.email, companyId: inv.companyId };
}

/** Someone with an account, signed in as the invited email address. */
export async function acceptAsSignedIn(deps: Deps, token: string, user: { id: string; email: string }) {
  const inv = await claim(deps, token);
  if (emailKey(canonicalEmail(deps.tenancy, user.email)) !== emailKey(inv.email)) throw forbidden(`This invitation is for ${inv.email}. Sign in with that address to accept it.`);
  await joinCompany(deps.db, inv, user.id);
  return { companyId: inv.companyId };
}

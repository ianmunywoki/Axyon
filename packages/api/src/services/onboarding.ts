import { KENYA_SERVICES_CHART, accountsForFramework } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict } from '../errors.js';
import type { ClientAddress } from '../security/client-address.js';
import { hashPassword, passwordProblem } from '../security/password.js';
import { canonicalEmail, emailAllowed, isAgentAddress } from '../tenancy.js';
import { takePasswordCheckSlot } from '../security/throttle.js';
import { seedMoneyAccounts } from './money-accounts.js';
import { SYSTEM_ROLES } from './permissions.js';

export const PLANS = ['starter', 'growth', 'business', 'enterprise'] as const;
export type Plan = (typeof PLANS)[number];
/** The plans anyone may start on. Enterprise is agreed with RADD, company by company, never chosen at sign-up. */
export const SIGN_UP_PLANS: readonly Plan[] = ['starter', 'growth', 'business'];

export interface SignUpInput {
  companyName: string;
  kraPin?: string;
  plan: Plan;
  ownerName: string;
  email: string;
  password: string;
  billingEmail?: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KRA_PIN = /^[AP][0-9]{9}[A-Z]$/;
const TRIAL_DAYS = 30;
/** A private deployment's own company is never charged, so no plan limit should ever apply to it. */
const PRIVATE_PLAN: Plan = 'enterprise';

/** What creating a company needs. The provisioning command has no secret key or payment providers. */
export type CompanyDeps = Pick<Deps, 'db' | 'now' | 'newId' | 'passwordParams' | 'tenancy'>;

interface NewCompany {
  companyName: string;
  kraPin: string | null;
  ownerName: string;
  email: string;
  passwordHash: string;
  subscription:
    | { kind: 'trial'; plan: Plan; billingEmail: string; trialEnds: string }
    /** Never charged: active from the start, with no trial and no end. See migrations/0009. */
    | { kind: 'no_charge'; plan: Plan; billingEmail: string };
}

/**
 * One workspace, one subscription and one company, with its owner, the standard roles and the Kenyan
 * services chart of accounts. Runs inside the caller's transaction, as axyon_provisioner.
 */
async function insertCompany(sql: Sql, deps: CompanyDeps, ids: { workspace: string; subscription: string; company: string; user: string }, c: NewCompany): Promise<void> {
  await sql.query(`insert into workspaces (id, name) values ($1::uuid, $2)`, [ids.workspace, c.companyName]);
  if (c.subscription.kind === 'trial') {
    await sql.query(
      `insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at)
       values ($1::uuid, $2::uuid, $3, 'trialing', $4, $5::date)`,
      [ids.subscription, ids.workspace, c.subscription.plan, c.subscription.billingEmail, c.subscription.trialEnds],
    );
  } else {
    await sql.query(
      `insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at, no_charge)
       values ($1::uuid, $2::uuid, $3, 'active', $4, null, true)`,
      [ids.subscription, ids.workspace, c.subscription.plan, c.subscription.billingEmail],
    );
  }
  await sql.query(`insert into users (id, email, display_name) values ($1::uuid, $2, $3)`, [ids.user, c.email, c.ownerName]);
  await sql.query(`insert into user_credentials (user_id, password_hash) values ($1::uuid, $2)`, [ids.user, c.passwordHash]);
  // The person who registers the company is its owner: they alone can appoint the brand manager.
  await sql.query(
    `insert into companies (id, workspace_id, subscription_id, legal_name, kra_pin, owner_user_id) values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid)`,
    [ids.company, ids.workspace, ids.subscription, c.companyName, c.kraPin, ids.user],
  );

  let ownerRole = '';
  for (const role of SYSTEM_ROLES) {
    const roleId = deps.newId();
    if (role.name === 'Owner') ownerRole = roleId;
    await sql.query(`insert into roles (id, company_id, name, is_system) values ($1::uuid, $2::uuid, $3, true)`, [roleId, ids.company, role.name]);
    for (const [module, action] of role.grants) {
      await sql.query(
        `insert into role_permissions (company_id, role_id, module, action) values ($1::uuid, $2::uuid, $3, $4)`,
        [ids.company, roleId, module, action],
      );
    }
  }
  await sql.query(`insert into memberships (company_id, user_id, role_id) values ($1::uuid, $2::uuid, $3::uuid)`, [ids.company, ids.user, ownerRole]);

  for (const a of accountsForFramework(KENYA_SERVICES_CHART, 'ifrs_sme')) {
    await sql.query(
      `insert into accounts (company_id, code, name, type, statement_line, is_contra) values ($1::uuid, $2, $3, $4, $5, $6)`,
      [ids.company, a.code, a.name, a.type, a.statementLine, a.contra ?? false],
    );
  }
  // Where the company holds money: one account each for the bank, M-Pesa, Paystack and Wise (0027).
  await seedMoneyAccounts(sql, ids.company);
  const detail = c.subscription.kind === 'trial'
    ? { plan: c.subscription.plan, trialEndsAt: c.subscription.trialEnds }
    : { plan: c.subscription.plan, noCharge: true, provisioned: true };
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'company.created', 'company', $1::text, $3::jsonb)`,
    [ids.company, ids.user, JSON.stringify(detail)],
  );
}

/** What the database raises when a company is refused beside a private deployment, or its record is touched (migrations/0010). */
const PRIVATE_DEPLOYMENT = 'P0010';

/** One answer for everyone, whatever was sent and whichever check refused. */
const signUpClosed = () =>
  new ApiError(403, 'SIGNUP_CLOSED', 'Sign-up is closed here. This Axyon is private to one company. If you work there, ask its owner for an invitation, then sign in.');

/**
 * Said, and the server stopped, when sign-up finds the database recorded as private while this API's
 * settings say open (Fable review of pull request 10, L4): the database was made private after this
 * API started. Sign-up is refused either way; but until a restart this API would still say sign-up is
 * open and would not limit email domains, so it stops and must be started again with the right settings.
 */
export const SETTINGS_OUT_OF_DATE =
  'This database became a private deployment (npm run provision) after this API started with open settings. Stopping: start it again with AXYON_DEPLOYMENT set to private, and AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS as they were when the company was set up.';

/** True when this database is recorded as a private deployment's own (migrations/0010). Runs as axyon_provisioner. */
async function recordedAsPrivate(sql: Sql): Promise<boolean> {
  return (await sql.query(`select 1 from private_deployment`)).rows.length > 0;
}

/**
 * Sign-up: one workspace, one subscription (on a one-month trial) and one company, with its owner,
 * the standard roles and the Kenyan services chart of accounts. All in one transaction.
 *
 * On a private deployment sign-up is closed to everyone, the owner included: the one company is
 * created from the server with provisionCompany. The answer is the same whatever was sent.
 *
 * Closed three times over: by the settings; by the database's own record of a private deployment,
 * which holds even if the API is started with the settings missing; and by the database itself,
 * which refuses the company row in the same transaction.
 */
export async function signUp(deps: Deps, input: SignUpInput, client: ClientAddress): Promise<{ companyId: string; userId: string; trialEndsAt: string }> {
  if (deps.tenancy.ownerEmail) throw signUpClosed();
  // The database's own record, whatever the settings say. Read before anything that was sent, so
  // the answer is the same for everyone here too.
  if (await deps.db.run('axyon_provisioner', {}, recordedAsPrivate)) {
    deps.settingsMismatch(SETTINGS_OUT_OF_DATE);
    throw signUpClosed();
  }
  const email = canonicalEmail(deps.tenancy, input.email);
  const companyName = String(input.companyName ?? '').trim();
  const ownerName = String(input.ownerName ?? '').trim();
  const kraPin = input.kraPin ? String(input.kraPin).trim().toUpperCase() : null;
  if (!EMAIL.test(email) || isAgentAddress(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  // Before anything else is checked or looked up, so the answer never depends on who has an account.
  if (!emailAllowed(deps.tenancy, email)) {
    throw new ApiError(403, 'EMAIL_NOT_ALLOWED', 'This Axyon accepts only its own organization’s email addresses. Use your work address.');
  }
  if (!companyName) throw badRequest('INVALID_COMPANY', 'Enter the company name');
  if (!ownerName) throw badRequest('INVALID_NAME', 'Enter your name');
  if (kraPin && !KRA_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN looks like P051234567A');
  if (!SIGN_UP_PLANS.includes(input.plan)) throw badRequest('INVALID_PLAN', `Choose one of: ${SIGN_UP_PLANS.join(', ')}`);
  const problem = passwordProblem(input.password, email);
  if (problem) throw badRequest('WEAK_PASSWORD', problem);

  // A slow, memory-hard hash: it takes one of the process's password-check slots like sign-in does.
  const release = takePasswordCheckSlot(deps.signInThrottle, client);
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(input.password, deps.passwordParams);
  } finally {
    release();
  }
  const ids = { workspace: deps.newId(), subscription: deps.newId(), company: deps.newId(), user: deps.newId() };
  const trialEnds = new Date(deps.now().getTime() + TRIAL_DAYS * 86_400_000).toISOString().slice(0, 10);
  const billingEmail = String(input.billingEmail ?? email).trim().toLowerCase();

  try {
    await deps.db.run('axyon_provisioner', { companyId: ids.company, userId: ids.user }, (sql) =>
      insertCompany(sql, deps, ids, { companyName, kraPin, ownerName, email, passwordHash, subscription: { kind: 'trial', plan: input.plan, billingEmail, trialEnds } }),
    );
  } catch (err) {
    // The database refused the company in this same transaction: a private deployment was recorded
    // after the check above. Nothing of the sign-up is kept.
    if (pgCode(err) === PRIVATE_DEPLOYMENT) {
      deps.settingsMismatch(SETTINGS_OUT_OF_DATE);
      throw signUpClosed();
    }
    if (pgCode(err) === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists. Sign in instead.');
    throw err;
  }
  return { companyId: ids.company, userId: ids.user, trialEndsAt: trialEnds };
}

export interface ProvisionInput {
  companyName: string;
  kraPin?: string;
  ownerName: string;
  password: string;
}

/**
 * Every provisioning run takes this lock, so two at once cannot both find no company. The database
 * uses the same number (migrations/0010): each company insert holds it shared, so a run also waits
 * for any sign-up already under way before it counts. Change it in both places or not at all.
 */
export const PROVISION_LOCK = 7_018_001;
const ALREADY_SET_UP = 'This Axyon already has its company. Nothing was changed. Sign in, and invite people from Settings, People.';
export const NOT_PRIVATE = 'This Axyon is not set as private. Set AXYON_DEPLOYMENT to private, with AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS, then run this again.';

/** For the set-up command, so it can say so before asking anyone to type a password. provisionCompany checks again under its lock. */
export async function assertNotSetUp(deps: CompanyDeps): Promise<void> {
  const n = await deps.db.run('axyon_provisioner', {}, async (sql) => (await sql.query<{ n: number }>(`select count(*)::int as n from companies`)).rows[0]?.n ?? 0);
  if (n > 0) throw conflict('ALREADY_SET_UP', ALREADY_SET_UP);
}

/**
 * A private deployment's one company, created once for the owner named in AXYON_OWNER_EMAIL.
 * Reached only from the server (npm run provision), never from a web address: whoever runs it
 * already holds the database, so nobody else can claim the owner's seat first.
 *
 * Refuses when the deployment is not private or already has a company. The subscription is never
 * charged. The owner then signs in and sets up two-step sign-in like everyone else.
 *
 * In the same transaction the database is recorded as a private deployment's own (migrations/0010).
 * From then on it refuses any further company, and the API refuses sign-up and refuses to start as
 * the open platform, whatever its settings say.
 */
export async function provisionCompany(deps: CompanyDeps, input: ProvisionInput): Promise<{ companyId: string; userId: string; ownerEmail: string }> {
  const email = deps.tenancy.ownerEmail;
  if (!email) throw conflict('NOT_PRIVATE', NOT_PRIVATE);
  const companyName = String(input?.companyName ?? '').trim();
  const ownerName = String(input?.ownerName ?? '').trim();
  const kraPin = input?.kraPin ? String(input.kraPin).trim().toUpperCase() : null;
  if (!companyName) throw badRequest('INVALID_COMPANY', 'Enter the company name');
  if (!ownerName) throw badRequest('INVALID_NAME', 'Enter the owner’s name');
  if (kraPin && !KRA_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN looks like P051234567A');
  const problem = passwordProblem(input?.password, email);
  if (problem) throw badRequest('WEAK_PASSWORD', problem);

  const passwordHash = await hashPassword(input.password, deps.passwordParams);
  const ids = { workspace: deps.newId(), subscription: deps.newId(), company: deps.newId(), user: deps.newId() };
  try {
    await deps.db.run('axyon_provisioner', { companyId: ids.company, userId: ids.user }, async (sql) => {
      await sql.query(`select pg_advisory_xact_lock($1)`, [PROVISION_LOCK]);
      const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from companies`);
      if ((rows[0]?.n ?? 0) > 0) throw conflict('ALREADY_SET_UP', ALREADY_SET_UP);
      await insertCompany(sql, deps, ids, { companyName, kraPin, ownerName, email, passwordHash, subscription: { kind: 'no_charge', plan: PRIVATE_PLAN, billingEmail: email } });
      // The database's own record that it is private. It accepts the row only while this is the one company.
      await sql.query(`insert into private_deployment (company_id) values ($1::uuid)`, [ids.company]);
    });
  } catch (err) {
    // The database refused: it is already recorded as private, or holds another company after all.
    if (pgCode(err) === PRIVATE_DEPLOYMENT) throw conflict('ALREADY_SET_UP', ALREADY_SET_UP);
    if (pgCode(err) === '23505') throw conflict('EMAIL_TAKEN', 'An account with the owner’s email already exists. Nothing was changed.');
    throw err;
  }
  return { companyId: ids.company, userId: ids.user, ownerEmail: email };
}

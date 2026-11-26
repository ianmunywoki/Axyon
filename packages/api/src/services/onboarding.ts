import { KENYA_SERVICES_CHART, accountsForFramework } from '@axyon/ledger';
import { pgCode } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict } from '../errors.js';
import { hashPassword, passwordProblem } from '../security/password.js';
import { SYSTEM_ROLES } from './permissions.js';

export const PLANS = ['starter', 'growth', 'business', 'enterprise'] as const;
export type Plan = (typeof PLANS)[number];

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

/**
 * Sign-up: one workspace, one subscription (on a one-month trial) and one company, with its owner,
 * the standard roles and the Kenyan services chart of accounts. All in one transaction.
 */
export async function signUp(deps: Deps, input: SignUpInput): Promise<{ companyId: string; userId: string; trialEndsAt: string }> {
  const email = String(input.email ?? '').trim().toLowerCase();
  const companyName = String(input.companyName ?? '').trim();
  const ownerName = String(input.ownerName ?? '').trim();
  const kraPin = input.kraPin ? String(input.kraPin).trim().toUpperCase() : null;
  if (!EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  if (!companyName) throw badRequest('INVALID_COMPANY', 'Enter the company name');
  if (!ownerName) throw badRequest('INVALID_NAME', 'Enter your name');
  if (kraPin && !KRA_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN looks like P051234567A');
  if (!PLANS.includes(input.plan)) throw badRequest('INVALID_PLAN', `Choose one of: ${PLANS.join(', ')}`);
  const problem = passwordProblem(input.password, email);
  if (problem) throw badRequest('WEAK_PASSWORD', problem);

  const passwordHash = await hashPassword(input.password, deps.passwordParams);
  const ids = { workspace: deps.newId(), subscription: deps.newId(), company: deps.newId(), user: deps.newId() };
  const trialEnds = new Date(deps.now().getTime() + TRIAL_DAYS * 86_400_000).toISOString().slice(0, 10);

  try {
    await deps.db.run('axyon_provisioner', { companyId: ids.company, userId: ids.user }, async (sql) => {
      await sql.query(`insert into workspaces (id, name) values ($1::uuid, $2)`, [ids.workspace, companyName]);
      await sql.query(
        `insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at)
         values ($1::uuid, $2::uuid, $3, 'trialing', $4, $5::date)`,
        [ids.subscription, ids.workspace, input.plan, String(input.billingEmail ?? email).trim().toLowerCase(), trialEnds],
      );
      await sql.query(`insert into users (id, email, display_name) values ($1::uuid, $2, $3)`, [ids.user, email, ownerName]);
      await sql.query(`insert into user_credentials (user_id, password_hash) values ($1::uuid, $2)`, [ids.user, passwordHash]);
      // The person who registers the company is its owner: they alone can appoint the brand manager.
      await sql.query(
        `insert into companies (id, workspace_id, subscription_id, legal_name, kra_pin, owner_user_id) values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid)`,
        [ids.company, ids.workspace, ids.subscription, companyName, kraPin, ids.user],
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
      await sql.query(
        `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'company.created', 'company', $1::text, $3::jsonb)`,
        [ids.company, ids.user, JSON.stringify({ plan: input.plan, trialEndsAt: trialEnds })],
      );
    });
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists. Sign in instead.');
    throw err;
  }
  return { companyId: ids.company, userId: ids.user, trialEndsAt: trialEnds };
}

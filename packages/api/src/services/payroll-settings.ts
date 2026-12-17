import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, forbidden } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { assertCan, type Actor } from './permissions.js';
import { optionalBool, optionalText } from './validate.js';

// One company choice about payroll: whether NSSF Tier II is contracted out to a pension scheme the
// Retirement Benefits Authority approved (NSSF Act 2013, s.21). When it is, each pay run owes Tier II
// (the employee's and the employer's) to that scheme on its own line, and NSSF's return shows Tier I
// only. It decides where statutory money is sent, so only the company's owner changes it (the
// database refuses anyone else: migration 0025). Tier I always goes to NSSF.

export interface PayrollSettings {
  nssfTier2ContractedOut: boolean;
  pensionSchemeName: string | null;
  updatedAt: string | null;
}

const OFF: PayrollSettings = { nssfTier2ContractedOut: false, pensionSchemeName: null, updatedAt: null };

/** The company's payroll settings, for working out a pay run. Callers check the role. */
export async function getPayrollSettings(sql: Sql): Promise<PayrollSettings> {
  const { rows } = await sql.query<{ nssf_tier2_contracted_out: boolean; pension_scheme_name: string | null; updated_at: string }>(
    `select nssf_tier2_contracted_out, pension_scheme_name, updated_at::text as updated_at from payroll_settings`,
  );
  const r = rows[0];
  return r ? { nssfTier2ContractedOut: r.nssf_tier2_contracted_out, pensionSchemeName: r.pension_scheme_name, updatedAt: r.updated_at } : OFF;
}

/** For the Payroll page: anyone who sees payroll sees the setting; `canChange` only for the company's owner. */
export async function viewPayrollSettings(sql: Sql, actor: Actor) {
  assertCan(actor, 'payroll', 'view');
  return { ...(await getPayrollSettings(sql)), canChange: actor.isOwner };
}

export async function updatePayrollSettings(sql: Sql, deps: Deps, actor: Actor, input: { nssfTier2ContractedOut?: unknown; pensionSchemeName?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can change where NSSF Tier II is paid.');
  const on = optionalBool(input?.nssfTier2ContractedOut, 'Contracted out');
  if (on === undefined) throw badRequest('INVALID_SETTING', 'Say whether NSSF Tier II goes to your own pension scheme');
  const name = optionalText(input?.pensionSchemeName, 120, 'The scheme’s name');
  if (on && (!name || name.length < 2)) throw badRequest('INVALID_SETTING', 'Name the approved pension scheme that Tier II goes to');
  // One change at a time, and never between a pay run's lines being written.
  await lockCompany(sql, actor.companyId);
  const before = await getPayrollSettings(sql);
  // Switching off keeps the scheme's name, so past runs still say where their Tier II went.
  const schemeName = on ? name : name ?? before.pensionSchemeName;
  await sql.query(
    `insert into payroll_settings (company_id, nssf_tier2_contracted_out, pension_scheme_name, updated_by, updated_at) values ($1::uuid, $2, $3, $4::uuid, $5::timestamptz)
     on conflict (company_id) do update set nssf_tier2_contracted_out = excluded.nssf_tier2_contracted_out, pension_scheme_name = excluded.pension_scheme_name,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [actor.companyId, on, schemeName, actor.userId, deps.now().toISOString()],
  );
  if (before.nssfTier2ContractedOut !== on || before.pensionSchemeName !== schemeName) {
    await audit(sql, actor, 'payroll.settings_changed', 'company', actor.companyId, {
      nssfTier2ContractedOut: { from: before.nssfTier2ContractedOut, to: on }, pensionSchemeName: { from: before.pensionSchemeName, to: schemeName },
    });
  }
  return viewPayrollSettings(sql, actor);
}

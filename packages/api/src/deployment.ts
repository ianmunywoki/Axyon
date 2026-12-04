import type { Database } from './db.js';
import { pgCode } from './db.js';
import { canonicalEmail, ConfigError, type Tenancy } from './tenancy.js';

/**
 * The settings say what kind of deployment this is. So does the database: `npm run provision`
 * records there that it belongs to a private deployment (migrations/0010). The two must agree
 * before the API serves anyone. If they do not, start-up stops with a plain message.
 *
 * This is the second half of "a private deployment cannot become open by omission": the settings
 * are checked on their own in tenancy.ts, and here they are checked against the database, which a
 * typing slip or a restore to a new host cannot change.
 *
 * Returns whether the private company exists yet, so the server can say when set-up is still to do.
 * Throws ConfigError when the settings and the database disagree, or when the database has not had
 * migration 0010. Any other error (the database cannot be reached) is passed on untouched.
 */
export async function assertSettingsMatchDatabase(db: Database, tenancy: Tenancy): Promise<{ privateCompany: boolean }> {
  let state: { recorded: boolean; owner: string | null; companies: number };
  try {
    // As the provisioner: the one role that may read the record, and that sees every company.
    state = await db.run('axyon_provisioner', {}, async (sql) => {
      const { rows } = await sql.query<{ recorded: boolean; owner: string | null; companies: number }>(
        `select exists (select 1 from private_deployment) as recorded,
                (select u.email from private_deployment d join companies c on c.id = d.company_id join users u on u.id = c.owner_user_id) as owner,
                (select count(*)::int from companies) as companies`,
      );
      return rows[0]!;
    });
  } catch (err) {
    // 42P01: the table is not there, so migration 0010 has not been applied.
    if (pgCode(err) === '42P01') {
      throw new ConfigError('The database is missing the latest migrations. Apply packages/db/migrations in order, then start again.');
    }
    throw err;
  }

  if (state.recorded) {
    if (!tenancy.ownerEmail) {
      throw new ConfigError(
        'This database belongs to a private deployment: its one company was created by npm run provision. The settings do not say private, so nothing was started. Set AXYON_DEPLOYMENT to private, with AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS as they were when the company was set up.',
      );
    }
    // The address is compared, never printed: what the database holds stays out of the logs.
    if (state.owner === null || canonicalEmail(tenancy, state.owner) !== tenancy.ownerEmail) {
      throw new ConfigError('AXYON_OWNER_EMAIL does not name the owner of the company in this database, so nothing was started. Correct the address, or check that DATABASE_URL points at the right database.');
    }
    return { privateCompany: true };
  }

  if (tenancy.ownerEmail && state.companies > 0) {
    throw new ConfigError(
      'The settings say private, but this database already holds a company that npm run provision did not create, so nothing was started. A private deployment needs a database of its own. Check that DATABASE_URL points at the right database.',
    );
  }
  return { privateCompany: false };
}

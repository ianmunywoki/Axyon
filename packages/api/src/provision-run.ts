import { ApiError } from './errors.js';
import { assertNotSetUp, provisionCompany, type CompanyDeps } from './services/onboarding.js';
import { describeTenancy } from './tenancy.js';

/** How the set-up command talks to the person running it. Tests pass scripted answers. */
export interface ProvisionIo {
  ask(question: string, options?: { hidden?: boolean }): Promise<string>;
  say(line: string): void;
}

/**
 * The questions and answers of `npm run provision`. Returns the process exit code: 0 when the company
 * was created, 1 when nothing was changed. The password is asked for at the prompt and nowhere else:
 * never an argument, never an environment variable, never printed.
 */
export async function runProvision(io: ProvisionIo, deps: CompanyDeps): Promise<number> {
  const owner = deps.tenancy.ownerEmail;
  if (!owner) {
    io.say('This Axyon is not set as private. Set AXYON_OWNER_EMAIL to the owner’s address, then run this again.');
    return 1;
  }
  io.say(describeTenancy(deps.tenancy));

  try {
    // Say so before asking anyone to type a password for nothing.
    await assertNotSetUp(deps);
    io.say(`This creates the one company of this Axyon, owned by ${owner}. It runs once.`);
    io.say('');

    const companyName = (await io.ask('Company name: ')).trim();
    const kraPin = (await io.ask('KRA PIN (optional, press Enter to skip): ')).trim();
    const ownerName = (await io.ask('Owner’s full name: ')).trim();
    const password = await io.ask('Password for the owner (at least 12 characters; a short sentence works well): ', { hidden: true });
    const again = await io.ask('Type the password again: ', { hidden: true });
    if (password !== again) {
      io.say('The two passwords did not match. Nothing was changed. Run the command again.');
      return 1;
    }

    const made = await provisionCompany(deps, { companyName, ownerName, password, ...(kraPin ? { kraPin } : {}) });
    io.say('');
    io.say(`Done. ${companyName} is set up and will never be charged.`);
    io.say(`Next: open Axyon, sign in as ${made.ownerEmail} with the password you chose, and set up your authenticator app.`);
    return 0;
  } catch (err) {
    if (err instanceof ApiError) {
      // The two "already there" answers say so themselves. The rest are a slip in what was typed.
      const done = err.code === 'ALREADY_SET_UP' || err.code === 'EMAIL_TAKEN';
      io.say(done ? err.message : `${err.message.replace(/\.$/, '')}. Nothing was changed. Run the command again.`);
      return 1;
    }
    // 42703: the no_charge column is missing, so the migrations have not all been applied.
    if ((err as { code?: unknown } | null)?.code === '42703') {
      io.say('The database is missing the latest migrations. Apply packages/db/migrations in order, then run this again. Nothing was changed.');
      return 1;
    }
    throw err;
  }
}

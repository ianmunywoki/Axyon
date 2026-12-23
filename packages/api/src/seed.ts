import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pgliteDatabase } from './db.js';
import { defaultDeps } from './deps.js';
import { openDevDatabase } from './dev-db.js';
import { onlinePaymentsFromEnv } from './online-payments.js';
import { seedSample } from './sample/company.js';
import { SeedStop } from './sample/kit.js';
import { ConfigError } from './tenancy.js';

/**
 * Development only: add a sample company full of realistic, invented data to the local database,
 * so every screen can be seen filled in, or top up a company already there. Nothing here runs in
 * production. The work is in sample/.
 *
 *   npm run dev:seed                     (stop dev:api first: the local database allows one process)
 *   npm run dev:seed -- --email you@x    when more than one person has signed up locally
 *   AXYON_SEED_COMPANY="RADD ltd" npm run dev:seed
 *                                        top up that existing company (its exact legal name) instead
 *                                        of the sample company; it is never created
 *   AXYON_SEED_GOODS=1 npm run dev:seed  also switch "We sell or hold goods" on for the company and
 *                                        add sample stock and purchase orders (a services firm,
 *                                        like RADD, is left without goods unless this is set)
 *
 * It refuses to run where NODE_ENV is production. Sample payroll and assets are dated in months
 * the books may already be locked for. For the sample company, which the seed made itself, it
 * opens them back and locks them again to the same day, and both steps are in the audit log. For
 * any other company (one named in AXYON_SEED_COMPANY that the seed did not make) locked books are
 * never opened: that part is left out, and the seed says so (sample/kit.ts).
 */
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

// Online payments stay on for the local demo unless AXYON_ONLINE_PAYMENTS=off, as for dev:api;
// while off, the sample company's demo Paystack and M-Pesa keys are not saved.
let onlinePayments: boolean;
try {
  onlinePayments = onlinePaymentsFromEnv(process.env, true);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}

const { pg, box } = await openDevDatabase();
const deps = defaultDeps(pgliteDatabase(pg), box, { onlinePayments });
const email = arg('email');
const company = process.env.AXYON_SEED_COMPANY;
const goods = process.env.AXYON_SEED_GOODS;
if (goods !== undefined && goods !== '' && goods !== '1' && goods !== '0') {
  console.error('AXYON_SEED_GOODS must be 1 (add sample goods) or left unset.');
  process.exit(1);
}
try {
  const result = await seedSample(pg, deps, {
    ...(email ? { email } : {}),
    ...(company !== undefined ? { company } : {}),
    ...(goods === '1' ? { goods: true } : {}),
    assets: join(dirname(fileURLToPath(import.meta.url)), '..', 'dev-assets'),
  });
  const added = result.added.length ? `: ${result.added.join('; ')}` : '';
  if (result.kind === 'created') {
    console.log(`Added "${result.company}" for ${result.owner}: ${result.clients} clients, ${result.invoices} invoices, six months of books${added}.`);
    console.log('Start the API again (npm run dev:api) and switch company from your initials at the bottom left.');
  } else if (result.added.length) {
    console.log(`Added to "${result.company}"${added}.`);
  } else {
    console.log(`"${result.company}" already has everything the seed adds. Nothing was added.`);
  }
  if (result.kind === 'topped-up' && result.leftLocked?.length) {
    console.log(`Left out, because "${result.company}" was not made by the seed and its books are locked for those months (the seed never opens them): ${result.leftLocked.join('; ')}.`);
  }
} catch (err) {
  if (!(err instanceof SeedStop)) throw err;
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pg.close();
}

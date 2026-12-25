import { buildApp } from './app.js';
import { registerStandardJobs } from './jobs.js';
import { startWorker, workerFromEnv } from './worker.js';
import { openDevDatabase } from './dev-db.js';
import { pgliteDatabase } from './db.js';
import { assertSettingsMatchDatabase } from './deployment.js';
import { defaultDeps } from './deps.js';
import { demoProviders } from './payments/providers.js';
import { ConfigError, describeTenancy, tenancyFromEnv, type Tenancy } from './tenancy.js';
import { agentsFromEnv, describeAgents } from './agents-switch.js';
import { describeRules, rulesFromEnv } from './rules-switch.js';
import { describeOnlinePayments, onlinePaymentsFromEnv } from './online-payments.js';

/**
 * Local development server: the real API on an embedded PostgreSQL (PGlite) kept in .axyon-dev/,
 * so nothing needs installing. Not for production: use server.ts with a real PostgreSQL.
 *
 *   npm run dev:api      (then npm run dev:web in another terminal)
 */
// Never on a server (Fable review of pull request 10, note): run there by mistake, behind a proxy that
// forwards to this port, it would offer open sign-up on a throwaway database under the real address.
// It never reads DATABASE_URL, so one being set means this is the wrong command. Checked first.
if (process.env.NODE_ENV === 'production' || process.env.DATABASE_URL !== undefined) {
  console.error('npm run dev:api is for development on your own computer, and NODE_ENV is production or DATABASE_URL is set here. On a server, use npm start (docs/DEPLOY.md). Nothing was started.');
  process.exit(1);
}

// The same rules as the server, except that with none of the three settings present this is the
// open platform. A blank or partial setting stops it here too.
let tenancy: Tenancy;
// Online payments stay on for the local demo unless AXYON_ONLINE_PAYMENTS=off.
let onlinePayments: boolean;
let rules: boolean;
let agents: boolean;
try {
  tenancy = tenancyFromEnv(process.env);
  onlinePayments = onlinePaymentsFromEnv(process.env, true);
  rules = rulesFromEnv(process.env);
  agents = agentsFromEnv(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}
const { pg, box } = await openDevDatabase();
try {
  await assertSettingsMatchDatabase(pgliteDatabase(pg), tenancy);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  await pg.close();
  process.exit(1);
}

// Online payments: a local demo of Paystack and M-Pesa unless AXYON_PAYMENTS_DEMO=0, in which case
// the real sandboxes are called with the keys saved in Settings › Online payments.
const publicUrl = process.env.AXYON_PUBLIC_URL ?? 'http://localhost:3000';
const demo = process.env.AXYON_PAYMENTS_DEMO !== '0';
const deps = defaultDeps(pgliteDatabase(pg), box, {
  // Plain http on localhost: the cookie cannot be Secure here. Production always sets it.
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: false },
  publicUrl,
  tenancy,
  onlinePayments,
  rules,
  agents,
  ...(demo ? { providers: demoProviders(publicUrl) } : {}),
});
console.log(describeOnlinePayments(onlinePayments));
if (demo && onlinePayments) console.log('Online payments: local demo (set AXYON_PAYMENTS_DEMO=0 to use the Paystack and Safaricom sandboxes)');
console.log(describeRules(rules));
console.log(describeAgents(agents));
console.log(describeTenancy(deps.tenancy));
const app = buildApp(deps, { logger: true });
const port = Number(process.env.PORT ?? 8080);
await app.listen({ port, host: '127.0.0.1' });
console.log(`Axyon API (development) on http://127.0.0.1:${port}`);
// The background worker, as in production (AXYON_WORKER=off leaves it out).
registerStandardJobs();
if (workerFromEnv(process.env)) startWorker(deps, { info: (m) => app.log.info(m), error: (m) => app.log.error(m) });

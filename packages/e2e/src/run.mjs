import { parseArgs } from 'node:util';
import { OUT, readPeople, Session, SETS, startApi, startWeb, STATE, stop, stopAll, writePeople } from './env.mjs';
import { clickThrough, homeNews, publicPages } from './click.mjs';
import { claimFolder, exitCodeFor, refuseProduction, removeOwn, workerCount } from './guards.mjs';
import { findIds } from './pages.mjs';
import { Report } from './report.mjs';
import { setUp } from './setup.mjs';

/**
 *   npm run e2e                         every page in every role, then the Owner's actions
 *   npm run e2e -- --only plain         one part: plain, goods or actions
 *   npm run e2e -- --roles Owner,Sales  some roles
 */
const { values: opt } = parseArgs({ options: { only: { type: 'string' }, roles: { type: 'string' }, workers: { type: 'string', default: '2' }, all: { type: 'boolean', default: false } } });
refuseProduction(process.env);
const workers = workerCount(opt.workers);
const parts = opt.only ? opt.only.split(',') : Object.keys(SETS);
// Before anything is written or deleted.
claimFolder(STATE, 'AXYON_E2E_DIR');
claimFolder(OUT, 'AXYON_E2E_OUT');
const report = new Report();
const signals = ['SIGINT', 'SIGTERM'];
for (const s of signals) process.once(s, () => void stopAll().then(() => process.exit(1)));

try {
  for (const set of parts) {
    if (!SETS[set]) throw new Error(`--only takes ${Object.keys(SETS).join(', ')}`);
    // The actions write, so they start from a new company every time.
    if (set === 'actions') removeOwn(STATE, set);
    await setUp(set);
  }
  await startWeb();
  for (const set of parts) {
    console.log(`\n${set}`);
    const api = await startApi(set);
    const data = readPeople(set);
    const base = `/v1/companies/${data.companyId}`;
    const sessions = {};
    for (const [role, p] of Object.entries(data.people)) sessions[role] = await new Session().signIn(p);
    writePeople(set, data);
    if (set === 'actions') {
      const { ownerActions } = await import('./actions.mjs');
      await ownerActions({ set, data, base, sessions, report });
    } else {
      const idsByRole = await findIds(sessions.Owner, sessions, base);
      const roles = opt.roles ? opt.roles.split(',') : Object.keys(data.people);
      if (set === 'plain') await publicPages({ set, owner: sessions.Owner, ids: idsByRole.Owner, base, report });
      await homeNews({ set, goods: SETS[set].goods, idsByRole, sessions, base, report, roles });
      report.save();
      await clickThrough({ set, goods: SETS[set].goods, people: data.people, idsByRole, sessions, companyId: data.companyId, report, roles, workers, all: opt.all });
    }
    report.save();
    await stop(api);
  }
  console.log(`\n${report.totals()}`);
  if (!report.checks.length) console.log('No pages were opened, so nothing was checked.');
  process.exitCode = exitCodeFor(report);
} finally {
  report.save();
  await stopAll();
}

import { paymentSweepJob } from './services/payments.js';
import { recurringDraftsJob } from './services/recurring.js';
import { registerJob } from './worker.js';

/**
 * The jobs the background worker runs (worker.ts), each registered the one way: a name, an
 * interval, a "what is due" definer function and a handler per company. A new job is one line
 * here. The eTIMS sender is expected to join as, roughly:
 *   registerJob({ name: 'etims.send', everySeconds: 120, due: <its own definer function>,
 *                 handle: (deps, companyId) => sendEtimsQueue(deps, companyId) });
 * and the monthly depreciation run the same way.
 */
export function registerStandardJobs(): void {
  registerJob(recurringDraftsJob);
  registerJob(paymentSweepJob);
}

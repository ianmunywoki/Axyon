import { paymentSweepJob } from './services/payments.js';
import { registerJob } from './worker.js';

/**
 * The jobs the background worker runs (worker.ts). A new job is one line here: the eTIMS sender
 * (`registerJob('etims.send', (deps) => runEtimsSender(deps), { everySeconds: 120 })`) and the
 * monthly depreciation run are expected to join the sweep of open online payments.
 */
export function registerStandardJobs(): void {
  registerJob(paymentSweepJob.name, paymentSweepJob.run, paymentSweepJob);
}

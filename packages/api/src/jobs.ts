import { depreciationReminderJob } from './services/assets.js';
import { etimsSenderJob } from './services/etims.js';
import { paymentSweepJob } from './services/payments.js';
import { recurringDraftsJob } from './services/recurring.js';
import { registerJob } from './worker.js';

/**
 * The jobs the background worker runs (worker.ts), each registered the one way: a name, an
 * interval, a "what is due" definer function and a handler per company. A new job is one line
 * here. Nothing else in the API starts a timer.
 *
 *   recurring.drafts     every 15 minutes   drafts of repeating invoices whose date has come
 *   payments.sweep       every 5 minutes    open online payments, asked of the provider again
 *   etims.send           every minute       invoices and credit notes due to go to KRA
 *   assets.depreciation  four times a day   notes a month of depreciation that is ready to run; posts nothing
 */
export function registerStandardJobs(): void {
  registerJob(recurringDraftsJob);
  registerJob(paymentSweepJob);
  registerJob(etimsSenderJob);
  registerJob(depreciationReminderJob);
}

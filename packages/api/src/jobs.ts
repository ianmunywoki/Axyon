import { agentsForgetJob } from './services/agents.js';
import { depreciationReminderJob } from './services/assets.js';
import { deskWatchJob } from './services/desk-plans.js';
import { deskRatingsJob } from './services/desk-ratings.js';
import { etimsSenderJob } from './services/etims.js';
import { mailOutJob } from './services/messages.js';
import { heldPaymentsJob } from './services/inbox.js';
import { paymentSweepJob } from './services/payments.js';
import { recurringDraftsJob } from './services/recurring.js';
import { rulesRunJob, rulesScanJob } from './services/rule-runner.js';
import { payoutsJob } from './services/settlements.js';
import { registerJob } from './worker.js';

/**
 * The jobs the background worker runs (worker.ts), each registered the one way: a name, an
 * interval, a "what is due" definer function and a handler per company. A new job is one line
 * here. Nothing else in the API starts a timer.
 *
 *   recurring.drafts     every 15 minutes   drafts of repeating invoices whose date has come
 *   payments.sweep       every 5 minutes    open online payments, asked of the provider again
 *   payments.payouts     every hour         what Paystack has paid out, less its fees, and disputes
 *   payments.held        every 5 minutes    held online payments that still have no place in To confirm; asks nobody
 *   etims.send           every minute       invoices and credit notes due to go to KRA
 *   assets.depreciation  four times a day   notes a month of depreciation that is ready to run; posts nothing
 *   mail.out             every minute       email waiting to go out through each company's own mail server
 *   desk.watch           every 5 minutes    help desk targets: warnings, misses, unassigned requests, closing
 *   desk.ratings         every 10 minutes   "how did we do?" to whoever asked, once their request is closed
 *   rules.run            every minute       companies' own rules: what happened, and who is told (only with AXYON_RULES=on)
 *   rules.scan           every 6 hours      the daily look for rules that count days: late invoices, bills falling due (the same)
 *   agents.forget        once a day         what AI agents asked for, more than a year ago
 */
export function registerStandardJobs(): void {
  registerJob(recurringDraftsJob);
  registerJob(paymentSweepJob);
  registerJob(payoutsJob);
  registerJob(heldPaymentsJob);
  registerJob(etimsSenderJob);
  registerJob(depreciationReminderJob);
  registerJob(mailOutJob);
  registerJob(deskWatchJob);
  registerJob(deskRatingsJob);
  registerJob(rulesRunJob);
  registerJob(rulesScanJob);
  registerJob(agentsForgetJob);
}

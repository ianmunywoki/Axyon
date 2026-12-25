import { actIn, type SeedContext } from '../src/sample/kit.js';
import { getClient, listClients } from '../src/services/clients.js';
import { homeSummary } from '../src/services/home.js';
import { listPayments } from '../src/services/money-in.js';
import { monthEnd } from '../src/services/month-end.js';
import type { Actor } from '../src/services/permissions.js';
import { agedReceivables, balanceSheet, cashFlow, profitAndLossReport, reportGlimpse, trialBalance, vatSummary, whtCertificates } from '../src/services/reports.js';
import type { Sql } from '../src/db.js';

/**
 * Every report that adds up KES, as JSON, for the company in `ctx`, as its owner. It names nothing of
 * part FX-1, so the same file runs against the code before it.
 */
export async function goldenReports(ctx: SeedContext): Promise<Record<string, string>> {
  const { deps } = ctx;
  const range = { from: '2026-01-01', to: ctx.today };
  const reports: Record<string, (sql: Sql, a: Actor) => Promise<unknown>> = {
    trialBalance: (sql, a) => trialBalance(sql, deps, a, { ...range, compare: 'previous' }),
    profitAccrual: (sql, a) => profitAndLossReport(sql, deps, a, { ...range, basis: 'accrual' }),
    profitCash: (sql, a) => profitAndLossReport(sql, deps, a, { ...range, basis: 'cash' }),
    balanceSheet: (sql, a) => balanceSheet(sql, deps, a),
    cashFlow: (sql, a) => cashFlow(sql, deps, a, range),
    agedReceivables: (sql, a) => agedReceivables(sql, deps, a),
    vat: (sql, a) => vatSummary(sql, deps, a, range),
    withholding: (sql, a) => whtCertificates(sql, a),
    payments: (sql, a) => listPayments(sql, deps, a, { limit: 500 }),
    clients: async (sql, a) => {
      const out = [];
      for (const c of (await listClients(sql, deps, a, { archived: true })).sort((x, y) => x.name.localeCompare(y.name))) out.push(await getClient(sql, deps, a, c.id));
      return out;
    },
    home: async (sql, a) => [await homeSummary(sql, deps, a), await reportGlimpse(sql, deps, a)],
    monthEnd: async (sql, a) => [await monthEnd(sql, deps, a, '2026-11'), await monthEnd(sql, deps, a, '2026-12')],
  };
  const out: Record<string, string> = {};
  for (const [name, run] of Object.entries(reports)) out[name] = JSON.stringify(await actIn(ctx)(ctx.owner.id, run));
  return out;
}

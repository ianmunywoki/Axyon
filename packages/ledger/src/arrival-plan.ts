import { applyRate, type Minor } from './money.js';
import { matchPayment, type ReceiptMatch } from './posting.js';
import { rulesFor } from './rules/kenya.js';

/**
 * What confirming a payment will do, worked out from what arrived and what is owed (Gate 2 design,
 * 4.3; part G2-05). One rule for the server, which posts it, and for whatever shows it first. Pure:
 * no database, no clock. Whole cents throughout, and the parts always add up to the payment.
 */

export interface PlanInvoice {
  id: string;
  number: string;
  /** The day it was issued: money from before it is held as the client's credit until then. */
  issueDate: string;
  /** The day whose rule pack applies: the issue date, or the first pack's for older invoices. */
  ruleDate: string;
  net: Minor;
  vat: Minor;
  gross: Minor;
  /** What is still owed. */
  outstanding: Minor;
}

export interface PlanShare {
  invoiceId: string;
  number: string;
  /** This invoice's part of the money. */
  cash: Minor;
  withheldIncomeTax: Minor;
  withheldVat: Minor;
  kind: ReceiptMatch['kind'];
  /** The money came before the invoice, so its part goes through the client's credit. */
  creditFirst: boolean;
  /** Still owed afterwards. */
  leaves: Minor;
}

export type ArrivalPlan =
  | { ok: true; shares: PlanShare[]; rest: Minor }
  /** The money ran out before this invoice. */
  | { ok: false; code: 'NOT_ENOUGH'; number: string }
  | { ok: false; code: 'NOTHING_OWED'; number: string };

/** KES 1: the rounding a payer is allowed. */
const NEAR = 100;
export const MAX_PLAN_INVOICES = 50;

/**
 * One invoice: the ledger's own rule (full, less the tax the client keeps back, or a part). Several:
 * all in full, or all less income tax, when the whole adds up; otherwise they are filled in the order
 * given, with no tax. No invoice takes more than it is owed. What is left over is `rest`.
 */
export function planArrival(input: { amount: Minor; arrivedOn: string; invoices: readonly PlanInvoice[]; /** The shortfall stays owed: no tax is found. */ part?: boolean }): ArrivalPlan {
  const { amount, invoices } = input;
  const owedNothing = invoices.find((i) => i.outstanding <= 0);
  if (owedNothing) return { ok: false, code: 'NOTHING_OWED', number: owedNothing.number };
  const share = (i: PlanInvoice, cash: Minor, m: Pick<ReceiptMatch, 'kind' | 'withheldIncomeTax' | 'withheldVat'>): PlanShare => ({
    invoiceId: i.id, number: i.number, cash, withheldIncomeTax: m.withheldIncomeTax, withheldVat: m.withheldVat, kind: m.kind,
    creditFirst: input.arrivedOn < i.issueDate, leaves: i.outstanding - cash - m.withheldIncomeTax - m.withheldVat,
  });
  const plain = (i: PlanInvoice, cash: Minor) => share(i, cash, { kind: i.outstanding - cash <= NEAR ? 'full' : 'partial', withheldIncomeTax: 0, withheldVat: 0 });
  const rule = (i: PlanInvoice, cash: Minor) => matchPayment(cash, { date: i.ruleDate, net: i.net, vat: i.vat, outstanding: i.outstanding });
  const done = (shares: PlanShare[]): ArrivalPlan => ({ ok: true, shares, rest: amount - shares.reduce((t, s) => t + s.cash, 0) });

  if (invoices.length === 1) {
    const i = invoices[0]!;
    const m = input.part ? null : rule(i, amount);
    if (m && m.withheldIncomeTax + m.withheldVat > 0) return done([share(i, Math.min(amount, i.outstanding - m.withheldIncomeTax - m.withheldVat), m)]);
    return done([plain(i, Math.min(amount, i.outstanding))]);
  }

  if (!input.part && invoices.length > 1) {
    const kept = invoices.map((i) => {
      if (i.outstanding !== i.gross) return null;
      // The rate is the rule pack's, and the rule itself says whether the amount is one it knows.
      const tax = applyRate(i.net, rulesFor(i.ruleDate).withholdingIncomeTax.professionalResident);
      const m = rule(i, i.outstanding - tax);
      return m.kind === 'full_less_wht' ? { i, m, cash: i.outstanding - m.withheldIncomeTax } : null;
    });
    const full = invoices.reduce((t, i) => t + i.outstanding, 0);
    if (Math.abs(amount - full) > NEAR && kept.every((k) => k !== null)) {
      const all = kept as NonNullable<(typeof kept)[number]>[];
      const less = all.reduce((t, k) => t + k.cash, 0);
      if (Math.abs(amount - less) <= NEAR) {
        // A shilling short is short on the last one; a shilling over is the rest.
        const short = Math.max(0, less - amount);
        return done(all.map((k, n) => share(k.i, k.cash - (n === all.length - 1 ? short : 0), k.m)));
      }
    }
  }

  let left = amount;
  const shares: PlanShare[] = [];
  for (const i of invoices) {
    const cash = Math.min(left, i.outstanding);
    if (cash <= 0) return { ok: false, code: 'NOT_ENOUGH', number: i.number };
    shares.push(plain(i, cash));
    left -= cash;
  }
  return done(shares);
}

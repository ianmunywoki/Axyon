import { describe, expect, it } from 'vitest';
import { matchPayment, planArrival, type PlanInvoice } from '../src/index.js';

const inv = (n: number, net: number, o: Partial<PlanInvoice> = {}): PlanInvoice => {
  const vat = Math.round(net * 0.16);
  return { id: `i${n}`, number: `INV-${n}`, issueDate: '2026-12-01', ruleDate: '2026-12-01', net, vat, gross: net + vat, outstanding: net + vat, ...o };
};
const plan = (amount: number, invoices: PlanInvoice[], o: { arrivedOn?: string; part?: boolean } = {}) => planArrival({ amount, arrivedOn: o.arrivedOn ?? '2026-12-08', invoices, ...(o.part ? { part: true } : {}) });

describe('what confirming a payment will do', () => {
  it('always adds up, never settles beyond what is owed, and finds the tax the ledger’s rule finds', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 5000; i++) {
      const count = 1 + rnd(4);
      const invoices = Array.from({ length: count }, (_, k) => {
        const x = inv(k, 1 + rnd(5_000_000));
        return rnd(4) === 0 ? { ...x, outstanding: 1 + rnd(x.gross) } : x;
      });
      const targets = [invoices.reduce((t, x) => t + x.outstanding, 0), invoices.reduce((t, x) => t + x.outstanding - Math.round(x.net * 0.05), 0), 1 + rnd(20_000_000)];
      const amount = Math.max(1, targets[rnd(3)]! + rnd(301) - 150);
      const p = plan(amount, invoices);
      if (!p.ok) { expect(p.code).toBe('NOT_ENOUGH'); continue; }
      expect(p.shares.reduce((t, s) => t + s.cash, 0) + p.rest).toBe(amount);
      expect(p.rest).toBeGreaterThanOrEqual(0);
      for (const s of p.shares) {
        const x = invoices.find((y) => y.id === s.invoiceId)!;
        expect(s.cash).toBeGreaterThan(0);
        expect(s.leaves).toBeGreaterThanOrEqual(0);
        expect(s.cash + s.withheldIncomeTax + s.withheldVat + s.leaves).toBe(x.outstanding);
        // Tax only on an invoice this one payment brings to its total.
        if (s.withheldIncomeTax + s.withheldVat > 0) expect([x.outstanding, s.leaves <= 100]).toEqual([x.gross, true]);
      }
      if (count === 1) {
        const m = matchPayment(amount, { date: '2026-12-01', net: invoices[0]!.net, vat: invoices[0]!.vat, outstanding: invoices[0]!.outstanding });
        expect([p.shares[0]!.withheldIncomeTax, p.shares[0]!.withheldVat]).toEqual([m.withheldIncomeTax, m.withheldVat]);
      }
    }
  });

  it('takes a set whole, in full or less 5%, to within a shilling; otherwise in the order given, with no tax', () => {
    const [a, b] = [inv(1, 100_000), inv(2, 200_000)];
    expect(plan(333_000, [a, b])).toMatchObject({ ok: true, rest: 0, shares: [{ cash: 111_000, withheldIncomeTax: 5_000 }, { cash: 222_000, withheldIncomeTax: 10_000 }] });
    expect(plan(332_900, [a, b])).toMatchObject({ rest: 0, shares: [{ leaves: 0 }, { cash: 221_900, leaves: 100, withheldIncomeTax: 10_000 }] });
    expect(plan(333_100, [a, b])).toMatchObject({ rest: 100 });
    expect(plan(333_101, [b, a])).toMatchObject({ rest: 0, shares: [{ number: 'INV-2', cash: 232_000, kind: 'full' }, { number: 'INV-1', cash: 101_101, kind: 'partial', withheldIncomeTax: 0 }] });
    expect(plan(333_000, [a, b], { part: true })).toMatchObject({ shares: [{ withheldIncomeTax: 0 }, { withheldIncomeTax: 0, leaves: 15_000 }] });
    // One already part paid: its tax was settled some other way, so no set less tax.
    expect(plan(323_000, [a, { ...b, outstanding: 222_000 }])).toMatchObject({ shares: [{ withheldIncomeTax: 0 }, { withheldIncomeTax: 0 }] });
  });

  it('marks what came before its invoice, and names the invoice the money doesn’t reach', () => {
    expect(plan(116_000, [inv(1, 100_000)], { arrivedOn: '2026-11-30' })).toMatchObject({ shares: [{ creditFirst: true }] });
    expect(plan(116_000, [inv(1, 100_000)], { arrivedOn: '2026-12-01' })).toMatchObject({ shares: [{ creditFirst: false }] });
    expect(plan(116_000, [inv(1, 100_000), inv(2, 1_000)])).toEqual({ ok: false, code: 'NOT_ENOUGH', number: 'INV-2' });
    expect(plan(116_000, [inv(1, 100_000, { outstanding: 0 })])).toEqual({ ok: false, code: 'NOTHING_OWED', number: 'INV-1' });
  });
});

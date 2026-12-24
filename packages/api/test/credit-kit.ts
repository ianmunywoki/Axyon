import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { asApp as asAppNow, makeKit, member, type Client, type Kit } from './gate2-kit.js';
import { company, confirm, held, invoice, openMoney, type Co } from './inbox-kit.js';
import { tickingDatabase } from './ticking-db.js';

// What the credit and refund tests share (credits.test.ts, credit-guards.test.ts). The database's own clock
// dates a refund (0046, payouts_today), so these tests set the one clock both read, and move it.

export type Mem = Awaited<ReturnType<typeof member>>;
/** Real mornings in Nairobi. Call stopClock() when the file is done. */
let minutes = 0;
export const at = (iso: string) => vi.setSystemTime(new Date(Date.parse(`${iso}T08:00:00Z`) + ++minutes * 60_000)); // never the same moment twice
export const stopClock = () => vi.useRealTimers();

export async function creditKit(start: string): Promise<Kit> {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(start);
  const kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  kit.deps.db = tickingDatabase(kit.pg);
  kit.deps.now = () => new Date();
  Object.defineProperty(kit.clock, 'ms', { get: () => Date.now(), set: () => undefined });
  return kit;
}

/** Plain SQL as the app's role, a moment after whatever came before: two transactions never share a now(). */
export const asApp: typeof asAppNow = (...args) => { vi.advanceTimersByTime(1); return asAppNow(...args); };

const today = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);

/** A credit of the client's from money a provider or a statement reported, decided by `who`. Answers the credit and its payment. */
export async function reported(kit: Kit, co: Co, who: Client, amount: number, o: { on?: string; kind?: 'bank' | 'mpesa' | 'paystack'; clientId?: string } = {}): Promise<{ credit: string; arrival: string }> {
  const on = o.on ?? today();
  let arrival: string;
  if (o.kind === 'bank') arrival = await openMoney(kit, co, amount, { on });
  else {
    const inv = await invoice(co, 100, { issueDate: on, clientId: o.clientId });
    arrival = (await held(kit, co, inv.id, { said: amount, asked: amount, paidOn: on, provider: o.kind ?? 'mpesa' })).arrival;
  }
  const r = await confirm(who, co.base, arrival, { outcome: 'client_credit', clientId: o.clientId ?? co.clientId });
  expect(r.done.status, JSON.stringify(r.done.body)).toBe(201);
  return { credit: await creditOf(kit, arrival), arrival };
}

/** A credit that rests on somebody's typing: a payment by hand of `amount` more than its invoice. */
export async function typed(kit: Kit, co: Co, who: Client, amount: number, o: { on?: string } = {}): Promise<{ credit: string; arrival: string; invoice: string }> {
  const on = o.on ?? today();
  const inv = await invoice(co, 10_000, { issueDate: on });
  const r = await who.post(`${co.base}/invoices/${inv.id}/receipts`, { date: on, channel: 'bank', amount: inv.gross + amount, reference: `HAND${randomUUID().slice(0, 8)}`, rest: 'client_credit', requestKey: randomUUID() });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const arrival = (await kit.pg.query<{ id: string }>(`select arrival_id as id from receipts where id = $1`, [r.body.receiptId])).rows[0]!.id;
  return { credit: await creditOf(kit, arrival), arrival, invoice: inv.id };
}

export async function creditOf(kit: Kit, arrival: string): Promise<string> {
  return (await kit.pg.query<{ id: string }>(`select id from client_credits where arrival_id = $1 order by created_at desc limit 1`, [arrival])).rows[0]!.id;
}

export const leftOf = async (kit: Kit, credit: string) => Number((await kit.pg.query<{ v: string }>(`select credit_left($1)::text as v`, [credit])).rows[0]!.v);

/** Look, then use exactly that. */
export async function use(who: Client, co: Co, invoiceId: string, amount?: number, extra: Record<string, unknown> = {}) {
  const plan = await who.post(`${co.base}/invoices/${invoiceId}/credit/plan`, amount === undefined ? {} : { amount });
  if (plan.status !== 200) return { plan, done: plan };
  return { plan, done: await who.post(`${co.base}/invoices/${invoiceId}/credit`, { amount: plan.body.amount, stamp: plan.body.stamp, requestKey: randomUUID(), ...extra }) };
}

/** The account of this kind, by its id. */
export const accountOf = async (kit: Kit, co: Co, kind: string) => (await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = $2 order by created_at limit 1`, [co.companyId, kind])).rows[0]!.id;

export const ask = (who: Client, co: Co, creditId: string, amount: number, accountId: string, extra: Record<string, unknown> = {}) =>
  who.post(`${co.base}/refunds`, { creditId, amount, accountId, reason: 'Paid the same invoice twice', requestKey: randomUUID(), ...extra });
export const decide = (who: Client, co: Co, id: string, decision: 'approve' | 'decline', note?: string) => who.post(`${co.base}/refunds/${id}/approval`, { decision, ...(note ? { note } : {}) });
let n = 0;
export const pay = (who: Client, co: Co, id: string, extra: Record<string, unknown> = {}) => who.post(`${co.base}/refunds/${id}/paid`, { paidOn: today(), reference: `FT${String(++n).padStart(8, '0')}`, ...extra });

/** Should 18: after every step, what 2025 holds for each client is what is left of their credits, with what refunds hold. */
export async function agrees(kit: Kit, co: Co) {
  const { rows } = await kit.pg.query<{ client: string; books: string; held: string }>(
    `select k.code as client,
            (select coalesce(sum(l.credit_minor - l.debit_minor), 0) from journal_lines l where l.company_id = k.company_id and l.account_code = '2025' and l.client = k.code)::text as books,
            ((select coalesce(sum(credit_left(c.id)), 0) from client_credits c where c.client_id = k.id)
             + (select coalesce(sum(r.amount_minor), 0) from refunds r where r.client_id = k.id and r.state in ('asked', 'approved')))::text as held
       from clients k where k.company_id = $1`, [co.companyId]);
  for (const r of rows) expect(r.books, r.client).toBe(r.held);
  // And Axyon says so itself, on the month end's page.
  const said = (await co.c.get(`${co.base}/month-end/${today().slice(0, 7)}`)).body.credit;
  expect(said).toMatchObject({ agree: true, clients: [], books: rows.reduce((t, r) => t + Number(r.books), 0) });
}
export { company, invoice, today };

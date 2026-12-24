import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { arriveHeldPayment } from '../src/services/inbox.js';
import { member, onboard, type Client, type Kit } from './gate2-kit.js';

// What the inbox tests share (inbox.test.ts, inbox-guards.test.ts): a company with a client, invoices
// by amount, and online payments held for a person, written as the providers' code writes them.

export type Co = Awaited<ReturnType<typeof onboard>> & { clientId: string; otherClientId: string };
export type Held = { attempt: string; arrival: string; reference: string };

export async function company(kit: Kit, email: string, name: string): Promise<Co> {
  const o = await onboard(kit, email, name);
  const make = async (n: string, pin: string) => (await o.c.post(`${o.base}/clients`, { name: n, kraPin: pin })).body.id as string;
  return { ...o, clientId: await make('Jaribio Clinic', 'P051400012B'), otherClientId: await make('Mfano Logistics', 'P051400013C') };
}

/** An invoice for `net` cents before VAT (16%). */
export async function invoice(co: Co, net: number, o: { issueDate?: string; clientId?: string; vat?: string } = {}) {
  const r = await co.c.post(`${co.base}/invoices`, { clientId: o.clientId ?? co.clientId, issueDate: o.issueDate ?? '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: net, vat: o.vat ?? 'standard', account: '4010' }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; gross: number; net: number };
}

let n = 0;
/**
 * An online payment for this invoice, held: the attempt as payments.ts leaves it, then its arrival as
 * review() makes it. `said`: what M-Pesa's callback gave, in cents.
 */
export async function held(kit: Kit, co: Co, invoiceId: string, o: { reason?: string; said?: number; asked?: number; code?: string | null; paidOn?: string; detail?: Record<string, unknown>; provider?: 'mpesa' | 'paystack'; arrive?: boolean } = {}): Promise<Held> {
  n += 1;
  const provider = o.provider ?? 'mpesa';
  const checkout = `ws_CO_INBOX${n}${randomUUID().slice(0, 6)}`;
  const reference = `${provider === 'mpesa' ? 'AXM' : 'AXP'}inbox${String(n).padStart(6, '0')}`;
  const code = o.code === undefined ? `SKINB${String(n).padStart(5, '0')}` : o.code;
  const detail = o.detail ?? { reason: o.reason ?? 'amount differs', ...(o.said !== undefined ? { callbackAmount: o.said / 100, callbackResult: '0' } : {}) };
  const { rows } = await kit.pg.query<{ id: string }>(
    `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, checkout_id, provider_reference, detail) values ($1, $2, $3, $4, $5, 'needs_review', $6, $7, $8::jsonb) returning id`,
    [co.companyId, invoiceId, provider, reference, o.asked ?? o.said ?? 100, provider === 'mpesa' ? checkout : null, provider === 'mpesa' ? code : null, JSON.stringify(detail)]);
  const attempt = rows[0]!.id;
  await kit.pg.query(`insert into payment_events (company_id, provider, event_key, body) values ($1, $2, $3, $4::jsonb)`, [co.companyId, provider, `test:${attempt}`,
    JSON.stringify(provider === 'mpesa' ? { CheckoutRequestID: checkout, TransactionDate: Number(`${(o.paidOn ?? '2026-12-08').replaceAll('-', '')}101500`) } : { data: { reference, paid_at: `${o.paidOn ?? '2026-12-08'}T10:15:00.000Z` } })]);
  if (o.arrive === false) return { attempt, arrival: '', reference: code ?? reference };
  const arrival = await kit.deps.db.run('axyon_app', { companyId: co.companyId }, (sql) => arriveHeldPayment(sql, kit.deps, attempt));
  return { attempt, arrival: arrival ?? '', reference: provider === 'mpesa' ? code ?? checkout : reference };
}

let m = 0;
/**
 * Money that came through no client's payment link, waiting: a line of the bank's statement, or a charge
 * Paystack reports that Axyon did not start. Written as system work writes it (G2-12 and G2-03 will).
 */
export async function openMoney(kit: Kit, co: Co, amount: number, o: { on?: string; kind?: 'bank' | 'mpesa' | 'paystack' } = {}): Promise<string> {
  m += 1;
  const id = randomUUID();
  const kind = o.kind ?? 'bank';
  const account = (await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = $2 order by created_at limit 1`, [co.companyId, kind])).rows[0]!.id;
  const paystack = kind === 'paystack';
  await kit.deps.db.run('axyon_app', { companyId: co.companyId }, async (sql) => {
    await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, review_case) values ($1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::date, 'to_confirm', $6, $7)`,
      [id, co.companyId, account, amount, o.on ?? '2026-12-08', paystack ? 'paystack' : 'statement', paystack ? 'unknown_charge' : null]);
    await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1::uuid, $2::uuid, $3, $4, $5)`, [co.companyId, id, kind === 'bank' ? `bank:${account}` : kind, `STMT${String(m).padStart(6, '0')}`, paystack ? 'provider_id' : 'statement']);
    if (paystack) {
      const event = (await sql.query<{ id: string }>(`insert into payment_events (company_id, provider, event_key, body) values ($1::uuid, 'paystack', $2, '{}'::jsonb) returning id::text`, [co.companyId, `open:${id}`])).rows[0]!.id;
      await sql.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank, event_id) values ($1::uuid, $2::uuid, 'provider', 1, $3::bigint)`, [co.companyId, id, event]);
    } else await sql.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank) values ($1::uuid, $2::uuid, 'statement', 2)`, [co.companyId, id]);
  });
  return id;
}

/** Ask for the plan, then confirm exactly it. */
export async function confirm(c: Client, base: string, arrival: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const plan = await c.post(`${base}/arrivals/${arrival}/plan`, body);
  if (plan.status !== 200) return { plan, done: plan };
  return { plan, done: await c.post(`${base}/arrivals/${arrival}/confirm`, { ...body, stamp: plan.body.stamp, requestKey: randomUUID(), ...extra }) };
}

/** Every entry an arrival posted, oldest first: type, date, and lines as [account, debit, credit]. */
export async function entriesOf(kit: Kit, arrival: string) {
  const { rows } = await kit.pg.query<{ type: string; date: string; document_id: string | null; lines: [string, number, number][] }>(
    `select e.source_type as type, e.entry_date::text as date, e.document_id,
            (select jsonb_agg(jsonb_build_array(l.account_code, l.debit_minor, l.credit_minor) order by l.line_no) from journal_lines l where l.entry_id = e.id) as lines
       from journal_entries e
      where e.id in (select journal_entry_id from arrival_allocations where arrival_id = $1)
         or e.id in (select u.journal_entry_id from client_credit_uses u join client_credits c on c.id = u.credit_id where c.arrival_id = $1)
      order by e.seq`, [arrival]);
  return rows;
}

export const team = (kit: Kit, co: Co, tag: string) => async (role: string) => member(kit, co.companyId, `${role.toLowerCase().replace(/\W/g, '')}@${tag}`, role);

/** A role of the owner's own, with exactly these grants. */
export async function customRole(kit: Kit, companyId: string, name: string, grants: string[]) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [companyId, name]);
  for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, g.split(':')[0], g.split(':')[1]]);
}

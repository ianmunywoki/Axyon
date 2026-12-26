import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { arriveHeldPayment } from '../src/services/inbox.js';
import { lineStanding, makeWaiting } from '../src/services/statement-payments.js';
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
interface LineWords { bankId?: string | null; reference?: string | null; description?: string; payer?: string | null; by?: string; occurrence?: number }
type Ask = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
/**
 * A line of an account's statement, as somebody outside the team imported it: written straight in, so that
 * a test can have one line of any amount on any day. Open. Its triggers are for people's imports, which
 * statements.test.ts goes through. (`ask`: the test database's own connection.)
 */
export async function putLine(ask: Ask, companyId: string, account: string, amount: number, on: string, o: LineWords = {}): Promise<{ line: string; import: string }> {
  m += 1;
  const first = async (sql: string, params: unknown[]) => ((await ask(sql, params)).rows[0] as { id: string }).id;
  const by = o.by ?? await first(`insert into users (email, display_name) values ($1, 'Statement Importer') on conflict (email) do update set display_name = excluded.display_name returning id`, [`importer@${companyId}.example`]);
  if (!o.by) await ask(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Viewer' on conflict do nothing`, [companyId, by]);
  await ask(`insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) select $1::uuid, $2::uuid, 1, array['Date', 'Amount'], 'date|amount', '{}'::jsonb, $3::uuid
              where not exists (select 1 from statement_profiles where money_account_id = $2::uuid)`, [companyId, account, by]);
  const [imported, id] = [randomUUID(), randomUUID()];
  await ask(
    `with i as (insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count, first_date, last_date, status, imported_by)
       values ($1::uuid, $2::uuid, $3::uuid, (select id from statement_profiles where money_account_id = $3::uuid limit 1), 'bank.csv', 100, $4, $5, 1, 1, 1, 0, 0, $6::date, $6::date, 'live', $7::uuid))
     insert into statement_lines (id, company_id, money_account_id, import_id, position, row_no, line_date, amount_minor, description, reference, bank_id, payer_text, fingerprint, occurrence) values ($8::uuid, $2::uuid, $3::uuid, $1::uuid, 1, 1, $6::date, $9::bigint, $10, $11, $12, $13, $4, $14::int)`,
    [imported, companyId, account, 'ab'.repeat(32), imported.replaceAll('-', '').repeat(2), on, by, id, amount, o.description ?? `A line ${m}`, o.reference ?? null, o.bankId === undefined ? `STMT${String(m).padStart(6, '0')}` : o.bankId, o.payer ?? null, o.occurrence ?? 1]);
  return { line: id, import: imported };
}
export const lineOn = (kit: Kit, ...a: [companyId: string, account: string, amount: number, on: string, o?: LineWords]) => putLine((sql, params) => kit.pg.query(sql, params), ...a);

/**
 * Money that came through no client's payment link, waiting: a line of the bank's statement, or a charge
 * Paystack reports that Axyon did not start. Written as system work writes it (G2-12 and G2-03).
 */
export async function openMoney(kit: Kit, co: Co, amount: number, o: { on?: string; kind?: 'bank' | 'mpesa' | 'paystack'; /** Who has said it is none of what the books hold already (0068). */ cleared?: string; /** Who imported its statement: else somebody outside the team. */ importedBy?: string } = {}): Promise<string> {
  const id = randomUUID();
  const kind = o.kind ?? 'bank';
  const on = o.on ?? '2026-12-08';
  const account = (await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = $2 order by created_at limit 1`, [co.companyId, kind])).rows[0]!.id;
  if (kind !== 'paystack') {
    const { line } = await lineOn(kit, co.companyId, account, amount, on, o.importedBy ? { by: o.importedBy } : {});
    return kit.deps.db.run('axyon_app', { companyId: co.companyId, ...(o.cleared ? { userId: o.cleared } : {}) }, async (sql) => {
      const s = (await lineStanding(sql, line))!;
      return (await makeWaiting(sql, kit.deps, co.companyId, { id: account, kind }, [s], o.cleared ?? null))[0]!.arrivalId;
    });
  }
  m += 1;
  await kit.deps.db.run('axyon_app', { companyId: co.companyId }, async (sql) => {
    await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, review_case) values ($1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::date, 'to_confirm', 'paystack', 'unknown_charge')`, [id, co.companyId, account, amount, on]);
    await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1::uuid, $2::uuid, 'paystack', $3, 'provider_id')`, [co.companyId, id, `STMT${String(m).padStart(6, '0')}`]);
    const event = (await sql.query<{ id: string }>(`insert into payment_events (company_id, provider, event_key, body) values ($1::uuid, 'paystack', $2, '{}'::jsonb) returning id::text`, [co.companyId, `open:${id}`])).rows[0]!.id;
    await sql.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank, event_id) values ($1::uuid, $2::uuid, 'provider', 1, $3::bigint)`, [co.companyId, id, event]);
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

import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, LIMIT_KEYS, RESERVED_LIMIT_KEYS } from '../src/services/limits.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { CONTROL_ACCOUNTS } from '../src/services/reports.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The three controls of 23 Dec 2026 (approval AP-017, migration 0029a). docs/DECISIONS.md, "The
// ledger guard, the Accountant's view of pay runs, and petty cash under the co-signed limit".
//
// The guard is tested the way the reviewers of pull request 52 proved the hole (M4): SQL run as
// the app's own database role, inside one company, as one person. For each kind of journal entry
// the real path is taken through the API first (it must still post), then the entry is forged:
// with no document, with another company's, with the document in the wrong state, with the right
// document and no grant, a second time, with lines added later, changed and deleted.

const nowMs = Date.parse('2026-12-17T08:00:00Z');
const TODAY = '2026-12-17';

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
let accountant: Mem;
let billing: Mem;
let buyer: Mem;
let keeper: Mem;
let lead: Mem;
let partner: Mem;
let viewer: Mem;
let employee: Mem;
let client: string;
let supplier: string;
let main: string;
let paper: string;

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const entries = async (companyId = A.companyId) => (await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [companyId])).n;
const lineCount = async (companyId = A.companyId) => (await one<{ n: number }>(`select count(*)::int as n from journal_lines where company_id = $1`, [companyId])).n;
const entryOf = async (table: string, id: string, column = 'journal_entry_id') => (await one<{ e: string }>(`select ${column} as e from ${table} where id = $1`, [id])).e;
const totalOf = async (entry: string) => Number((await one<{ t: string }>(`select sum(debit_minor)::text as t from journal_lines where entry_id = $1`, [entry])).t);
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

interface Forgery {
  amount?: number; dr?: string; cr?: string; date?: string; documentId?: string | null; preparedBy?: string; approvedBy?: string | null; reversalOf?: string | null;
  postedAt?: string; lines?: [account: string, debit: number, credit: number, lineNo?: number][];
  /** More SQL in the same transaction, after the entry and its lines: the document a forger writes with it. */
  then?: (q: Q, entryId: string) => Promise<void>;
}

/** A balanced entry written by SQL as the app's role: by `who`, or as system work when `who` is null. The refusal, or null if it committed. */
function forge(who: string | null, sourceType: string, sourceId: string, o: Forgery = {}) {
  const companyId = A.companyId;
  return refusal(() => asApp(kit, companyId, who, async (q) => {
    const e = randomUUID();
    await q(
      `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, reversal_of, posted_at)
       values ($1::uuid, $2::uuid, (select coalesce(max(seq), 0) + 1 from journal_entries), $3::date, 'by hand', $4, $5, $6, $7::uuid, $8::uuid, $9::uuid, coalesce($10::timestamptz, now()))`,
      [e, companyId, o.date ?? TODAY, sourceType, sourceId, o.documentId ?? null, o.preparedBy ?? who ?? A.userId, o.approvedBy ?? null, o.reversalOf ?? null, o.postedAt ?? null],
    );
    const lines = o.lines ?? [[o.dr ?? '5060', o.amount ?? 500_000, 0], [o.cr ?? '1200', 0, o.amount ?? 500_000]];
    let n = 0;
    for (const [account, debit, credit, lineNo] of lines) {
      await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1::uuid, $2::uuid, $3, $4, $5, $6)`, [companyId, e, lineNo ?? ++n, account, debit, credit]);
    }
    if (o.then) await o.then(q, e);
  }));
}

/** The mirror image of an entry's lines: what a reversal must be. */
async function mirrorOf(entry: string): Promise<[string, number, number][]> {
  const { rows } = await kit.pg.query<{ a: string; d: string; c: string }>(`select account_code as a, debit_minor::text as d, credit_minor::text as c from journal_lines where entry_id = $1 order by line_no`, [entry]);
  return rows.map((r) => [r.a, Number(r.c), Number(r.d)]);
}

async function customRole(companyId: string, name: string, grants: string[]) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [companyId, name]);
  for (const g of grants) {
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, g.split(':')[0], g.split(':')[1]]);
  }
}

const invoiceFor = async (who: Co | Mem, lines: object[], companyBase = base, clientId = client) => {
  const r = await who.c.post(`${companyBase}/invoices`, { clientId, issueDate: TODAY, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; gross: number; number: string };
};
const advice = (rate = 100_000) => [{ description: 'Advice', quantity: 1, rate, vat: 'standard', account: '4000' }];

beforeAll(async () => {
  kit = await makeKit(nowMs);
  A = await onboard(kit, 'ian@guard.example', 'Guard Ltd');
  B = await onboard(kit, 'boss@elsewhere.example', 'Elsewhere Ltd');
  base = A.base;
  expect((await A.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(200);
  await customRole(A.companyId, 'Stock lead', ['inventory:view', 'inventory:create', 'inventory:approve', 'purchasing:view', 'purchasing:create', 'purchasing:approve']);
  accountant = await member(kit, A.companyId, 'books@guard.example', 'Accountant');
  billing = await member(kit, A.companyId, 'billing@guard.example', 'Billing');
  buyer = await member(kit, A.companyId, 'buyer@guard.example', 'Purchases');
  keeper = await member(kit, A.companyId, 'store@guard.example', 'Storekeeper');
  lead = await member(kit, A.companyId, 'lead@guard.example', 'Stock lead');
  // A partner holds the standard Owner role, but is not the company's registered owner.
  partner = await member(kit, A.companyId, 'partner@guard.example', 'Owner');
  viewer = await member(kit, A.companyId, 'audit@guard.example', 'Viewer');
  employee = await member(kit, A.companyId, 'staff@guard.example', 'Employee');
  client = (await A.c.post(`${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).body.id;
  supplier = (await A.c.post(`${base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
  main = (await A.c.get(`${base}/stock/locations`)).body[0].id;
  const made = await A.c.post(`${base}/stock/items`, { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 65_000, purchasePrice: 48_000 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  paper = made.body.id;
  // Opening stock is itself a `stock` entry with no document but its movements: the owner's alone.
  const open = await A.c.post(`${base}/stock/opening`, { date: TODAY, lines: [{ itemId: paper, locationId: main, quantity: 100, unitCost: 47_000 }] });
  expect(open.status, JSON.stringify(open.body)).toBe(201);
}, 120_000);

afterAll(async () => {
  await kit?.close();
});

describe('the ledger guard (0029a): a journal entry needs the thing it records', () => {
  const RULES = ['invoice', 'receipt', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening', 'petty_cash', 'transfer', 'expense_claim', 'stock', 'asset', 'depreciation', 'settlement', 'other_receipt', 'credit_applied', 'refund'];
  const NOT_YET = ['bank_charge', 'fx_revaluation'];

  it('has a rule for every source type that something posts, and refuses the rest', async () => {
    const { def } = await one<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'journal_entries_source_type_check'`);
    const types = [...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect([...types].sort()).toEqual([...RULES, ...NOT_YET].sort());
    const { rows } = await kit.pg.query<{ p: string }>(
      `select p.proname as p from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'journal\\_rule\\_%' order by 1`);
    expect(rows.map((r) => r.p.replace('journal_rule_', '')).sort()).toEqual([...RULES].sort());
    // And who may reverse what: a payment, a voucher, a depreciation run, the opening balances, a manual journal;
    // money that arrived, and credit used, with the decision that is undone (0060) or later use alone (0064); a refund (0064).
    const { rows: rev } = await kit.pg.query<{ p: string }>(
      `select p.proname as p from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'journal\\_reversal\\_rule\\_%' order by 1`);
    expect(rev.map((r) => r.p.replace('journal_reversal_rule_', ''))).toEqual(['credit_applied', 'depreciation', 'journal', 'opening', 'other_receipt', 'petty_cash', 'receipt', 'refund']);
  });

  it('M4, the reviewer’s proof: an Employee with no grants posts nothing, of any source type, with or without SET CONSTRAINTS', async () => {
    const before = [await entries(), await lineCount()];
    // As proven on PostgreSQL 16 against 369a877: Dr 5060, Cr 1200, source stock, asset, depreciation.
    for (const src of ['stock', 'asset', 'depreciation']) {
      for (const mode of ['immediate', 'deferred', null]) {
        const r = await forge(employee.id, src, randomUUID(), { then: async (q) => { if (mode) await q(`set constraints all ${mode}`); } });
        expect(r?.code, `${src} ${mode}`).toBe('42501');
      }
    }
    // Every other source type too. Where the grant depends on which document it is, "no such document" comes first.
    for (const src of [...RULES, ...NOT_YET]) {
      const r = await forge(employee.id, src, randomUUID());
      expect(r, src).not.toBeNull();
      expect(r!.code, `${src}: ${r!.message}`).toBe(src === 'petty_cash' || src === 'reversal' ? '23514' : '42501');
    }
    for (const src of NOT_YET) expect((await forge(A.userId, src, randomUUID()))?.message).toMatch(/nothing posts journal entries of type/);
    expect([await entries(), await lineCount()]).toEqual(before);
  });

  it('refuses the company’s owner too when there is no document, and a person who is cleared away', async () => {
    const before = await entries();
    for (const src of RULES.filter((s) => s !== 'journal')) {
      // The owner holds every grant: what is missing is the thing the entry claims to record.
      const r = await forge(A.userId, src, randomUUID());
      expect(r, src).not.toBeNull();
      expect(r!.code, `${src}: ${r!.message}`).toBe('23514');
      // With no person set (system work, or someone who cleared the setting), only a provider's payment could post.
      const system = await forge(null, src, randomUUID());
      expect(system, src).not.toBeNull();
      // (A reversal that names no entry is refused as it is written, since the review of pull request 59, M1.)
      expect(system!.code, `${src}: ${system!.message}`).toBe(src === 'receipt' || src === 'reversal' ? '23514' : '42501');
    }
    expect((await forge(null, 'journal', randomUUID()))?.message).toMatch(/posted by a person/);
    expect(await entries()).toBe(before);
    // The one thing the owner may post with no document is a journal of their own, as in the API.
    expect(await forge(A.userId, 'journal', randomUUID(), { dr: '6100', cr: '1010', amount: 30_000_000 })).toBeNull();
    expect(await entries()).toBe(before + 1);
  });

  it('invoice and credit note: the real ones post; a forged entry needs an invoice issued now, by the writer, for its total', async () => {
    const inv = await invoiceFor(A, advice());
    const theirs = await invoiceFor(B, advice(), B.base, (await B.c.post(`${B.base}/clients`, { name: 'Their client', kraPin: 'P051234567B' })).body.id);
    const before = await entries();
    // A second entry for an invoice that has one, by someone who may issue invoices.
    expect((await forge(billing.id, 'invoice', inv.id, { dr: '1100', cr: '4000', amount: inv.gross }))?.code).toBe('23514');
    // Another company's invoice: it is not there to be found.
    expect((await forge(billing.id, 'invoice', theirs.id, { dr: '1100', cr: '4000', amount: theirs.gross }))?.code).toBe('23514');
    // The right invoice, and no grant.
    expect((await forge(viewer.id, 'invoice', inv.id, { dr: '1100', cr: '4000', amount: inv.gross }))?.code).toBe('42501');
    // An invoice written by SQL with the entry: in someone else's name, for another amount, with a made-up approver.
    const forged = randomUUID();
    const rowFor = (createdBy: string, gross: number) => async (q: Q, e: string) => {
      await q(
        `insert into invoices (id, company_id, number, issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
         values ($1::uuid, $2::uuid, $3, $4::date, $4::date, 'Mto Water Services', '[]'::jsonb, $5, 0, $5, $6::uuid, $7::uuid)`,
        [forged, A.companyId, `INV-2026-9${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`, TODAY, gross, e, createdBy]);
    };
    expect((await forge(billing.id, 'invoice', forged, { dr: '1100', cr: '4000', amount: 500_000, then: rowFor(A.userId, 500_000) }))?.code).toBe('23514');
    expect((await forge(billing.id, 'invoice', forged, { dr: '1100', cr: '4000', amount: 500_000, then: rowFor(billing.id, 400_000) }))?.code).toBe('23514');
    expect((await forge(billing.id, 'invoice', forged, { dr: '1100', cr: '4000', amount: 500_000, approvedBy: A.userId, then: rowFor(billing.id, 500_000) }))?.code).toBe('23514');
    // An invoice of their own, for the right total, carrying an entry of another shape: money out of the bank.
    expect((await forge(billing.id, 'invoice', forged, { dr: '6100', cr: '1010', amount: 500_000, then: rowFor(billing.id, 500_000) }))?.code).toBe('23514');
    // Or the right side on receivables and the other side on the bank, on payables or on client credits:
    // an invoice touches receivables and output VAT, and no other account the journal rule keeps for two people.
    for (const cr of ['1010', '1020', '2000', '2025', '1160']) {
      expect((await forge(billing.id, 'invoice', forged, { dr: '1100', cr, amount: 500_000, then: rowFor(billing.id, 500_000) }))?.code, cr).toBe('23514');
    }

    // A credit note (invoices:edit): real, then forged.
    const note = await accountant.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: TODAY, reason: 'Scope reduced by a tenth', lines: [{ line: 0, net: 10_000 }] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect((await forge(accountant.id, 'credit_note', note.body.id, { dr: '4000', cr: '1100', amount: note.body.gross, documentId: inv.id }))?.code).toBe('23514');
    expect((await forge(billing.id, 'credit_note', note.body.id, { dr: '4000', cr: '1100', amount: note.body.gross, documentId: inv.id }))?.code).toBe('42501');
    expect(await entries()).toBe(before + 1);
  });

  it('receipt and its reversal: the real ones post; forged, a payment needs money allocated now, and a reversal its receipt', async () => {
    const inv = await invoiceFor(A, advice(1_000_000));
    const paid = await accountant.c.post(`${base}/invoices/${inv.id}/receipts`, { date: TODAY, channel: 'bank', amount: 400_000, reference: 'FT-GUARD-1', requestKey: randomUUID() });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const receipt = paid.body.receiptId as string;
    const entry = await entryOf('receipts', receipt);
    const before = await entries();
    // No allocation behind it; the real receipt a second time; without the grant; with nobody signed in.
    expect((await forge(accountant.id, 'receipt', randomUUID(), { dr: '1010', cr: '1100', amount: 400_000, documentId: inv.id }))?.code).toBe('23514');
    expect((await forge(accountant.id, 'receipt', receipt, { dr: '1010', cr: '1100', amount: 400_000, documentId: inv.id }))?.code).toBe('23514');
    expect((await forge(billing.id, 'receipt', receipt, { dr: '1010', cr: '1100', amount: 400_000, documentId: inv.id }))?.code).toBe('42501');
    expect((await forge(null, 'receipt', receipt, { dr: '1010', cr: '1100', amount: 400_000, documentId: inv.id }))?.code).toBe('23514');
    // A withholding certificate is the one `journal` that payments:create posts. It can't carry a journal
    // of another shape past the journal rule: not on other accounts, and not for tax the client never withheld.
    const certificate = (lines: [string, number, number][], amount: number) => forge(accountant.id, 'journal', randomUUID(), {
      lines,
      then: async (q, e) => {
        await q(`insert into wht_certificates (company_id, receipt_id, certificate_number, certificate_date, amount_minor, journal_entry_id, recorded_by) values ($1, $2, 'KRAWHT0001', $3, $4, $5, $6)`,
          [A.companyId, receipt, TODAY, amount, e, accountant.id]);
      },
    });
    expect((await certificate([['6100', 8_000_000, 0], ['1010', 0, 8_000_000]], 8_000_000))?.code).toBe('23514');
    expect((await certificate([['1140', 8_000_000, 0], ['1145', 0, 8_000_000]], 8_000_000))?.code).toBe('23514');

    // Reversals. The Accountant records payments but may not reverse them (payments:edit is the owner's).
    const mirror = await mirrorOf(entry);
    const link = (by: string) => async (q: Q, e: string) => {
      await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'By hand', reversal_entry_id = $3 where id = $1`, [receipt, by, e]);
    };
    const noGrant = await forge(accountant.id, 'reversal', receipt, { reversalOf: entry, lines: mirror, documentId: inv.id, then: link(accountant.id) });
    expect(noGrant?.code).toBe('42501');
    // The owner, by SQL: not the mirror image; the mirror image with nothing recorded on the receipt; an invoice's entry (never reversed this way).
    expect((await forge(A.userId, 'reversal', receipt, { reversalOf: entry, dr: '1100', cr: '1010', amount: 399_999 }))?.code).toBe('23514');
    expect((await forge(A.userId, 'reversal', receipt, { reversalOf: entry, lines: mirror }))?.code).toBe('23514');
    const invoiceEntry = await entryOf('invoices', inv.id);
    expect((await forge(A.userId, 'reversal', inv.id, { reversalOf: invoiceEntry, lines: await mirrorOf(invoiceEntry) }))?.message).toMatch(/not reversed this way/);
    // An entry of another company can't be named at all.
    const theirEntry = (await one<{ id: string }>(`select id from journal_entries where company_id = $1 limit 1`, [B.companyId])).id;
    expect((await forge(A.userId, 'reversal', receipt, { reversalOf: theirEntry, lines: mirror }))?.code).toBe('23503');
    expect(await entries()).toBe(before);

    // The real reversal posts, and then the entry is reversed: a second one is refused, by the owner too.
    expect((await A.c.post(`${base}/receipts/${receipt}/reversal`, { reason: 'Amount typed wrongly' })).status).toBe(201);
    expect(await entries()).toBe(before + 1);
    expect((await forge(A.userId, 'reversal', receipt, { reversalOf: entry, lines: mirror }))?.code).toBe('23505');
    // And a reversal is not reversed.
    const reversal = await entryOf('receipts', receipt, 'reversal_entry_id');
    expect((await forge(A.userId, 'reversal', receipt, { reversalOf: reversal, lines: await mirrorOf(reversal) }))?.code).toBe('23514');
  });

  it('settlement: the real one posts when a second person approves it; forged, it needs a payout approved now, by the writer, for its own figures', async () => {
    const key = { publicKey: 'pk_live_abcdefghijklmnop', secretKey: 'sk_live_abcdefghijklmnop1234', enabled: true }; // gitleaks:allow (made-up key)
    expect((await A.c.put(`${base}/settings/payments/paystack`, key)).status).toBe(200);
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1010'`, [A.companyId])).id;
    /** A client pays through Paystack, and the Accountant records a payout of it by hand. */
    const recorded = async (n: number) => {
      const inv = await invoiceFor(A, advice());
      const token = (await A.c.post(`${base}/documents/invoice/${inv.id}/link`)).body.token as string;
      const reference = (await A.c.post(`/v1/public/documents/${token}/pay/paystack`, { email: 'pay@mto.example' })).body.reference as string;
      kit.fake.paystack.set(reference, { status: 'success', reference, amount: inv.gross, currency: 'KES', id: 7_700 + n, paidAt: new Date(nowMs).toISOString(), channel: 'card', fees: 1_740, domain: 'live' });
      expect((await A.c.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference })).body.status).toBe('succeeded');
      const arrival = (await one<{ id: string }>(`select arrival_id as id from receipts where invoice_id = $1`, [inv.id])).id;
      const r = await accountant.c.post(`${base}/payouts`, { date: TODAY, moneyAccountId: bank, amount: inv.gross - 1_740, payments: [arrival], reference: `GUARD-${n}`, requestKey: randomUUID() });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return { id: r.body.id as string, gross: inv.gross, net: inv.gross - 1_740 };
    };
    const real = await recorded(1);
    const sides = (p: { gross: number; net: number }): [string, number, number][] => [['1010', p.net, 0], ['6320', 1_740, 0], ['1025', 0, p.gross]];
    const waits = await recorded(2);
    expect((await A.c.post(`${base}/payouts/${real.id}/approval`)).status).toBe(200);
    const before = await entries();
    // A second entry for one in the books; one still waiting; none at all; another company's words for it; no grant.
    expect((await forge(A.userId, 'settlement', real.id, { lines: sides(real), preparedBy: accountant.id, approvedBy: A.userId }))?.code).toBe('23514');
    expect((await forge(A.userId, 'settlement', waits.id, { lines: sides(waits), preparedBy: accountant.id, approvedBy: A.userId }))?.code).toBe('23514');
    expect((await forge(A.userId, 'settlement', randomUUID(), { lines: sides(waits) }))?.code).toBe('23514');
    expect((await forge(null, 'settlement', waits.id, { lines: sides(waits) }))?.code).toBe('42501');
    for (const who of [accountant.id, billing.id, viewer.id]) expect((await forge(who, 'settlement', waits.id, { lines: sides(waits) }))?.code).toBe('42501');
    // The owner approving by SQL, with an entry of another shape or in another name each time.
    const approveIt = async (q: Q, e: string) => {
      const p = await q(`select p.id from payment_attempts p join arrival_evidence x on x.attempt_id = p.id join provider_settlements s on x.arrival_id = any (s.payments) where s.id = $1`, [waits.id]);
      await q(`insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, amount_minor, fee_minor) select $1, id, payments[1], $3, gross_minor, fees_minor from provider_settlements where id = $2`, [A.companyId, waits.id, p.rows[0]!.id]);
      await q(`update provider_settlements set state = 'booked', journal_entry_id = $2, decided_by = $3, decided_at = now() where id = $1`, [waits.id, e, A.userId]);
    };
    const good = { preparedBy: accountant.id, approvedBy: A.userId, then: approveIt };
    for (const lines of [
      [['1020', waits.net, 0], ['6320', 1_740, 0], ['1025', 0, waits.gross]], // another account of theirs
      [['1010', waits.net - 100, 0], ['6320', 1_840, 0], ['1025', 0, waits.gross]], // more in fees
      [['1010', waits.net, 0], ['6320', 1_740, 0], ['1100', 0, waits.gross]], // off what a client owes
      [['1010', waits.net, 0], ['6320', 1_740, 0], ['6100', 500, 0], ['1025', 0, waits.gross], ['4000', 0, 500]], // something extra
    ] as [string, number, number][][]) expect((await forge(A.userId, 'settlement', waits.id, { ...good, lines }))?.code, JSON.stringify(lines)).toBe('23514');
    expect((await forge(A.userId, 'settlement', waits.id, { ...good, lines: sides(waits), preparedBy: A.userId, approvedBy: null }))?.code).toBe('23514');
    expect((await forge(A.userId, 'settlement', waits.id, { ...good, lines: sides(waits), approvedBy: null }))?.code).toBe('23514');
    expect((await forge(A.userId, 'settlement', waits.id, { ...good, lines: sides(waits), date: '2026-12-16' }))?.code).toBe('23514');
    // And there is no way back out of one: nothing reverses a payout.
    const entry = await entryOf('provider_settlements', real.id);
    expect((await forge(A.userId, 'reversal', real.id, { reversalOf: entry, lines: await mirrorOf(entry) }))?.message).toMatch(/not reversed this way/);
    expect(await entries()).toBe(before);
    // As it should be, it goes in.
    expect(await forge(A.userId, 'settlement', waits.id, { ...good, lines: sides(waits) })).toBeNull();
  });

  it('bill and bill payment: the real ones post; forged, each needs its own document and grant', async () => {
    const bill = await accountant.c.post(`${base}/bills`, { supplierId: supplier, billDate: TODAY, supplierReference: 'PM-1', lines: [{ description: 'Toner', net: 1_000_000, vat: 'exempt' }] });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    const pay = await A.c.post(`${base}/bills/${bill.body.id}/payment`, { date: TODAY, channel: 'bank', reference: 'FT-GUARD-2' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const payment = (await one<{ id: string }>(`select id from bill_payments where bill_id = $1`, [bill.body.id])).id;
    const before = await entries();
    expect((await forge(buyer.id, 'bill', bill.body.id, { dr: '6900', cr: '2000', amount: bill.body.gross }))?.code).toBe('23514'); // a second entry
    expect((await forge(buyer.id, 'bill', randomUUID(), { dr: '6900', cr: '2000', amount: 1 }))?.code).toBe('23514');
    expect((await forge(viewer.id, 'bill', bill.body.id, { dr: '6900', cr: '2000', amount: bill.body.gross }))?.code).toBe('42501');
    // Paying is bills:approve: the Accountant, who records bills, has no entry of that kind to post.
    expect((await forge(accountant.id, 'bill_payment', payment, { dr: '2000', cr: '1010', amount: bill.body.gross, documentId: bill.body.id }))?.code).toBe('42501');
    expect((await forge(A.userId, 'bill_payment', payment, { dr: '2000', cr: '1010', amount: bill.body.gross, documentId: bill.body.id }))?.code).toBe('23514');
    expect(await entries()).toBe(before);
  });

  it('petty cash, top-ups and claims: the real ones post; a voucher above the limit can’t be posted by its writer in SQL either', async () => {
    const boxes = await A.c.post(`${base}/petty-cash/boxes`, { name: 'Office', custodianId: accountant.id, float: 2_000_000 });
    expect(boxes.status, JSON.stringify(boxes.body)).toBe(201);
    const box = boxes.body.id as string;
    const top = await accountant.c.post(`${base}/petty-cash/boxes/${box}/top-ups`, { date: TODAY, channel: 'bank', amount: 2_000_000 });
    expect(top.status, JSON.stringify(top.body)).toBe(201);
    const topUp = (await one<{ id: string }>(`select id from petty_cash_topups where box_id = $1`, [box])).id;
    const small = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Mama Njeri', description: 'Tea and milk', account: '6040', amount: 85_000 });
    expect(small.body.status, JSON.stringify(small.body)).toBe('posted');
    const big = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Boda', description: 'Deliveries for the month', account: '6400', amount: 900_000 });
    expect(big.body.status, JSON.stringify(big.body)).toBe('awaiting_approval');
    const before = await entries();

    // Still waiting: no entry can claim it. Its writer marking it paid by SQL, with the entry, is over the limit alone.
    expect((await forge(accountant.id, 'petty_cash', big.body.id, { dr: '6400', cr: '1030', amount: 900_000 }))?.code).toBe('23514');
    const selfPost = await forge(accountant.id, 'petty_cash', big.body.id, {
      dr: '6400', cr: '1030', amount: 900_000,
      then: async (q, e) => { await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2 where id = $1`, [big.body.id, e]); },
    });
    expect([selfPost?.code, selfPost?.message]).toEqual(['42501', 'A voucher above the petty cash limit waits for a second person']);
    // Naming a colleague as the approver doesn't help: the approver is the person signed in, and never the writer.
    const named = await forge(accountant.id, 'petty_cash', big.body.id, {
      dr: '6400', cr: '1030', amount: 900_000, approvedBy: A.userId,
      then: async (q, e) => { await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2, approved_by = $3, approved_at = now() where id = $1`, [big.body.id, e, A.userId]); },
    });
    expect(named?.code).toBe('42501');
    // The paid voucher a second time; and its link to its entry can't be moved to another.
    expect((await forge(accountant.id, 'petty_cash', small.body.id, { dr: '6040', cr: '1030', amount: 85_000 }))?.code).toBe('23514');
    const other = await entryOf('petty_cash_topups', topUp);
    const relink = await refusal(() => asApp(kit, A.companyId, accountant.id, (q) => q(`update petty_cash_vouchers set journal_entry_id = $2 where id = $1`, [small.body.id, other])));
    expect(relink?.message).toMatch(/keeps the journal entry/);
    // A top-up: the real one a second time, without the grant, and with no top-up at all.
    expect((await forge(accountant.id, 'transfer', topUp, { dr: '1030', cr: '1010', amount: 2_000_000 }))?.code).toBe('23514');
    expect((await forge(viewer.id, 'transfer', topUp, { dr: '1030', cr: '1010', amount: 2_000_000 }))?.code).toBe('42501');
    expect((await forge(accountant.id, 'transfer', randomUUID(), { dr: '1030', cr: '1010', amount: 2_000_000 }))?.code).toBe('23514');
    // A top-up written by SQL with an entry that is no top-up: any accounts, any size, past the journal limit.
    const fakeTopUp = randomUUID();
    const notATopUp = await forge(accountant.id, 'transfer', fakeTopUp, {
      dr: '6100', cr: '1010', amount: 50_000_000,
      then: async (q, e) => {
        await q(`insert into petty_cash_topups (id, company_id, box_id, topup_date, channel, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, $4, 'bank', 50000000, $5, $6)`,
          [fakeTopUp, A.companyId, box, TODAY, e, accountant.id]);
      },
    });
    expect(notATopUp?.code).toBe('23514');
    expect(await entries()).toBe(before);

    // The real approval posts it; the real void reverses it (pettycash:edit), and a forged void does not.
    expect((await A.c.post(`${base}/petty-cash/vouchers/${big.body.id}/decision`, { approve: true })).status).toBe(200);
    const smallEntry = await entryOf('petty_cash_vouchers', small.body.id);
    expect((await forge(viewer.id, 'reversal', randomUUID(), { reversalOf: smallEntry, lines: await mirrorOf(smallEntry) }))?.code).toBe('42501');
    expect((await forge(accountant.id, 'reversal', randomUUID(), { reversalOf: smallEntry, lines: await mirrorOf(smallEntry) }))?.code).toBe('23514');
    expect((await accountant.c.post(`${base}/petty-cash/vouchers/${small.body.id}/void`, { reason: 'Entered twice' })).status).toBe(200);
    expect(await entries()).toBe(before + 2);

    // A claim: approved is not paid, so nothing can be posted for it until it is paid, by someone who may.
    const claim = await employee.c.post(`${base}/claims`, { title: 'Taxi', lines: [{ date: TODAY, description: 'Taxi to the client', account: '6400', amount: 150_000 }] });
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect((await A.c.post(`${base}/claims/${claim.body.id}/decision`, { approve: true })).status).toBe(200);
    expect((await forge(accountant.id, 'expense_claim', claim.body.id, { dr: '6400', cr: '1010', amount: 150_000 }))?.code).toBe('23514');
    expect((await forge(employee.id, 'expense_claim', claim.body.id, { dr: '6400', cr: '1010', amount: 150_000 }))?.code).toBe('42501');
    expect((await accountant.c.post(`${base}/claims/${claim.body.id}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(201);
    expect((await forge(accountant.id, 'expense_claim', claim.body.id, { dr: '6400', cr: '1010', amount: 150_000 }))?.code).toBe('23514');
  });

  it('manual journals keep their rule, now in the database: the limit, control accounts, a second person', async () => {
    // The same accounts in both places.
    const { a } = await one<{ a: string[] }>(`select journal_control_accounts() as a`);
    expect([...a].sort()).toEqual([...CONTROL_ACCOUNTS].sort());
    const before = await entries();
    // Through the API, as before: small and away from control accounts posts; a control account waits.
    const small = await accountant.c.post(`${base}/journals`, { date: TODAY, memo: 'Reclassify software', lines: [{ account: '6100', debit: 500_000 }, { account: '6900', credit: 500_000 }] });
    expect(small.body.status, JSON.stringify(small.body)).toBe('posted');
    const rent = await accountant.c.post(`${base}/journals`, { date: TODAY, memo: 'December rent', lines: [{ account: '6100', debit: 8_000_000 }, { account: '1010', credit: 8_000_000 }] });
    expect(rent.body).toMatchObject({ status: 'pending', reason: 'control_account' });
    // By SQL the Accountant gets no further than the API lets them.
    expect((await forge(accountant.id, 'journal', randomUUID(), { dr: '6100', cr: '1010', amount: 8_000_000 }))?.code).toBe('42501'); // the bank
    expect((await forge(accountant.id, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: DEFAULT_LIMITS.journal }))?.code).toBe('42501'); // at the limit
    expect((await forge(accountant.id, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: 500_000, approvedBy: A.userId }))?.code).toBe('23514'); // a made-up approver
    expect((await forge(accountant.id, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: 500_000, preparedBy: A.userId }))?.code).toBe('23514'); // in the owner's name
    expect((await forge(viewer.id, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: 500_000 }))?.code).toBe('42501');
    // Under the limit and away from control accounts it is what the API posts for them, and it posts.
    expect(await forge(accountant.id, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: DEFAULT_LIMITS.journal - 1 })).toBeNull();

    // The waiting journal. Its preparer can't approve it by SQL, nor write one in a colleague's name to approve.
    const sql = (who: string, text: string, params: unknown[]) => refusal(() => asApp(kit, A.companyId, who, (q) => q(text, params)));
    const approve = `update journal_requests set status = 'approved', decided_by = $2, decided_at = now(), entry_id = $3 where id = $1`;
    const anEntry = (await one<{ id: string }>(`select id from journal_entries where company_id = $1 and source_type = 'journal' limit 1`, [A.companyId])).id;
    expect((await sql(accountant.id, approve, [rent.body.requestId, accountant.id, anEntry]))?.code).toBe('42501');
    expect((await sql(accountant.id, approve, [rent.body.requestId, A.userId, anEntry]))?.code).toBe('42501');
    const ask = `insert into journal_requests (id, company_id, entry_date, memo, lines, total_minor, reason, prepared_by) values (gen_random_uuid(), $1, $2, 'x', '[]', 1, 'control_account', $3)`;
    expect((await sql(partner.id, ask, [A.companyId, TODAY, accountant.id]))?.code).toBe('42501');
    expect((await sql(viewer.id, ask, [A.companyId, TODAY, viewer.id]))?.code).toBe('42501');
    // A second person approving by SQL posts what was asked for, not something else.
    const approveWith = (lines: [string, number, number][]) => forge(partner.id, 'journal', randomUUID(), {
      lines, preparedBy: accountant.id, approvedBy: partner.id,
      then: async (q, e) => { await q(approve, [rent.body.requestId, partner.id, e]); },
    });
    expect((await approveWith([['6100', 8_000_000, 0], ['1020', 0, 8_000_000]]))?.code).toBe('23514'); // M-Pesa instead of the bank
    expect((await approveWith([['6100', 9_000_000, 0], ['1010', 0, 9_000_000]]))?.code).toBe('23514'); // more than asked
    expect((await approveWith([['6100', 8_000_000, 0], ['1010', 0, 8_000_000], ['6900', 1, 0], ['6100', 0, 1]]))?.code).toBe('23514'); // two lines more
    expect(await entries()).toBe(before + 2);
    // The real approval posts it, once.
    expect((await A.c.post(`${base}/journals/requests/${rent.body.requestId}/decision`, { approve: true })).status).toBe(200);
    expect((await sql(partner.id, approve, [rent.body.requestId, partner.id, anEntry]))?.code).toBe('42501');
    expect(await entries()).toBe(before + 3);
  });

  it('stock: the real movements post; the reviewers’ three forged movements, and a stock entry with nothing moved, are refused', async () => {
    const held = async () => { const r = await one<{ q: string; v: string }>(`select quantity::text as q, value_minor::text as v from stock_values where item_id = $1`, [paper]); return `${Number(r.q)} reams worth ${r.v}`; };
    const move = `insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
                  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, current_date, $10)`;
    const lower = `update stock_values set quantity = quantity - $2::numeric, value_minor = value_minor + $3::bigint where item_id = $1`;
    const forgedMove = (who: Mem, kind: string, qty: number, value: number, sourceType: string, sourceId: string) => refusal(() => asApp(kit, A.companyId, who.id, async (q) => {
      await q(move, [randomUUID(), A.companyId, paper, main, kind, qty, value, sourceType, sourceId, who.id]);
      await q(lower, [paper, -qty, value]);
    }));

    // Real: an order received, goods sold, some returned, an adjustment approved.
    const po = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 10, unitPrice: 48_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const grn = await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 10 }] });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const grnId = (await one<{ id: string }>(`select id from goods_receipts where order_id = $1`, [po.body.id])).id;
    const sale = await invoiceFor(A, [{ itemId: paper, description: 'Copy paper A4', quantity: 4, rate: 65_000, vat: 'standard', account: '4050' }]);
    const back = await accountant.c.post(`${base}/invoices/${sale.id}/credit-notes`, { date: TODAY, reason: 'One ream damaged', lines: [{ line: 0, net: 65_000 }], returns: [{ line: 0, quantity: 1 }] });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const count = await keeper.c.post(`${base}/stock/counts`, { locationId: main, kind: 'adjustment', reason: 'Two reams torn' });
    expect(count.status, JSON.stringify(count.body)).toBe(201);
    expect((await keeper.c.put(`${base}/stock/counts/${count.body.id}`, { lines: [{ itemId: paper, difference: -2 }] })).status).toBe(200);
    expect((await keeper.c.post(`${base}/stock/counts/${count.body.id}/submit`)).status).toBe(200);
    expect((await lead.c.post(`${base}/stock/counts/${count.body.id}/decision`, { approve: true })).status).toBe(200);
    expect((await held()).startsWith('105 reams')).toBe(true);
    const start = [await held(), await entries()];

    // The second review's three, each naming a document that does exist.
    const noGoods = await invoiceFor(A, advice());
    expect((await forgedMove(billing, 'sold', -5, -235_000, 'invoice', noGoods.id))?.message).toMatch(/Goods leave stock when their invoice is issued/);
    expect((await forgedMove(keeper, 'received', 500, 1, 'goods_receipt', grnId))?.message).toMatch(/Goods go into stock with their goods received note/);
    expect((await forgedMove(lead, 'adjusted', -30, -1_410_000, 'count', count.body.id))?.message).toMatch(/Stock is corrected when its count or adjustment is approved/);
    // The same class: goods "returned" on a credit note issued earlier, and more sold on the real sale.
    expect((await forgedMove(accountant, 'returned', 3, 141_000, 'credit_note', back.body.id))?.message).toMatch(/Goods come back with their credit note/);
    expect((await forgedMove({ c: A.c, id: A.userId }, 'sold', -5, -235_000, 'invoice', sale.id))?.message).toMatch(/Goods leave stock when their invoice is issued/);
    // What 0028 already refused is still refused, in its own words.
    expect((await forgedMove(billing, 'sold', -5, -235_000, 'invoice', randomUUID()))?.message).toMatch(/no such invoice exists/);

    // The ledger side: a `stock` entry for a document whose goods moved earlier, or for none.
    const grnEntry = await entryOf('goods_receipts', grnId);
    expect(await totalOf(grnEntry)).toBe(480_000);
    expect((await forge(keeper.id, 'stock', grnId, { dr: '1200', cr: '2005', amount: 480_000 }))?.code).toBe('23514');
    expect((await forge(lead.id, 'stock', count.body.id, { dr: '5060', cr: '1200', amount: 94_000 }))?.code).toBe('23514');
    expect((await forge(billing.id, 'stock', sale.id, { dr: '5050', cr: '1200', amount: 188_000 }))?.code).toBe('23514');
    expect((await forge(keeper.id, 'stock', randomUUID(), { dr: '1200', cr: '2005', amount: 480_000 }))?.code).toBe('42501'); // nothing moved: only a bill from an order, and the Storekeeper records no bills
    expect((await forge(buyer.id, 'stock', randomUUID(), { dr: '5050', cr: '2005', amount: 480_000 }))?.code).toBe('23514');
    // A forged sale with its own movement and entry, by Billing, for goods no invoice line sells.
    const both = await forge(billing.id, 'stock', noGoods.id, {
      dr: '5050', cr: '1200', amount: 235_000,
      then: async (q, e) => {
        await q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, journal_entry_id, moved_on, created_by)
                 values (gen_random_uuid(), $1, $2, $3, 'sold', -5, -235000, 'invoice', $4, $5, current_date, $6)`, [A.companyId, paper, main, noGoods.id, e, billing.id]);
        await q(lower, [paper, 5, -235_000]);
      },
    });
    expect(both?.code).toBe('23514');
    expect([await held(), await entries()]).toEqual([start[0], (start[1] as number) + 1]); // the one more is the invoice with no goods
  });

  it('assets and depreciation: the real ones post; forged, each needs its run, its asset or its approved disposal', async () => {
    const cats = (await A.c.get(`${base}/assets/categories`)).body.categories as { id: string; name: string }[];
    const vehicles = cats.find((c) => /vehicle/i.test(c.name))!.id;
    const made = await A.c.post(`${base}/assets/opening`, { categoryId: vehicles, name: 'Toyota Probox', cost: 180_000_000, acquiredOn: '2024-07-01', accumulated: 67_500_000, asAt: '2026-08-31' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const asset = made.body.asset.id as string;
    const run = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-09' });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const runId = (await one<{ id: string }>(`select id from depreciation_runs where company_id = $1 and status = 'posted'`, [A.companyId])).id;
    const runEntry = await entryOf('depreciation_runs', runId);
    const before = await entries();

    // Depreciation: nothing behind it; the real run a second time; no grant.
    expect((await forge(accountant.id, 'depreciation', randomUUID(), { dr: '6700', cr: '1525', amount: 500_000, date: '2026-10-31' }))?.code).toBe('23514');
    expect((await forge(accountant.id, 'depreciation', runId, { dr: '6700', cr: '1525', amount: await totalOf(runEntry), date: '2026-09-30' }))?.code).toBe('23514');
    expect((await forge(viewer.id, 'depreciation', runId, { dr: '6700', cr: '1525', amount: await totalOf(runEntry), date: '2026-09-30' }))?.code).toBe('42501');
    // An asset "brought in" is the owner's alone; the Accountant adds assets from bills, and needs the bill line.
    expect((await forge(accountant.id, 'asset', asset, { dr: '1520', cr: '3400', amount: 180_000_000 }))?.code).toBe('42501');
    expect((await forge(A.userId, 'asset', asset, { dr: '1520', cr: '3400', amount: 180_000_000 }))?.code).toBe('23514'); // it has its entry
    expect((await forge(accountant.id, 'asset', randomUUID(), { dr: '1520', cr: '6900', amount: 1_000_000, documentId: randomUUID() }))?.code).toBe('23514');

    // A bill line made an asset (assets:create). Someone who may do that can write the line by SQL, and
    // answers for it (DECISIONS, "What the guard does not do"); the entry with it is still a move of the
    // cost from a cost account to an equipment account, and nothing else: not out of the bank or off payables.
    const laptop = await accountant.c.post(`${base}/bills`, { supplierId: supplier, billDate: TODAY, supplierReference: 'PM-LAPTOP', lines: [{ description: 'Laptop', net: 12_000_000, vat: 'exempt' }] });
    expect(laptop.status, JSON.stringify(laptop.body)).toBe(201);
    const capitalise = (who: string, cr: string, dr = '1500') => forge(who, 'asset', randomUUID(), {
      dr, cr, amount: 12_000_000, documentId: laptop.body.id,
      then: async (q, e) => {
        await q(`insert into capitalised_bill_lines (company_id, bill_id, line_no, cost_minor, journal_entry_id, created_by) values ($1, $2, 1, 12000000, $3, $4)`, [A.companyId, laptop.body.id, e, who]);
      },
    });
    for (const cr of ['1010', '2000', '1100', '4000', '2150']) expect((await capitalise(accountant.id, cr))?.code, cr).toBe('23514');
    expect((await capitalise(accountant.id, '6900', '6100'))?.code).toBe('23514'); // between two cost accounts: no asset in it
    expect((await capitalise(buyer.id, '6900'))?.code).toBe('42501'); // Purchases records bills and adds no assets
    expect(await capitalise(accountant.id, '6900')).toBeNull();
    const withLaptop = await entries();
    expect(withLaptop).toBe(before + 2); // the bill and the move

    // A disposal waiting for approval: whoever asked can't post it, and nobody posts it while it waits.
    const asked = await accountant.c.post(`${base}/assets/${asset}/disposals`, { kind: 'sale', date: '2026-12-05', proceeds: 120_000_000, vat: 'standard', channel: 'bank', reason: 'Replaced' });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const disposal = (await one<{ id: string }>(`select id from asset_disposals where asset_id = $1`, [asset])).id;
    expect((await forge(accountant.id, 'asset', disposal, { dr: '1010', cr: '1520', amount: 180_000_000, date: '2026-12-05' }))?.code).toBe('42501');
    expect((await forge(partner.id, 'asset', disposal, { dr: '1010', cr: '1520', amount: 180_000_000, date: '2026-12-05', preparedBy: accountant.id, approvedBy: partner.id }))?.code).toBe('23514');
    // Approved by SQL by someone who may approve it, with an entry that is more than the disposal: the cost
    // comes off the asset's account, the money lands on the disposal's channel, and no line is left over.
    const approveBySql = (lines: [string, number, number][], gain = 0) => forge(partner.id, 'asset', disposal, {
      lines, date: '2026-12-05', preparedBy: accountant.id, approvedBy: partner.id,
      then: async (q, e) => {
        await q(`update asset_disposals set status = 'approved', decided_by = $2, decided_at = now(), journal_entry_id = $3, book_value_minor = 60000000, catch_up_minor = 0, gain_minor = $4, vat_minor = 0 where id = $1`,
          [disposal, partner.id, e, gain]);
      },
    });
    const sale: [string, number, number][] = [['1010', 120_000_000, 0], ['7020', 60_000_000, 0], ['1520', 0, 180_000_000]];
    for (const [why, lines, gain] of [
      ['a second pair of lines, out of another money account', [...sale, ['6100', 50_000_000, 0], ['1035', 0, 50_000_000]], 0],
      ['the same, with room made for it by stating a gain', [...sale, ['6100', 50_000_000, 0], ['1035', 0, 50_000_000]], 50_000_000],
      ['a second pair of lines between two accounts no disposal uses', [...sale, ['6100', 50_000_000, 0], ['4000', 0, 50_000_000]], 50_000_000],
      ['the money on M-Pesa when the disposal says the bank', [['1020', 120_000_000, 0], ['7020', 60_000_000, 0], ['1520', 0, 180_000_000]], 0],
      ['more money than the sale price', [['1010', 180_000_000, 0], ['1520', 0, 180_000_000]], 0],
      ['the cost off another category’s account', [['1010', 120_000_000, 0], ['7020', 60_000_000, 0], ['1500', 0, 180_000_000]], 0],
    ] as [string, [string, number, number][], number][]) {
      const r = await approveBySql(lines, gain);
      expect([r?.code, r?.message], why).toEqual(['23514', 'Axyon: an asset entry records a disposal approved now, by the person approving it, for the asset\'s cost']);
    }
    expect(await entries()).toBe(withLaptop);

    // Undoing the run is a reversal recorded on the run (assets:edit): forged without it, then real.
    expect((await forge(accountant.id, 'reversal', randomUUID(), { reversalOf: runEntry, lines: await mirrorOf(runEntry), date: '2026-09-30' }))?.code).toBe('23514');
    expect((await forge(viewer.id, 'reversal', randomUUID(), { reversalOf: runEntry, lines: await mirrorOf(runEntry), date: '2026-09-30' }))?.code).toBe('42501');
    expect((await accountant.c.post(`${base}/assets/depreciation/runs/${runId}/undo`, { reason: 'Wrong life on the Probox' })).status).toBe(200);
    // And the real approval of the disposal posts.
    expect((await A.c.post(`${base}/asset-disposals/${disposal}/decision`, { approve: true })).status).toBe(200);
    expect(await entries()).toBe(withLaptop + 2);

    // A run written by SQL by someone who may run depreciation is theirs to answer for, like the bill line
    // above. Its entry is a charge to an expense account against accumulated depreciation, and nothing else.
    const run2 = (lines: [string, number, number][]) => {
      const id = randomUUID();
      return forge(accountant.id, 'depreciation', id, {
        lines, date: '2026-10-31',
        then: async (q, e) => {
          await q(`insert into depreciation_runs (id, company_id, month, total_minor, asset_count, journal_entry_id, created_by) values ($1, $2, '2026-10-01', 500000, 1, $3, $4)`, [id, A.companyId, e, accountant.id]);
        },
      });
    };
    for (const lines of [
      [['6700', 500_000, 0], ['1010', 0, 500_000]], // out of the bank
      [['1010', 500_000, 0], ['1525', 0, 500_000]], // into it
      [['6700', 500_000, 0], ['2150', 0, 500_000]], // against net pay owed
      [['1520', 500_000, 0], ['1525', 0, 500_000]], // onto an asset's cost
      [['6700', 400_000, 0], ['1525', 0, 400_000]], // not the run's total
    ] as [string, number, number][][]) {
      expect((await run2(lines))?.code, JSON.stringify(lines)).toBe('23514');
    }
    expect(await run2([['6700', 500_000, 0], ['1525', 0, 500_000]])).toBeNull();
  });

  it('entries and lines can’t be changed, removed, added to later, or slipped past the check', async () => {
    const entry = (await one<{ id: string }>(`select id from journal_entries where company_id = $1 and source_type = 'invoice' order by seq limit 1`, [A.companyId])).id;
    const before = [await entries(), await lineCount()];
    const sql = (who: string, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who, (q) => q(text, params)));
    // Lines added to an entry posted earlier: balanced, by the owner, and still refused.
    const later = await sql(A.userId, `insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 98, '6100', 700000, 0), ($1, $2, 99, '1010', 0, 700000)`, [A.companyId, entry]);
    expect(later?.message).toMatch(/never added afterwards/);
    // UPDATE, DELETE and ON CONFLICT, as the app's role (the owner signed in).
    for (const text of [
      `update journal_entries set memo = 'changed' where id = $1`, `delete from journal_entries where id = $1`,
      `update journal_lines set debit_minor = debit_minor where entry_id = $1`, `delete from journal_lines where entry_id = $1`,
      `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select id, company_id, seq, entry_date, 'x', source_type, source_id, prepared_by from journal_entries where id = $1
         on conflict (id) do update set memo = 'changed'`,
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) select entry_id, company_id, line_no, account_code, 1, 0 from journal_lines where entry_id = $1 and debit_minor > 0
         on conflict (entry_id, line_no) do update set debit_minor = excluded.debit_minor`,
    ]) {
      expect((await sql(A.userId, text, [entry]))?.code, text).toBe('42501');
    }
    for (const t of ['journal_entries', 'journal_lines']) {
      expect((await sql(A.userId, `truncate ${t} cascade`))?.code, t).toBe('42501');
      // The schema's owner and a superuser are refused as well: TRUNCATE would skip the row triggers.
      await expect(kit.pg.query(`truncate ${t} cascade`)).rejects.toThrow(/not allowed/);
      await expect(kit.pg.query(`update ${t} set company_id = company_id`)).rejects.toThrow(/not allowed/);
    }
    // ON CONFLICT DO NOTHING changes nothing, and so posts nothing.
    expect(await sql(A.userId, `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select id, company_id, seq, entry_date, 'x', 'stock', source_id, prepared_by from journal_entries where id = $1 on conflict do nothing`, [entry])).toBeNull();
    // The app's role can't switch the check off, write a rule of its own, or change roles on the way out.
    expect((await sql(A.userId, `alter table journal_entries disable trigger journal_entries_source_guard`))?.code).toBe('42501');
    expect((await sql(A.userId, `create or replace function journal_rule_bank_charge(e journal_entries) returns void language sql as 'select'`))?.code).toBe('42501');
    expect((await forge(billing.id, 'invoice', randomUUID(), { then: async (q) => { await q(`reset role`); } }))?.code).toBe('23514');
    expect((await forge(employee.id, 'stock', randomUUID(), { then: async (q) => { await q(`set local role axyon_worker`); } }))).not.toBeNull();
    // The check can be made to run early (SET CONSTRAINTS … IMMEDIATE), and a check that has run does not run
    // again by itself. Lines written after it, in the same transaction, are checked with the whole entry all
    // the same: a small journal of the Accountant's own does not grow into the bank past the journal rule.
    const grown = (first: number, second: number, ...modes: string[]) => forge(accountant.id, 'journal', randomUUID(), {
      lines: [['6100', 1_000, 0, first], ['6900', 0, 1_000, first + 1]],
      then: async (q, e) => {
        for (const mode of modes) await q(`set constraints ${mode}`);
        await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, '6100', 50000000, 0), ($1, $2, $4, '1010', 0, 50000000)`,
          [A.companyId, e, second, second + 1]);
      },
    });
    expect((await grown(1, 3, 'all immediate', 'all deferred'))?.code).toBe('42501');
    expect((await grown(1, 3, 'all immediate'))?.code).toBe('42501');
    expect((await grown(1, 3, 'journal_entries_source_guard immediate'))?.code).toBe('42501');
    // Nor by numbering the later lines below the ones already checked: lines are written in order.
    expect((await grown(10, 1, 'all immediate', 'all deferred'))?.message).toMatch(/written in order/);
    expect((await grown(10, 10, 'all immediate', 'all deferred'))?.message).toMatch(/written in order/);
    // An entry with no lines never reached 0001's balance check; one line; unbalanced.
    expect((await forge(A.userId, 'journal', randomUUID(), { lines: [] }))?.message).toMatch(/at least two lines/);
    expect((await forge(A.userId, 'journal', randomUUID(), { lines: [['6100', 100, 0]] }))?.message).toMatch(/at least two lines/);
    expect((await forge(A.userId, 'journal', randomUUID(), { lines: [['6100', 100, 0], ['6900', 0, 90]] }))?.message).toMatch(/unbalanced/);
    expect([await entries(), await lineCount()]).toEqual(before);
    // Whatever time the writer sends, an entry is stamped with the time it was really written.
    expect(await forge(A.userId, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: 1_000, postedAt: '2020-01-01T00:00:00Z' })).toBeNull();
    const { stamped } = await one<{ stamped: boolean }>(`select posted_at > now() - interval '1 hour' as stamped from journal_entries where company_id = $1 order by seq desc limit 1`, [A.companyId]);
    expect(stamped).toBe(true);
  });

  it('the period lock is moved only by those who may: forward with reports:approve, back by the owner alone', async () => {
    const sql = (who: string | null, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who, (q) => q(text, params)));
    const lock = `insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3) on conflict (company_id) do update set locked_through = excluded.locked_through, locked_by = excluded.locked_by, locked_at = now()`;
    // The Accountant ticks month-end steps but does not lock the books; nobody locks in another's name.
    expect((await sql(accountant.id, lock, [A.companyId, '2026-07-31', accountant.id]))?.code).toBe('42501');
    expect((await sql(employee.id, lock, [A.companyId, '2026-07-31', employee.id]))?.code).toBe('42501');
    expect((await sql(partner.id, lock, [A.companyId, '2026-07-31', A.userId]))?.code).toBe('42501');
    expect((await A.c.post(`${base}/books/lock`, { through: '2026-07-31' })).status).toBe(200);
    // Locked: a journal dated inside it is refused before anything else, for the owner too.
    expect((await forge(A.userId, 'journal', randomUUID(), { dr: '6100', cr: '6900', amount: 1_000, date: '2026-07-15' }))?.message).toMatch(/locked through 2026-07-31/);
    // Moving it back (to post into the closed month) is the registered owner's alone, by SQL as in the API.
    const reopen = `update period_locks set locked_through = $2, locked_by = $3, locked_at = now() where company_id = $1`;
    expect((await sql(partner.id, reopen, [A.companyId, '2026-06-30', partner.id]))?.message).toMatch(/Only the company owner can reopen locked books/);
    expect((await sql(accountant.id, reopen, [A.companyId, '2026-06-30', accountant.id]))?.code).toBe('42501');
    expect((await sql(null, reopen, [A.companyId, '2026-06-30', A.userId]))?.code).toBe('42501');
    expect((await A.c.post(`${base}/books/unlock`, { through: '2026-06-30', reason: 'A late supplier bill for July' })).status).toBe(200);
    // A partner with the Owner role may lock forward again (reports:approve).
    expect(await sql(partner.id, lock, [A.companyId, '2026-07-31', partner.id])).toBeNull();
  });

  it('a later migration adds a source type by adding its rule, and only the schema’s owner can', async () => {
    // What a wave 2 migration does for `fx_revaluation` (in the list since 0030, and refused until now): one function. It does not touch the guard.
    const guardBefore = await one<{ src: string }>(`select prosrc as src from pg_proc where proname = 'check_journal_entry_source'`);
    try {
      // In the list and with no rule: refused, for the owner too.
      expect((await forge(A.userId, 'fx_revaluation', randomUUID()))?.message).toMatch(/nothing posts journal entries of type "fx_revaluation" yet/);
      await kit.pg.exec(`
        create function journal_rule_fx_revaluation(e journal_entries) returns void language plpgsql stable set search_path = public, pg_temp as $$
        begin
          if app_user_id() is null or not app_can('journals', 'approve') then
            raise exception 'Your role does not allow revaluing balances' using errcode = '42501';
          end if;
          if e.prepared_by is distinct from app_user_id() or journal_total(e.id) > 1000000 then
            raise exception 'Axyon: a revaluation entry records a revaluation run now' using errcode = '23514';
          end if;
        end $$;
      `);
      expect((await forge(accountant.id, 'fx_revaluation', randomUUID(), { amount: 1_000 }))?.code).toBe('42501');
      expect((await forge(A.userId, 'fx_revaluation', randomUUID(), { amount: 2_000_000 }))?.code).toBe('23514');
      expect(await forge(A.userId, 'fx_revaluation', randomUUID(), { amount: 1_000 })).toBeNull();
      // No reversal rule was added for it, so it is not reversed.
      const posted = (await one<{ id: string }>(`select id from journal_entries where source_type = 'fx_revaluation'`)).id;
      expect((await forge(A.userId, 'reversal', randomUUID(), { reversalOf: posted, lines: await mirrorOf(posted) }))?.message).toMatch(/not reversed this way/);

      // A function of the right name made by anyone but the schema's owner is not a rule.
      await kit.pg.exec(`
        create role guard_stranger nologin;
        grant create, usage on schema public to guard_stranger;
        set role guard_stranger;
        create function journal_rule_bank_charge(e journal_entries) returns void language sql as 'select';
        reset role;
      `);
      expect((await forge(A.userId, 'bank_charge', randomUUID()))?.message).toMatch(/nothing posts journal entries of type "bank_charge" yet/);
    } finally {
      await kit.pg.exec(`reset role; drop function if exists journal_rule_bank_charge(journal_entries); drop function if exists journal_rule_fx_revaluation(journal_entries);`);
    }
    expect((await one<{ src: string }>(`select prosrc as src from pg_proc where proname = 'check_journal_entry_source'`)).src).toBe(guardBefore.src);
  });
});

describe('the Accountant sees pay runs again, and only sees them (AP-017)', () => {
  it('gives the standard Accountant payroll:view and nothing else about pay or people', async () => {
    const acc = SYSTEM_ROLES.find((r) => r.name === 'Accountant')!.grants.filter(([m]) => m === 'payroll' || m === 'hr').map(([m, a]) => `${m}:${a}`);
    expect(acc).toEqual(['payroll:view']);
    const { rows } = await kit.pg.query<{ g: string }>(
      `select p.module || ':' || p.action as g from role_permissions p join roles r on r.id = p.role_id where r.company_id = $1 and r.name = 'Accountant' and p.module in ('payroll', 'hr')`, [A.companyId]);
    expect(rows.map((r) => r.g)).toEqual(['payroll:view']);
  });

  it('by role, in the API and in the database: pay runs and salaries yes; people’s records, preparing, approving and the return files no', async () => {
    expect((await accountant.c.get(`${base}/payroll/runs`)).status).toBe(200);
    expect((await accountant.c.get(`${base}/people/employees`)).status).toBe(403);
    expect((await accountant.c.post(`${base}/people/employees`, { name: 'Wanjiru Kamau', startDate: '2026-06-01' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/payroll/runs`, { period: '2026-12' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/payroll/runs/${randomUUID()}/approve`, {})).status).toBe(403);
    expect((await accountant.c.post(`${base}/payroll/runs/${randomUUID()}/payments`, { kind: 'net_pay', date: TODAY, channel: 'bank', amount: 100 })).status).toBe(403);
    expect((await accountant.c.get(`${base}/payroll/runs/${randomUUID()}/returns/paye`)).status).toBe(403);
    // The Viewer still sees no pay at all.
    expect((await viewer.c.get(`${base}/payroll/runs`)).status).toBe(403);

    // The database, called as the app's role: an employee and their salary exist; the Accountant reads the salary, not the person.
    const made = await A.c.post(`${base}/people/employees`, { name: 'Wanjiru Kamau', startDate: '2026-06-01', kraPin: 'A000000011Z' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const paySet = await A.c.put(`${base}/people/employees/${made.body.employee.id}/pay`, { basicSalary: 8_000_000 });
    expect(paySet.status, JSON.stringify(paySet.body)).toBe(200);
    const count = (who: Mem, table: string) => asApp(kit, A.companyId, who.id, async (q) => Number((await q(`select count(*)::int as n from ${table}`)).rows[0]!.n));
    expect(await count(accountant, 'employee_pay')).toBe(1);
    expect(await count(accountant, 'employees')).toBe(0);
    expect(await count(viewer, 'employee_pay')).toBe(0);
    // Reading is all: the Accountant can't start a run by SQL, or post a payroll entry.
    const sql = (text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, accountant.id, (q) => q(text, params)));
    expect((await sql(`insert into pay_runs (id, company_id, period, pay_date, rule_pack, prepared_by) values (gen_random_uuid(), $1, '2026-12', '2026-12-31', 'x', $2)`, [A.companyId, accountant.id]))?.code).toBe('42501');
    expect((await forge(accountant.id, 'payroll', randomUUID(), { dr: '6000', cr: '2150', amount: 8_000_000 }))?.code).toBe('42501');
  });
});

describe('petty cash under the co-signed limit rule (AP-017)', () => {
  const limits = () => `${base}/approval-limits`;
  const pending = (body: { pending: { key: string; id: string }[] }) => body.pending.find((c) => c.key === 'petty_cash')!;

  it('sets the limit keys to exactly the eight, with three reserved and off the page', async () => {
    const keys = ['journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff', 'agent_proposal'];
    expect([...LIMIT_KEYS]).toEqual(keys);
    expect(DEFAULT_LIMITS).toEqual({ journal: 25_000_000, stock_adjustment: 1_000_000, asset_capitalisation: 500_000, petty_cash: 500_000, purchase_order: null, bank_charge_kept: 50_000, fx_writeoff: 500_000, agent_proposal: 25_000_000 });
    expect([...RESERVED_LIMIT_KEYS]).toEqual(['purchase_order', 'fx_writeoff', 'agent_proposal']);
    for (const table of ['approval_limits', 'approval_limit_changes']) {
      const { def } = await one<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = $1`, [`${table}_key_check`]);
      expect([...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual(keys);
    }
    // The page lists what is in use: petty cash and a bank’s charge now, the stock limit because this company holds goods, never a reserved key.
    const page = await A.c.get(limits());
    expect(page.body.limits.map((l: { key: string }) => l.key)).toEqual(['journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'bank_charge_kept']);
    expect(page.body.limits.find((l: { key: string }) => l.key === 'petty_cash')).toEqual({ key: 'petty_cash', amount: 500_000, recommended: 500_000 });
    for (const key of RESERVED_LIMIT_KEYS) {
      expect((await A.c.post(`${limits()}/${key}/changes`, { amount: 100_000, reason: 'Not switched on yet' })).status, key).toBe(404);
    }
  });

  it('by role, in the API: proposing needs controls:edit, co-signing controls:approve, and nobody co-signs their own', async () => {
    for (const who of [viewer, billing, keeper, employee]) {
      expect((await who.c.post(`${limits()}/petty_cash/changes`, { amount: 2_000_000, reason: 'More for fuel' })).status).toBe(403);
    }
    const proposed = await accountant.c.post(`${limits()}/petty_cash/changes`, { amount: 2_000_000, reason: 'Fuel and deliveries cost more this year' });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    const change = pending(proposed.body);
    expect(change).toMatchObject({ key: 'petty_cash', from: 500_000, to: 2_000_000, status: 'pending' });
    // Nothing has changed yet.
    expect((await A.c.get(`${base}/petty-cash`)).body.approvalThreshold).toBe(500_000);
    expect((await accountant.c.post(`${limits()}/changes/${change.id}/decision`, { approve: true })).status).toBe(403);
    expect((await viewer.c.post(`${limits()}/changes/${change.id}/decision`, { approve: true })).status).toBe(403);
    // The owner is not the only person who could co-sign here (a partner holds the Owner role), so
    // the owner's own proposal waits like anyone's; the partner co-signs this one.
    expect((await partner.c.post(`${limits()}/changes/${change.id}/decision`, { approve: true })).status).toBe(200);
    expect((await A.c.get(`${base}/petty-cash`)).body.approvalThreshold).toBe(2_000_000);
    const own = await A.c.post(`${limits()}/petty_cash/changes`, { amount: 500_000, reason: 'Back to the usual limit' });
    expect(pending(own.body)).toMatchObject({ status: 'pending', mine: true, canDecide: false });
    expect((await A.c.post(`${limits()}/changes/${pending(own.body).id}/decision`, { approve: true })).status).toBe(403);
    expect((await partner.c.post(`${limits()}/changes/${pending(own.body).id}/decision`, { approve: true })).status).toBe(200);
    expect((await A.c.get(`${base}/petty-cash`)).body.approvalThreshold).toBe(500_000);
    // Where the owner is the only person who can co-sign, the owner's change applies at once, marked as made by one person.
    const alone = await B.c.post(`${B.base}/approval-limits/petty_cash/changes`, { amount: 300_000, reason: 'A small office' });
    expect(alone.status, JSON.stringify(alone.body)).toBe(201);
    expect(alone.body.history[0]).toMatchObject({ key: 'petty_cash', to: 300_000, status: 'applied', soleSigner: true });
    expect((await B.c.get(`${B.base}/petty-cash`)).body.approvalThreshold).toBe(300_000);
  });

  it('against the guards, by SQL: no limit without a co-signed change, and the old one-person table is closed', async () => {
    const sql = (who: string, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who, (q) => q(text, params)));
    const set = `insert into approval_limits (company_id, key, amount_minor) values ($1, 'petty_cash', 100000000) on conflict (company_id, key) do update set amount_minor = excluded.amount_minor`;
    for (const who of [accountant.id, partner.id, A.userId]) expect((await sql(who, set, [A.companyId]))?.message).toMatch(/A limit changes only through a co-signed change/);
    // Applying one's own proposal alone, or proposing without the grant or in a colleague's name.
    const propose = `insert into approval_limit_changes (id, company_id, key, from_minor, to_minor, reason, proposed_by, status, sole_signer, decided_by, decided_at)
                     values (gen_random_uuid(), $1, 'petty_cash', 500000, 100000000, 'By hand', $2, $3, $4, $5, case when $5::uuid is null then null else now() end)`;
    expect((await sql(accountant.id, propose, [A.companyId, accountant.id, 'applied', true, accountant.id]))?.code).toBe('42501');
    expect((await sql(A.userId, propose, [A.companyId, A.userId, 'applied', true, A.userId]))?.code).toBe('42501'); // not alone: the partner could co-sign
    expect((await sql(viewer.id, propose, [A.companyId, viewer.id, 'pending', false, null]))?.code).toBe('42501');
    expect((await sql(accountant.id, propose, [A.companyId, A.userId, 'pending', false, null]))?.code).toBe('42501');
    // The table the limit used to live in: the app's role reads it and writes nothing.
    for (const text of [
      `insert into petty_cash_policy (company_id, approval_threshold_minor, updated_by) values ($1, 100000000, $2)`,
      `update petty_cash_policy set approval_threshold_minor = 100000000 where company_id = $1 and $2::uuid is not null`,
      `delete from petty_cash_policy where company_id = $1 and $2::uuid is not null`,
    ]) {
      expect((await sql(A.userId, text, [A.companyId, A.userId]))?.code, text).toBe('42501');
    }
    expect((await one<{ a: string }>(`select amount_minor::text as a from approval_limits where company_id = $1 and key = 'petty_cash'`, [A.companyId])).a).toBe('500000');
    // The route that one person used is gone.
    expect((await A.c.put(`${base}/petty-cash/policy`, { approvalThreshold: 100_000_000 })).status).toBe(404);
  });

  it('the ledger guard reads the co-signed limit: a voucher over it is not posted by its writer, in the API or by SQL', async () => {
    const box = (await A.c.get(`${base}/petty-cash`)).body.boxes[0].id as string;
    // KES 3,000 limit, co-signed.
    const down = await accountant.c.post(`${limits()}/petty_cash/changes`, { amount: 300_000, reason: 'Tighter until the audit' });
    expect((await partner.c.post(`${limits()}/changes/${pending(down.body).id}/decision`, { approve: true })).status).toBe(200);
    const v = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Stationers', description: 'Envelopes', account: '6040', amount: 400_000 });
    expect(v.body.status, JSON.stringify(v.body)).toBe('awaiting_approval');
    const selfPost = await forge(accountant.id, 'petty_cash', v.body.id, {
      dr: '6040', cr: '1030', amount: 400_000,
      then: async (q, e) => { await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2 where id = $1`, [v.body.id, e]); },
    });
    expect(selfPost?.message).toBe('A voucher above the petty cash limit waits for a second person');
    // At KES 3,000 exactly it is the writer's to pay, as in the API.
    const at = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Stationers', description: 'Pens', account: '6040', amount: 300_000 });
    expect(at.body.status, JSON.stringify(at.body)).toBe('posted');
  });

  it('carries each company’s amount across on upgrade, and brings one above the most a limit can be down to it', async () => {
    const db = new PGlite();
    try {
      const all = migrations();
      for (const m of all.filter((x) => x.name < '0029a')) await db.exec(m.sql);
      const company = (n: number) => `
        insert into workspaces (id, name) values ('00000000-0000-4000-8000-00010000000${n}', 'W${n}');
        insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('00000000-0000-4000-8000-00020000000${n}', '00000000-0000-4000-8000-00010000000${n}', 'business', 'active', 'o${n}@old.example');
        insert into users (id, email, display_name) values ('00000000-0000-4000-8000-00030000000${n}', 'o${n}@old.example', 'O${n}');
        insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id)
          values ('00000000-0000-4000-8000-00040000000${n}', '00000000-0000-4000-8000-00010000000${n}', '00000000-0000-4000-8000-00020000000${n}', 'Old ${n} Ltd', '00000000-0000-4000-8000-00030000000${n}');`;
      await db.exec(company(1) + company(2) + company(3));
      await db.exec(`
        insert into petty_cash_policy (company_id, approval_threshold_minor, updated_by) values
          ('00000000-0000-4000-8000-000400000001', 1200000, '00000000-0000-4000-8000-000300000001'),
          ('00000000-0000-4000-8000-000400000003', 900000000000, '00000000-0000-4000-8000-000300000003');
      `);
      await db.exec(all.find((x) => x.name === '0029a_ledger_guard.sql')!.sql);
      const { rows } = await db.query<{ c: string; a: string }>(`select right(company_id::text, 1) as c, amount_minor::text as a from approval_limits where key = 'petty_cash' order by 1`);
      expect(rows).toEqual([{ c: '1', a: '1200000' }, { c: '3', a: '10000000000' }]);
      // What each company's limit is now, as the database's own guard reads it (the second never set one).
      const limitOf = async (n: number) => db.transaction(async (tx) => {
        await tx.query(`set local role axyon_app`);
        await tx.query(`select set_config('app.company_id', $1, true)`, [`00000000-0000-4000-8000-00040000000${n}`]);
        return Number((await tx.query<{ l: string }>(`select app_petty_cash_limit()::text as l`)).rows[0]!.l);
      });
      expect([await limitOf(1), await limitOf(2), await limitOf(3)]).toEqual([1_200_000, DEFAULT_LIMITS.petty_cash, 10_000_000_000]);
    } finally {
      await db.close();
    }
  });
});

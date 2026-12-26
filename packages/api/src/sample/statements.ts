import { createHash } from 'node:crypto';
import { guessMapping } from '@axyon/ledger';
import { cleanRef } from '../services/arrivals.js';
import { accountMatching, lineChoices, makeMatch, planMatch } from '../services/matches.js';
import { importStatement, previewStatement, saveStatementProfile } from '../services/statements.js';
import { addDays } from '../services/validate.js';
import { actIn, countFor, datesFrom, type SeedContext } from './kit.js';

// Sample bank and M-Pesa statements (development only), made from what the sample company's books
// already hold, so later parts have something to match: two statements on the bank account that
// overlap by a few days, and one on M-Pesa, newest first, as its portal is understood to write them.
// Each also has a few lines the books don't have yet: the bank's own charges and one deposit. The
// bank, its layout and every word are invented. Brought in through the same service as the API, once.

interface Move { date: string; amount: number; text: string; reference: string; party: string; note: string }

const amount = (cents: number) => `${Math.floor(Math.abs(cents) / 100).toLocaleString('en-US')}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
const signed = (cents: number) => `${cents < 0 ? '-' : ''}${amount(cents)}`;
const dayFirst = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** What the books say moved on one ledger account, with the balance before `from`. A payment and its reversal are both left out: the bank never saw them. */
async function movesOf(ctx: SeedContext, code: string, from: string, to: string): Promise<{ opening: number; moves: Move[] }> {
  const { rows } = await ctx.pg.query<{ date: string; amount: string; source: string; payer: string | null; ref: string | null; invoice: string | null; supplier: string | null; kind: string | null }>(
    `select e.entry_date::text as date, (l.debit_minor - l.credit_minor)::text as amount, e.source_type as source,
            k.name as payer, i.number as invoice, s.name as supplier, p.kind, coalesce(r.reference, b.reference, p.reference, c.reference) as ref
       from journal_lines l join journal_entries e on e.id = l.entry_id
       left join receipts r on r.journal_entry_id = e.id left join invoices i on i.id = r.invoice_id left join clients k on k.id = i.client_id
       left join bill_payments b on b.journal_entry_id = e.id left join bills on bills.id = b.bill_id left join suppliers s on s.id = bills.supplier_id
       left join payroll_payments p on p.journal_entry_id = e.id
       left join expense_claims c on c.journal_entry_id = e.id
      where l.company_id = $1::uuid and l.account_code = $2 and e.entry_date <= $3::date
        and e.reversal_of is null and not exists (select 1 from journal_entries x where x.reversal_of = e.id)
      order by e.entry_date, e.seq, l.line_no`, [ctx.companyId, code, to]);
  let opening = 0;
  const moves: Move[] = [];
  for (const r of rows) {
    const value = Number(r.amount);
    if (r.date < from) {
      opening += value;
      continue;
    }
    const text = r.payer ? `EFT FROM ${r.payer}` : r.supplier ? `PAYMENT TO ${r.supplier}` : r.source === 'payroll' ? (r.kind === 'net_pay' ? 'BULK SALARY PAYMENT' : `PAYMENT ${(r.kind ?? '').replace('_', ' ')}`)
      : r.source === 'expense_claim' ? 'STAFF CLAIM' : r.source === 'transfer' ? 'CASH WITHDRAWAL' : value < 0 ? 'STANDING PAYMENTS' : 'TRANSFER IN';
    moves.push({ date: r.date, amount: value, text: text.toUpperCase().slice(0, 100), reference: cleanRef(r.ref), party: (r.payer ?? r.supplier ?? '').toUpperCase(), note: r.invoice ?? '' });
  }
  return { opening, moves };
}

const BANK = ['Date', 'Value Date', 'Narrative', 'Reference', 'Debit', 'Credit', 'Balance'];
function bankFile(lines: (Move & { balance: number })[], from: string, to: string): string[][] {
  const first = lines[0]!;
  const out = lines.filter((l) => l.amount < 0).reduce((t, l) => t + l.amount, 0);
  const inn = lines.filter((l) => l.amount > 0).reduce((t, l) => t + l.amount, 0);
  return [
    ['EXAMPLE BANK KENYA'], ['Account', 'Current account, KES'], ['Period', `${dayFirst(from)} to ${dayFirst(to)}`], [],
    BANK,
    [dayFirst(from), '', 'Balance brought forward', '', '', '', signed(first.balance - first.amount)],
    ...lines.map((l) => [dayFirst(l.date), dayFirst(l.date), l.note ? `${l.text} ${l.note}` : l.text, l.reference, l.amount < 0 ? amount(l.amount) : '', l.amount > 0 ? amount(l.amount) : '', signed(l.balance)]),
    ['', '', 'Total', '', amount(out), amount(inn), ''],
  ];
}

const MPESA = ['Receipt No.', 'Completion Time', 'Details', 'Transaction Status', 'Paid In', 'Withdrawn', 'Balance', 'Other Party Info', 'A/C No.'];
function mpesaFile(opening: number, moves: Move[]): string[][] {
  let balance = opening;
  const rows: string[][] = [];
  moves.forEach((m, i) => {
    // Made up, but always the same for the same payment.
    const id = m.reference || `S${createHash('sha256').update(`${m.date}${m.amount}${i}`).digest('hex').slice(0, 9).toUpperCase()}`;
    const time = `${m.date} ${String(9 + (i % 9)).padStart(2, '0')}:${String((i * 17) % 60).padStart(2, '0')}:00`;
    balance += m.amount;
    rows.push([id, time, m.amount > 0 ? 'Pay Bill Online' : 'Business Payment', 'Completed', m.amount > 0 ? amount(m.amount) : '', m.amount < 0 ? signed(m.amount) : '', signed(balance), m.party, m.note]);
    if (m.amount < 0) {
      balance -= 10_800;
      rows.push([id, time, 'Business Payment Charge', 'Completed', '', signed(-10_800), signed(balance), '', '']);
    }
  });
  if (moves[0]) rows.splice(1, 0, ['SFAILED001', `${moves[0].date} 09:30:00`, 'Pay Bill Online', 'Failed', '4,500.00', '', '', '', '']);
  return [MPESA, ...rows.reverse()];
}

export async function addStatementSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'statement_imports')) > 0 || (await countFor(ctx, 'statement_profiles')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const own = actIn(ctx);
  const { rows: accounts } = await ctx.pg.query<{ id: string; code: string }>(
    `select id, ledger_account as code from money_accounts where company_id = $1::uuid and archived_at is null and ledger_account in ('1010', '1020')`, [ctx.companyId]);
  const accountOf = (code: string) => accounts.find((a) => a.code === code)?.id;
  const from = `${d.month(-1)}-01`;
  const yesterday = addDays(today, -1);

  const bring = async (accountId: string, name: string, rows: string[][], first: boolean) => {
    if (first) {
      const guess = guessMapping(rows)!;
      // How each file writes its dates is known here, so it is said and not guessed.
      const mapping = { ...guess.mapping, dateOrder: name.startsWith('mpesa') ? 'ymd' : 'dmy' };
      await own(owner.id, (sql, a) => saveStatementProfile(sql, a, accountId, { headings: rows[guess.headings], mapping, version: 0 }));
    }
    const text = JSON.stringify(rows);
    const body = { file: { name, size: text.length, sha256: createHash('sha256').update(text).digest('hex') }, rows };
    const p = await own(owner.id, (sql, a) => previewStatement(sql, deps, a, accountId, body));
    // Nothing new since the first one (the seed ran on the first days of a month): one is enough.
    if (!first && p.counts.added === 0) return;
    if (!p.canImport) throw new Error(`The sample statement ${name} does not read: ${p.stops[0] ?? p.problems[0]?.message ?? 'nothing to add'}`);
    await own(owner.id, (sql, a) => importStatement(sql, deps, a, accountId, { ...body, digest: p.digest }));
  };

  let added = false;
  const bank = accountOf('1010');
  if (bank) {
    const { opening, moves } = await movesOf(ctx, '1010', from, yesterday);
    const lastDay = d.monthEnd(d.month(-1));
    const extra: Move[] = [
      { date: `${d.month(-1)}-12`, amount: 1_250_000, text: 'CASH DEPOSIT WESTLANDS', reference: 'CD000231', party: '', note: '' },
      { date: `${d.month(-1)}-26`, amount: -12_500, text: 'SMS ALERTS', reference: '', party: '', note: '' },
      { date: lastDay, amount: -55_000, text: 'LEDGER FEE', reference: '', party: '', note: '' },
      { date: lastDay, amount: -11_000, text: 'EXCISE DUTY ON FEES', reference: '', party: '', note: '' },
    ];
    let balance = opening;
    const lines = [...moves, ...extra].sort((a, b) => a.date.localeCompare(b.date)).map((m) => ({ ...m, balance: (balance += m.amount) }));
    const one = lines.filter((l) => l.date <= lastDay);
    // The second starts a week before the first ends, as people download them.
    const two = lines.filter((l) => l.date >= addDays(lastDay, -6));
    await bring(bank, `bank-statement-${d.month(-1)}.csv`, bankFile(one, from, lastDay), true);
    if (two.length) await bring(bank, `bank-statement-to-${yesterday}.csv`, bankFile(two, two[0]!.date, yesterday), false);
    added = true;
  }
  const mpesa = accountOf('1020');
  if (mpesa) {
    const { opening, moves } = await movesOf(ctx, '1020', from, yesterday);
    if (moves.length) {
      await bring(mpesa, `mpesa-statement-to-${yesterday}.csv`, mpesaFile(opening, moves), true);
      added = true;
    }
  }
  if (bank) {
    // The older money out is matched by hand, as somebody who had worked through it would have left it; the rest is to do.
    const see = await own(owner.id, (sql, a) => accountMatching(sql, deps, a, bank));
    for (const l of see.open.filter((x) => x.amount < 0 && x.date <= d.monthEnd(d.month(-1))).slice(-6)) {
      const c = await own(owner.id, (sql, a) => lineChoices(sql, a, l.id));
      if (c.same.length !== 1) continue;
      const m = c.same[0]!;
      const pair = { lineIds: [l.id], moves: [m.arrivalId ? { arrivalId: m.arrivalId } : { entryId: m.entryId, lineNo: m.lineNo }] };
      const plan = await own(owner.id, (sql, a) => planMatch(sql, a, pair));
      if (!plan.needsNote) await own(owner.id, (sql, a) => makeMatch(sql, deps, a, { ...pair, stamp: plan.stamp, requestKey: deps.newId() }));
    }
  }
  return added;
}

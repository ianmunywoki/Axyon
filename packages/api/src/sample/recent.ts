import { randomUUID } from 'node:crypto';
import { startingVat } from '@axyon/ledger';
import type { Sql } from '../db.js';
import { createBill, createSupplier, payBill, type SupplierInput } from '../services/bills.js';
import { createCreditNote, createInvoice, recordReceipt } from '../services/invoicing.js';
import type { Actor } from '../services/permissions.js';
import { createQuote } from '../services/quotes.js';
import { getOrCreateLink, publicDocument, publicRespondQuote, recordShared } from '../services/sharing.js';
import { addDays } from '../services/validate.js';
import { actIn, bankRef, clientPicker, clientsOf, countFor, datesFrom, expectedPayment, mpesaCode, openDates, type SeedContext } from './kit.js';

/**
 * Recent activity in the core modules (development only), so Home, Sales, Spend, Reports and the
 * pictures show the last few weeks: invoices over the last three weeks (some paid, some due soon,
 * some overdue, two this week), two quotes sent and one accepted from the client's link, bills
 * entered and some paid, and a credit note. Runs only while the company has no invoice dated in the
 * last seven days, so running the seed again adds nothing.
 */
export async function addRecentActivity(ctx: SeedContext): Promise<boolean> {
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  if ((await countFor(ctx, 'invoices', 'issue_date > $2::date', [d.back(7)])) > 0) return false;
  const clients = await clientsOf(ctx);
  if (clients.length === 0) return false;
  const own = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => actIn(ctx)(owner.id, fn);
  const publicRun = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_public', {}, fn);
  const pick = clientPicker(clients);
  const open = await openDates(ctx);

  // ---------------------------------------------------------------- invoices
  type Line = { description: string; quantity?: number; rate: number; account: string; division: string };
  interface Plan { client: string; fallback: number; daysAgo: number; termsDays?: number; lines: Line[]; pay?: { after: number; channel: 'bank' | 'mpesa' } }
  const plans: Plan[] = [
    // Overdue: short terms, not paid.
    { client: 'jua', fallback: 0, daysAgo: 20, lines: [{ description: 'Website care: extra hours on the savings calculator', quantity: 6, rate: 1_000_000, account: '4020', division: 'Digital' }] },
    { client: 'tausi', fallback: 1, daysAgo: 17, lines: [{ description: 'Instagram shop link-up and product tagging', rate: 6_000_000, account: '4010', division: 'Digital' }] },
    // Due soon.
    { client: 'kilima', fallback: 2, daysAgo: 19, lines: [{ description: 'IT Care: four new users from the 15th, part month', quantity: 4, rate: 225_000, account: '4000', division: 'Managed Services' }] },
    { client: 'kijani', fallback: 3, daysAgo: 9, termsDays: 14, lines: [{ description: 'Firewall rules review and clean-up', rate: 8_500_000, account: '4010', division: 'Cybersecurity' }] },
    // Paid, with the M-Pesa code or bank reference.
    { client: 'pwani', fallback: 4, daysAgo: 18, lines: [{ description: 'Website build: balance on launch (50%)', rate: 14_000_000, account: '4010', division: 'Digital' }], pay: { after: 8, channel: 'mpesa' } },
    { client: 'simba', fallback: 5, daysAgo: 15, lines: [{ description: 'On-site support visit to Nanyuki, two days', quantity: 2, rate: 3_500_000, account: '4020', division: 'Managed Services' }], pay: { after: 7, channel: 'bank' } },
    { client: 'zuri', fallback: 6, daysAgo: 12, lines: [{ description: 'Reception PC set-up and data transfer', rate: 4_500_000, account: '4020', division: 'Managed Services' }], pay: { after: 6, channel: 'mpesa' } },
    // This week.
    { client: 'nyota', fallback: 7, daysAgo: 2, lines: [{ description: 'Phishing simulation for 120 staff', rate: 9_500_000, account: '4040', division: 'Cybersecurity' }] },
    { client: 'baraka', fallback: 8, daysAgo: 0, lines: [{ description: 'Automation support: a new clinic added to online booking', quantity: 5, rate: 1_000_000, account: '4020', division: 'Automation & AI' }] },
  ];
  const made: { plan: Plan; id: string; issueDate: string }[] = [];
  for (const p of plans.sort((a, b) => b.daysAgo - a.daysAgo)) {
    const issueDate = open(d.back(p.daysAgo));
    const inv = await own((sql, a) => createInvoice(sql, deps, a, {
      clientId: pick(p.client, p.fallback).id, issueDate, ...(p.termsDays !== undefined ? { termsDays: p.termsDays } : {}),
      lines: p.lines.map((l) => ({ ...l, quantity: l.quantity ?? 1, vat: startingVat(a.vatRegistered) })),
    }));
    made.push({ plan: p, id: inv.id, issueDate });
  }
  for (const m of made) {
    if (!m.plan.pay) continue;
    const date = open(d.min(addDays(m.issueDate, m.plan.pay.after), today));
    const reference = m.plan.pay.channel === 'mpesa' ? mpesaCode(deps) : bankRef(deps);
    const amount = await expectedPayment(ctx, m.id);
    await own((sql, a) => recordReceipt(sql, deps, a, m.id, { date, channel: m.plan.pay!.channel, amount, reference, requestKey: randomUUID() }));
  }
  // A credit note: one of the four new users was counted twice.
  const extraUsers = made.find((m) => m.plan.client === 'kilima')!;
  await own((sql, a) => createCreditNote(sql, deps, a, extraUsers.id, {
    date: open(d.max(d.back(2), extraUsers.issueDate)), reason: 'One user was counted twice: three new users, not four', lines: [{ line: 0, net: 225_000 }],
  }));

  // ------------------------------------------------------------------ quotes
  const vat = await own(async (_sql, a) => startingVat(a.vatRegistered));
  const line = (description: string, rate: number, account: string, division: string, quantity = 1) => ({ description, quantity, rate, vat, account, division });
  const upgrade = await own((sql, a) => createQuote(sql, deps, a, {
    clientId: pick('mto', 9).id, issueDate: d.back(9), validDays: 30,
    lines: [line('Switches, access points and cabling, supplied and fitted', 46_000_000, '4030', 'Managed Services'), line('Installation and set-up, per day', 3_500_000, '4020', 'Managed Services', 3)],
  }));
  const upgradeLink = await own((sql, a) => getOrCreateLink(sql, deps, a, 'quote', upgrade.id));
  await own((sql, a) => recordShared(sql, a, 'quote', upgrade.id, 'email'));
  await publicRun((sql) => publicDocument(sql, upgradeLink.token, true));
  const backup = await own((sql, a) => createQuote(sql, deps, a, {
    clientId: pick('kijani', 10).id, issueDate: d.back(6), validDays: 30,
    lines: [line('Backup and disaster recovery set-up', 18_500_000, '4010', 'Technology')],
  }));
  const backupLink = await own((sql, a) => getOrCreateLink(sql, deps, a, 'quote', backup.id));
  await own((sql, a) => recordShared(sql, a, 'quote', backup.id, 'whatsapp'));
  await publicRun((sql) => publicDocument(sql, backupLink.token, true));
  await publicRun((sql) => publicRespondQuote(sql, backupLink.token, { accept: true, name: 'Samuel Rotich', role: 'Finance Manager', authorised: true }, { ip: '197.232.0.11', userAgent: 'Sample data' }));

  // ------------------------------------------------------------------- bills
  const supplier = async (input: SupplierInput & { name: string; kraPin: string }) => {
    const { rows } = await ctx.pg.query<{ id: string }>(
      `select id from suppliers where company_id = $1::uuid and archived_at is null and (kra_pin = $2 or lower(name) = lower($3)) order by created_at limit 1`,
      [ctx.companyId, input.kraPin, input.name],
    );
    return rows[0]?.id ?? (await own((sql, a) => createSupplier(sql, deps, a, input))).id;
  };
  const stamp = today.replace(/-/g, '').slice(2);
  const bill = (supplierId: string, daysAgo: number, ref: string, lines: { description: string; net: number; division?: string }[]) =>
    own((sql, a) => createBill(sql, deps, a, {
      supplierId, billDate: open(d.back(daysAgo)), supplierReference: ref, etimsInvoiceNumber: `KRAETIMS${ref.replace(/[^A-Z0-9]/gi, '')}`,
      lines: lines.map((l) => ({ description: l.description, net: l.net, vat: 'standard' as const, ...(l.division ? { division: l.division } : {}) })),
    }));
  const pay = (b: { id: string }, daysAgo: number, channel: 'bank' | 'mpesa') =>
    own((sql, a) => payBill(sql, deps, a, b.id, { date: open(d.back(daysAgo)), channel, reference: channel === 'mpesa' ? mpesaCode(deps) : bankRef(deps) }));
  const safaricom = await supplier({ name: 'Safaricom PLC', kraPin: 'P051123456B', defaultAccount: '6120', paymentTermsDays: 14 });
  const kplc = await supplier({ name: 'Kenya Power and Lighting Company', kraPin: 'P051098765C', defaultAccount: '6110', paymentTermsDays: 14 });
  const licences = await supplier({ name: 'Dynamics Cloud Distributors', kraPin: 'P051667788E', defaultAccount: '5020', paymentTermsDays: 30 });
  const designer = await supplier({ name: 'Kazi Creative Studio', kraPin: 'P051556677D', whtCategory: 'professional', defaultAccount: '5010', paymentTermsDays: 14 });
  const fibre = await bill(safaricom, 11, `SAF-${stamp}`, [{ description: 'Business fibre 100 Mbps', net: 1_400_000 }, { description: 'Staff mobile bundles', net: 650_000 }]);
  await pay(fibre, 5, 'mpesa');
  const power = await bill(kplc, 9, `KPLC-${stamp}`, [{ description: 'Electricity, postpaid', net: 1_920_000 }]);
  await pay(power, 3, 'mpesa');
  await bill(licences, 7, `DCD-${stamp}`, [{ description: 'Microsoft 365 Business Premium, 44 seats', net: 29_040_000, division: 'Managed Services' }]);
  await bill(designer, 4, `KCS-${stamp}`, [{ description: 'Social media graphics for the Pwani Fresh launch', net: 6_500_000, division: 'Digital' }]);
  return true;
}

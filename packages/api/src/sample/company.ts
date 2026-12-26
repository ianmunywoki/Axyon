import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { applyRate, KENYA_SERVICES_CHART, accountsForFramework, rulesFor } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { saveLetterhead, setBrandManager } from '../services/brand.js';
import { createCatalogueItem, createClient, type ClientInput } from '../services/clients.js';
import { createCreditNote, createInvoice, recordReceipt } from '../services/invoicing.js';
import { convertQuote, createQuote, respondToQuote } from '../services/quotes.js';
import { getOrCreateLink, publicDocument, publicRespondQuote, recordShared } from '../services/sharing.js';
import { invite } from '../services/team.js';
import { createBill, createSupplier, payBill } from '../services/bills.js';
import { seedMoneyAccounts } from '../services/money-accounts.js';
import { updateMpesa, updatePaystack } from '../services/payments.js';
import { SYSTEM_ROLES, type Actor } from '../services/permissions.js';
import { lockPeriod, postJournal, recordCertificate, reviewAccount } from '../services/reports.js';
import { setLogo, updateDetails, updateLook } from '../services/settings.js';
import { addDays, kenyaDate } from '../services/validate.js';
import { addContactSamples } from './contacts.js';
import { addDeskSamples, addPlanSample, addServiceSamples } from './desk.js';
import { addKnowledgeSamples } from './knowledge.js';
import { addDocumentSamples } from './documents.js';
import { addTemplateSamples } from './templates.js';
import { SeedStop, actIn, assertSeedAllowed, sampleUser, type Owner, type SeedContext } from './kit.js';
import { addModuleSamples } from './modules.js';
import { addNoticeSamples } from './notices.js';
import { addRecentActivity } from './recent.js';
import { addRuleSamples } from './rules.js';
import { addStatementSamples } from './statements.js';
import { addWave1Samples } from './wave1.js';

/**
 * Development only: a sample company full of realistic, invented data in the local database, so
 * every screen can be seen filled in. Nothing here runs in production (npm run dev:seed, seed.ts).
 *
 * The sample company carries RADD's look and letterhead; its clients, invoices and figures are made up.
 * Its sample team members have no password and cannot sign in.
 *
 * Two ways to run it:
 * - the sample company ("RADD (sample data)"): added for the one person signed up locally, or topped
 *   up with whatever newer sample data it is missing;
 * - a named company (`company`, from AXYON_SEED_COMPANY): an existing company, only ever topped up,
 *   never created, with recent activity and the newer modules' data. Its locked books are never
 *   opened unless the seed made the company itself (kit.ts, withBooksReopened): what would need
 *   that (sample payroll and assets for months already locked) is left out and said.
 * Every top-up runs only while what it adds is missing, so running the seed again adds nothing twice.
 */
export const SAMPLE_NAME = 'RADD (sample data)';

export interface SeedOptions {
  /** Whose company, when more than one person has signed up locally. */
  email?: string;
  /** Top up this existing company (its exact legal name) instead of the sample company. */
  company?: string;
  /** Folder with the sample logo and letterhead. Left out, the sample company has neither. */
  assets?: string;
  /**
   * Switch "We sell or hold goods" on for the company and add sample stock (AXYON_SEED_GOODS=1).
   * Left out, stock is added only to a company that already holds goods: a services firm gets none.
   */
  goods?: boolean;
}

export type SeedResult =
  | { kind: 'created'; company: string; owner: string; clients: number; invoices: number; added: string[] }
  | {
    kind: 'topped-up'; company: string; owner: string; added: string[];
    /** Left out, because it is dated in months this company's books are locked for and the seed did not make the company. */
    leftLocked?: string[];
  };

export async function seedSample(pg: PGlite, deps: Deps, opts: SeedOptions = {}): Promise<SeedResult> {
  assertSeedAllowed();
  const today = kenyaDate(deps.now());
  const email = opts.email?.toLowerCase();

  if (opts.company !== undefined) {
    const name = opts.company.trim();
    if (!name) throw new SeedStop('AXYON_SEED_COMPANY is empty. Set it to the exact name of the company to top up, or leave it unset for the sample company. Nothing was changed.');
    const { rows } = await pg.query<{ id: string; owner_id: string; email: string; display_name: string }>(
      `select c.id, u.id as owner_id, u.email, u.display_name from companies c join users u on u.id = c.owner_user_id
        where c.legal_name = $1 ${email ? 'and lower(u.email) = $2' : ''} order by c.created_at`,
      email ? [name, email] : [name],
    );
    if (rows.length === 0) {
      throw new SeedStop(`No company called "${name}"${email ? ` owned by ${email}` : ''} was found in the local database. The name must match the company's legal name exactly (Settings › Company). Nothing was changed.`);
    }
    if (rows.length > 1) throw new SeedStop(`More than one company is called "${name}". Run again with --email and the owner's address. Nothing was changed.`);
    const c = rows[0]!;
    const ctx: SeedContext = { pg, deps, owner: { id: c.owner_id, email: c.email, name: c.display_name }, today, companyId: c.id };
    const added = await topUps(ctx, false, opts);
    return { kind: 'topped-up', company: name, owner: c.email, added, ...(ctx.leftLocked?.length ? { leftLocked: ctx.leftLocked } : {}) };
  }

  // A database recorded as a private deployment's own holds one company only (migrations/0010).
  if ((await pg.query(`select 1 from private_deployment`)).rows.length > 0) {
    throw new SeedStop('This development database belongs to a private deployment, which holds one company only. The sample company cannot be added. Delete .axyon-dev to start again as the open platform, or set AXYON_SEED_COMPANY to top up the company that is here.');
  }
  const { rows: people } = await pg.query<{ id: string; email: string; display_name: string }>(
    `select id, email, display_name from users where not is_agent and email not like '%@sample.axyon.test' ${email ? 'and email = $1' : ''}`,
    email ? [email] : [],
  );
  if (people.length !== 1) {
    throw new SeedStop(people.length === 0
      ? 'Sign up in the app first (or pass --email with the address you signed up with).'
      : `More than one person has signed up locally. Run again with --email and one of: ${people.map((p) => p.email).join(', ')}`);
  }
  const owner: Owner = { id: people[0]!.id, email: people[0]!.email, name: people[0]!.display_name };
  const { rows: existing } = await pg.query<{ id: string }>(`select id from companies where legal_name = $1 and owner_user_id = $2`, [SAMPLE_NAME, owner.id]);
  if (existing[0]) {
    const ctx: SeedContext = { pg, deps, owner, today, companyId: existing[0].id };
    return { kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: await topUps(ctx, true, opts) };
  }
  const made = await createSampleCompany(pg, deps, owner, opts.assets);
  const ctx: SeedContext = { pg, deps, owner, today, companyId: made.companyId };
  return { kind: 'created', company: SAMPLE_NAME, owner: owner.email, clients: made.clients, invoices: made.invoices, added: await topUps(ctx, true, opts) };
}

/**
 * Every top-up, in order. The sample company's own quotes and suppliers go only into the sample
 * company (they name its clients). The modules come before recent activity, so Money in pays older
 * invoices and leaves the new ones as they are meant to look (paid, due soon or overdue). Wave 1's
 * parts (money accounts, assets, and goods where the company holds them) come last, so nothing
 * above changes because of them.
 */
async function topUps(ctx: SeedContext, sampleCompany: boolean, opts: SeedOptions = {}): Promise<string[]> {
  const added: string[] = [];
  if (sampleCompany) {
    if (await addContactSamples(ctx)) added.push('two or three people at each client');
    if (await addSalesSamples(ctx)) added.push('quotes, credit notes, certificates and an invitation');
    if (await addSpendSamples(ctx)) added.push('suppliers, bills and online payments');
    if (await addNoticeSamples(ctx)) added.push('two notices on Home');
  }
  added.push(...(await addModuleSamples(ctx)));
  if (await addPlanSample(ctx)) added.push('two support plans');
  if (await addDeskSamples(ctx)) added.push('a dozen requests at the help desk');
  if (await addKnowledgeSamples(ctx)) added.push('help articles and saved replies');
  if (await addDocumentSamples(ctx)) added.push('a library, and papers on clients and invoices');
  if (await addServiceSamples(ctx)) added.push('time on a request, two ratings and a service report');
  if (await addTemplateSamples(ctx)) added.push('templates, and a proposal made from one');
  if (await addRuleSamples(ctx)) added.push('three rules');
  if (await addRecentActivity(ctx)) added.push('recent invoices, payments, quotes, bills and a credit note');
  added.push(...(await addWave1Samples(ctx, { goods: Boolean(opts.goods) })));
  // Last of all: made from the payments everything above recorded.
  if (await addStatementSamples(ctx)) added.push('two bank statements and one from M-Pesa');
  return added;
}

/**
 * A new sample company with RADD's look, a services list, twelve clients, six months of invoices and
 * payments, running costs, the accountant's month-end entries, and the books locked two months back.
 */
export async function createSampleCompany(pg: PGlite, deps: Deps, owner: Owner, assets?: string): Promise<{ companyId: string; clients: number; invoices: number }> {
  const today = kenyaDate(deps.now());

  // --------------------------------------------------- company and its people

  const id = () => deps.newId();
  const ids = { workspace: id(), subscription: id(), company: id() };
  const accountantId = await sampleUser(pg, 'wanjiku.mwangi@sample.axyon.test', 'Wanjiku Mwangi');
  const viewerId = await sampleUser(pg, 'brian.otieno@sample.axyon.test', 'Brian Otieno');

  await pg.transaction(async (tx) => {
    await tx.query(`insert into workspaces (id, name) values ($1, $2)`, [ids.workspace, SAMPLE_NAME]);
    await tx.query(
      `insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at) values ($1, $2, 'business', 'trialing', $3, $4)`,
      [ids.subscription, ids.workspace, owner.email, addDays(today, 30)],
    );
    await tx.query(
      `insert into companies (id, workspace_id, subscription_id, legal_name, kra_pin, owner_user_id, vat_registered) values ($1, $2, $3, $4, 'P051234567A', $5, true)`,
      [ids.company, ids.workspace, ids.subscription, SAMPLE_NAME, owner.id],
    );
    const roleIds: Record<string, string> = {};
    for (const role of SYSTEM_ROLES) {
      roleIds[role.name] = id();
      await tx.query(`insert into roles (id, company_id, name, is_system) values ($1, $2, $3, true)`, [roleIds[role.name], ids.company, role.name]);
      for (const [module, action] of role.grants) {
        await tx.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [ids.company, roleIds[role.name], module, action]);
      }
    }
    for (const [user, role] of [[owner.id, 'Owner'], [accountantId, 'Accountant'], [viewerId, 'Viewer']] as const) {
      await tx.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [ids.company, user, roleIds[role]]);
    }
    for (const a of accountsForFramework(KENYA_SERVICES_CHART, 'ifrs_sme')) {
      await tx.query(`insert into accounts (company_id, code, name, type, statement_line, is_contra) values ($1, $2, $3, $4, $5, $6)`,
        [ids.company, a.code, a.name, a.type, a.statementLine, a.contra ?? false]);
    }
    await seedMoneyAccounts(tx as unknown as Sql, ids.company);
    await tx.query(
      // The seed's mark: only a company whose creation record carries it ever has its locked books opened by the seed (kit.ts, madeBySeed).
      `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'company.created', 'company', $3, '{"sample": true}')`,
      [ids.company, owner.id, ids.company],
    );
  });

  const ctx: SeedContext = { pg, deps, owner, today, companyId: ids.company };
  const as = actIn(ctx);
  const asOwner = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => as(owner.id, fn);

  // ------------------------------------------------------------- look and details

  await asOwner((sql, a) => updateDetails(sql, a, {
    legalName: SAMPLE_NAME,
    tradingName: 'RADD',
    address: 'Nairobi, Kenya',
    phone: '+254 705 000 888',
    email: 'info@radd.co.ke',
    website: 'radd.co.ke',
    vatRegistered: true,
    paymentInstructions: 'M-Pesa paybill 400200, account: your invoice number\nKCB Bank, Upper Hill branch, account 1100 2233 44 (sample)',
  }));
  await asOwner((sql, a) => updateLook(sql, a, {
    primaryColor: '#FF0000', secondaryColor: '#26399B', inkColor: '#0A0A0C', neutralColor: '#E3D7B9',
    actionSource: 'secondary', warmth: 40, pattern: 'dots', documentFooter: 'RADD Limited · Senior-led technology partner · radd.co.ke',
  }));
  if (assets) {
    const asset = (f: string) => join(assets, f);
    if (existsSync(asset('radd-logo.png'))) {
      await asOwner((sql, a) => setLogo(sql, a, `data:image/png;base64,${readFileSync(asset('radd-logo.png')).toString('base64')}`));
    }
    if (existsSync(asset('radd-sample-letterhead.jpg'))) {
      await asOwner((sql, a) => saveLetterhead(sql, deps, a, {
        first: `data:image/jpeg;base64,${readFileSync(asset('radd-sample-letterhead.jpg')).toString('base64')}`,
        margins: { first: { top: 47, right: 18, bottom: 26, left: 18 }, next: { top: 47, right: 18, bottom: 26, left: 18 } },
        sourceName: 'RADD letterhead (sample).pdf',
      }));
    }
  }
  await asOwner((sql, a) => setBrandManager(sql, a, accountantId));

  // ------------------------------------------------------------ services list

  const items = [
    { name: 'IT Care, per user per month', unit: 'user', unitPrice: 450_000, division: 'Managed Services', revenueAccount: '4000' },
    { name: 'IT Care Plus, per user per month', unit: 'user', unitPrice: 700_000, division: 'Managed Services', revenueAccount: '4000' },
    { name: 'Fractional IT, Essential', unit: 'month', unitPrice: 7_500_000, division: 'Managed Services', revenueAccount: '4000' },
    { name: 'vCISO Advisory, 16 hours', unit: 'month', unitPrice: 15_000_000, division: 'Cybersecurity', revenueAccount: '4000' },
    { name: 'Senior consultant', unit: 'hour', unitPrice: 1_000_000, division: 'Technology', revenueAccount: '4020' },
    { name: 'Website design and build', unitPrice: 35_000_000, division: 'Digital', revenueAccount: '4010' },
    { name: 'Security awareness training', unit: 'session', unitPrice: 6_000_000, division: 'Cybersecurity', revenueAccount: '4040' },
    { name: 'Workflow automation build', unitPrice: 25_000_000, division: 'Automation & AI', revenueAccount: '4010' },
  ];
  for (const i of items) await asOwner((sql, a) => createCatalogueItem(sql, deps, a, i));

  // ------------------------------------------------------------------ clients

  const clientList: (ClientInput & { key: string })[] = [
    { key: 'kilima', name: 'Kilima Logistics Ltd', kraPin: 'P051190001K', joinedYear: 2019, paymentTermsDays: 30, withholdsIncomeTax: true, email: 'accounts@kilima.example', contactName: 'Grace Wambui', defaultDivision: 'Managed Services', address: 'Mombasa Road, Nairobi' },
    { key: 'simba', name: 'Simba Ridge Hotels Ltd', kraPin: 'P051190002L', joinedYear: 2020, paymentTermsDays: 14, withholdsIncomeTax: true, email: 'finance@simbaridge.example', defaultDivision: 'Managed Services', address: 'Nanyuki' },
    { key: 'nyota', name: 'Nyota Microfinance Bank', kraPin: 'P051190003M', joinedYear: 2021, paymentTermsDays: 30, withholdsIncomeTax: true, withholdsVat: true, email: 'ap@nyota.example', contactName: 'Peter Kamau', defaultDivision: 'Cybersecurity', address: 'Upper Hill, Nairobi' },
    { key: 'mto', name: 'Mto Water Services Company', kraPin: 'P051190004N', joinedYear: 2022, paymentTermsDays: 45, withholdsIncomeTax: true, withholdsVat: true, email: 'procurement@mtowater.example', defaultDivision: 'Managed Services', address: 'Kisumu' },
    { key: 'baraka', name: 'Baraka Health Clinics', kraPin: 'P051190005P', joinedYear: 2023, paymentTermsDays: 30, email: 'admin@barakahealth.example', defaultDivision: 'Automation & AI' },
    { key: 'jua', name: 'Jua Solar Kenya Ltd', kraPin: 'P051190006Q', joinedYear: 2024, paymentTermsDays: 14, withholdsIncomeTax: true, email: 'accounts@juasolar.example', defaultDivision: 'Digital' },
    { key: 'kijani', name: 'Kijani Agro Ltd', kraPin: 'P051190007R', joinedYear: 2024, paymentTermsDays: 30, withholdsIncomeTax: true, email: 'finance@kijaniagro.example', defaultDivision: 'Cybersecurity' },
    { key: 'amani', name: 'Amani Schools Trust', kraPin: 'P051190008S', joinedYear: 2025, paymentTermsDays: 30, email: 'bursar@amanischools.example', defaultDivision: 'Cybersecurity' },
    { key: 'harbour', name: 'Harbour Freight Ltd', country: 'GB', taxId: 'GB 123 4567 89', joinedYear: 2025, paymentTermsDays: 30, email: 'payables@harbourfreight.example', defaultDivision: 'Technology', address: 'Southampton, United Kingdom' },
    { key: 'pwani', name: 'Pwani Fresh Exports', kraPin: 'P051190009T', paymentTermsDays: 14, email: 'office@pwanifresh.example', defaultDivision: 'Digital' },
    { key: 'tausi', name: 'Tausi Fashion House', kraPin: 'A051190010U', paymentTermsDays: 7, email: 'hello@tausi.example', defaultDivision: 'Digital' },
    { key: 'zuri', name: 'Zuri Dental Studio', kraPin: 'P051190011V', paymentTermsDays: 30, withholdsIncomeTax: true, email: 'accounts@zuridental.example', defaultDivision: 'Managed Services' },
  ];
  const client: Record<string, { id: string; withholdsIncomeTax: boolean; withholdsVat: boolean }> = {};
  for (const { key, ...c } of clientList) {
    const made = await asOwner((sql, a) => createClient(sql, deps, a, c));
    client[key] = { id: made.id, withholdsIncomeTax: made.withholdsIncomeTax, withholdsVat: made.withholdsVat };
  }

  // ---------------------------------------------------------- the last six months

  const monthStart = (back: number) => {
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, 1));
    return d.toISOString().slice(0, 10);
  };
  const day = (back: number, d: number) => {
    const s = addDays(monthStart(back), d - 1);
    return s > today ? today : s;
  };
  const monthEnd = (back: number) => addDays(monthStart(back - 1), -1);
  const label = (back: number) => new Date(`${monthStart(back)}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  // Opening balances, the day before the first sample month.
  const opening = addDays(monthStart(5), -1);
  await asOwner((sql, a) => postJournal(sql, deps, a, {
    date: opening, memo: 'Opening balances (sample)',
    lines: [
      { account: '1010', debit: 350_000_000 }, { account: '1020', debit: 25_000_000 }, { account: '1500', debit: 180_000_000 },
      { account: '3000', credit: 10_000_000 }, { account: '3100', credit: 545_000_000 },
    ],
  }));

  type Line = { description: string; quantity?: number; rate: number; vat: 'standard' | 'zero'; account?: string; division: string };
  interface Plan { client: string; back: number; day: number; lines: Line[]; pay?: { after: number; channel: 'bank' | 'mpesa'; part?: number } }

  const retainer = (c: string, what: string, qty: number, rate: number, division: string, pay?: Plan['pay']) =>
    (back: number): Plan => ({ client: c, back, day: 1, lines: [{ description: `${what} · ${label(back)}`, quantity: qty, rate, vat: 'standard', division }], ...(pay ? { pay } : {}) });

  const plans: Plan[] = [];
  for (let back = 5; back >= 0; back--) {
    const settled = back >= 2;
    plans.push(retainer('kilima', 'IT Care, per user per month', 18, 450_000, 'Managed Services', back >= 1 ? { after: 26, channel: 'bank' } : undefined)(back));
    plans.push(retainer('nyota', 'vCISO Advisory, 16 hours', 1, 15_000_000, 'Cybersecurity', back >= 1 ? { after: 21, channel: 'bank' } : undefined)(back));
    plans.push(retainer('simba', 'Fractional IT, Essential', 1, 7_500_000, 'Managed Services', settled ? { after: 10, channel: 'mpesa' } : undefined)(back));
    // Mto pays slowly: two months running are overdue.
    plans.push(retainer('mto', 'IT Care Plus, per user per month', 25, 700_000, 'Managed Services', back >= 4 ? { after: 50, channel: 'bank' } : undefined)(back));
    if (back <= 3) plans.push(retainer('zuri', 'IT Care, per user per month', 6, 450_000, 'Managed Services', back >= 1 ? { after: 20, channel: 'mpesa' } : undefined)(back));
  }
  plans.push(
    { client: 'jua', back: 5, day: 12, lines: [{ description: 'Website design and build, milestone 1 of 2: design', rate: 17_500_000, vat: 'standard', account: '4010', division: 'Digital' }], pay: { after: 12, channel: 'bank' } },
    { client: 'jua', back: 3, day: 18, lines: [{ description: 'Website design and build, milestone 2 of 2: build and launch', rate: 17_500_000, vat: 'standard', account: '4010', division: 'Digital' }], pay: { after: 15, channel: 'bank' } },
    { client: 'baraka', back: 4, day: 8, lines: [{ description: 'Workflow automation build: patient booking and SMS reminders', rate: 25_000_000, vat: 'standard', account: '4010', division: 'Automation & AI' }], pay: { after: 20, channel: 'mpesa' } },
    { client: 'kijani', back: 3, day: 5, lines: [{ description: 'Security review: network, email and cloud', rate: 12_000_000, vat: 'standard', division: 'Cybersecurity' }], pay: { after: 30, channel: 'bank' } },
    { client: 'amani', back: 2, day: 14, lines: [{ description: 'Security awareness training for staff', quantity: 3, rate: 6_000_000, vat: 'standard', account: '4040', division: 'Cybersecurity' }], pay: { after: 25, channel: 'bank', part: 0.5 } },
    { client: 'harbour', back: 2, day: 20, lines: [{ description: 'Senior consultant: freight tracking integration (exported service)', quantity: 32, rate: 1_000_000, vat: 'zero', account: '4020', division: 'Technology' }], pay: { after: 28, channel: 'bank' } },
    { client: 'pwani', back: 1, day: 9, lines: [{ description: 'Website design and build, deposit (50%)', rate: 14_000_000, vat: 'standard', account: '4010', division: 'Digital' }], pay: { after: 3, channel: 'mpesa' } },
    { client: 'tausi', back: 0, day: 3, lines: [
      { description: 'Online shop: design and set-up', rate: 9_000_000, vat: 'standard', account: '4010', division: 'Digital' },
      { description: 'Product photography retouching', quantity: 40, rate: 50_000, vat: 'standard', account: '4010', division: 'Digital' },
    ] },
    { client: 'baraka', back: 0, day: 10, lines: [{ description: 'Automation support and changes', quantity: 6, rate: 1_000_000, vat: 'standard', account: '4020', division: 'Automation & AI' }] },
  );
  plans.sort((a, b) => day(a.back, a.day).localeCompare(day(b.back, b.day)));

  let mpesa = 0;
  for (const p of plans) {
    const issueDate = day(p.back, p.day);
    const inv = await asOwner((sql, a) => createInvoice(sql, deps, a, { clientId: client[p.client]!.id, issueDate, lines: p.lines.map(({ account, ...l }) => ({ ...l, ...(account ? { account } : {}) })) }));
    if (!p.pay) continue;
    const payDate = addDays(issueDate, p.pay.after);
    if (payDate > today) continue;
    const c = client[p.client]!;
    const pack = rulesFor(issueDate);
    let amount = inv.gross;
    if (p.pay.part) amount = Math.round(inv.gross * p.pay.part);
    else {
      if (c.withholdsIncomeTax) amount -= applyRate(inv.net, pack.withholdingIncomeTax.professionalResident);
      if (c.withholdsVat && inv.vat > 0) amount -= applyRate(inv.net, pack.withholdingVat);
    }
    const reference = p.pay.channel === 'mpesa' ? `S${String(++mpesa).padStart(3, '0')}${p.client.slice(0, 3).toUpperCase()}${issueDate.slice(5, 7)}X` : `FT${issueDate.replace(/-/g, '').slice(2)}${p.client.slice(0, 2).toUpperCase()}`;
    await asOwner((sql, a) => recordReceipt(sql, deps, a, inv.id, { date: payDate, channel: p.pay!.channel, amount, reference, requestKey: randomUUID() }));
  }

  // --------------------------------------------------------- costs and journals

  for (let back = 5; back >= 0; back--) {
    const pay = day(back, 28);
    if (pay > today) continue;
    await asOwner((sql, a) => postJournal(sql, deps, a, {
      date: pay, memo: `Salaries and running costs, ${label(back)}`,
      lines: [
        { account: '6000', debit: 32_000_000 }, { account: '6100', debit: 9_000_000 }, { account: '5020', debit: 4_500_000, division: 'Managed Services' },
        { account: '6120', debit: 1_200_000 }, { account: '6200', debit: 2_500_000 }, { account: '1010', credit: 49_200_000 },
      ],
    }));
  }
  // The accountant's month-end entries: depreciation posts straight away; bank charges wait for the owner.
  for (let back = 5; back >= 1; back--) {
    await as(accountantId, (sql, a) => postJournal(sql, deps, a, {
      date: monthEnd(back), memo: `Depreciation, ${label(back)}`,
      lines: [{ account: '6700', debit: 5_000_000 }, { account: '1505', credit: 5_000_000 }],
    }));
  }
  await as(accountantId, (sql, a) => postJournal(sql, deps, a, {
    date: day(0, 25) > today ? today : day(0, 25), memo: 'Bank charges, KCB statement',
    lines: [{ account: '6310', debit: 340_000 }, { account: '1010', credit: 340_000 }],
  }));

  // Last month reviewed in part, and the books locked up to two months ago.
  for (const code of ['1010', '1020', '1100']) {
    await as(accountantId, (sql, a) => reviewAccount(sql, a, { periodEnd: monthEnd(1), code, note: code === '1010' ? 'Agrees to KCB statement' : null }));
  }
  await asOwner((sql, a) => lockPeriod(sql, deps, a, { through: monthEnd(2) }));

  return { companyId: ids.company, clients: clientList.length, invoices: plans.length };
}

// ------------------------------------------------ quotes, credit notes, sharing

/**
 * Quotes in every state, two credit notes, withholding certificates, links clients have opened and
 * a pending invitation. Runs once per sample company; safe to call on one made before these existed.
 */
export async function addSalesSamples(ctx: SeedContext): Promise<boolean> {
  const { pg, deps, owner, today, companyId } = ctx;
  const run = actIn(ctx);
  const own = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => run(owner.id, fn);
  const { rows: q } = await pg.query<{ n: number }>(`select count(*)::int as n from quotes where company_id = $1::uuid`, [companyId]);
  if (q[0]!.n > 0) return false;

  const clients = await own(async (sql) => (await sql.query<{ id: string; code: string; name: string }>(`select id, code, name from clients`)).rows);
  const byName = (part: string) => clients.find((c) => c.name.toLowerCase().includes(part))!;
  const { rows: acc } = await pg.query<{ id: string }>(`select id from users where email = 'wanjiku.mwangi@sample.axyon.test'`);
  const accountant = acc[0]?.id ?? owner.id;
  const back = (days: number) => addDays(today, -days);
  const line = (description: string, rate: number, division: string, quantity = 1, account = '4010') => ({ description, quantity, rate, vat: 'standard' as const, account, division });
  const publicRun = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_public', {}, fn);

  // Open, sent on WhatsApp and opened three times.
  const pwani = await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('pwani').id, issueDate: back(12), validDays: 30, lines: [line('Website phase 2: online shop with M-Pesa checkout', 38_000_000, 'Digital'), line('Product catalogue set-up, 120 items', 6_500_000, 'Digital')] }));
  const pwaniLink = await own((sql, a) => getOrCreateLink(sql, deps, a, 'quote', pwani.id));
  await own((sql, a) => recordShared(sql, a, 'quote', pwani.id, 'whatsapp'));
  for (let i = 0; i < 3; i++) await publicRun((sql) => publicDocument(sql, pwaniLink.token, true));

  // Accepted by the client from their link, not invoiced yet.
  const kijani = await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('kijani').id, issueDate: back(20), validDays: 30, lines: [line('Managed security monitoring, 12 months', 2_400_000, 'Cybersecurity', 12, '4000')] }));
  const kijaniLink = await own((sql, a) => getOrCreateLink(sql, deps, a, 'quote', kijani.id));
  await own((sql, a) => recordShared(sql, a, 'quote', kijani.id, 'email'));
  await publicRun((sql) => publicDocument(sql, kijaniLink.token, true));
  await publicRun((sql) => publicRespondQuote(sql, kijaniLink.token, { accept: true, name: 'Grace Njeri', role: 'Head of Finance', authorised: true }, { ip: '197.232.0.10', userAgent: 'Sample data' }));

  // Accepted by phone and turned into an invoice.
  const jua = await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('jua').id, issueDate: back(16), validDays: 30, lines: [line('Website care plan, monthly', 3_500_000, 'Digital', 3, '4000')] }));
  await own((sql, a) => respondToQuote(sql, deps, a, jua.id, { accept: true, name: 'Daniel Kariuki' }));
  await own((sql, a) => convertQuote(sql, deps, a, jua.id, { issueDate: back(5) }));

  // Declined, and one left to expire.
  const harbour = await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('harbour').id, issueDate: back(25), validDays: 30, lines: [line('Fleet dashboard prototype', 21_000_000, 'Technology')] }));
  await own((sql, a) => respondToQuote(sql, deps, a, harbour.id, { accept: false, name: 'Operations team' }));
  await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('amani').id, issueDate: back(30), validDays: 14, lines: [line('Phishing simulation programme, 6 months', 1_800_000, 'Cybersecurity', 6, '4040')] }));

  // Fresh, not sent yet.
  await own((sql, a) => createQuote(sql, deps, a, { clientId: byName('tausi').id, issueDate: back(1), validDays: 14, lines: [line('Online shop care, monthly', 2_200_000, 'Digital', 1, '4000'), line('Product photo retouching, per image', 50_000, 'Digital', 60)] }));

  // Credit notes: two users dropped from Mto's latest month; Baraka's support hours cancelled.
  const open = await own(async (sql) => (await sql.query<{ id: string; client: string; gross: string }>(
    `select id, client, gross_minor::text as gross from invoices where status = 'issued' order by issue_date desc`,
  )).rows);
  const mto = open.find((i) => i.client.toLowerCase().includes('mto'));
  if (mto) await own((sql, a) => createCreditNote(sql, deps, a, mto.id, { date: today, reason: 'Two users left the IT Care Plus plan on the 1st', lines: [{ line: 0, net: 1_400_000 }] }));
  const baraka = open.find((i) => i.client.toLowerCase().includes('baraka'));
  if (baraka) {
    await own((sql, a) => createCreditNote(sql, deps, a, baraka.id, { date: today, reason: 'Support hours were already covered by the build warranty', full: true }));
  }

  // Share a few invoices so their timelines and view counts show.
  for (const inv of open.slice(0, 3)) {
    const link = await own((sql, a) => getOrCreateLink(sql, deps, a, 'invoice', inv.id));
    await own((sql, a) => recordShared(sql, a, 'invoice', inv.id, 'whatsapp'));
    await publicRun((sql) => publicDocument(sql, link.token, true));
  }

  // Withholding certificates: the older ones are in; the last two months still to collect.
  const waiting = await own(async (sql) => (await sql.query<{ id: string; receipt_date: string }>(
    `select r.id, r.receipt_date::text as receipt_date from receipts r where r.withheld_income_tax_minor > 0 and r.receipt_date < $1::date and r.reversed_at is null order by r.receipt_date`,
    [back(60)],
  )).rows);
  let n = 0;
  for (const r of waiting) {
    await run(accountant, (sql, a) => recordCertificate(sql, deps, a, r.id, { number: `KRAWHT${String(2610000 + ++n)}`, date: today }));
  }

  // Someone invited and not joined yet.
  const roles = await own(async (sql) => (await sql.query<{ id: string; name: string }>(`select id, name from roles`)).rows);
  await own((sql, a) => invite(sql, deps, a, { email: 'achieng.odhiambo@sample.axyon.test', roleId: roles.find((r) => r.name === 'Viewer')!.id }));
  return true;
}

// ------------------------------------------------- suppliers, bills, payments

/**
 * Money out: RADD's usual suppliers and three months of their bills (most paid, two due this
 * week, one overdue). While online payments are on here (dev:seed has them on unless
 * AXYON_ONLINE_PAYMENTS=off), they are switched on with demo test keys: on a local dev server they
 * use the built-in demo of Paystack and M-Pesa; replace them with real test keys to use the
 * providers' sandboxes.
 */
export async function addSpendSamples(ctx: SeedContext): Promise<boolean> {
  const { pg, deps, owner, today, companyId } = ctx;
  const run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => actIn(ctx)(owner.id, fn);
  const { rows: n } = await pg.query<{ n: number }>(`select count(*)::int as n from suppliers where company_id = $1::uuid`, [companyId]);
  if (n[0]!.n > 0) return false;
  // Never before the locked period: the sample's books are closed through two months ago.
  const { rows: lock } = await pg.query<{ d: string | null }>(`select locked_through::text as d from period_locks where company_id = $1::uuid`, [companyId]);
  const earliest = lock[0]?.d ? addDays(lock[0].d, 1) : '1990-01-01';
  const back = (days: number) => { const d = addDays(today, -days); return d < earliest ? earliest : d; };
  const S = async (input: Parameters<typeof createSupplier>[3]) => run((sql, a) => createSupplier(sql, deps, a, input));
  const landlord = await S({ name: 'Westlands Business Towers Ltd', kraPin: 'P051223344A', defaultAccount: '6100', paymentTermsDays: 7, email: 'accounts@wbt.co.ke' });
  const fibre = await S({ name: 'Safaricom PLC', kraPin: 'P051123456B', defaultAccount: '6120', paymentTermsDays: 14 });
  const power = await S({ name: 'Kenya Power and Lighting Company', kraPin: 'P051098765C', defaultAccount: '6110', paymentTermsDays: 14 });
  const designer = await S({ name: 'Kazi Creative Studio', kraPin: 'P051556677D', whtCategory: 'professional', defaultAccount: '5010', paymentTermsDays: 14, contactName: 'Achieng Otieno' });
  const licences = await S({ name: 'Dynamics Cloud Distributors', kraPin: 'P051667788E', defaultAccount: '5020', paymentTermsDays: 30 });
  const auditor = await S({ name: 'Mwangi and Partners CPA', kraPin: 'P051778899F', whtCategory: 'professional', defaultAccount: '6300', paymentTermsDays: 30 });
  const informal = await S({ name: 'Jua Kali Furniture Works', defaultAccount: '1510', paymentTermsDays: 0 });

  const bill = (supplier: { id: string }, daysAgo: number, ref: string, lines: { description: string; net: number; vat?: 'standard' | 'exempt' | 'zero'; account?: string; division?: string }[], etims = true) =>
    run((sql, a) => createBill(sql, deps, a, {
      supplierId: supplier.id, billDate: back(daysAgo), supplierReference: ref,
      ...(etims ? { etimsInvoiceNumber: `KRAETIMS${ref.replace(/[^A-Z0-9]/gi, '')}` } : {}),
      lines: lines.map((l) => ({ description: l.description, net: l.net, vat: l.vat ?? 'standard', ...(l.account ? { account: l.account } : {}), ...(l.division ? { division: l.division } : {}) })),
    }));
  const pay = (b: { id: string; billDate: string }, daysAfter: number, channel: 'bank' | 'mpesa', reference: string) =>
    run((sql, a) => payBill(sql, deps, a, b.id, { date: addDays(b.billDate, daysAfter) > today ? today : addDays(b.billDate, daysAfter), channel, reference }));

  const months = [55, 28, 2];
  for (const [i, d] of months.entries()) {
    const rent = await bill(landlord, d, `WBT-${String(2610 + i)}`, [{ description: 'Office rent, suite 4B', net: 9_500_000 }, { description: 'Service charge', net: 1_200_000 }]);
    if (i < 2) await pay(rent, 3, 'bank', `FT26${String(1000 + i * 7)}RENT`);
    const net = await bill(fibre, d + 5, `SAF-${String(88210 + i)}`, [{ description: 'Business fibre 100 Mbps', net: 1_400_000 }, { description: 'Staff mobile bundles', net: 600_000 }]);
    if (i < 2) await pay(net, 6, 'mpesa', `SK${String.fromCharCode(65 + i)}7FIBRE0${i}`);
    const kplc = await bill(power, d + 3, `KPLC-${String(55120 + i)}`, [{ description: 'Electricity, postpaid', net: 1_850_000 }]);
    if (i < 2) await pay(kplc, 8, 'mpesa', `SK${String.fromCharCode(70 + i)}9KPLC00${i}`);
  }
  // Freelance design: 5% withholding tax kept back when paid.
  const d1 = await bill(designer, 40, 'KCS-031', [{ description: 'Pwani Hotels brand illustrations', net: 12_000_000, division: 'Digital' }], false);
  await pay(d1, 10, 'bank', 'FT26KAZI031');
  await bill(designer, 12, 'KCS-036', [{ description: 'Website hero animations, Tausi Fashion', net: 8_500_000, division: 'Digital' }]);
  // Licences resold to clients (cost of sales), and the auditor.
  const lic = await bill(licences, 45, 'DCD-7781', [{ description: 'Microsoft 365 Business Premium, 40 seats', net: 26_400_000, division: 'Managed Services' }]);
  await pay(lic, 20, 'bank', 'FT26DCD7781');
  await bill(licences, 20, 'DCD-7840', [{ description: 'Microsoft 365 Business Premium, 42 seats', net: 27_720_000, division: 'Managed Services' }]);
  await bill(auditor, 50, 'MP-2026-118', [{ description: 'Interim audit, half year', net: 15_000_000 }]);
  // Bought without an eTIMS invoice: flagged, VAT stays in the cost.
  const desk = await bill(informal, 25, 'JK-118', [{ description: 'Two office desks', net: 3_200_000, vat: 'exempt' }], false);
  await pay(desk, 0, 'mpesa', 'SKJ1DESK01');

  // Online payments in demo mode (test keys; replace with your own to use the real sandboxes). Keys
  // can't be saved while online payments are off here (AXYON_ONLINE_PAYMENTS=off).
  if (deps.onlinePayments) {
    await run((sql, a) => updatePaystack(sql, deps, a, { publicKey: 'pk_test_axyondemo000000', secretKey: 'sk_test_axyondemo000000', enabled: true })); // gitleaks:allow (made-up test key)
    await run((sql, a) => updateMpesa(sql, deps, a, { enabled: true, live: false, type: 'paybill', shortcode: '174379', consumerKey: 'demo-consumer-key', consumerSecret: 'demo-consumer-secret', passkey: 'demo-passkey-sandbox' }));
  }
  return true;
}

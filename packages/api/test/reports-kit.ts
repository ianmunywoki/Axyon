import { randomUUID } from 'node:crypto';
import type { Client, Kit } from './gate2-kit.js';
import { line, member, onboard } from './gate2-kit.js';

/** What the report builder's tests need of a kit: the same on the embedded database and on a real PostgreSQL. */
export type ReportKit = Pick<Kit, 'app' | 'clock' | 'deps'> & { pg: { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> } };
export type Company = Awaited<ReturnType<typeof onboard>>;
export const TODAY = '2026-12-10';

const ok = <T extends { status: number; body: unknown }>(r: T): T => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};

/**
 * A company with some of everything the views read: invoices (one paid in part, one credited in a later
 * month, one with two divisions, one brought in from earlier books), a payment with tax kept back and more
 * than was owed, one taken back, bills paid and not, a colleague's claim, journals.
 */
export async function trade(kit: ReportKit, email: string, name: string, scale = 1) {
  const o = await onboard(kit as Kit, email, name);
  const { c, base } = o;
  const domain = email.split('@')[1]!;
  const clinic = ok(await c.post(`${base}/clients`, { name: `${name} Clinic`, kraPin: 'P051400012B', withholdsIncomeTax: true })).body.id as string;
  const school = ok(await c.post(`${base}/clients`, { name: `${name} School`, kraPin: 'P051400013C' })).body.id as string;
  const invoice = async (clientId: string, issueDate: string, lines: object[]) => ok(await c.post(`${base}/invoices`, { clientId, issueDate, termsDays: 14, lines })).body as { id: string; number: string };
  const pay = (id: string, date: string, amount: number, reference: string, more: object = {}) => c.post(`${base}/invoices/${id}/receipts`, { date, channel: 'bank', amount, reference, requestKey: randomUUID(), ...more });

  const one = await invoice(clinic, '2026-10-05', [line('Support', 10_000_000 * scale)]);
  const two = await invoice(clinic, '2026-11-03', [{ ...line('Website', 5_000_000 * scale), division: 'Digital' }, { ...line('Firewall', 3_000_000 * scale), division: 'Cybersecurity', vat: 'exempt' }]);
  const three = await invoice(school, '2026-12-01', [line('Training', 2_000_000 * scale)]);
  ok(await pay(one.id, '2026-10-20', 11_100_000 * scale, 'FT1001'));
  ok(await pay(two.id, '2026-11-20', 4_000_000 * scale, 'FT1002'));
  ok(await pay(three.id, '2026-12-03', 1_000_000 * scale, 'FT1003'));
  const { rows: r } = await kit.pg.query<{ id: string }>(`select id from receipts where company_id = $1 and invoice_id = $2`, [o.companyId, three.id]);
  ok(await c.post(`${base}/receipts/${r[0]!.id}/reversal`, { reason: 'Typed against the wrong invoice' }));
  ok(await c.post(`${base}/invoices/${two.id}/credit-notes`, { date: '2026-12-04', reason: 'Scope reduced', lines: [{ line: 0, net: 1_000_000 * scale }] }));

  const landlord = ok(await c.post(`${base}/suppliers`, { name: `${name} Towers`, kraPin: 'P051112224K', defaultAccount: '6100' })).body.id as string;
  const designer = ok(await c.post(`${base}/suppliers`, { name: `${name} Studio`, kraPin: 'P051112223K', whtCategory: 'professional', defaultAccount: '6300' })).body.id as string;
  ok(await c.post(`${base}/bills`, { supplierId: landlord, billDate: '2026-11-01', supplierReference: 'WT-1101', etimsInvoiceNumber: 'KRAMW0042026110100012', lines: [{ description: 'Rent', net: 4_000_000 * scale, vat: 'standard' }] }));
  ok(await c.post(`${base}/bills`, { supplierId: designer, billDate: '2026-12-02', supplierReference: 'KDS-77', etimsInvoiceNumber: 'KRAMW0042026120200013', lines: [{ description: 'Drawings', net: 1_000_000 * scale, vat: 'standard', division: 'Digital' }] }));

  const staff = await member(kit as Kit, o.companyId, `amina@${domain}`, 'Employee');
  const claim = ok(await staff.c.post(`${base}/claims`, { title: 'Taxi', lines: [{ date: '2026-12-05', description: 'Taxi', account: '6400', amount: 150_000 * scale }] })).body as { id: string };
  ok(await c.post(`${base}/claims/${claim.id}/decision`, { approve: true }));
  ok(await c.post(`${base}/claims/${claim.id}/payment`, { date: '2026-12-06', channel: 'bank' }));
  ok(await c.post(`${base}/journals`, { date: '2026-12-07', memo: 'Depreciation', lines: [{ account: '6700', debit: 70_000 * scale, division: 'Digital' }, { account: '1505', credit: 70_000 * scale }] }));

  // An invoice owed since the earlier books: owed here, and no sale of these.
  const code = (await kit.pg.query<{ code: string }>(`select code from clients where id = $1`, [school])).rows[0]!.code;
  const csv = `client_cl_number,invoice_number,issue_date,due_date,amount_owed,vat,currency,notes\n${code},OLD-7,2026-09-01,2026-09-30,${23_200 * scale}.00,${3_200 * scale}.00,KES,`;
  const p = ok(await c.post(`${base}/imports/invoices/preview`, { csv })).body as { fileHash: string; counts: { add: number; skip: number } };
  ok(await c.post(`${base}/imports/invoices/confirm`, { csv, fileHash: p.fileHash, expected: { add: p.counts.add, skip: p.counts.skip } }));

  return { ...o, clinic, school, landlord, designer, invoices: { one, two, three }, staff };
}

/** A person in a role of the company's own, holding exactly these grants. */
export async function holding(kit: ReportKit, companyId: string, domain: string, name: string, grants: readonly string[]): Promise<{ c: Client; id: string }> {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, $2) returning id`, [companyId, name]);
  for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, ...g.split(':')]);
  return member(kit as Kit, companyId, `${name.toLowerCase().replace(/\W+/g, '-')}@${domain}`, name);
}

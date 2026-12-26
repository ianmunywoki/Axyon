import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, seedSample } from '../src/sample/company.js';
import { actIn, type SeedContext } from '../src/sample/kit.js';
import { SecretBox } from '../src/security/crypto.js';
import { enterRate, setCurrency } from '../src/services/fx.js';
import { createCreditNote, createInvoice } from '../src/services/invoicing.js';
import { createQuote } from '../src/services/quotes.js';
import { getOrCreateLink } from '../src/services/sharing.js';
import { goldenReports } from './fx-golden-reports.js';
import { tickingDatabase } from './ticking-db.js';

// Part FX-2 over the sample company: what a client's link sends for a document in shillings is what it sent
// before, byte for byte; and a dollar invoice moves the reports by its shillings and nothing else.

const TODAY = '2026-12-17';
let pg: PGlite;
let ctx: SeedContext;
const own = <T>(fn: Parameters<ReturnType<typeof actIn>>[1]) => actIn(ctx)(ctx.owner.id, fn) as Promise<T>;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T06:00:00Z`), shouldAdvanceTime: true });
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@golden.test', 'Sample Owner') returning id`);
  const deps = defaultDeps(tickingDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true });
  await seedSample(pg, deps);
  ctx = { pg, deps, owner: { id: rows[0]!.id, email: 'owner@golden.test', name: 'Sample Owner' }, today: TODAY, companyId: (await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME])).rows[0]!.id };
}, 600_000);
afterAll(async () => {
  vi.useRealTimers();
  await pg?.close();
});

describe('a document in shillings', () => {
  it('public_document answers as 0026’s did, for every invoice, quote and credit note of the sample company', async () => {
    const old = readFileSync(new URL('../../db/migrations/0026_etims.sql', import.meta.url), 'utf8');
    const from = old.indexOf('create or replace function public_document(');
    await pg.exec(old.slice(from, old.indexOf('$$;', from) + 3).replace('public_document(', 'public_document_before('));
    const seen: Record<string, number> = {};
    for (const [type, table] of [['invoice', 'invoices'], ['quote', 'quotes'], ['credit_note', 'credit_notes']] as const) {
      const { rows } = await pg.query<{ id: string }>(`select id from ${table} where company_id = $1`, [ctx.companyId]);
      for (const { id } of rows) await own((sql, a) => getOrCreateLink(sql, ctx.deps, a, type, id));
      const { rows: links } = await pg.query<{ now: string; before: string }>(`select public_document(token_hash, false)::text as now, public_document_before(token_hash, false)::text as before from document_links where doc_type = $1 and revoked_at is null`, [type]);
      expect(links.filter((l) => l.now === null || l.now !== l.before)).toEqual([]);
      seen[type] = links.length;
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0);
  });
});

describe('the reports', () => {
  it('move by a dollar invoice’s shillings, and are back where they were once it is credited', async () => {
    await own(async (sql, a) => {
      await setCurrency(sql, ctx.deps, a, 'USD', { on: true });
      await enterRate(sql, ctx.deps, a, 'USD', { rate: '129.4567', date: TODAY, source: 'cbk' });
    });
    const { rows: [c] } = await pg.query<{ id: string }>(`select id from clients where company_id = $1 and archived_at is null order by code limit 1`, [ctx.companyId]);
    const before = await goldenReports(ctx);
    const body = { clientId: c!.id, issueDate: TODAY, currency: 'USD', lines: [{ description: 'Advice', quantity: 3, rate: 33_333, vat: 'standard' as const, account: '4010' }] };
    // A quote is in no report's shillings but "quotes", which none of these add up.
    await own((sql, a) => createQuote(sql, ctx.deps, a, body));
    const quoted = await goldenReports(ctx);
    for (const name of Object.keys(before)) expect(quoted[name] === before[name], name).toBe(true);
    const inv = await own<Awaited<ReturnType<typeof createInvoice>>>((sql, a) => createInvoice(sql, ctx.deps, a, body));
    const during = await goldenReports(ctx);
    const aged = (r: Record<string, string>) => JSON.parse(r.agedReceivables!) as { total: number; foreignTotal?: number };
    expect(aged(during).total - aged(before).total).toBe(inv.gross);
    expect(aged(during).foreignTotal).toBe(inv.foreign!.gross);
    expect(aged(before).foreignTotal).toBeUndefined();
    const vat = (r: Record<string, string>) => (JSON.parse(r.vat!) as { totals: { outputVat: number } }).totals.outputVat;
    expect(vat(during) - vat(before)).toBe(inv.vat);
    await own((sql, a) => createCreditNote(sql, ctx.deps, a, inv.id, { date: TODAY, reason: 'Cancelled', full: true }));
    const after = await goldenReports(ctx);
    for (const name of ['balanceSheet', 'agedReceivables', 'vat', 'profitCash']) expect(after[name] === before[name], name).toBe(true);
  }, 240_000);
});

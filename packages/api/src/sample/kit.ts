import type { PGlite } from '@electric-sql/pglite';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { expectedWithholding } from '../services/invoicing.js';
import { loadActor, type Actor } from '../services/permissions.js';
import { lockPeriod, unlockPeriod } from '../services/reports.js';
import { acceptAsSignedIn, invite } from '../services/team.js';
import { addDays } from '../services/validate.js';

// Shared by the sample-data top-ups (development only): who acts, the sample staff, finding a
// client by name, and dates counted from the seed's "today".

/** A reason the seed stops, said plainly to whoever ran it. Nothing was changed when it is thrown. */
export class SeedStop extends Error {}

export interface Owner { id: string; email: string; name: string }

export interface SeedContext {
  /** The local database as its superuser: used only to look things up and to add sample sign-ins. */
  pg: PGlite;
  deps: Deps;
  /** The company's owner. Every top-up acts as them unless a rule needs a second person. */
  owner: Owner;
  /** The seed's today in Kenya (deps.now()). */
  today: string;
  companyId: string;
  /** What the seed left out because it would have meant opening the locked books of a company it did not make. */
  leftLocked?: string[];
}

/** The seed is for development only: it refuses to run where NODE_ENV says production. */
export function assertSeedAllowed(env: Record<string, string | undefined> = process.env): void {
  if (env.NODE_ENV === 'production') throw new SeedStop('The sample-data seed is for development only, and NODE_ENV is production here. Nothing was changed.');
}

export type Act = <T>(userId: string, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** Run as a person inside the company, through the same services and row-level security the API uses. */
export const actIn = (ctx: SeedContext): Act => (userId, fn) =>
  ctx.deps.db.run('axyon_app', { companyId: ctx.companyId, userId }, async (sql) => fn(sql, await loadActor(sql, ctx.companyId, userId)));

/** How many rows a table holds for the company (a superuser count, to decide whether a top-up runs). */
export async function countFor(ctx: SeedContext, table: string, where = 'true', params: unknown[] = []): Promise<number> {
  const { rows } = await ctx.pg.query<{ n: number }>(`select count(*)::int as n from ${table} where company_id = $1::uuid and (${where})`, [ctx.companyId, ...params]);
  return rows[0]!.n;
}

/** A sample person's sign-in: no password, so it can never be used to sign in. */
export async function sampleUser(pg: PGlite, email: string, name: string): Promise<string> {
  const { rows } = await pg.query<{ id: string }>(
    `insert into users (email, display_name) values ($1, $2) on conflict (email) do update set display_name = excluded.display_name returning id`,
    [email, name],
  );
  return rows[0]!.id;
}

/** RADD's sample staff with a seat in the company. Invented people; their addresses can't receive mail. */
export const STAFF = {
  accountant: { email: 'wanjiku.mwangi@sample.axyon.test', name: 'Wanjiku Mwangi', role: 'Accountant' },
  hr: { email: 'njeri.kamau@sample.axyon.test', name: 'Njeri Kamau', role: 'HR' },
  kevin: { email: 'kevin.ochieng@sample.axyon.test', name: 'Kevin Ochieng', role: 'Employee' },
  mercy: { email: 'mercy.chebet@sample.axyon.test', name: 'Mercy Chebet', role: 'Employee' },
} as const;
export type StaffKey = keyof typeof STAFF;

/**
 * Make sure a sample staff member is an active member of the company, and return their user id.
 * They join the way anyone does: the owner invites them with a role and the invitation is accepted
 * for their (password-less) account. The one-time link never leaves this process.
 */
export async function ensureStaff(ctx: SeedContext, key: StaffKey): Promise<string> {
  const s = STAFF[key];
  const id = await sampleUser(ctx.pg, s.email, s.name);
  const { rows } = await ctx.pg.query<{ status: string }>(`select status from memberships where company_id = $1::uuid and user_id = $2::uuid`, [ctx.companyId, id]);
  if (rows[0]?.status === 'active') return id;
  const { rows: role } = await ctx.pg.query<{ id: string }>(
    `select id from roles where company_id = $1::uuid and name = $2 order by is_system desc limit 1`,
    [ctx.companyId, s.role],
  );
  if (!role[0]) throw new SeedStop(`The company has no role called ${s.role}, which the sample staff need. Nothing more was added.`);
  const inv = await actIn(ctx)(ctx.owner.id, (sql, a) => invite(sql, ctx.deps, a, { email: s.email, roleId: role[0]!.id }));
  await acceptAsSignedIn(ctx.deps, inv.token, { id, email: s.email });
  return id;
}

export interface ClientRef { id: string; code: string; name: string; kraPin: string | null; country: string }

/** The company's clients, oldest first. */
export async function clientsOf(ctx: SeedContext): Promise<ClientRef[]> {
  const { rows } = await ctx.pg.query<{ id: string; code: string; name: string; kra_pin: string | null; country: string }>(
    `select id, code, name, kra_pin, country from clients where company_id = $1::uuid and archived_at is null order by created_at, code`,
    [ctx.companyId],
  );
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, kraPin: r.kra_pin, country: r.country }));
}

/**
 * A client by part of its name (the sample company's own clients), or else a Kenyan client picked
 * by position, so the top-ups also work in a company whose clients have other names.
 */
export function clientPicker(list: ClientRef[]) {
  const kenyan = list.filter((c) => c.country === 'KE');
  const pool = kenyan.length ? kenyan : list;
  return (part: string, fallback: number): ClientRef => {
    const hit = list.find((c) => c.name.toLowerCase().includes(part.toLowerCase()));
    return hit ?? pool[fallback % pool.length]!;
  };
}

/** The last day of the locked books, or null when nothing is locked. */
export async function lockedThrough(ctx: SeedContext): Promise<string | null> {
  const { rows } = await ctx.pg.query<{ d: string }>(`select locked_through::text as d from period_locks where company_id = $1::uuid`, [ctx.companyId]);
  return rows[0]?.d ?? null;
}

/**
 * Whether the seed itself made this company: its creation record, the first `company.created`
 * entry in its audit log, carries the seed's mark (`sample: true`, written by createSampleCompany
 * and by nothing else). A company made by signing up, or by provisioning, never has it, whatever
 * it is called and whatever name the seed is pointed at.
 */
export async function madeBySeed(ctx: SeedContext): Promise<boolean> {
  const { rows } = await ctx.pg.query<{ sample: boolean | null }>(
    `select (detail->>'sample')::boolean as sample from audit_log where company_id = $1::uuid and action = 'company.created' order by id limit 1`, [ctx.companyId]);
  return rows[0]?.sample === true;
}

/**
 * Open the books back to just before `from`, do `work`, and lock them again to the day they were
 * locked to, whatever `work` did. If the books aren't locked that far, `work` simply runs.
 *
 * Reopening books is the one thing the seed does that matters to a real company, so it is checked
 * here, at the moment it would happen: never where NODE_ENV says production, and only for a
 * company the seed made itself (madeBySeed). For any other company the books stay locked, `work`
 * is not run, `what` is noted in `ctx.leftLocked`, and the answer is false. Naming a real company
 * in AXYON_SEED_COMPANY tops it up with what fits in its open months, and nothing else.
 * Both steps are in the sample company's audit log, with the reason.
 */
export async function withBooksReopened(ctx: SeedContext, from: string, reason: string, what: string, work: () => Promise<void>): Promise<boolean> {
  const lock = await lockedThrough(ctx);
  if (!lock || lock < from) {
    await work();
    return true;
  }
  assertSeedAllowed();
  if (!(await madeBySeed(ctx))) {
    (ctx.leftLocked ??= []).push(what);
    return false;
  }
  const own = actIn(ctx);
  await own(ctx.owner.id, (sql, a) => unlockPeriod(sql, a, { through: addDays(from, -1), reason }));
  try {
    await work();
  } finally {
    await own(ctx.owner.id, (sql, a) => lockPeriod(sql, ctx.deps, a, { through: lock }));
  }
  return true;
}

/**
 * Keeps a date where anything can be posted: on or after the first open day, and not after today.
 * The sample's books are locked two months back, and a named company's may be locked later.
 */
export async function openDates(ctx: SeedContext) {
  const lock = await lockedThrough(ctx);
  const first = lock ? addDays(lock, 1) : '1990-01-01';
  return (d: string) => (d < first ? (first > ctx.today ? ctx.today : first) : d > ctx.today ? ctx.today : d);
}

/** Dates counted from the seed's today. */
export function datesFrom(today: string) {
  const back = (days: number) => addDays(today, -days);
  const ahead = (days: number) => addDays(today, days);
  const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
  /** The same day, or the Monday after a weekend. */
  const weekdayOn = (d: string) => (dow(d) === 6 ? addDays(d, 2) : dow(d) === 0 ? addDays(d, 1) : d);
  /** The same day, or the Friday before a weekend. */
  const weekdayBy = (d: string) => (dow(d) === 6 ? addDays(d, -1) : dow(d) === 0 ? addDays(d, -2) : d);
  /** YYYY-MM, `n` months from today's month. */
  const month = (n: number) => {
    const t = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1 + n;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
  };
  const monthStart = (ym: string) => `${ym}-01`;
  const monthEnd = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const monday = (d: string) => addDays(d, dow(d) === 0 ? -6 : 1 - dow(d));
  const min = (a: string, b: string) => (a < b ? a : b);
  const max = (a: string, b: string) => (a > b ? a : b);
  return { back, ahead, weekdayOn, weekdayBy, month, monthStart, monthEnd, monday, min, max };
}

/** What the client is expected to pay on an invoice nothing has been paid on yet: the total less the tax they keep back. */
export async function expectedPayment(ctx: SeedContext, invoiceId: string): Promise<number> {
  const { rows } = await ctx.pg.query<{ issue_date: string; net: string; vat: string; wht: boolean | null; whvat: boolean | null }>(
    `select issue_date::text as issue_date, net_minor::text as net, vat_minor::text as vat,
            (client_details->>'withholdsIncomeTax')::boolean as wht, (client_details->>'withholdsVat')::boolean as whvat
       from invoices where id = $1::uuid and company_id = $2::uuid`,
    [invoiceId, ctx.companyId],
  );
  const r = rows[0]!;
  return expectedWithholding(Number(r.net), Number(r.vat), r.issue_date, { withholdsIncomeTax: Boolean(r.wht), withholdsVat: Boolean(r.whvat) }).receive;
}

/** A made-up but well-formed reference: M-Pesa codes are ten letters and digits; bank transfers start FT. */
export const mpesaCode = (deps: Deps) => `S${deps.newId().replace(/-/g, '').slice(0, 9).toUpperCase()}`;
export const bankRef = (deps: Deps) => `FT${deps.newId().replace(/-/g, '').slice(0, 10).toUpperCase()}`;

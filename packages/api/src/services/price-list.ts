import type { MigrationClient } from '../migrator.js';
import type { ProvisionIo } from '../provision-run.js';

// Publishing the price list, and terms agreed with one company (`npm run plans`; part TB-1). It runs as the
// schema's owner, at a terminal, like a migration: the API's own login can't change a price. Amounts are
// typed in shillings, by Ian, in a file. Nothing here works one price out from another.

const PAID = [['starter', 'Starter'], ['growth', 'Growth'], ['business', 'Business']] as const;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** KES 10 billion: the database's own ceiling. */
const MOST_CENTS = 1_000_000_000_000;

export interface PriceItem { plan: string; yearlyMinor: number | null; monthlyMinor: number | null; seats: number | null; payrollPersonMinor: number; vatIncluded: boolean; effectiveFrom: string }
export interface AgreedTerms { company: string; plan: string; cycle: 'yearly' | 'monthly' | null; seats: number; priceMinor: number | null; discountBp: number | null; discountUntil: string | null }

export class PriceListProblem extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const kes = (cents: number) => `KES ${(cents / 100).toLocaleString('en-KE', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** What a file may hold, and a list of what is wrong with it. Every wrong thing at once, so it is put right in one go. */
class Reader {
  problems: string[] = [];
  only(o: Json, where: string, allowed: readonly string[]) {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) this.problems.push(`${where}: “${k}” isn’t something this file holds`);
  }
  shillings(v: unknown, what: string, least = 1): number {
    const cents = typeof v === 'number' ? Math.round(v * 100) : NaN;
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v * 100 - cents) > 1e-6 || cents < least || cents > MOST_CENTS) {
      this.problems.push(`${what}: ${v === null || v === undefined ? 'fill it in' : 'write an amount in shillings, as a number'}`);
      return 0;
    }
    return cents;
  }
  people(v: unknown, what: string): number {
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 10_000) {
      this.problems.push(`${what}: ${v === null || v === undefined ? 'fill it in' : 'write a whole number of people, 1 to 10,000'}`);
      return 0;
    }
    return v as number;
  }
  day(v: unknown, what: string): string {
    const ok = typeof v === 'string' && DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
    if (!ok) this.problems.push(`${what}: write a day like 2027-01-01`);
    return ok ? (v as string) : '';
  }
  done() {
    if (this.problems.length) throw new PriceListProblem(this.problems);
  }
}

const parse = (text: string): Json => {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new PriceListProblem(['The file isn’t valid JSON. Compare it with deploy/prices.example.json.']);
  }
  if (!isObject(v)) throw new PriceListProblem(['The file should hold one { … }. Compare it with deploy/prices.example.json.']);
  return v;
};

/** Reads a price list (deploy/prices.example.json). Every amount has to be there: the example, with its nulls, can't be published. */
export function readPriceList(text: string): PriceItem[] {
  const f = parse(text);
  const r = new Reader();
  r.only(f, 'The file', ['startsOn', 'vatIncluded', 'payrollPerPersonKes', 'plans']);
  const effectiveFrom = r.day(f.startsOn, 'startsOn');
  if (typeof f.vatIncluded !== 'boolean') r.problems.push('vatIncluded: say true (VAT is in these prices) or false (it is added on top)');
  const payrollPersonMinor = r.shillings(f.payrollPerPersonKes, 'payrollPerPersonKes', 0);
  const plans = isObject(f.plans) ? f.plans : {};
  if (!isObject(f.plans)) r.problems.push('plans: list Starter, Growth and Business');
  r.only(plans, 'plans', PAID.map(([code]) => code));
  const common = { payrollPersonMinor, vatIncluded: f.vatIncluded === true, effectiveFrom };
  const items: PriceItem[] = PAID.map(([code, name]) => {
    const p = isObject(plans[code]) ? plans[code] : {};
    r.only(p, name, ['yearlyKes', 'monthlyKes', 'people']);
    return { plan: code, yearlyMinor: r.shillings(p.yearlyKes, `${name}, for a year`), monthlyMinor: r.shillings(p.monthlyKes, `${name}, for a month`), seats: r.people(p.people, `${name}, people`), ...common };
  });
  r.done();
  // Enterprise has no price of its own: it is agreed with each company. It takes the list's price for payroll.
  return [...items, { plan: 'enterprise', yearlyMinor: null, monthlyMinor: null, seats: null, ...common }];
}

/** Terms agreed with one company. Its number of people has to be said: without it there would be no limit. */
export function readTerms(text: string): AgreedTerms {
  const f = parse(text);
  const r = new Reader();
  r.only(f, 'The file', ['companyId', 'plan', 'cycle', 'people', 'priceKes', 'discountPercent', 'discountUntil']);
  if (typeof f.companyId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(f.companyId)) r.problems.push('companyId: the company’s id, as it stands in the address after /c/');
  if (!['starter', 'growth', 'business', 'enterprise'].includes(f.plan as string)) r.problems.push('plan: starter, growth, business or enterprise');
  if (f.cycle !== 'yearly' && f.cycle !== 'monthly') r.problems.push('cycle: yearly or monthly');
  const seats = r.people(f.people, 'people');
  const priceMinor = f.priceKes === undefined || f.priceKes === null ? null : r.shillings(f.priceKes, 'priceKes', 0);
  if (priceMinor === null && f.plan === 'enterprise') r.problems.push('priceKes: Enterprise has no price of its own, so say what was agreed');
  const none = f.discountPercent === undefined || f.discountPercent === null;
  const bp = none ? null : typeof f.discountPercent === 'number' ? Math.round(f.discountPercent * 100) : NaN;
  if (bp !== null && !(bp >= 1 && bp <= 10_000)) r.problems.push('discountPercent: more than 0 and at most 100');
  if (none !== (f.discountUntil === undefined || f.discountUntil === null)) r.problems.push('discountPercent and discountUntil go together');
  const discountUntil = none ? null : r.day(f.discountUntil, 'discountUntil');
  r.done();
  return { company: f.companyId as string, plan: f.plan as string, cycle: f.cycle as 'yearly' | 'monthly', seats, priceMinor, discountBp: bp, discountUntil };
}

interface Live { code: string; yearly: string | null; monthly: string | null; seats: number | null; payroll: string; vat: boolean }

/** The whole list in words, with what each figure was before. This is what the person says "publish" to. */
export function listInWords(items: PriceItem[], live: Live[]): string[] {
  const out = [`From ${items[0]!.effectiveFrom}. VAT is ${items[0]!.vatIncluded ? 'in these prices' : 'added on top of these prices'}.`];
  for (const i of items) {
    const was = live.find((l) => l.code === i.plan);
    if (i.yearlyMinor === null || i.monthlyMinor === null) continue;
    const before = was?.yearly && was.monthly ? `   (now ${kes(Number(was.yearly))} a year, ${kes(Number(was.monthly))} a month, ${was.seats} people)` : '   (new)';
    out.push(`${PAID.find(([c]) => c === i.plan)![1]}: ${kes(i.yearlyMinor)} for a year, or ${kes(i.monthlyMinor)} for a month. ${i.seats} people.${before}`);
    // Nobody has to have meant it, but it is worth a second look.
    if (i.yearlyMinor > i.monthlyMinor * 12) out.push(`   Look again: a year costs more than twelve months of ${kes(i.monthlyMinor)}.`);
    if (i.yearlyMinor < i.monthlyMinor * 6) out.push(`   Look again: a year costs less than six months of ${kes(i.monthlyMinor)}. Is the year’s price for the whole year?`);
  }
  out.push('Enterprise: agreed with each company.');
  out.push(`Payroll: ${kes(items[0]!.payrollPersonMinor)} for each person paid, each month.${live[0] ? `   (now ${kes(Number(live[0].payroll))})` : ''}`);
  if (live[0] && live[0].vat !== items[0]!.vatIncluded) out.push(`   This changes VAT: today it is ${live[0].vat ? 'in the prices' : 'added on top'}.`);
  return out;
}

export interface PlansJob { kind: 'publish' | 'agree'; text: string; check: boolean }

/**
 * The command itself. Returns the exit code: 0 when it published (or, with --check, when the file is
 * right), 1 when nothing was changed. Tests pass a scripted `io` and their own database.
 */
export async function runPlans(io: ProvisionIo, client: MigrationClient, job: PlansJob): Promise<number> {
  if (!job.check && !io.interactive) {
    io.say('Run this yourself at a terminal: it shows the prices and asks before it publishes them. Nothing was changed.');
    return 1;
  }
  try {
    const live = (await client.query<Live & Record<string, unknown>>(`select code, yearly_minor::text as yearly, monthly_minor::text as monthly, seats, payroll_person_minor::text as payroll, vat_included as vat from live_plans()`)).rows as Live[];
    if (job.kind === 'publish') {
      const items = readPriceList(job.text);
      for (const line of listInWords(items, live)) io.say(line);
      io.say('');
      io.say('Companies already here keep the prices they chose. A published list is never edited: a mistake is put right by publishing the next one.');
      if (job.check) return io.say('The file is right. Nothing was published.'), 0;
      const by = await who(io, 'publish');
      if (!by) return 1;
      const n = await inOne(client, async () => Number((await client.query<{ n: number }>(`select publish_plans($1::jsonb, $2) as n`, [JSON.stringify(items), by])).rows[0]!.n));
      io.say(`Published: ${n} plans.`);
      return 0;
    }
    const t = readTerms(job.text);
    // Under forced row-level security even the owner of the schema sees a company only once it is set.
    const name = await inOne(client, async () => {
      await client.query(`select set_config('app.company_id', $1, true)`, [t.company]);
      return (await client.query<{ name: string }>(`select legal_name as name from companies where id = $1::uuid`, [t.company])).rows[0]?.name;
    });
    if (!name) throw new PriceListProblem(['There is no company with that id.']);
    io.say(`${name}: ${t.plan}, paid ${t.cycle}, for ${t.seats} people, ${t.priceMinor === null ? 'at the plan’s own price' : `at ${kes(t.priceMinor)} ${t.cycle === 'yearly' ? 'a year' : 'a month'}`}${t.discountBp ? `, less ${t.discountBp / 100}% until ${t.discountUntil}` : ''}.`);
    io.say('Its owner sees this on their Plan page and in their audit log.');
    if (job.check) return io.say('The file is right. Nothing was changed.'), 0;
    const by = await who(io, 'agree');
    if (!by) return 1;
    await inOne(client, () => client.query(`select agree_terms($1::uuid, $2::jsonb, $3)`, [t.company, JSON.stringify({ plan: t.plan, cycle: t.cycle, seats: t.seats, priceMinor: t.priceMinor, discountBp: t.discountBp, discountUntil: t.discountUntil }), by]));
    io.say('Agreed.');
    return 0;
  } catch (err) {
    const problems = err instanceof PriceListProblem ? err.problems : (err as { code?: string }).code === 'PPLAN' ? [(err as Error).message] : null;
    if (!problems) throw err;
    for (const p of problems) io.say(`  - ${p}`);
    io.say('Nothing was changed.');
    return 1;
  }
}

/** The name kept with it for good, and the word that does it. */
async function who(io: ProvisionIo, word: string): Promise<string | null> {
  const name = (await io.ask('Your full name, kept with this: ')).trim();
  if (name.length < 3 || name.length > 120) return io.say('A full name is needed. Nothing was changed.'), null;
  if ((await io.ask(`Type ${word} to go on, or anything else to stop: `)).trim() !== word) return io.say('Stopped. Nothing was changed.'), null;
  return name;
}

async function inOne<T>(client: MigrationClient, fn: () => Promise<T>): Promise<T> {
  await client.query('begin');
  try {
    const r = await fn();
    await client.query('commit');
    return r;
  } catch (err) {
    await client.query('rollback');
    throw err;
  }
}

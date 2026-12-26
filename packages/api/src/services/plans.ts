import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, unprocessable } from '../errors.js';
import type { JobSpec } from '../worker.js';
import type { Actor } from './permissions.js';

// Plans, seats, payroll use, and what a closed company may still do (migration `plans`, part TB-1).
//
// Prices are data that Ian publishes (`npm run plans`), never written here. The database holds every
// rule: who is counted as a seat, that none is added past the plan's, what a company is on, and that a
// closed company starts no new business. This file asks it, and puts its answers into words.

export const CYCLES = ['yearly', 'monthly'] as const;
export type Cycle = (typeof CYCLES)[number];

export interface PlanOffer {
  code: string;
  name: string;
  /** Whether a company takes it by itself. The others are agreed with RADD. */
  selfServe: boolean;
  version: number;
  /** Cents for a whole year, and for one month. Null: agreed with each company. */
  yearly: number | null;
  monthly: number | null;
  /** How many people. Null: agreed with each company. */
  seats: number | null;
  /** Cents for each person paid, each month. */
  payrollPerson: number;
  vatIncluded: boolean;
}

interface OfferRow { code: string; name: string; self_serve: boolean; version: number; yearly_minor: string | null; monthly_minor: string | null; seats: number | null; payroll_person_minor: string; vat_included: boolean }
const num = (v: string | number | null) => (v === null ? null : Number(v));

/** The price list that holds today, or none if there isn't one yet. For anyone: it is what the sign-up page shows. */
export async function livePlans(sql: Sql): Promise<PlanOffer[]> {
  const { rows } = await sql.query<OfferRow>(`select code, name, self_serve, version, yearly_minor::text, monthly_minor::text, seats, payroll_person_minor::text, vat_included from live_plans()`);
  return rows.map((r) => ({
    code: r.code, name: r.name, selfServe: r.self_serve, version: r.version, yearly: num(r.yearly_minor), monthly: num(r.monthly_minor),
    seats: r.seats, payrollPerson: Number(r.payroll_person_minor), vatIncluded: r.vat_included,
  }));
}

/** The same, kept for five minutes: the sign-up page asks without signing in. A company that then chooses is held to what it saw (choosePlan). */
export const PLANS_KEPT_MS = 5 * 60_000;
export function publicPlans(deps: Deps): () => Promise<PlanOffer[]> {
  let kept: { at: number; list: Promise<PlanOffer[]> } | null = null;
  return () => {
    const now = deps.now().getTime();
    if (!kept || now - kept.at >= PLANS_KEPT_MS || now < kept.at) {
      const list = deps.db.run('axyon_public', {}, livePlans);
      const mine = { at: now, list };
      kept = mine;
      // A failure is not kept.
      list.catch(() => { if (kept === mine) kept = null; });
    }
    return kept.list;
  };
}

// ------------------------------------------------------------- the Plan page

const maySee = (actor: Actor) => actor.isOwner || actor.can('settings', 'edit');

/** One person or open invitation, and whether they take a seat. */
export interface SeatRow {
  id: string;
  name: string;
  role: string;
  invited: boolean;
  /** `seat`: they take one. `view_only`: the one person who only views, free. `nothing`: their role gives them nothing beyond their own records. */
  why: 'seat' | 'view_only' | 'nothing';
}

export async function planPage(sql: Sql, actor: Actor) {
  if (!maySee(actor)) throw forbidden('Only the company’s owner, or someone who can change its settings, can see its plan.');
  const { rows: mine } = await sql.query<{ code: string; name: string; version: number | null; cycle: Cycle | null; how: string; since: string; yearly: string | null; monthly: string | null; agreed: string | null; payroll: string | null; vat_included: boolean | null }>(
    `select code, name, version, cycle, how, since::text, yearly_minor::text as yearly, monthly_minor::text as monthly, price_agreed_minor::text as agreed, payroll_person_minor::text as payroll, vat_included from my_plan()`);
  const { rows: subs } = await sql.query<{ status: string; trial_ends_at: string | null; no_charge: boolean; closed_at: string | null; closed_why: string | null; used: number; seat_limit: number | null }>(
    `select s.status, s.trial_ends_at::text as trial_ends_at, s.no_charge, s.closed_at::text as closed_at, s.closed_why, app_seats_used() as used, app_seat_limit() as seat_limit
       from subscriptions s join companies c on c.subscription_id = s.id`);
  const p = mine[0]!;
  const s = subs[0]!;
  // How many people's pay has been counted, by the month it was counted in. Only for those whose rights let them read it (the row policy); never who.
  const seesPay = actor.isOwner || actor.can('payroll', 'view');
  const { rows: use } = seesPay && !s.no_charge
    ? await sql.query<{ month: string; people: number }>(`select counted_month as month, count(*)::int as people from usage_payroll group by 1 order by 1 desc limit 12`)
    : { rows: [] };
  return {
    plan: {
      code: p.code, name: p.name, version: p.version, cycle: p.cycle, how: p.how, since: p.since,
      yearly: num(p.yearly), monthly: num(p.monthly), agreedPrice: num(p.agreed), payrollPerson: num(p.payroll), vatIncluded: p.vat_included,
    },
    /** RADD's own: never charged, never limited, never closed. */
    neverCharged: s.no_charge,
    trialEndsAt: s.status === 'trialing' ? s.trial_ends_at : null,
    closed: s.closed_at ? { at: s.closed_at, why: s.closed_why } : null,
    seats: { used: s.used, limit: s.seat_limit, people: actor.can('users', 'view') ? await seatRows(sql) : null },
    payrollCounted: seesPay ? use : null,
    offers: s.no_charge ? [] : await livePlans(sql),
    canChoose: actor.isOwner && !s.no_charge && p.how !== 'agreed',
  };
}

/** Who takes the seats: the same rule as app_seats_used(), one row for each person, which a test holds to that count. */
async function seatRows(sql: Sql): Promise<SeatRow[]> {
  const { rows } = await sql.query<{ id: string; name: string; role: string; invited: boolean; grants: number; beyond: number }>(
    `with people as (
       select m.user_id as id, u.display_name as name, m.role_id, false as invited, m.created_at as at from memberships m join users u on u.id = m.user_id
        where m.status = 'active' and not m.is_agent and (m.expires_at is null or m.expires_at > now())
       union all
       select i.id, i.email, i.role_id, true, i.created_at from invitations i where i.accepted_at is null and i.revoked_at is null and i.expires_at > now())
     select p.id, p.name, r.name as role, p.invited, g.grants, g.beyond from people p join roles r on r.id = p.role_id
      cross join lateral (select count(*)::int as grants, count(*) filter (where x.action <> 'view')::int as beyond from role_permissions x where x.role_id = p.role_id and x.scope = 'all') g
      order by p.invited, p.at, p.name`);
  // One person who only views is free: the first of them, someone already in before an invitation.
  const free = rows.find((r) => r.grants > 0 && r.beyond === 0)?.id;
  return rows.map((r) => ({ id: r.id, name: r.name, role: r.role, invited: r.invited, why: r.grants === 0 ? 'nothing' : r.id === free ? 'view_only' : 'seat' }));
}

/**
 * The owner chooses a plan and how to pay. Three things are read from the request: the plan, the cycle and
 * the version of the price list that was on the screen, which is compared and never priced from. Anything
 * else sent along (a price, seats, another company) is ignored.
 */
export async function choosePlan(sql: Sql, actor: Actor, input: { plan?: unknown; cycle?: unknown; version?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company’s owner can choose its plan.');
  if (typeof input?.plan !== 'string' || input.plan.length > 40) throw badRequest('INVALID_PLAN', 'Choose a plan');
  if (!CYCLES.includes(input.cycle as Cycle)) throw badRequest('INVALID_CYCLE', 'Choose whether to pay by the year or by the month');
  if (!Number.isInteger(input.version)) throw badRequest('INVALID_VERSION', 'Open the page again and choose from there');
  const offer = (await livePlans(sql)).find((o) => o.code === input.plan && o.selfServe);
  if (!offer) throw badRequest('INVALID_PLAN', 'That plan can’t be chosen here. Talk to RADD about it.');
  try {
    await sql.query(`select choose_plan($1, $2, $3::int)`, [input.plan, input.cycle, input.version]);
  } catch (err) {
    const code = pgCode(err);
    if (code === 'PPRIC') throw conflict('PRICES_CHANGED', 'The prices changed since you opened this page. Look again, then choose. Nothing was changed.');
    if (code === 'PSEAT') throw conflict('PLAN_TOO_SMALL', `${offer.name} has ${offer.seats} seats, and more than that are in use here. Take someone out first, or choose a bigger plan. Nothing was changed.`);
    if (code === 'PPLAN') throw unprocessable('PLAN_NOT_YOURS_TO_CHOOSE', 'This company’s terms were agreed with RADD, so they are changed with RADD. Nothing was changed.');
    throw err;
  }
}

/** The database found every seat taken: said the same wherever someone tried to add one. */
export const noSeat = () => conflict('NO_SEAT', 'Every seat on this company’s plan is in use. Take someone out, or call off an invitation. The owner can choose a bigger plan in Settings › Plan. Nothing was changed.');
/** The same, to someone opening an invitation: they can do nothing about it. */
export const noSeatToJoin = (company: string) => conflict('NO_SEAT', `There’s no free seat in ${company} just now. Ask whoever invited you, then open this link again.`);

// -------------------------------------------------------------------- closed

/**
 * The writes a closed company may still make, as each route is registered. Everything else that isn't a GET
 * is refused (inCompany in app.ts), so a new route is closed until it is put here with its reason.
 *
 * Debt to RADD never stops a company paying its people, filing the tax on what it already sold, or taking
 * someone's access away.
 */
const C = '/v1/companies/:companyId';
export const OPEN_WHILE_CLOSED: ReadonlySet<string> = new Set([
  // People and pay: wages, PAYE, SHIF, NSSF, the levy, leave, and money owed to staff.
  `POST ${C}/people/employees`, `PUT ${C}/people/employees/:employeeId`, `PUT ${C}/people/employees/:employeeId/account`, `PUT ${C}/people/employees/:employeeId/pay`,
  `POST ${C}/people/leave`, `POST ${C}/people/leave/:leaveId/decision`, `POST ${C}/people/me/leave`, `POST ${C}/people/me/leave/:leaveId/cancel`,
  `PUT ${C}/payroll/settings`, `POST ${C}/payroll/runs`, `POST ${C}/payroll/runs/:runId/approve`, `POST ${C}/payroll/runs/:runId/cancel`, `POST ${C}/payroll/runs/:runId/recalculate`,
  `POST ${C}/payroll/runs/:runId/items`, `DELETE ${C}/payroll/runs/:runId/items/:itemId`, `POST ${C}/payroll/runs/:runId/payments`,
  `POST ${C}/claims`, `POST ${C}/claims/:claimId/decision`, `POST ${C}/claims/:claimId/payment`, `POST ${C}/receipt-photos`,
  // Tax on what was already sold: KRA expects it whatever is owed to RADD. The codes and the connection, because sending waits for them.
  `POST ${C}/etims/send`, `POST ${C}/etims/submissions/:submissionId/retry`, `POST ${C}/etims/codes/refresh`, `PUT ${C}/catalogue/:itemId/etims`, `POST ${C}/catalogue/:itemId/etims/register`,
  `PUT ${C}/invoices/:invoiceId/etims-number`, `PUT ${C}/invoices/:invoiceId/etims-rate`, `PUT ${C}/credit-notes/:noteId/etims-number`,
  `PUT ${C}/settings/etims`, `PUT ${C}/settings/etims/key`, `POST ${C}/settings/etims/initialise`, `POST ${C}/settings/etims/test`,
  `POST ${C}/invoices/:invoiceId/credit-notes`, `POST ${C}/receipts/:receiptId/certificate`,
  // Taking access away, a leaked key included. A role changed here still meets the seat check.
  `DELETE ${C}/team/members/:userId`, `PUT ${C}/team/members/:userId`, `DELETE ${C}/team/invitations/:invitationId`, `DELETE ${C}/documents/:docType/:docId/link`,
  `PUT ${C}/settings/payments/mpesa`, `PUT ${C}/settings/payments/paystack`, `PUT ${C}/settings/email`,
  // The way back.
  `POST ${C}/plan/choice`,
  // One's own marks of what one has read.
  `POST ${C}/notices/:noticeId/read`, `POST ${C}/desk/articles/:articleId/read`,
]);

/**
 * Every write that isn't made inside a company, and why closing one doesn't reach it. A route that is
 * neither here nor under a company fails a test.
 */
export const OUTSIDE_COMPANY: Readonly<Record<string, string>> = {
  'POST /v1/signup': 'Makes a company; none is closed yet.',
  'POST /v1/auth/login': 'A person signs in, whatever their companies owe.',
  'POST /v1/auth/logout': 'A person signs out.',
  'POST /v1/auth/mfa/setup': 'A person’s own sign-in.',
  'POST /v1/auth/mfa/verify': 'A person’s own sign-in.',
  'POST /v1/auth/mfa/recovery-code': 'A person’s own sign-in.',
  'POST /v1/me/sessions/sign-out-others': 'A person’s own sign-in.',
  'POST /v1/me/recovery-codes': 'A person’s own sign-in.',
  'POST /v1/me/authenticator/replace': 'A person’s own sign-in.',
  'POST /v1/me/authenticator/replace/confirm': 'A person’s own sign-in.',
  'POST /v1/me/password': 'A person’s own sign-in.',
  'POST /v1/public/invitations/:token/accept': 'An invitation already out holds its seat. None can be made while closed.',
  'POST /v1/public/documents/:token/viewed': 'A client opens what they were sent.',
  'POST /v1/public/documents/:token/response': 'A client answers a quote they were sent. Nothing is issued by it.',
  'POST /v1/public/documents/:token/pay/mpesa': 'A client pays an invoice they were sent: the money is the company’s.',
  'POST /v1/public/documents/:token/pay/paystack': 'A client pays an invoice they were sent: the money is the company’s.',
  'POST /v1/public/ratings/:token': 'A client answers a question they were asked.',
  'POST /v1/public/documents/:token/pay/paystack/verify': 'Asks Paystack whether a client’s payment went through.',
  'POST /v1/webhooks/mpesa/:callbackToken': 'Safaricom says a client paid. Money that arrives is recorded.',
  'POST /v1/webhooks/paystack/:hookId': 'Paystack says a client paid. Money that arrives is recorded.',
};

/** Every GET that writes something, and what. A closed company's people can still do each. */
export const GETS_THAT_WRITE: Readonly<Record<string, string>> = {
  [`GET ${C}/attachments/:attachmentId/file`]: 'Marks who opened a file, and when.',
  [`GET ${C}/payroll/runs/:runId/returns/:kind`]: 'An audit line: who took a return with people’s pay in it.',
  'GET /v1/public/documents/:token/pay/mpesa/:reference': 'Asks the provider about a payment under way, and records it if it was paid.',
};

export const CLOSED_MESSAGE = 'This company is closed to new work. The owner can open it again under Settings › Plan. You can still see everything, pay people and file taxes. Nothing was saved.';
export const closed = () => new ApiError(403, 'SUBSCRIPTION_CLOSED', CLOSED_MESSAGE);

/** Whether a request may go on in a closed company, from the route it matched (never the address as typed). */
export const openWhileClosed = (method: string, route: string | undefined) => method === 'GET' || method === 'HEAD' || (route !== undefined && OPEN_WHILE_CLOSED.has(`${method} ${route}`));

// -------------------------------------------------------------- payroll use

/**
 * Each person in an approved pay run, counted once for the month they were paid for. A run that is
 * approved late is counted the next time this asks. It answers with company ids and a number: no names and
 * no pay. It never touches the approval, so a fault here can't stop anyone being paid.
 */
export const planUsageJob: JobSpec = {
  name: 'plan.usage',
  everySeconds: 21_600,
  whileClosed: 'run',
  due: async (sql) => (await sql.query<{ company_id: string }>(`select payroll_use_companies() as company_id`)).rows.map((r) => ({ companyId: r.company_id })),
  handle: async (deps, companyId) => ({
    changed: await deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query<{ n: number }>(`select count_payroll_use() as n`)).rows[0]!.n),
  }),
};

import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { ratingsIn } from './desk-ratings.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, kenyaDate } from './validate.js';

// The monthly service report (migration 0061). The database works out every figure in one place
// (desk_month), for these pages and for the report itself, and writes the report's figures itself when it is
// issued: nothing here sends any. An issued month is shown as it was issued, always.

/** What a client is told: figures, and each request by its number and subject (no subject where staff raised it naming nobody). No message, no note, nobody's name or time. */
export interface MonthFigures {
  v: 1; month: string; company: string; client: string; plan: string | null;
  raised: number; closed: number; merged: number; stillOpen: number; /** How many of the requests staff raised with nobody at the client named: in every count, without their subject. */ own: number; reopened: number; lowered: number;
  firstReply: { met: number; missed: number }; resolution: { met: number; missed: number };
  hours: { used: number; included: number } | null;
  ratings: { count: number; average: number } | null;
  requests: { number: string; title: string | null; raisedOn: string; closedOn: string | null; lateReply: boolean; lateEnd: boolean }[];
  notListed: number;
}

/** "2026-11" as the month's first day. */
function monthOf(value: unknown): string {
  if (typeof value !== 'string' || !/^20[2-9]\d-(0[1-9]|1[0-2])$/.test(value)) throw badRequest('INVALID_MONTH', 'Choose a month, like 2026-11');
  return `${value}-01`;
}
/** Whether a month is over in Nairobi. The database asks the same (guard_service_report). */
const isOver = (first: string, deps: Deps) => first.slice(0, 7) < kenyaDate(deps.now()).slice(0, 7);

interface ReportRow { client_id: string; version: number; figures: MonthFigures; seal: string; intact: boolean; issued_at: Date; issued_by: string }
const REPORTS = `select r.client_id, r.version, r.figures, r.sealed_sha256 as seal, r.sealed_sha256 = desk_seal(r.figures) as intact, r.issued_at, u.display_name as issued_by
                   from service_reports r join users u on u.id = r.issued_by`;
const live = async (sql: Sql, month: string, client: string | null) =>
  (await sql.query<{ client_id: string; figures: MonthFigures; seal: string }>(`select client_id, figures, desk_seal(figures) as seal from desk_month($1::date, $2::uuid)`, [month, client])).rows;
const issue = (r: ReportRow) => ({ version: r.version, at: new Date(r.issued_at).toISOString(), by: r.issued_by });

/** Every client with anything in a month: as issued where a report was, else as it stands now. */
export async function listServiceReports(sql: Sql, deps: Deps, actor: Actor, q: { month?: unknown }) {
  assertCan(actor, 'desk', 'view');
  const month = monthOf(q.month);
  const now = await live(sql, month, null);
  const { rows: sent } = await sql.query<ReportRow>(`${REPORTS} where r.month = $1::date and r.version = (select max(x.version) from service_reports x where x.client_id = r.client_id and x.month = r.month)`, [month]);
  const report = new Map(sent.map((r) => [r.client_id, r]));
  const rows = now.map((n) => ({ n, r: report.get(n.client_id) }));
  // One issued for a client who has nothing in the month any more (their request turned out to be another's).
  for (const r of sent) if (!now.some((n) => n.client_id === r.client_id)) rows.push({ n: { client_id: r.client_id, figures: r.figures, seal: '' }, r });
  return {
    month: month.slice(0, 7), over: isOver(month, deps), can: { issue: actor.can('desk', 'approve') },
    rows: rows.map(({ n, r }) => ({ clientId: n.client_id, figures: r?.figures ?? n.figures, issued: r ? { ...issue(r), changed: r.seal !== n.seal } : null })),
  };
}

/** One client's month: a report as it was issued (the latest, or the one asked for), or the figures as they stand. */
export async function getServiceReport(sql: Sql, deps: Deps, actor: Actor, client: string, value: unknown, version?: unknown) {
  assertCan(actor, 'desk', 'view');
  const month = monthOf(value);
  if (!isUuid(client)) throw notFound('Report');
  const { rows: sent } = await sql.query<ReportRow>(`${REPORTS} where r.client_id = $1::uuid and r.month = $2::date order by r.version desc`, [client, month]);
  const now = (await live(sql, month, client))[0] ?? null;
  const asked = version === undefined ? sent[0] : version === 'now' ? undefined : sent.find((r) => String(r.version) === version);
  if (version !== undefined && version !== 'now' && !asked) throw notFound('Report');
  const shown = asked ?? now;
  if (!shown) throw notFound('Report');
  const over = isOver(month, deps);
  return {
    month: month.slice(0, 7), clientId: client.toLowerCase(), over, figures: shown.figures,
    /** Null: not a report, but the figures as they stand. `intact`: they are still what was sealed. */
    issued: asked ? { ...issue(asked), intact: asked.intact } : null,
    versions: sent.map(issue),
    /** For staff, beside the report: which address each rating of the month was asked at. */
    askedAt: await ratingsIn(sql, client, month),
    /** The figures have moved since the latest report, so it can be put right with a new one. */
    changed: Boolean(sent[0] && now && sent[0].seal !== now.seal),
    /** The mark of the figures as they stand: sent back when issuing, so that what is issued is what was read. */
    seal: now?.seal ?? null,
    can: { issue: over && now !== null && sent[0]?.seal !== now.seal && actor.can('desk', 'approve') },
  };
}

/** Issue a month's report: the figures on the page, or nothing. */
export async function issueServiceReport(sql: Sql, deps: Deps, actor: Actor, client: string, value: unknown, input: { seal?: unknown }) {
  assertCan(actor, 'desk', 'approve');
  assertCan(actor, 'desk', 'view');
  const month = monthOf(value);
  if (!isUuid(client)) throw notFound('Client');
  if (typeof input?.seal !== 'string' || !/^[0-9a-f]{64}$/.test(input.seal)) throw badRequest('INVALID_SEAL', 'Open the month and issue the report from there');
  if (!isOver(month, deps)) throw unprocessable('MONTH_NOT_OVER', 'A month is reported once it is over');
  await lockCompany(sql, actor.companyId);
  let made: { id: string; version: number; seal: string };
  try {
    made = (await sql.query<{ id: string; version: number; seal: string }>(
      `insert into service_reports (company_id, client_id, month) values ($1::uuid, $2::uuid, $3::date) returning id, version, sealed_sha256 as seal`, [actor.companyId, client, month])).rows[0]!;
  } catch (err) {
    // The guard's own words: nothing to report, or nothing has changed since the last one.
    if (pgCode(err) === 'P0001') throw conflict('NOTHING_TO_ISSUE', (err as Error).message);
    if (pgCode(err) === '23503') throw notFound('Client');
    throw err;
  }
  // Thrown, so the report just written is undone.
  if (made.seal !== input.seal) throw conflict('FIGURES_CHANGED', 'The figures changed while you were reading them. Look again, then issue the report.');
  await audit(sql, actor, 'service_report.issued', 'service_report', made.id, { clientId: client, month: month.slice(0, 7), version: made.version, seal: made.seal });
  return getServiceReport(sql, deps, actor, client, value);
}

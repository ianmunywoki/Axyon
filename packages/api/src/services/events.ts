import type { Sql } from '../db.js';
import type { Actor, Module } from './permissions.js';

// What Axyon tells people has happened (the "Recent" list on Home), and who may be told.
//
// An event is kept with everything recorded about it, amounts included, for the audit trail. Only
// two things leave this file: events of areas the person may view, and of each only the few details
// the page draws. Both are lists of what is allowed. An event whose area is not in EVENT_AREAS is
// sent to nobody, so a new module's events stay in the database until someone decides who may see them.

/** The part of an event's code before the dot, and the module whose `view` grant it needs. */
const EVENT_AREAS: ReadonlyMap<string, Module> = new Map([
  ['invoice', 'invoices'],
  ['payment', 'payments'],
  ['asset', 'assets'],
]);

type Payload = Record<string, unknown>;
const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
const amount = (v: unknown) => (typeof v === 'number' ? v : undefined);

/**
 * Every event code there is, and the details of it that the page draws. `audit()` takes no other
 * code, and the web app has words for each (packages/web/lib/news.ts; a test holds the two together).
 */
export const EVENTS = {
  'invoice.issued': (p: Payload) => ({ number: text(p.number), client: text(p.client) }),
  // `receipt`: this payment has a receipt with a page of its own.
  'payment.received': (p: Payload) => ({ client: text(p.client), invoice: text(p.invoice), channel: text(p.channel), amount: amount(p.amount), receipt: Boolean(p.number) }),
  'payment.reversed': (p: Payload) => ({ invoice: text(p.invoice), amount: amount(p.amount) }),
  // From a bill line several can arrive at once: how many, and the first one's tag. Never what they cost.
  'asset.added': (p: Payload) => (Array.isArray(p.assets)
    ? { tag: text(p.assets[0]), count: p.assets.length }
    : { tag: text(p.tag), name: text(p.name), count: 1 }),
  'asset.depreciated': (p: Payload) => ({ month: text(p.month) }),
  // Sold or written off: not for how much, nor the gain.
  'asset.disposed': (p: Payload) => ({ tag: text(p.tag), kind: text(p.kind) }),
} as const satisfies Record<string, (p: Payload) => Record<string, unknown>>;

export type EventCode = keyof typeof EVENTS;

/** The beginnings of event codes (before the dot) this person may be told about. */
export const eventAreasFor = (actor: Pick<Actor, 'can'>): string[] =>
  [...EVENT_AREAS].filter(([, module]) => actor.can(module, 'view')).map(([area]) => area);

/** The latest events this person may be told about, newest first. */
export async function recentEvents(sql: Sql, actor: Pick<Actor, 'can'>, limit = 8) {
  const { rows } = await sql.query<{ type: string; payload: Payload; occurred_at: Date; subject_id: string }>(
    `select type, payload, occurred_at, subject_id from activity_events
      where split_part(type, '.', 1) = any($1::text[]) and type = any($2::text[])
      order by occurred_at desc limit $3`,
    [eventAreasFor(actor), Object.keys(EVENTS), limit],
  );
  return rows.map((e) => ({
    type: e.type, at: new Date(e.occurred_at).toISOString(), subjectId: e.subject_id, ...EVENTS[e.type as EventCode](e.payload),
  }));
}

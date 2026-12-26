// Settings › Rules: a rule said as a sentence, and what each code from the API means in words. The API
// (packages/api/src/services/rules.ts) sends types and codes; every word a person reads is here.
import { formatDate, formatMoney } from './money';

export type RuleOp = 'is' | 'is_not' | 'one_of' | 'more_than' | 'less_than' | 'is_empty';
export type FieldType = 'amount' | 'date' | 'code' | 'id';
export interface RuleCondition { field: string; op: RuleOp; value: unknown; /** What each id stands for; null is a record this person can't see. */ names?: (string | null)[] }
export interface Named { id: string; name: string }
export interface Rule {
  id: string;
  name: string;
  version: number;
  status: 'off' | 'on' | 'stopped';
  stoppedReason: string | null;
  updatedAt: string;
  author: Named;
  mine: boolean;
  trigger: string;
  days: number | null;
  /** Someone outside the company can set it off. */
  outsider: boolean;
  match: 'all' | 'any';
  conditions: RuleCondition[];
  tell: { members: Named[]; roles: Named[] };
  lastRun: { at: string; status: string; code: string | null } | null;
  canChange: boolean;
  canSwitchOn: boolean;
  canSwitchOff: boolean;
}
export interface RuleList { rules: Rule[]; everyones: boolean; paused: boolean; running: boolean; canMake: boolean; canPause: boolean }
export type RuleDetail = Rule & { paused: boolean; running: boolean };
export interface RuleRun { id: string; at: string; status: string; code: string | null; told: number; about: { type: string; id: string; label: string | null } | null }
export interface ChoiceField { type: FieldType; values?: string[]; ops: RuleOp[] }
export interface ChoiceTrigger { type: string; daysMin: number | null; daysMax: number | null; outsider: boolean; fields: Record<string, ChoiceField> }
export interface RuleChoices { triggers: ChoiceTrigger[]; people: Named[]; roles: Named[]; clients: Named[]; suppliers: Named[]; stages: Named[] }

export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What a rule can wait for: how it is chosen, and how it reads after "When". */
const TRIGGERS: Record<string, { pick: string; when: (days: number) => string }> = {
  'invoice.issued': { pick: 'An invoice is issued', when: () => 'an invoice is issued' },
  'invoice.paid': { pick: 'An invoice is paid in full', when: () => 'an invoice is paid in full' },
  'invoice.overdue': { pick: 'An invoice is late', when: (d) => `an invoice is ${plural(d, 'day')} late` },
  'quote.accepted': { pick: 'A quote is accepted', when: () => 'a quote is accepted' },
  'quote.declined': { pick: 'A quote is declined', when: () => 'a quote is declined' },
  'bill.recorded': { pick: 'A bill is recorded', when: () => 'a bill is recorded' },
  'bill.due': { pick: 'A bill is due soon', when: (d) => (d === 0 ? 'a bill is due today' : `a bill is due in ${plural(d, 'day')}`) },
  'deal.moved': { pick: 'A deal moves to another stage', when: () => 'a deal moves to another stage' },
  'request.opened': { pick: 'A client’s request comes in', when: () => 'a client’s request comes in' },
  'request.late': { pick: 'A client’s request misses its target', when: () => 'a client’s request misses its target' },
};
export const RULE_TRIGGERS = Object.keys(TRIGGERS);
const own = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
export const triggerPick = (type: string) => own(TRIGGERS, type)?.pick ?? type;
export const triggerWhen = (type: string, days: number | null) => own(TRIGGERS, type)?.when(days ?? 0) ?? type;
/** The question beside the number of days. */
export const daysLabel = (type: string) => (type === 'bill.due' ? 'Days before it is due' : 'Days late');

const FIELDS: Record<string, string> = { amount: 'amount', value: 'value', client: 'client', supplier: 'supplier', due: 'due date', stage: 'stage', outcome: 'outcome', priority: 'priority' };
export const fieldName = (f: string) => own(FIELDS, f) ?? f;
const CODES: Record<string, string> = { open: 'still open', won: 'won', lost: 'lost', low: 'low', normal: 'normal', high: 'high', urgent: 'urgent' };
export const codeName = (c: string) => own(CODES, c) ?? c;

/** How a comparison reads for a kind of field. */
export function opName(op: RuleOp, type: FieldType): string {
  if (type === 'date' && op !== 'is') return op === 'more_than' ? 'is after' : 'is before';
  return { is: 'is', is_not: 'is not', one_of: 'is one of', more_than: 'is more than', less_than: 'is less than', is_empty: 'is not set' }[op];
}

const or = (list: string[]) => (list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} or ${list.at(-1)}`);
const and = (list: string[]) => (list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);
const typeOf = (c: RuleCondition): FieldType => (c.field === 'due' ? 'date' : c.field === 'amount' || c.field === 'value' ? 'amount' : c.field === 'priority' || c.field === 'outcome' ? 'code' : 'id');

/** One condition in words: "the amount is more than KES 50,000.00". */
export function conditionWords(c: RuleCondition): string {
  const type = typeOf(c);
  // "is one of" is for choosing; said aloud, "is urgent or high" is enough.
  const what = `the ${fieldName(c.field)} ${c.op === 'one_of' ? 'is' : opName(c.op, type)}`;
  if (c.op === 'is_empty') return what;
  const values = type === 'id' ? (c.names ?? [c.value].flat().map(() => null)).map((n) => n ?? 'one you can’t see')
    : [c.value].flat().map((v) => (type === 'amount' ? formatMoney(Number(v)) : type === 'date' ? formatDate(String(v)) : codeName(String(v))));
  return `${what} ${or(values)}`;
}

/** Who it tells: "Faith Wanjiru, Brian Otieno and everyone with the role Accountant". People first, so no name reads as a role. */
export const tellWords = (t: Rule['tell']) => and([...t.members.map((m) => m.name), ...t.roles.map((r) => `everyone with the role ${r.name}`)]);

/** The whole rule: "When an invoice is 7 days late, tell everyone with the role Accountant." */
export function sentence(r: Pick<Rule, 'trigger' | 'days' | 'match' | 'conditions' | 'tell'>): string {
  const each = r.conditions.map(conditionWords);
  const conditions = !each.length ? '' : r.match === 'any' && each.length > 1 ? `, and either ${each.join(', or ')}` : `, and ${and(each)}`;
  return `When ${triggerWhen(r.trigger, r.days)}${conditions}, tell ${tellWords(r.tell)}.`;
}

/** Why a rule stopped by itself, and what to do about it. */
const STOPPED: Record<string, string> = {
  AUTHOR_LEFT: 'The person whose rule it is no longer works here. Someone who may change rules can make it theirs.',
  NOT_ALLOWED: 'The person whose rule it is may no longer see what it is about, or make rules.',
  HOUR_LIMIT: 'It ran 60 times in an hour, three hours in a row. Add a condition so it runs less often.',
  DAY_LIMIT: 'The company’s rules ran 500 times in a day, three days in a row. Add a condition so it runs less often.',
  KEEPS_FAILING: 'It failed five times in a row. Switch it on to try again.',
  BROKEN_RULE: 'It asks something Axyon doesn’t know. Change it and save it again.',
  TOO_MANY: 'It set itself off again and again. Change what it waits for.',
};
export const stoppedWords = (reason: string | null) => own(STOPPED, reason ?? '') ?? 'Axyon stopped it. Change it, or switch it on to try again.';

const SKIPPED: Record<string, string> = {
  CONDITION: 'Nothing to tell: its conditions weren’t met',
  LATELY: 'Already told about this in the last hour',
  RULE_OFF: 'The rule was switched off first',
  PAUSED: 'Every rule was paused',
  NOBODY_TO_TELL: 'Nobody to tell who may see it, or they have had 50 notices from rules today',
  HOUR_LIMIT: 'Held back: 60 runs in an hour is the most for one rule',
  DAY_LIMIT: 'Held back: 500 runs in a day is the most for a company',
};
const FAILED: Record<string, string> = {
  AUTHOR_LEFT: 'Stopped: the person whose rule it is no longer works here',
  NOT_ALLOWED: 'Stopped: the person whose rule it is may no longer do this',
  HOUR_LIMIT: 'Stopped: it ran too often, three hours in a row',
  DAY_LIMIT: 'Stopped: the company’s rules ran too often, three days in a row',
  KEEPS_FAILING: 'Stopped: it failed five times in a row',
  BROKEN_RULE: 'Stopped: it asks something Axyon doesn’t know',
  TOO_MANY: 'Stopped: it set itself off again and again',
};
/** How one run ended. */
export function runWords(r: Pick<RuleRun, 'status' | 'code'> & { told?: number }): string {
  if (r.status === 'done') return r.told ? `Told ${r.told} ${r.told === 1 ? 'person' : 'people'}` : 'Told them';
  if (r.status === 'skipped') return own(SKIPPED, r.code ?? '') ?? 'Nothing to do';
  if (r.status === 'failed') return own(FAILED, r.code ?? '') ?? 'Something went wrong, and nobody was told';
  return 'Waiting its turn';
}

const PLACES: Record<string, string> = { invoice: '/invoices', quote: '/quotes', bill: '/spend/bills', deal: '/pipeline/deals', ticket: '/help-desk' };
/** Where a record opens, under the company's address. */
export const recordPath = (type: string, id: string) => (own(PLACES, type) ? `${PLACES[type]}/${id}` : null);

export const STATUS_CHIP: Record<Rule['status'], { label: string; tone: 'success' | 'neutral' | 'critical' }> = {
  on: { label: 'On', tone: 'success' }, off: { label: 'Off', tone: 'neutral' }, stopped: { label: 'Stopped', tone: 'critical' },
};

// ------------------------------------------------------------------ the form

export interface DraftCondition { key: number; field: string; op: RuleOp; one: string; many: string[] }
export interface RuleDraft { name: string; trigger: string; days: string; match: 'all' | 'any'; conditions: DraftCondition[]; members: string[]; roles: string[] }

export const emptyDraft = (trigger = ''): RuleDraft => ({ name: '', trigger, days: '7', match: 'all', conditions: [], members: [], roles: [] });
export function draftOf(r: Rule): RuleDraft {
  return {
    name: r.name, trigger: r.trigger, days: r.days === null ? '7' : String(r.days), match: r.match,
    conditions: r.conditions.map((c, key) => ({
      key, field: c.field, op: c.op,
      one: c.op === 'one_of' || c.op === 'is_empty' ? '' : typeOf(c) === 'amount' ? String(Number(c.value) / 100) : String(c.value),
      many: c.op === 'one_of' ? (c.value as string[]) : [],
    })),
    members: r.tell.members.map((m) => m.id), roles: r.tell.roles.map((x) => x.id),
  };
}

/** What the form sends, or the first thing that is missing. The API checks all of it again. */
export function draftBody(d: RuleDraft, t: ChoiceTrigger | undefined, money: (s: string) => number | null): { body: Record<string, unknown> } | { problem: string } {
  if (!d.name.trim()) return { problem: 'Give the rule a name.' };
  if (!t) return { problem: 'Choose what the rule waits for.' };
  const days = Number(d.days);
  if (t.daysMin !== null && (!/^\d+$/.test(d.days.trim()) || days < t.daysMin || days > t.daysMax!)) return { problem: `Choose from ${t.daysMin} to ${t.daysMax} days.` };
  const conditions: { field: string; op: RuleOp; value: unknown }[] = [];
  for (const c of d.conditions) {
    const f = t.fields[c.field];
    if (!f) return { problem: 'Choose each condition from the list.' };
    let value: unknown = null;
    if (c.op === 'one_of') value = c.many;
    else if (c.op !== 'is_empty') value = f.type === 'amount' ? money(c.one) : c.one;
    if (c.op !== 'is_empty' && (value === null || value === '' || (Array.isArray(value) && !value.length))) return { problem: `Say what the ${fieldName(c.field)} is compared with.` };
    conditions.push({ field: c.field, op: c.op, value });
  }
  if (d.members.length + d.roles.length === 0) return { problem: 'Choose who to tell.' };
  return { body: { name: d.name.trim(), trigger: t.type, ...(t.daysMin === null ? {} : { days }), match: d.match, conditions, tell: { members: d.members, roles: d.roles } } };
}

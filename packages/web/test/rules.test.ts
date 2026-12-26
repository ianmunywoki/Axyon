import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseMoney } from '../lib/money';
import { conditionWords, draftBody, draftOf, emptyDraft, fieldName, opName, recordPath, type Rule, RULE_TRIGGERS, runWords, sentence, stoppedWords, triggerPick, type ChoiceTrigger } from '../lib/rules';

const sql = readFileSync(fileURLToPath(new URL('../../db/migrations/0066_rules.sql', import.meta.url)), 'utf8');
const rule = (part: Partial<Rule>): Rule => ({
  id: 'r', name: 'Late invoices', version: 1, status: 'on', stoppedReason: null, updatedAt: '', author: { id: 'u', name: 'Faith Wanjiru' }, mine: true, trigger: 'invoice.overdue', days: 7, outsider: false,
  match: 'all', conditions: [], tell: { members: [], roles: [{ id: 'a', name: 'Accountant' }] }, lastRun: null, canChange: true, canSwitchOn: true, canSwitchOff: true, ...part,
});

describe('a rule in words', () => {
  it('is one sentence, whatever is asked and whoever is told', () => {
    expect(sentence(rule({}))).toBe('When an invoice is 7 days late, tell everyone with the role Accountant.');
    const say = (r: Rule) => sentence(r).replaceAll('\u00a0', ' ');
    expect(say(rule({ days: 1, conditions: [{ field: 'amount', op: 'more_than', value: 5_000_000 }], tell: { members: [{ id: 'f', name: 'Faith' }, { id: 'b', name: 'Brian' }], roles: [] } })))
      .toBe('When an invoice is 1 day late, and the amount is more than KES 50,000.00, tell Faith and Brian.');
    expect(sentence(rule({ trigger: 'request.opened', days: null, match: 'any', conditions: [{ field: 'priority', op: 'one_of', value: ['high', 'urgent'] }, { field: 'client', op: 'is_empty', value: null }] })))
      .toBe('When a client’s request comes in, and either the priority is high or urgent, or the client is not set, tell everyone with the role Accountant.');
    expect(sentence(rule({ tell: { members: [{ id: 'f', name: 'Faith' }], roles: [{ id: 'a', name: 'Accountant' }] } }))).toMatch(/tell Faith and everyone with the role Accountant\.$/);
    expect(sentence(rule({ trigger: 'bill.due', days: 0 }))).toMatch(/^When a bill is due today,/);
  });
  it('names a record only when the API gave its name', () => {
    expect(conditionWords({ field: 'client', op: 'is', value: 'c1', names: ['Zuri Foods'] })).toBe('the client is Zuri Foods');
    expect(conditionWords({ field: 'client', op: 'is', value: 'c1', names: [null] })).toBe('the client is one you can’t see');
    expect(conditionWords({ field: 'client', op: 'is_not', value: 'c1' })).not.toContain('c1');
    expect(conditionWords({ field: 'due', op: 'less_than', value: '2026-12-31' })).toBe('the due date is before 31 Dec 2026');
  });
  it('has words for everything the database can hold: triggers, fields, ways to stop and ways to end', () => {
    const triggers = [...sql.matchAll(/^ {2}\('([a-z]+\.[a-z]+)', '[a-z]+', '[a-z]+', 'rule_/gm)].map((m) => m[1]!);
    expect(triggers).toHaveLength(10);
    expect([...RULE_TRIGGERS].sort()).toEqual([...triggers].sort());
    for (const t of triggers) expect(triggerPick(t), t).not.toBe(t);
    const list = (from: string) => [...sql.slice(sql.indexOf(from)).match(/\bin \(([^)]*)\)/)![1]!.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
    const [stops, codes] = [list('stopped_reason  text check'), list('code         text check')];
    expect([stops.length, codes.length]).toEqual([7, 14]);
    for (const s of stops) {
      expect(stoppedWords(s), s).not.toBe(stoppedWords('?'));
      expect(runWords({ status: 'failed', code: s }), s).toMatch(/^Stopped: /);
    }
    for (const c of codes) expect(runWords({ status: 'failed', code: c }) + runWords({ status: 'skipped', code: c }), c).not.toMatch(/[A-Z]{3}/);
    for (const c of ['CONDITION', 'LATELY', 'RULE_OFF', 'PAUSED', 'NOBODY_TO_TELL', 'HOUR_LIMIT', 'DAY_LIMIT']) expect(runWords({ status: 'skipped', code: c }), c).not.toBe('Nothing to do');
    expect([runWords({ status: 'done', code: null, told: 1 }), runWords({ status: 'done', code: null, told: 3 }), runWords({ status: 'queued', code: null })]).toEqual(['Told 1 person', 'Told 3 people', 'Waiting its turn']);
    expect([opName('more_than', 'date'), opName('more_than', 'amount'), fieldName('due')]).toEqual(['is after', 'is more than', 'due date']);
    expect([recordPath('deal', 'x'), recordPath('constructor', 'x')]).toEqual(['/pipeline/deals/x', null]);
  });
});

describe('the rule form', () => {
  const overdue: ChoiceTrigger = { type: 'invoice.overdue', daysMin: 1, daysMax: 180, outsider: false, fields: { amount: { type: 'amount', ops: ['is', 'more_than', 'less_than'] }, client: { type: 'id', ops: ['is', 'is_not', 'one_of', 'is_empty'] } } };
  const full = { ...emptyDraft('invoice.overdue'), name: ' Late ', members: ['m'] };
  it('sends amounts in cents, and nothing about whose the rule is', () => {
    const c = { key: 0, field: 'amount', op: 'more_than' as const, one: '50,000.50', many: [] };
    expect(draftBody({ ...full, conditions: [c] }, overdue, parseMoney)).toEqual({ body: { name: 'Late', trigger: 'invoice.overdue', days: 7, match: 'all', conditions: [{ field: 'amount', op: 'more_than', value: 5_000_050 }], tell: { members: ['m'], roles: [] } } });
  });
  it('says the first thing that is missing', () => {
    const problem = (d: typeof full) => (draftBody(d, overdue, parseMoney) as { problem: string }).problem;
    expect(problem({ ...full, name: ' ' })).toMatch(/name/);
    for (const days of ['0', '181', '1.5', '']) expect(problem({ ...full, days }), days).toBe('Choose from 1 to 180 days.');
    expect(problem({ ...full, conditions: [{ key: 0, field: 'amount', op: 'is', one: 'lots', many: [] }] })).toMatch(/amount/);
    expect(problem({ ...full, conditions: [{ key: 0, field: 'client', op: 'one_of', one: '', many: [] }] })).toMatch(/client/);
    expect(problem({ ...full, members: [] })).toBe('Choose who to tell.');
    expect((draftBody(full, undefined, parseMoney) as { problem: string }).problem).toMatch(/waits for/);
  });
  it('opens a saved rule as it was', () => {
    const conditions = [{ field: 'amount', op: 'more_than' as const, value: 5_000_050 }, { field: 'client', op: 'one_of' as const, value: ['c1', 'c2'] }, { field: 'client', op: 'is_empty' as const, value: null }];
    const made = draftBody(draftOf(rule({ conditions })), overdue, parseMoney);
    expect(made).toMatchObject({ body: { name: 'Late invoices', days: 7, conditions, tell: { members: [], roles: ['a'] } } });
  });
});

// Whether what happened meets a rule's conditions (migration 0066). Conditions are data: a field from the
// trigger's own list, one of a few comparisons, and a value of the field's kind. Nothing here reads the
// database, builds a query or runs anything a person wrote.

export type FieldType = 'amount' | 'date' | 'code' | 'id';
export interface Field { type: FieldType; values?: string[] }
export type Op = 'is' | 'is_not' | 'one_of' | 'more_than' | 'less_than' | 'is_empty';
export interface Condition { field: string; op: Op; value: unknown }

/** What each kind of field can be asked: the same list as rule_shape_ok() in the database. */
export const OPS: Record<FieldType, readonly Op[]> = {
  amount: ['is', 'more_than', 'less_than'],
  date: ['is', 'more_than', 'less_than'],
  code: ['is', 'is_not', 'one_of'],
  id: ['is', 'is_not', 'one_of', 'is_empty'],
};

/** A rule that asks something Axyon doesn't know: it is stopped, never guessed at. */
export class BrokenRule extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'BrokenRule';
  }
}

function meetsOne(c: Condition, fields: Record<string, Field>, payload: Record<string, unknown>): boolean {
  const field = Object.hasOwn(fields, c.field) ? fields[c.field]! : undefined;
  if (!field || !OPS[field.type]?.includes(c.op)) throw new BrokenRule('A condition Axyon does not know');
  const got = Object.hasOwn(payload, c.field) ? payload[c.field] : undefined;
  if (c.op === 'is_empty') return got === undefined;
  // Not there (an invoice in another currency has no amount to compare): only "is not" can be true of it.
  if (got === undefined || got === null) return c.op === 'is_not';
  const kind = field.type === 'amount' ? 'number' : 'string';
  const wanted = c.op === 'one_of' ? c.value : [c.value];
  if (!Array.isArray(wanted) || wanted.some((v) => typeof v !== kind)) throw new BrokenRule('A condition with a value of another kind');
  if (typeof got !== kind) return false;
  switch (c.op) {
    case 'is': case 'one_of': return wanted.includes(got);
    case 'is_not': return !wanted.includes(got);
    case 'more_than': return (got as number | string) > (wanted[0] as number | string);
    case 'less_than': return (got as number | string) < (wanted[0] as number | string);
  }
}

/** With no conditions, always. */
export function meets(match: 'all' | 'any', conditions: readonly Condition[], fields: Record<string, Field>, payload: Record<string, unknown>): boolean {
  // Every one is looked at, so a broken one is noticed whatever the others say.
  const each = conditions.map((c) => meetsOne(c, fields, payload));
  if (match !== 'all' && match !== 'any') throw new BrokenRule('Neither all nor any');
  return each.length === 0 || (match === 'all' ? each.every(Boolean) : each.some(Boolean));
}

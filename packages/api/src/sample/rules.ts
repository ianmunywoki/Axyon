import { createRule, switchRuleOn } from '../services/rules.js';
import { actIn, countFor, type SeedContext } from './kit.js';

/** Three sample rules by the company's owner, made through the same services as the API, once: only while there are none. One is on; nothing runs unless the server says AXYON_RULES=on. */
export async function addRuleSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'automation_rules')) > 0) return false;
  const { rows } = await ctx.pg.query<{ id: string }>(`select id from roles where company_id = $1::uuid and name = 'Accountant'`, [ctx.companyId]);
  const act = actIn(ctx);
  const make = (input: Parameters<typeof createRule>[3]) => act(ctx.owner.id, (sql, a) => createRule(sql, ctx.deps, a, input));
  const accountant = { roles: rows.map((r) => r.id) };
  const late = await make({ name: 'Late invoices', trigger: 'invoice.overdue', days: 7, tell: rows.length ? accountant : { members: [ctx.owner.id] } });
  await act(ctx.owner.id, (sql, a) => switchRuleOn(sql, ctx.deps, a, late.id));
  await make({ name: 'A big deal is won', trigger: 'deal.moved', conditions: [{ field: 'outcome', op: 'is', value: 'won' }, { field: 'value', op: 'more_than', value: 50_000_000 }], tell: { members: [ctx.owner.id] } });
  await make({ name: 'Urgent requests', trigger: 'request.opened', conditions: [{ field: 'priority', op: 'one_of', value: ['urgent', 'high'] }], tell: { members: [ctx.owner.id] } });
  return true;
}

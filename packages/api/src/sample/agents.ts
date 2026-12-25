import { makeAgent } from '../services/agents.js';
import { actIn, countFor, type SeedContext } from './kit.js';

/** One AI agent, made through the same service as the API, once: only while there is none. It is off and has no token, so nothing can read with it. */
export async function addAgentSample(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'agents')) > 0) return false;
  await actIn(ctx)(ctx.owner.id, (sql, a) => makeAgent(sql, ctx.deps, a, { name: 'Collections', sees: ['clients', 'invoices'], rowsPerDay: 2_000 }));
  return true;
}

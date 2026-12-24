import { notify } from '../services/notices.js';
import { countFor, type SeedContext } from './kit.js';

/** A few notices for the sample company's owner, so "For you" on Home can be seen filled in. As system work: no person raises these. */
export async function addNoticeSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'notices')) > 0) return false;
  await ctx.deps.db.run('axyon_app', { companyId: ctx.companyId }, async (sql) => {
    await notify(sql, { userId: ctx.owner.id, kind: 'mail_failed' });
    await notify(sql, { userId: ctx.owner.id, kind: 'mail_over_limit', params: { limit: 10 } });
  });
  return true;
}

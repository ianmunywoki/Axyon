import { makeDocument, previewDocument } from '../services/doc-merge.js';
import { createTemplate } from '../services/doc-templates.js';
import { STARTERS } from '../services/doc-fields.js';
import { actIn, countFor, type SeedContext } from './kit.js';

// Sample templates (development only): Axyon's four starting ones as they come, and one proposal made
// from the newest open quote. A contract and an NDA keep their gaps: no legal wording is made up here.

export async function addTemplateSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'doc_templates')) > 0) return false;
  const act = actIn(ctx);
  let proposal = '';
  for (const s of STARTERS) {
    const t = await act(ctx.owner.id, (sql, a) => createTemplate(sql, ctx.deps, a, { starter: s.key }));
    if (s.key === 'proposal') proposal = t.id;
  }
  const { rows: [quote] } = await ctx.pg.query<{ id: string }>(`select id from quotes where company_id = $1::uuid and status = 'open' order by issue_date desc, number desc limit 1`, [ctx.companyId]);
  if (!quote) return true;
  const asOwner = <T>(fn: Parameters<typeof act<T>>[1]) => act(ctx.owner.id, fn);
  const input = {
    templateId: proposal, quoteId: quote.id,
    answers: ['Sample text: a dependable network, and someone to call when it stops.', 'Sample text: we survey the office, install and test, and show your team how to use it.\n\nNew computers are not included.'],
  };
  const look = await previewDocument(ctx.deps, asOwner, input);
  await makeDocument(ctx.deps, asOwner, { ...input, fingerprint: look.fingerprint, blanksAreFine: true, on: { type: 'quote', id: quote.id } });
  return true;
}

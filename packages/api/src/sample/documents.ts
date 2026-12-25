import { type ParentType, uploadAttachment } from '../services/attachments.js';
import { createFolder, keepFile } from '../services/document-store.js';
import { paperPdf } from './attachments.js';
import { actIn, clientPicker, clientsOf, countFor, ensureStaff, type SeedContext } from './kit.js';

// Sample documents (development only): the company's library in folders, and papers on clients and
// invoices, added over the last year. All are written here, never real documents. Added once: only while
// the library is empty.

interface Sample { daysAgo: number; name: string; folder?: string; client?: string; invoice?: true; lines?: string[]; text?: string; versions?: [daysAgo: number, name: string][] }
const SAMPLES: Sample[] = [
  { daysAgo: 342, name: 'Certificate of incorporation.pdf', folder: 'Company papers' },
  { daysAgo: 342, name: 'KRA PIN certificate.pdf', folder: 'Company papers' },
  { daysAgo: 291, name: 'Leave and time off.pdf', folder: 'Policies', versions: [[118, 'Leave and time off.pdf']] },
  { daysAgo: 288, name: 'Information security policy.pdf', folder: 'Policies', versions: [[160, 'Information security policy v2.pdf'], [33, 'Information security policy v3.pdf']] },
  { daysAgo: 230, name: 'Office asset list.csv', text: 'Item,Where\nPrinter,Reception\nProjector,Meeting room\n' },
  { daysAgo: 205, name: 'Support agreement.pdf', client: 'Kilima' },
  { daysAgo: 171, name: 'Site survey.pdf', client: 'Simba' },
  { daysAgo: 121, name: 'Network diagram.pdf', client: 'Kilima' },
  { daysAgo: 96, name: 'Tax compliance certificate.pdf', folder: 'Company papers' },
  { daysAgo: 64, name: 'Public holidays.txt', folder: 'Policies', text: 'Sample only. See Payroll for the list Axyon uses.\n' },
  { daysAgo: 40, name: 'Mutual NDA.pdf', client: 'Nyota' },
  { daysAgo: 26, name: 'Signed delivery note.pdf', invoice: true },
  { daysAgo: 12, name: 'Client purchase order.pdf', invoice: true },
  { daysAgo: 5, name: 'Emergency contacts.csv', folder: 'Policies', text: 'Who,Number\nFire,999\nBuilding,0700 000 000\n' },
  { daysAgo: 2, name: 'Kick-off notes.txt', client: 'Mto', text: 'Sample notes: three sites, one pilot, weekly calls.\n' },
];

export async function addDocumentSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'attachments', 'in_library')) > 0) return false;
  const clients = await clientsOf(ctx);
  const { rows: invoices } = await ctx.pg.query<{ id: string }>(`select id from invoices where company_id = $1::uuid order by issue_date desc, number desc limit 2`, [ctx.companyId]);
  if (!clients.length || !invoices.length) return false;
  const pick = clientPicker(clients);
  const act = actIn(ctx);
  const accountant = await ensureStaff(ctx, 'accountant');
  const at = (daysAgo: number) => ({ ...ctx.deps, now: () => new Date(ctx.deps.now().getTime() - daysAgo * 86_400_000) });

  const folders = new Map<string, string>();
  for (const name of ['Company papers', 'Policies']) folders.set(name, (await act(ctx.owner.id, (sql, a) => createFolder(sql, ctx.deps, a, { on: 'library', name }))).id);

  for (const [i, s] of SAMPLES.entries()) {
    const [on, id]: [ParentType, string | undefined] = s.client ? ['client', pick(s.client, i).id] : s.invoice ? ['invoice', invoices.shift()?.id] : ['library', undefined];
    if (on === 'invoice' && !id) continue;
    // The accountant adds to the library; clients' papers, the owner.
    const who = on === 'client' ? ctx.owner.id : accountant;
    const bytes = (name: string) => (s.text ? Buffer.from(s.text) : paperPdf([name.replace(/\.pdf$/, ''), 'Sample data, not a real document.'])).toString('base64');
    const first = await act(who, (sql, a) => uploadAttachment(sql, at(s.daysAgo), a, { on, id, name: s.name, data: bytes(s.name), folderId: s.folder ? folders.get(s.folder) : undefined }));
    for (const [daysAgo, name] of s.versions ?? []) await act(who, (sql, a) => uploadAttachment(sql, at(daysAgo), a, { on, id, name, data: bytes(name), versionOf: first.id }));
    if (s.name === 'Support agreement.pdf') await act(ctx.owner.id, (sql, a) => keepFile(sql, ctx.deps, a, first.id, { kind: 'contract' }));
  }
  return true;
}

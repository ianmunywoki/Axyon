import { createCanned } from '../services/canned-replies.js';
import { type Audience, createArticle, publishArticle, writeVersion } from '../services/help-articles.js';
import { actIn, countFor, type SeedContext } from './kit.js';

// Sample saved replies and help articles (development only), made through the same services as the API,
// once: only while there are none.

const REPLIES: { title: string; body: string; shared: boolean }[] = [
  { title: 'We have your request', shared: true, body: 'Hello,\n\nThank you for writing. We have your request, {{ticket.number}}, and someone is looking at it now. We will write again today.\n\n{{my.name}}' },
  { title: 'Is it working now?', shared: true, body: 'Hello,\n\nWe have made a change that should fix this. Please try again and tell us whether it works.\n\nIf we don’t hear from you by the end of the week, we will take it as fixed.\n\n{{my.name}}' },
  { title: 'A visit to your office', shared: true, body: 'Hello,\n\nThis one needs a visit. Which morning this week suits {{client.name}}? Please make sure someone can let us into the server room.\n\n{{my.name}}' },
  { title: 'Which laptop is it?', shared: false, body: 'Hello,\n\nThere is a sticker under the laptop with a number that starts with AST. Please send us that number.\n\n{{my.name}}' },
];

interface Sample { title: string; category: string; audience: Audience; body: string; /** Opens in each of the last weeks, the latest last. */ weeks?: number[]; draft?: true; next?: string }
const ARTICLES: Sample[] = [
  { title: 'Someone clicked a link in a strange email', category: 'Security', audience: 'staff', weeks: [2, 0, 3, 1, 4, 2, 0, 5, 3, 2, 4, 9, 12],
    body: 'Act within the hour. The password matters more than the computer.\n\n## First\n\n1. End every session the person has open.\n2. Change their password while they are on the phone.\n3. Check their mailbox for **rules that forward or delete mail**.\n\n## Then\n\n- Look at the sign-in log for places outside Kenya.\n- Ask whether anyone else got the same email.\n- Write what you found as a staff note, with times.\n\nIf a payment was changed or made, call the client’s owner. *Don’t wait for a reply by email.*' },
  { title: 'Set up company email on a phone', category: 'Email', audience: 'clients', weeks: [1, 3, 2, 4, 6, 3, 5, 4, 7, 5, 6, 8, 5],
    body: 'After this, your work email arrives on your phone. It takes about five minutes.\n\n## On an iPhone\n\n1. Open **Settings**, then **Mail**, then **Accounts**.\n2. Press **Add Account** and choose your company’s email.\n3. Type your work email address and password.\n\n## On an Android phone\n\n1. Open the **Gmail** app and press your picture at the top.\n2. Press **Add another account**.\n3. Type your work email address and password.\n\nWe will never ask you for your password by phone or email.' },
  { title: 'Reset your email password', category: 'Email', audience: 'clients', weeks: [0, 2, 1, 1, 3, 2, 2, 4, 1, 3, 2, 3, 4],
    body: 'You need the phone that gets your sign-in codes.\n\n1. Open the sign-in page and press **Forgot password**.\n2. Type the code from your phone.\n3. Choose a new password: three or four words you will remember.\n\n### If you have lost the phone\n\nCall us. We will ask your manager to confirm it is you.',
    next: 'You need the phone that gets your sign-in codes.\n\n1. Open the sign-in page and press **Forgot password**.\n2. Type the code from your phone.\n3. Choose a new password: three or four words you will remember.\n4. Sign in again on every phone and computer you use.\n\n### If you have lost the phone\n\nCall us. We will ask your manager to confirm it is you.' },
  { title: 'Before a site visit', category: 'Visits', audience: 'staff', weeks: [3, 2, 2, 1, 0, 2, 3, 1, 2, 0, 1, 2, 1],
    body: '- Read the whole request, notes included.\n- Call to say when you will arrive.\n- Take the long cable, a label printer and a spare access point.\n- Fill in the visit form before you leave the site.' },
  { title: 'Restore a file from last night’s copy', category: 'Backups', audience: 'staff', weeks: [0, 0, 1, 0, 0, 2, 0, 1, 0, 0, 3, 0, 1],
    body: 'Ask for the file’s name, its folder and when it was last right.\n\n1. Find the copy from the night before that.\n2. Restore it **beside** the file they have now, never over it.\n3. Ask them to open it and say it is the right one.\n\nWrite the date of the copy in the request.' },
  { title: 'A printer that prints blank pages', category: 'Hardware', audience: 'staff', weeks: [0, 1, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 2],
    body: 'Most of the time it is the ink.\n\n1. Take the new cartridge out and pull off the tape.\n2. Print the printer’s own test page.\n3. If that is blank too, clean the heads twice, then log a visit.' },
  { title: 'What to do when the internet is down', category: 'Network', audience: 'clients', draft: true,
    body: 'Two checks tell us most of what we need.\n\n1. Is it everyone, or one computer?\n2. Are the lights on the box by the door green?\n\nSend us both answers from your phone.' },
];

export async function addKnowledgeSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'canned_replies')) > 0 || (await countFor(ctx, 'kb_articles')) > 0) return false;
  const act = actIn(ctx);
  for (const r of REPLIES) await act(ctx.owner.id, (sql, a) => createCanned(sql, a, r));
  for (const s of ARTICLES) {
    const id = await act(ctx.owner.id, async (sql, a) => {
      const made = (await createArticle(sql, a, s)).article;
      if (!s.draft) await publishArticle(sql, a, made.id, { versionId: made.newest!.id, audience: s.audience });
      if (s.next) await writeVersion(sql, a, made.id, { ...s, body: s.next, basedOn: 1 });
      return made.id;
    });
    // Opens are counted on the day they happen; sample ones were weeks ago, so the local database's superuser writes them.
    for (const [i, n] of (s.weeks ?? []).entries()) {
      if (n) await ctx.pg.query(`insert into kb_article_reads (company_id, article_id, day, opens) values ($1::uuid, $2::uuid, (now() at time zone 'Africa/Nairobi')::date - $3::int, $4)`, [ctx.companyId, id, (s.weeks!.length - 1 - i) * 7 + 2, n]);
    }
  }
  return true;
}

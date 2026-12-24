// Help articles and saved replies in the web app: what the API sends, and an article's text read into
// blocks that React shows as elements (components/ArticleText.tsx). It is a small set of marks and nothing
// else: headings, lists, bold, italic, code and https:// links. Everything outside it, HTML included, is
// text and is shown as the characters typed. No part of it is ever put into a page as HTML.

import { textParts } from './desk';

export type Audience = 'staff' | 'clients';
export type ArticleStatus = 'draft' | 'published' | 'archived';
export interface ArticleSummary {
  id: string; title: string; category: string | null; audience: Audience; status: ArticleStatus; updatedAt: string;
  /** Something newer is written and not published (told to writers only). */
  unpublished: boolean;
  /** Opens in each of the last 13 weeks, oldest first; empty unless published. */
  weeks: number[];
}
export interface ArticleList { articles: ArticleSummary[]; more: boolean; can: { write: boolean } }
export interface ArticleVersion { id: string; number: number; title: string; category: string | null; by: string; at: string; published: { by: string; at: string } | null }
export type FullVersion = ArticleVersion & { body: string };
export interface ArticleDetail {
  article: { id: string; audience: Audience; status: ArticleStatus; live: FullVersion | null; newest: FullVersion | null };
  versions: ArticleVersion[];
  can: { write: boolean; publish: boolean; takeDown: boolean; changeAudience: boolean };
}
export interface SavedReply { id: string; title: string; body: string; shared: boolean; mine: boolean; by: string; updatedAt: string; canChange: boolean }
export interface SavedReplyList { replies: SavedReply[]; can: { create: boolean; share: boolean }; placeholders: string[] }

export const ARTICLE_MAX = 50_000;
export const AUDIENCE_WORDS: Record<Audience, string> = { staff: 'Staff', clients: 'Clients' };
export const ARTICLE_STATUS: Record<ArticleStatus, { label: string; tone: 'success' | 'neutral' | 'warning' }> = {
  published: { label: 'Published', tone: 'success' },
  draft: { label: 'Draft', tone: 'warning' },
  archived: { label: 'Archived', tone: 'neutral' },
};
export const opens = (a: { weeks: readonly number[] }) => a.weeks.reduce((n, w) => n + w, 0);

/** The page's one sentence: "Six articles are published: four for staff and two for clients." */
export function articleSummary(rows: readonly Pick<ArticleSummary, 'status' | 'audience' | 'unpublished'>[]): string {
  const words = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const count = (n: number) => words[n] ?? String(n);
  const start = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const live = rows.filter((r) => r.status === 'published');
  if (live.length === 0) return 'Nothing is published yet.';
  const staff = live.filter((r) => r.audience === 'staff').length;
  const clients = live.length - staff;
  const whom = staff && clients ? `: ${count(staff)} for staff and ${count(clients)} for clients` : staff ? ', for staff' : ', for clients';
  const waiting = live.filter((r) => r.unpublished).length;
  return `${start(count(live.length))} ${live.length === 1 ? 'article is' : 'articles are'} published${whom}.${waiting ? ` ${start(count(waiting))} ${waiting === 1 ? 'has' : 'have'} changes not published yet.` : ''}`;
}

// ------------------------------------------------------------ saved replies

/** The names Axyon can fill in, in the words of the page. */
export const PLACEHOLDER_WORDS: Record<string, string> = { 'client.name': 'Client’s name', 'ticket.number': 'Request number', 'my.name': 'Your name' };
/** The first name still to be filled in, if any: such a reply isn't ready to send. */
export function unfilled(text: string): string | null {
  const m = /\{\{(client\.name|ticket\.number|my\.name)\}\}/.exec(text);
  return m ? m[0] : null;
}
/** Put `insert` where the cursor is. */
export const insertAt = (text: string, start: number, end: number, insert: string) => ({ text: text.slice(0, start) + insert + text.slice(end), at: start + insert.length });

// --------------------------------------------------------- an article's text

export type Inline = { kind: 'text'; text: string } | { kind: 'code'; text: string } | { kind: 'link'; text: string; href: string } | { kind: 'strong' | 'em'; parts: Inline[] };
export type Block =
  | { kind: 'heading'; level: 2 | 3; parts: Inline[] }
  | { kind: 'text'; parts: Inline[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Inline[][] }
  | { kind: 'code'; text: string };

/** The address, if it is one a link may open: https:// and no name hiding the real host (textParts' own rule). */
function safeHref(url: string): string | null {
  const [only, ...rest] = textParts(url);
  return only && rest.length === 0 && 'href' in only ? only.href : null;
}
/**
 * Whether a link's words name a site other than the one it opens. Every address anywhere in them counts,
 * whatever stands around it: "Sign in at https://radd.co.ke", "(radd.co.ke)", "radd.co.ke:443".
 */
function namesAnotherSite(label: string, href: string): boolean {
  const bare = (host: string) => host.toLowerCase().replace(/^www\./, '');
  const opens = bare(new URL(href).hostname);
  const named = label.normalize('NFKC').replace(/[\u3002\u2024]/g, '.').match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu) ?? [];
  // "2.10" and "e.g." are not sites; "192.168.1.1" is.
  return named.some((n) => (/\.[\p{L}\p{N}_-]*\p{L}[\p{L}\p{N}_-]+$|\.[\p{N}_-]+\p{L}$/u.test(n) || /^\d+(?:\.\d+){3}$/.test(n)) && bare(n) !== opens);
}

/**
 * One run of text into its parts. Goes over it once: where the next closing mark is, is remembered, so
 * fifty thousand opening marks with no end cost no more than fifty thousand letters.
 */
export function inlineParts(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  const found = new Map<string, number>();
  const next = (mark: string, from: number): number => {
    const known = found.get(mark);
    if (known !== undefined && (known === -1 || known >= from)) return known;
    const at = text.indexOf(mark, from);
    found.set(mark, at);
    return at;
  };
  let plain = 0;
  const flush = (to: number) => {
    if (to > plain) for (const p of textParts(text.slice(plain, to))) out.push('href' in p ? { kind: 'link', text: p.text, href: p.href } : { kind: 'text', text: p.text });
  };
  let i = 0;
  const take = (from: number, to: number, part: Inline) => {
    flush(from);
    out.push(part);
    plain = i = to;
  };
  const spaced = (from: number, to: number) => /\s/.test(text[from]!) || /\s/.test(text[to - 1]!);
  while (i < text.length) {
    const c = text[i];
    // An address is one piece, whatever marks are in it.
    if (c === 'h' && text.startsWith('https://', i)) {
      while (i < text.length && !/\s/.test(text[i]!)) i++;
      continue;
    }
    if (c === '`') {
      const end = next('`', i + 1);
      if (end > i + 1) { take(i, end + 1, { kind: 'code', text: text.slice(i + 1, end) }); continue; }
    } else if (c === '*' && depth < 3) {
      const mark = text[i + 1] === '*' ? '**' : '*';
      const from = i + mark.length;
      const end = next(mark, from);
      if (end > from && !spaced(from, end)) {
        take(i, end + mark.length, { kind: mark === '**' ? 'strong' : 'em', parts: inlineParts(text.slice(from, end), depth + 1) });
        continue;
      }
      i = from;
      continue;
    } else if (c === '[') {
      const mid = next('](', i + 1);
      const end = mid > i + 1 ? next(')', mid + 2) : -1;
      if (end > -1 && mid - i <= 300 && end - mid <= 2000) {
        const label = text.slice(i + 1, mid);
        const href = safeHref(text.slice(mid + 2, end));
        if (href && label.trim() && !label.includes('[')) {
          if (!namesAnotherSite(label, href)) { take(i, end + 1, { kind: 'link', text: label, href }); continue; }
          // The words stay words, and the link shows where it really goes.
          flush(i);
          out.push({ kind: 'text', text: `${label} (` }, { kind: 'link', text: href, href }, { kind: 'text', text: ')' });
          plain = i = end + 1;
          continue;
        }
      }
    }
    i++;
  }
  flush(text.length);
  return out;
}

/** An article's text into blocks. Whatever isn't one of the marks is a paragraph, as typed. */
export function articleBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; start: number; items: string[][] } | null = null;
  const close = () => {
    if (para.length) out.push({ kind: 'text', parts: inlineParts(para.join('\n')) });
    if (list) out.push({ kind: 'list', ordered: list.ordered, start: list.start, items: list.items.map((x) => inlineParts(x.join('\n'))) });
    para = [];
    list = null;
  };
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]!;
    if (l.startsWith('```')) {
      close();
      const code: string[] = [];
      while (++n < lines.length && !lines[n]!.startsWith('```')) code.push(lines[n]!);
      out.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (!l.trim()) {
      // A blank line between two items of one list doesn't end it.
      const after = lines[n + 1];
      if (list && after !== undefined && itemOf(after)?.ordered === (list as { ordered: boolean }).ordered) continue;
      close();
      continue;
    }
    const heading = /^(#{1,3}) +(\S.*)$/.exec(l);
    if (heading) {
      close();
      out.push({ kind: 'heading', level: heading[1]!.length === 3 ? 3 : 2, parts: inlineParts(heading[2]!) });
      continue;
    }
    const item = itemOf(l);
    if (item) {
      if (!list || list.ordered !== item.ordered) {
        close();
        list = { ordered: item.ordered, start: item.start, items: [] };
      }
      list.items.push([item.text]);
      continue;
    }
    // A line set in from the edge goes on with the item above it.
    if (list && /^\s/.test(l)) list.items.at(-1)!.push(l.trim());
    else {
      if (list) close();
      para.push(l);
    }
  }
  close();
  return out;
}

function itemOf(l: string): { ordered: boolean; start: number; text: string } | null {
  const bullet = /^ {0,3}[-*•] +(\S.*)$/.exec(l);
  if (bullet) return { ordered: false, start: 1, text: bullet[1]! };
  const number = /^ {0,3}(\d{1,3})[.)] +(\S.*)$/.exec(l);
  return number ? { ordered: true, start: Number(number[1]), text: number[2]! } : null;
}

// ------------------------------------------------------ the editor's buttons

export type Mark = 'heading' | 'bold' | 'list' | 'steps' | 'link';
/** Put a mark on what is selected, as the editor's buttons do. Answers the new text and what to select next. */
export function applyMark(text: string, start: number, end: number, mark: Mark): { text: string; start: number; end: number } {
  if (mark === 'bold' || mark === 'link') {
    const picked = text.slice(start, end) || (mark === 'bold' ? 'important' : 'words to click');
    const made = mark === 'bold' ? `**${picked}**` : `[${picked}](https://)`;
    const from = mark === 'bold' ? start + 2 : start + made.length - 1;
    return { text: text.slice(0, start) + made + text.slice(end), start: from, end: mark === 'bold' ? from + picked.length : from };
  }
  // The others go at the front of each whole line the selection touches.
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const stop = text.indexOf('\n', end);
  const to = stop === -1 ? text.length : stop;
  const lines = text.slice(from, to).split('\n');
  const made = (mark === 'heading' ? [`## ${lines.join(' ')}`] : lines.map((l, i) => (mark === 'list' ? `- ${l}` : `${i + 1}. ${l}`))).join('\n');
  // A list or heading right under a line of text needs no blank line, but reads better with one.
  const gap = from > 0 && text[from - 2] !== '\n' && !itemOf(text.slice(text.lastIndexOf('\n', from - 2) + 1, from - 1)) ? '\n' : '';
  return { text: text.slice(0, from) + gap + made + text.slice(to), start: from + gap.length + made.length, end: from + gap.length + made.length };
}

import type { Sql } from '../db.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../errors.js';
import { audit } from './books.js';
import { line, text } from './desk.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid } from './validate.js';

// Help articles (migration 0049): for staff, or for clients once the portal is built. What an article says
// is in its versions, which never change. Readers see the published version; what is written after it waits
// until it is published too. Publishing for clients needs desk:approve, for staff desk:edit.
//
// An article's text is plain text with a few marks. It is stored and sent as text, and the web app turns
// the marks into page elements (lib/article.ts). Never build HTML from it, here or anywhere.

export const AUDIENCES = ['staff', 'clients'] as const;
export type Audience = (typeof AUDIENCES)[number];
export type ArticleStatus = 'draft' | 'published' | 'archived';
export const ARTICLE_MAX = 50_000;
/** Versions one person may save in an hour (guard_kb_article_version, 0049). */
export const VERSIONS_PER_HOUR = 60;
/** The picture on the list: opens by week, this many weeks back. */
export const READ_WEEKS = 13;
const LIST_LIMIT = 500;

function audienceOf(value: unknown): Audience {
  if (!(AUDIENCES as readonly unknown[]).includes(value)) throw badRequest('INVALID_AUDIENCE', 'Choose who the article is for: staff or clients');
  return value as Audience;
}

export interface ArticleInput { title?: unknown; category?: unknown; body?: unknown; audience?: unknown; basedOn?: unknown }

function wordsOf(input: ArticleInput) {
  const title = line(input?.title, 200, 'Title');
  if (!title) throw badRequest('INVALID_TITLE', 'Give the article a title');
  const category = line(input?.category, 60, 'Category');
  const body = text(input?.body, 'The article', ARTICLE_MAX);
  if (!body) throw badRequest('INVALID_BODY', 'Write the article first');
  return { title, category, body };
}

/** Whether this person sees drafts, older versions and archived articles. */
const writes = (actor: Actor) => actor.can('desk', 'edit') || actor.can('desk', 'approve');
const mayPublish = (actor: Actor, audience: Audience) => actor.can('desk', audience === 'clients' ? 'approve' : 'edit');
function assertWrites(actor: Actor) {
  if (!actor.can('desk', 'approve')) assertCan(actor, 'desk', 'edit');
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

interface ArticleRow { id: string; audience: Audience; status: ArticleStatus; current_version_id: string | null }
/** One article, if this person can see it: to anyone else it does not exist. */
async function articleRow(sql: Sql, id: string, hold = false): Promise<ArticleRow> {
  if (!isUuid(id)) throw notFound('Article');
  const { rows } = await sql.query<ArticleRow>(`select id, audience, status, current_version_id from kb_articles where id = $1::uuid${hold ? ' for update' : ''}`, [id]);
  if (!rows[0]) throw notFound('Article');
  return rows[0];
}

// ------------------------------------------------------------------- reading

interface ListRow { id: string; audience: Audience; status: ArticleStatus; title: string; category: string | null; at: Date; newest: number; number: number; weeks: number[] | null }

/**
 * The articles this person can see: what is published, and drafts and archived ones for people who write
 * or publish. Each under the title readers see, or its newest title while nobody can read it.
 */
export async function listArticles(sql: Sql, actor: Actor) {
  assertCan(actor, 'desk', 'view');
  const { rows } = await sql.query<ListRow>(
    `select a.id, a.audience, a.status, v.title, v.category, coalesce(v.published_at, v.created_at) as at, v.number,
            (select max(x.number) from kb_article_versions x where x.article_id = a.id) as newest, w.weeks
       from kb_articles a
       join lateral (select * from kb_article_versions x where x.article_id = a.id order by coalesce(x.id = a.current_version_id, false) desc, x.number desc limit 1) v on true
       left join lateral (
         select to_jsonb(array_agg(coalesce(s.n, 0) order by k.ago desc)) as weeks
           from generate_series(0, ${READ_WEEKS - 1}) as k(ago)
           left join (select ((now() at time zone 'Africa/Nairobi')::date - r.day) / 7 as ago, sum(r.opens)::int as n
                        from kb_article_reads r where r.article_id = a.id and r.day > (now() at time zone 'Africa/Nairobi')::date - ${READ_WEEKS * 7} group by 1) s on s.ago = k.ago
       ) w on a.status = 'published'
      order by lower(v.title), a.id limit ${LIST_LIMIT + 1}`,
  );
  return {
    articles: rows.slice(0, LIST_LIMIT).map((r) => ({
      id: r.id, title: r.title, category: r.category, audience: r.audience, status: r.status, updatedAt: iso(r.at)!,
      /** Something newer has been written and not published. Only its writers are told. */
      unpublished: writes(actor) && r.status === 'published' && r.newest > r.number,
      /** Opens in each of the last 13 weeks, oldest first, for what is published. */
      weeks: r.weeks ?? [],
    })),
    more: rows.length > LIST_LIMIT,
    can: { write: actor.can('desk', 'edit') },
  };
}

interface VersionRow { id: string; number: number; title: string; category: string | null; body?: string; by: string | null; created_at: Date; publisher: string | null; published_at: Date | null }
const VERSION = `v.id, v.number, v.title, v.category, u.display_name as by, v.created_at, p.display_name as publisher, v.published_at`;
const PEOPLE = `left join users u on u.id = v.created_by left join users p on p.id = v.published_by`;
const versionShape = (v: VersionRow) => ({
  id: v.id, number: v.number, title: v.title, category: v.category, by: v.by ?? 'Someone who has left', at: iso(v.created_at)!,
  published: v.published_at ? { by: v.publisher ?? 'Someone who has left', at: iso(v.published_at)! } : null,
});

async function versionOf(sql: Sql, articleId: string, versionId: string): Promise<VersionRow> {
  if (!isUuid(versionId)) throw notFound('Version');
  const { rows } = await sql.query<VersionRow>(`select ${VERSION}, v.body from kb_article_versions v ${PEOPLE} where v.id = $1::uuid and v.article_id = $2::uuid`, [versionId, articleId]);
  if (!rows[0]) throw notFound('Version');
  return rows[0];
}

/** One article. Readers get the published version; people who write or publish also get the newest one and the list of all. */
export async function getArticle(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'desk', 'view');
  if (!isUuid(id)) throw notFound('Article');
  // One statement, so the article and its versions are from the same moment: with two, a version published
  // in between is neither the one people read nor there at all. The policy gives a reader that one alone.
  const { rows: versions } = await sql.query<VersionRow & { live: boolean; audience: Audience; status: ArticleStatus; words: string | null }>(
    `select ${VERSION}, a.audience, a.status, coalesce(v.id = a.current_version_id, false) as live,
            case when v.id = a.current_version_id or v.number = max(v.number) over () then v.body end as words
       from kb_articles a join kb_article_versions v on v.article_id = a.id ${PEOPLE} where a.id = $1::uuid order by v.number desc`, [id]);
  const newest = versions[0];
  if (!newest) throw notFound('Article');
  const a = { id: id.toLowerCase(), audience: newest.audience, status: newest.status };
  const live = versions.find((v) => v.live) ?? null;
  const full = (v: (typeof versions)[number]) => ({ ...versionShape(v), body: v.words! });
  const open = a.status !== 'archived';
  return {
    article: { id: a.id, audience: a.audience, status: a.status, live: live ? full(live) : null, newest: writes(actor) && newest.id !== live?.id ? full(newest) : null },
    versions: writes(actor) ? versions.map(versionShape) : [],
    can: {
      write: open && actor.can('desk', 'edit'),
      /** Any version but the one people already read. */
      publish: open && mayPublish(actor, a.audience),
      takeDown: writes(actor),
      changeAudience: a.status === 'draft' && actor.can('desk', 'edit'),
    },
  };
}

/** What an older version said, for the people who write and publish. */
export async function getVersion(sql: Sql, actor: Actor, id: string, versionId: string) {
  assertWrites(actor);
  const v = await versionOf(sql, (await articleRow(sql, id)).id, versionId);
  return { ...versionShape(v), body: v.body! };
}

/** Count that someone opened a published article. How often, by day; never who. */
export async function countRead(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'desk', 'view');
  await sql.query(`select count_article_read($1::uuid)`, [(await articleRow(sql, id)).id]);
  return { ok: true };
}

// ------------------------------------------------------------------- writing

async function saveVersion(sql: Sql, actor: Actor, articleId: string, w: ReturnType<typeof wordsOf>): Promise<{ id: string; number: number }> {
  const { rows: [lately] } = await sql.query<{ n: number }>(`select count(*)::int as n from kb_article_versions where created_by = $1::uuid and created_at > now() - interval '1 hour'`, [actor.userId]);
  if (lately!.n >= VERSIONS_PER_HOUR) throw tooMany(`You’ve saved ${VERSIONS_PER_HOUR} versions in the last hour, the most one person can. Try again later.`);
  const { rows: [row] } = await sql.query<{ id: string; number: number }>(
    `insert into kb_article_versions (company_id, article_id, title, category, body, created_by) values ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid) returning id, number`,
    [actor.companyId, articleId, w.title, w.category, w.body, actor.userId]);
  return row!;
}

/** Start an article, as a draft. */
export async function createArticle(sql: Sql, actor: Actor, input: ArticleInput) {
  assertCan(actor, 'desk', 'edit');
  const audience = audienceOf(input?.audience);
  const w = wordsOf(input);
  const { rows: [row] } = await sql.query<{ id: string }>(`insert into kb_articles (company_id, audience, created_by) values ($1::uuid, $2, $3::uuid) returning id`, [actor.companyId, audience, actor.userId]);
  await saveVersion(sql, actor, row!.id, w);
  await audit(sql, actor, 'article.started', 'kb_article', row!.id, { audience });
  return getArticle(sql, actor, row!.id);
}

/**
 * Save a new version. `basedOn` is the number of the version the writer had open: if somebody has saved
 * another since, theirs is not written over without a word. What readers see does not change.
 */
export async function writeVersion(sql: Sql, actor: Actor, id: string, input: ArticleInput) {
  assertCan(actor, 'desk', 'edit');
  const w = wordsOf(input);
  if (!Number.isInteger(input.basedOn)) throw badRequest('INVALID_VERSION', 'Open the article again, then change it');
  const a = await articleRow(sql, id, true);
  if (a.status === 'archived') throw conflict('ARTICLE_ARCHIVED', 'This article is archived. Bring it back before changing it.');
  const { rows: [newest] } = await sql.query<{ number: number; title: string; category: string | null; body: string }>(
    `select number, title, category, body from kb_article_versions where article_id = $1::uuid order by number desc limit 1`, [a.id]);
  if (newest!.number !== input.basedOn) throw conflict('ARTICLE_CHANGED', 'Someone saved a newer version while you were writing. Copy your text, open the article again and add it to theirs.');
  // Saving with nothing changed makes no version.
  if (newest!.title !== w.title || newest!.category !== w.category || newest!.body !== w.body) {
    const v = await saveVersion(sql, actor, a.id, w);
    await audit(sql, actor, 'article.written', 'kb_article', a.id, { version: v.number, audience: a.audience });
  }
  return getArticle(sql, actor, a.id);
}

/** Change who a draft is for. A published one is taken down first, so nothing reaches clients unpublished. */
export async function setAudience(sql: Sql, actor: Actor, id: string, input: { audience?: unknown }) {
  assertCan(actor, 'desk', 'edit');
  const audience = audienceOf(input?.audience);
  const a = await articleRow(sql, id, true);
  if (a.status !== 'draft') throw conflict('ARTICLE_NOT_DRAFT', a.status === 'published' ? 'Take the article down before changing who it is for.' : 'Bring the article back before changing who it is for.');
  if (audience !== a.audience) {
    await sql.query(`update kb_articles set audience = $2 where id = $1::uuid`, [a.id, audience]);
    await audit(sql, actor, 'article.audience_changed', 'kb_article', a.id, { from: a.audience, to: audience });
  }
  return getArticle(sql, actor, a.id);
}

/**
 * Publish one version, named by whoever read it. The permission goes by the audience they were shown,
 * before anything is looked up; if that has changed since, nothing is published.
 */
export async function publishArticle(sql: Sql, actor: Actor, id: string, input: { versionId?: unknown; audience?: unknown }) {
  assertWrites(actor);
  const audience = audienceOf(input?.audience);
  if (!mayPublish(actor, audience)) {
    throw forbidden(audience === 'clients' ? 'Your role can write articles for clients but not publish them. Ask someone who can.' : 'Your role can publish articles for clients, not for staff.');
  }
  if (!isUuid(input.versionId)) throw badRequest('INVALID_VERSION', 'Choose the version to publish');
  const a = await articleRow(sql, id, true);
  if (a.status === 'archived') throw conflict('ARTICLE_ARCHIVED', 'This article is archived. Bring it back before publishing it.');
  if (a.audience !== audience) throw conflict('ARTICLE_CHANGED', 'Who this article is for has changed since you opened it. Open it again before publishing.');
  const v = await versionOf(sql, a.id, input.versionId);
  if (v.id !== a.current_version_id) {
    await sql.query(`update kb_articles set status = 'published', current_version_id = $2::uuid where id = $1::uuid`, [a.id, v.id]);
    await audit(sql, actor, 'article.published', 'kb_article', a.id, { version: v.number, audience });
  }
  return getArticle(sql, actor, a.id);
}

/** Take an article down (or bring an archived one back): `draft`. Or put it away: `archived`. Nothing is deleted. */
export async function setArticleStatus(sql: Sql, actor: Actor, id: string, input: { status?: unknown }) {
  assertWrites(actor);
  const to = input?.status;
  if (to !== 'draft' && to !== 'archived') throw badRequest('INVALID_STATUS', 'Choose draft or archived. Publishing is a step of its own.');
  const a = await articleRow(sql, id, true);
  if (a.status !== to) {
    await sql.query(`update kb_articles set status = $2, current_version_id = null where id = $1::uuid`, [a.id, to]);
    await audit(sql, actor, to === 'archived' ? 'article.archived' : a.status === 'archived' ? 'article.brought_back' : 'article.taken_down', 'kb_article', a.id, { audience: a.audience, from: a.status });
  }
  return getArticle(sql, actor, a.id);
}

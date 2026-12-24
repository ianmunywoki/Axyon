'use client';

import { BookOpen, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-knowledge.css';
import { DeskTabs } from '@/components/DeskTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { ARTICLE_PICKS, Reads } from '@/components/viz/Reads';
import { PickChip } from '@/components/viz/VizFrame';
import { ARTICLE_STATUS, articleSummary, AUDIENCE_WORDS, opens, type ArticleList, type ArticleStatus, type ArticleSummary, type Audience } from '@/lib/article';
import { useLinked } from '@/lib/linked';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';

const COLUMNS: Record<'title' | 'category' | 'audience' | 'status' | 'opens' | 'updated', Column<ArticleSummary>> = {
  title: { value: (a) => a.title },
  category: { value: (a) => a.category },
  audience: { value: (a) => AUDIENCE_WORDS[a.audience] },
  status: { value: (a) => ['published', 'draft', 'archived'].indexOf(a.status) },
  opens: { value: (a) => (a.status === 'published' ? opens(a) : null), first: 'desc' },
  updated: { value: (a) => a.updatedAt, first: 'desc' },
};
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Help articles, by category: what is published, and for people who write them, drafts and archived ones. */
export default function HelpArticlesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const writer = can('desk:edit') || can('desk:approve');
  const [status, setStatus] = useState<ArticleStatus>('published');
  const [audience, setAudience] = useState<Audience | 'all'>('all');
  const [find, setFind] = useState('');
  const { data, error, loading } = useApi<ArticleList>(`/v1/companies/${companyId}/desk/articles`);
  const linked = useLinked();

  const all = data?.articles;
  const filtered = useMemo(() => {
    const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return all?.filter((a) => a.status === status && (audience === 'all' || a.audience === audience) && words.every((w) => `${a.title} ${a.category ?? ''}`.toLowerCase().includes(w)));
  }, [all, status, audience, find]);
  const { rows, chipLabel, pick } = usePickFilter(linked, {
    kinds: ARTICLE_PICKS, rows: filtered, matches: (p, a) => a.id === p.id, label: (p) => all?.find((a) => a.id === p.id)?.title ?? null,
  });
  const { sorted, sort, toggle } = useSort('articles', rows, COLUMNS, { key: 'category', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((a) => a.id).join());
  const href = (id: string) => `/c/${companyId}/help-desk/articles/${id}`;
  const narrowed = audience !== 'all' || Boolean(find.trim());
  const show = (s: ArticleStatus) => { linked.setPick(null); setStatus(s); };

  if (error && !data) {
    return <main className="page page-narrow"><DeskTabs companyId={companyId} /><h1 className="title">Help articles</h1><ErrorNote message={error} /></main>;
  }
  return (
    <main className="page">
      <DeskTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Help articles</h1>
        {can('desk:edit') && <Link className="btn btn-primary" href={`/c/${companyId}/help-desk/articles/new`}><Plus size={18} aria-hidden /> New article</Link>}
      </div>
      <p className="lead">{data ? articleSummary(data.articles) : ' '}</p>
      <ErrorNote message={error} />

      <div className="desk-filters">
        {writer && (
          <div className="segmented" role="group" aria-label="Published, drafts or archived">
            <button type="button" aria-pressed={status === 'published'} onClick={() => show('published')}>Published</button>
            <button type="button" aria-pressed={status === 'draft'} onClick={() => show('draft')}>Drafts</button>
            <button type="button" aria-pressed={status === 'archived'} onClick={() => show('archived')}>Archived</button>
          </div>
        )}
        <div className="segmented" role="group" aria-label="Who the articles are for">
          <button type="button" aria-pressed={audience === 'all'} onClick={() => setAudience('all')}>Everyone</button>
          <button type="button" aria-pressed={audience === 'staff'} onClick={() => setAudience('staff')}>Staff</button>
          <button type="button" aria-pressed={audience === 'clients'} onClick={() => setAudience('clients')}>Clients</button>
        </div>
        <input className="input search" type="search" value={find} maxLength={100} onChange={(e) => setFind(e.target.value)} placeholder="Find by title or category" aria-label="Find an article by title or category" />
      </div>

      {status === 'published' && filtered && <Reads articles={filtered} linked={linked} onPick={linked.setPick} hrefOf={href} />}
      <PickChip pick={pick} label={chipLabel} onClear={() => linked.setPick(null)} />

      {data && sorted.length === 0 ? (
        <div className="card empty">
          <BookOpen size={24} aria-hidden className="muted" />
          <p className="heading">{narrowed ? 'Nothing matches' : status === 'published' ? 'Nothing is published yet' : status === 'draft' ? 'No drafts' : 'Nothing is archived'}</p>
          <p className="muted">{narrowed ? 'Choose everyone and clear the search to see the rest.' : status === 'published' ? 'Write down the answer to something people keep asking, then publish it.' : status === 'draft' ? 'A new article starts here, and one that is taken down comes back here.' : 'Articles nobody needs any more go here. Nothing is deleted.'}</p>
        </div>
      ) : data && (
        <div className="table-wrap">
          <table className="table article-table" aria-busy={loading}>
            <caption className="sr-only">Help articles. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="title" sort={sort} onSort={toggle}>Article</SortTh>
                <SortTh k="category" sort={sort} onSort={toggle}>Category</SortTh>
                <SortTh k="audience" sort={sort} onSort={toggle}>For</SortTh>
                {writer && <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>}
                {status === 'published' && <SortTh k="opens" sort={sort} onSort={toggle} num>Opened</SortTh>}
                <SortTh k="updated" sort={sort} onSort={toggle}>{status === 'published' ? 'Published' : 'Written'}</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((a) => (
                <tr key={a.id} data-key={a.id} data-hot={linked.hover === a.id || undefined} style={{ cursor: 'pointer' }}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') linked.setHover(a.id); }} onPointerLeave={() => linked.setHover(null)}
                  onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) router.push(href(a.id)); }}>
                  <td><span className="article-name"><Link href={href(a.id)} onFocus={() => linked.setHover(a.id)} onBlur={() => linked.setHover(null)}>{a.title}</Link>{a.unpublished && <span className="small muted">Changes not published yet</span>}</span></td>
                  <td>{a.category ?? <span className="muted">None</span>}</td>
                  <td>{AUDIENCE_WORDS[a.audience]}</td>
                  {writer && <td><Chip key={a.status} {...ARTICLE_STATUS[a.status]} /></td>}
                  {status === 'published' && <td className="num">{opens(a)}</td>}
                  <td className="when">{day(a.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data?.more && <p className="small muted">Showing the first 500 by title.</p>}
    </main>
  );
}

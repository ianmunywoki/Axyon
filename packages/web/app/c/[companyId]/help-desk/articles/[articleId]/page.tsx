'use client';

import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-knowledge.css';
import { ArticleEditor } from '@/components/ArticleEditor';
import { ArticleText } from '@/components/ArticleText';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { type ArticleDetail, type ArticleList, type ArticleVersion, ARTICLE_STATUS, AUDIENCE_WORDS, type Audience, type FullVersion } from '@/lib/article';
import { useApi } from '@/lib/useApi';

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** One help article: what people read, and for its writers the newer text, every version, and publishing. */
export default function ArticlePage() {
  const { companyId, articleId } = useParams<{ companyId: string; articleId: string }>();
  const path = `/v1/companies/${companyId}/desk/articles/${articleId}`;
  const { data, error, setData } = useApi<ArticleDetail>(path);
  // An older version someone opened from the list; otherwise the newest, or the published one for readers.
  const [older, setOlder] = useState<FullVersion | null>(null);
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState<'publish' | 'down' | 'archive' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { data: list } = useApi<ArticleList>(editing ? `/v1/companies/${companyId}/desk/articles` : null);

  // Counted once each time a published article is opened: how often, never who. If it fails, nobody is told.
  const counted = useRef<string | null>(null);
  const live = Boolean(data?.article.live);
  useEffect(() => {
    if (!live || counted.current === path) return;
    counted.current = path;
    api(`${path}/read`, { method: 'POST', body: {} }).catch(() => undefined);
  }, [live, path]);

  async function act(run: () => Promise<ArticleDetail>): Promise<void> {
    setProblem(null);
    try {
      setData(await run());
      setOlder(null);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The article could not be changed.');
    }
  }
  const post = (to: string, body: object) => act(() => api<ArticleDetail>(`${path}${to}`, { method: 'POST', body }));

  const back = { href: `/c/${companyId}/help-desk/articles`, label: 'Help articles' };
  if (error) return <main className="page page-narrow"><div className="stack" style={{ gap: 6 }}><BackLink fallback={back} /><h1 className="title">Article</h1></div><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const { article: a, versions, can } = data;
  const latest = (a.newest ?? a.live)!;
  const shown = older ?? latest;
  const isLive = shown.id === a.live?.id;
  const writer = versions.length > 0;
  const forClients = a.audience === 'clients';

  async function openVersion(v: ArticleVersion) {
    setProblem(null);
    if (v.id === latest.id) return setOlder(null);
    if (v.id === a.live?.id) return setOlder(a.live);
    try {
      setOlder(await api<FullVersion>(`${path}/versions/${v.id}`));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That version could not be opened.');
    }
  }

  const heading = (
    <div className="stack" style={{ gap: 6 }}>
      <BackLink fallback={back} name={shown.title} />
      <div className="row-between">
        <h1 className="title article-name">{shown.title}</h1>
        {can.write && !editing && !older && <button className="btn" onClick={() => setEditing(true)}>Edit</button>}
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Chip key={a.status} {...ARTICLE_STATUS[a.status]} />
        <span className="small muted">For {AUDIENCE_WORDS[a.audience].toLowerCase()}{shown.category ? ` · ${shown.category}` : ''}{a.live && !writer ? ` · Published ${when(a.live.published!.at)}` : ''}</span>
      </div>
    </div>
  );

  if (editing) {
    return (
      <main className="page page-narrow">
        {heading}
        {a.live && <p className="soft-box" style={{ margin: 0 }}>People go on reading the published version until this one is published.</p>}
        <ArticleEditor initial={{ title: latest.title, category: latest.category ?? '', body: latest.body }} submit="Save"
          categories={[...new Set((list?.articles ?? []).map((x) => x.category).filter((c): c is string => Boolean(c)))].sort()}
          onCancel={() => setEditing(false)}
          onSave={async (form) => {
            setData(await api<ArticleDetail>(`${path}/versions`, { method: 'POST', body: { ...form, basedOn: latest.number } }));
            setProblem(null);
            setEditing(false);
          }} />
      </main>
    );
  }
  return (
    <main className={writer ? 'page' : 'page page-narrow'}>
      {heading}
      <ErrorNote message={problem} />
      {writer && a.live && !isLive && (
        <p className="soft-box" style={{ margin: 0 }}>
          This is version {shown.number}. People read version {a.live.number}. <button type="button" className="link-btn" style={{ padding: 0 }} onClick={() => void openVersion(a.live!)}>See what they read</button>
        </p>
      )}
      {older && isLive && <p className="soft-box" style={{ margin: 0 }}>This is what people read now. Version {latest.number} is newer and not published. <button type="button" className="link-btn" style={{ padding: 0 }} onClick={() => setOlder(null)}>Go to version {latest.number}</button></p>}

      <div className={writer ? 'desk-grid' : undefined}>
        <article className="card desk-main"><ArticleText text={shown.body} /></article>
        {writer && (
          <aside className="desk-side">
            <section className="card stack" aria-label="Next step">
              <h2 className="heading" style={{ fontSize: 16 }}>Next step</h2>
              {can.publish && !isLive && <button className="btn btn-primary" onClick={() => setAsking('publish')}>{shown.id === latest.id ? 'Publish' : `Publish version ${shown.number}`}</button>}
              {!can.publish && !isLive && a.status !== 'archived' && <p className="small muted" style={{ margin: 0 }}>{forClients ? 'Someone who may publish to clients has to publish this.' : 'Someone who writes articles has to publish this.'}</p>}
              {isLive && !older && <p className="small muted" style={{ margin: 0 }}>Published {when(a.live!.published!.at)} by {a.live!.published!.by}.</p>}
              {a.status === 'archived' && <p className="small muted" style={{ margin: 0 }}>Nobody but people who write articles sees this one.</p>}
              {can.takeDown && (
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  {a.status === 'published' && <button className="btn btn-sm" onClick={() => setAsking('down')}>Take down</button>}
                  {a.status !== 'archived' && <button className="btn btn-sm btn-ghost" onClick={() => setAsking('archive')}>Archive</button>}
                  {a.status === 'archived' && <button className="btn btn-sm" onClick={() => void post('/status', { status: 'draft' })}>Bring back</button>}
                </div>
              )}
              {can.changeAudience && (
                <label className="field"><span className="label">Who it is for</span>
                  <select className="select" value={a.audience} onChange={(e) => void act(() => api<ArticleDetail>(`${path}/audience`, { method: 'PUT', body: { audience: e.target.value as Audience } }))}>
                    <option value="staff">Staff</option>
                    <option value="clients">Clients</option>
                  </select>
                </label>
              )}
              {forClients && <p className="small muted" style={{ margin: 0 }}>Clients can read it here once they have their own sign-in to Axyon, which is still being built. Until then only your team can.</p>}
            </section>
            <section className="card stack" aria-labelledby="ver-h">
              <h2 id="ver-h" className="heading" style={{ fontSize: 16 }}>Versions</h2>
              <ol className="version-list">
                {versions.map((v) => (
                  <li key={v.id}>
                    <button type="button" aria-current={v.id === shown.id || undefined} onClick={() => void openVersion(v)}>
                      <span>Version {v.number}{v.id === a.live?.id ? ', what people read' : ''}</span>
                      <span className="small muted">Written by {v.by}, {when(v.at)}</span>
                      {v.published && <span className="small muted">Published by {v.published.by}, {when(v.published.at)}</span>}
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          </aside>
        )}
      </div>

      {asking === 'publish' && (
        <ConfirmDialog title={`Publish version ${shown.number}?`} confirm="Publish" onCancel={() => setAsking(null)}
          body={forClients ? 'It becomes the version for clients. Check that it names no client and holds nothing private.' : 'Everyone here who sees the help desk can read it at once.'}
          onConfirm={async () => { await post('/publish', { versionId: shown.id, audience: a.audience }); setAsking(null); }} />
      )}
      {asking === 'down' && (
        <ConfirmDialog title="Take this article down?" confirm="Take down" onCancel={() => setAsking(null)} body="People can’t read it any more. It becomes a draft again, with every version kept."
          onConfirm={async () => { await post('/status', { status: 'draft' }); setAsking(null); }} />
      )}
      {asking === 'archive' && (
        <ConfirmDialog title="Archive this article?" confirm="Archive" onCancel={() => setAsking(null)} body={`${a.live ? 'People can’t read it any more. ' : ''}It leaves the drafts and is kept under Archived. You can bring it back.`}
          onConfirm={async () => { await post('/status', { status: 'archived' }); setAsking(null); }} />
      )}
    </main>
  );
}

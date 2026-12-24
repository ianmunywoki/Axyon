'use client';

import { CircleCheck, FileText, Lock } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import '@/app/attachments.css';
import '@/app/templates.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { FileViewer, PdfPages } from '@/components/FileViewer';
import { useCompany } from '@/components/Shell';
import { canOpen } from '@/lib/access';
import { api, ApiError, type ClientSummary, type QuoteSummary } from '@/lib/api';
import { type Attachment, fromHref, fromText } from '@/lib/attachments';
import type { Deal } from '@/lib/crm';
import { formatMoney } from '@/lib/money';
import type { Project } from '@/lib/projects';
import { bytesOf, fromWords, KIND_WORDS, listWords, NOT_REVIEWED, type Preview, type SourceType, type TemplateList } from '@/lib/templates';
import { useApi } from '@/lib/useApi';

const NEEDS: Record<SourceType, string> = { client: 'clients:view', quote: 'invoices:view', deal: 'crm:view', project: 'projects:view' };
const WORDS: Record<SourceType, string> = { client: 'Client', quote: 'Quote', deal: 'Deal', project: 'Project' };
type Ids = Record<SourceType, string>;

/** Make a document: choose a template and the records it is filled from, look at the very PDF, then file it. */
export default function MakeDocumentPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const params = useSearchParams();
  const { can } = useCompany();
  const allowed = canOpen('newDocument', can);
  const api0 = `/v1/companies/${companyId}`;
  const { data, error } = useApi<TemplateList>(allowed ? `${api0}/doc-templates` : null);
  const [templateId, setTemplateId] = useState(params.get('template') ?? '');
  const [ids, setIds] = useState<Ids>({ client: params.get('client') ?? '', quote: params.get('quote') ?? '', deal: params.get('deal') ?? '', project: params.get('project') ?? '' });
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [title, setTitle] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [place, setPlace] = useState(0);
  const [blanks, setBlanks] = useState(false);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState<'look' | 'make' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [made, setMade] = useState<Attachment | null>(null);
  const [viewing, setViewing] = useState(false);
  const paper = useRef<HTMLDivElement>(null);

  const ready = data?.templates.filter((t) => !t.archived) ?? [];
  const t = ready.find((x) => x.id === templateId);
  // The records the template needs, and any this page was opened from, that this person may see.
  const shown = (Object.keys(NEEDS) as SourceType[]).filter((s) => can(NEEDS[s]) && (t?.from.includes(s) || Boolean(params.get(s))));
  const list = (s: SourceType, url: string) => (shown.includes(s) ? `${api0}${url}` : null);
  const clients = useApi<ClientSummary[]>(list('client', '/clients?limit=500')).data;
  const quotes = useApi<QuoteSummary[]>(list('quote', '/quotes')).data;
  const deals = useApi<{ deals: Deal[] }>(list('deal', '/crm/pipeline')).data?.deals;
  const projects = useApi<Project[]>(list('project', '/projects')).data;

  // A quote, deal or project already says whose it is: then the client is that one.
  const theirs = quotes?.find((q) => q.id === ids.quote)?.clientId ?? deals?.find((d) => d.id === ids.deal)?.client?.id ?? projects?.find((p) => p.id === ids.project)?.clientId ?? null;
  const theirName = quotes?.find((q) => q.id === ids.quote)?.client ?? deals?.find((d) => d.id === ids.deal)?.client?.name ?? projects?.find((p) => p.id === ids.project)?.clientName ?? null;
  const only = <T,>(rows: T[] | undefined, clientOf: (x: T) => string | null | undefined, id: (x: T) => string, chosen: string) =>
    (rows ?? []).filter((x) => id(x) === chosen || !ids.client || Boolean(theirs) || clientOf(x) === ids.client);
  const choices: Record<SourceType, { id: string; label: string }[]> = {
    client: (clients ?? []).map((c) => ({ id: c.id, label: `${c.name} · ${c.code}` })),
    quote: only(quotes, (q) => q.clientId, (q) => q.id, ids.quote).map((q) => ({ id: q.id, label: `${q.number} · ${q.client} · ${formatMoney(q.gross)}` })),
    deal: only(deals, (d) => d.client?.id, (d) => d.id, ids.deal).map((d) => ({ id: d.id, label: `${d.title} · ${d.with}` })),
    project: only(projects, (p) => p.clientId, (p) => p.id, ids.project).map((p) => ({ id: p.id, label: `${p.name} · ${p.code}` })),
  };

  const change = (work: () => void) => { work(); setPreview(null); setProblem(null); setBlanks(false); setUnread(false); setMade(null); };
  const body = {
    templateId, title: title.trim() || undefined, answers: t?.asks.map((a) => answers[a.at] ?? ''),
    ...(ids.client && !theirs ? { clientId: ids.client } : {}), ...(ids.quote ? { quoteId: ids.quote } : {}), ...(ids.deal ? { dealId: ids.deal } : {}), ...(ids.project ? { projectId: ids.project } : {}),
  };
  async function look(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy('look');
    setProblem(null);
    try {
      const p = await api<Preview>(`${api0}/made-documents/preview`, { method: 'POST', body });
      setPreview(p);
      setPlace(0);
      setBlanks(false);
      setUnread(false);
      // On a phone the document is under the form.
      if (window.matchMedia('(max-width: 1080px)').matches) requestAnimationFrame(() => paper.current?.scrollIntoView({ block: 'start' }));
    } catch (err) {
      setPreview(null);
      setProblem(err instanceof ApiError ? err.message : 'The document couldn’t be made.');
    } finally {
      setBusy(null);
    }
  }
  async function make() {
    if (!preview) return;
    setBusy('make');
    setProblem(null);
    const on = preview.places[place]!;
    try {
      const res = await api<{ file: Attachment }>(`${api0}/made-documents`, { method: 'POST', body: { ...body, fingerprint: preview.fingerprint, on: { type: on.type, id: on.id }, blanksAreFine: blanks, unreviewedIsFine: unread } });
      setMade(res.file);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The document couldn’t be made.');
      if (err instanceof ApiError && err.code === 'CHANGED_SINCE') setPreview(null);
    } finally {
      setBusy(null);
    }
  }
  const pdf = useMemo(() => (preview ? bytesOf(preview.pdf) : null), [preview]);

  if (!allowed || (error && !data)) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Make a document</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /><span>{error ?? 'Your role can’t make documents. Ask your company admin if you need to.'}</span></p>
      </main>
    );
  }
  const templates = `/c/${companyId}/documents/templates`;
  const whole = t && t.from.every((s) => ids[s] || (s === 'client' && theirs)) && t.asks.every((a) => answers[a.at]?.trim());
  return (
    <main className="page">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: templates, label: 'Templates' }} />
        <h1 className="title">Make a document</h1>
      </div>
      <div className="make">
        <div className="stack" style={{ gap: 20 }}>
          <form className="card stack" onSubmit={look}>
            {data && ready.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>There are no templates yet. {data.canEdit ? <Link href={templates}>Start one</Link> : 'Someone who can write templates adds them first.'}</p>
            ) : (
              <label className="field"><span className="label">Template</span>
                <select className="select" required value={templateId} onChange={(e) => change(() => { setTemplateId(e.target.value); setAnswers({}); setTitle(''); })}>
                  <option value="">{data ? 'Choose a template' : 'Loading…'}</option>
                  {ready.map((x) => <option key={x.id} value={x.id} disabled={x.gaps > 0 || x.cannotSee.length > 0}>{x.name} · {KIND_WORDS[x.kind]}{x.gaps ? ' · not finished' : x.cannotSee.length ? ` · you can’t see ${x.cannotSee.join(' or ')}` : ''}</option>)}
                </select>
                {t && <span className="hint">Filled from {fromWords(t.from).toLowerCase()}.</span>}
              </label>
            )}
            {t?.review === null && <span className="tag tag-warning" style={{ justifySelf: 'start' }}>{NOT_REVIEWED}</span>}
            {t && shown.map((s) => (s === 'client' && theirs ? (
              <p key={s} className="small muted" style={{ margin: 0 }}>Client: <b style={{ color: 'var(--ink)', fontWeight: 600 }}>{theirName}</b>, from the record below.</p>
            ) : (
              <label key={s} className="field"><span className="label">{WORDS[s]}</span>
                <select className="select" required={t.from.includes(s)} value={ids[s]} onChange={(e) => change(() => setIds({ ...ids, [s]: e.target.value }))}>
                  <option value="">{t.from.includes(s) ? `Choose a ${s}` : 'None'}</option>
                  {choices[s].map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
              </label>
            )))}
            {t?.asks.map((a) => (
              <label key={a.at} className="field"><span className="label">{a.text}</span>
                {t.review !== undefined && <span className="hint">Your own words: no advocate has read them.</span>}
                <textarea className="input textarea" rows={4} required maxLength={8000} value={answers[a.at] ?? ''} onChange={(e) => change(() => setAnswers({ ...answers, [a.at]: e.target.value }))} />
              </label>
            ))}
            {t && (
              <label className="field"><span className="label">Title</span>
                <input className="input" maxLength={150} value={title} placeholder={preview?.title ?? 'Axyon suggests one'} onChange={(e) => change(() => setTitle(e.target.value))} />
                <span className="hint">Printed at the top, and the file’s name.</span>
              </label>
            )}
            <ErrorNote message={problem} />
            {t && !made && <button className={`btn ${preview ? '' : 'btn-primary'}`} disabled={!whole || busy !== null}>{busy === 'look' ? 'Drawing it…' : preview ? 'Look again' : 'Look at it'}</button>}
          </form>

          {preview && !made && (
            <section className="card stack" aria-labelledby="mk-t">
              <h2 className="heading" id="mk-t">File it</h2>
              {preview.quote && ['declined', 'expired'].includes(preview.quote.state) && <p className="note note-warning" style={{ margin: 0 }}>Quote {preview.quote.number} {preview.quote.state === 'declined' ? 'was declined by the client.' : 'has expired.'}</p>}
              <fieldset className="checks">
                <legend className="label">Where it goes</legend>
                {preview.places.map((p, i) => <label key={`${p.type}${p.id}`} className="check"><input type="radio" name="place" checked={place === i} onChange={() => setPlace(i)} /><span style={{ overflowWrap: 'anywhere' }}>{p.label}</span></label>)}
              </fieldset>
              {preview.seenBy.length > 0 && <p className="small muted" style={{ margin: 0 }}>Wherever it goes, only people who can see {listWords(preview.seenBy)} can open it. Nothing is sent to the client.</p>}
              {preview.missing.length > 0 && (
                <label className="check"><input type="checkbox" checked={blanks} onChange={(e) => setBlanks(e.target.checked)} /><span>Leave a line to fill in by hand for: {listWords(preview.missing.map((m) => `${m.label.charAt(0).toLowerCase()}${m.label.slice(1)}`))}. There is nothing in Axyon for {preview.missing.length === 1 ? 'it' : 'them'}.</span></label>
              )}
              {preview.unreviewed && (
                <label className="check"><input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} /><span>I know that no advocate has read this template. I won’t send the document to be signed before one has.</span></label>
              )}
              <button type="button" className="btn btn-primary" disabled={busy !== null || (preview.missing.length > 0 && !blanks) || (preview.unreviewed && !unread)} onClick={() => void make()}>{busy === 'make' ? 'Making it…' : 'Make the document'}</button>
              <p className="small muted" style={{ margin: 0 }}>Once made, it never changes, whatever happens to the template or the records.</p>
            </section>
          )}
          {made && (
            <section className="card stack" role="status">
              <div className="row" style={{ alignItems: 'flex-start' }}><CircleCheck size={18} aria-hidden style={{ color: 'var(--success)', flex: 'none', marginTop: 2 }} /><p style={{ margin: 0, overflowWrap: 'anywhere' }}><b>{made.name}</b> is made, and filed {made.from.type === 'library' ? 'in the library' : <>on <Link href={fromHref(companyId, made.from) ?? templates}>{fromText(made.from)}</Link></>}.</p></div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="btn btn-primary" onClick={() => setViewing(true)}>Open it</button>
                <button type="button" className="btn" onClick={() => change(() => { setTemplateId(''); setAnswers({}); setTitle(''); })}>Make another</button>
              </div>
            </section>
          )}
        </div>
        <div className="make-paper" ref={paper} aria-live="polite">
          {pdf && preview ? (
            <>
              <p className="small muted" style={{ margin: 0 }}>{preview.title} · {preview.pages === 1 ? '1 page' : `${preview.pages} pages`}. This is the file itself, as it will be kept.</p>
              <PdfPages key={preview.fingerprint} name={preview.fingerprint} load={async () => pdf.slice()} />
            </>
          ) : (
            <div className="make-empty"><FileText size={24} aria-hidden /><p>{busy === 'look' ? 'Drawing the document…' : 'The document shows here, exactly as it will be, before anything is kept.'}</p></div>
          )}
        </div>
      </div>
      {viewing && made && <FileViewer companyId={companyId} files={[made]} index={0} onIndex={() => undefined} onClose={() => setViewing(false)} />}
    </main>
  );
}

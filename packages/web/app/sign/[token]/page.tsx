'use client';

import { CircleCheck, Download, Lock } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import '@/app/signing.css';
import { SignaturePad } from '@/components/SignaturePad';
import { SignPages } from '@/components/SignPages';
import { api, ApiError } from '@/lib/api';
import { formatSize } from '@/lib/attachments';
import { drawnEnough, fingerprint, type SigningOpen, type SigningPage, type Strokes } from '@/lib/signing';

const DRAFT = 'Draft wording. No advocate has read it.';
const wordsFor = (err: unknown) => (err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
type Ended = 'gone' | 'busy' | 'inside' | 'signed' | 'declined';

/**
 * Where someone outside the company reads and signs a document. No sign-in: a link in one email, and a code in
 * another. Opening the page does nothing, so a mail scanner that follows the link sends no code.
 */
export default function SignPage() {
  const { token } = useParams<{ token: string }>();
  const path = `/v1/public/signing/${encodeURIComponent(token)}`;
  const [open, setOpen] = useState<SigningOpen | null>(null);
  const [page, setPage] = useState<SigningPage | null>(null);
  const [end, setEnd] = useState<Ended | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** What an answer means for the whole page. False: it is for whoever asked to say. */
  const over = useCallback((err: unknown): boolean => {
    if (!(err instanceof ApiError)) return false;
    if (err.status === 404) { setEnd('gone'); return true; }
    if (err.code === 'INSIDE') { setEnd('inside'); return true; }
    if (err.code === 'CODE_NEEDED') { setPage(null); setNotice(err.message); return true; }
    return false;
  }, []);
  const look = useCallback(async () => {
    try {
      const o = await api<SigningOpen>(path);
      setOpen(o);
      return o;
    } catch (err) {
      if (!over(err)) setEnd('busy');
      return null;
    }
  }, [path, over]);
  const read = useCallback(async () => { setPage(await api<SigningPage>(`${path}/document`)); setNotice(null); }, [path]);

  useEffect(() => {
    // Always light, as every page a client opens is.
    document.documentElement.setAttribute('data-theme', 'light');
    void (async () => {
      if (!(await look())) return;
      // Opened again in the same browser within the hour: carry on where they were.
      await read().catch((err) => { if (!(err instanceof ApiError && err.code === 'CODE_NEEDED')) over(err); });
    })();
  }, [look, read, over]);

  if (end) return <TheEnd end={end} company={open?.company ?? null} />;
  if (!open) return <main className="public-missing muted" aria-busy>Opening…</main>;
  const tint = open.actionColor ? ({ '--action': open.actionColor } as React.CSSProperties) : undefined;
  return page
    ? <main className="sign-body" style={tint}><Reading path={path} open={open} page={page} over={over} onEnd={setEnd} /></main>
    : <main className="public-missing" style={tint}><Gate path={path} open={open} notice={notice} look={look} read={read} over={over} /></main>;
}

function TheEnd({ end, company }: { end: Ended; company: string | null }) {
  const from = company ?? 'whoever sent it';
  const [title, words] = {
    gone: ['This link isn’t available', 'It may have been signed, called off or run out of time. If you were expecting to sign something, write to whoever sent it.'],
    busy: ['The page couldn’t open', 'Wait a minute, then open the link again.'],
    inside: ['This link is for someone else', 'You’re signed in to Axyon at the company that sent this. Only the person who was asked can sign. Open the link where you’re not signed in.'],
    signed: ['Signed', `${from === company ? company : 'The sender'} can see that you’ve signed. You can close this page.`],
    declined: ['You declined to sign', `${from === company ? company : 'The sender'} can see that, and your reason. You can close this page.`],
  }[end] as [string, string];
  const Icon = end === 'signed' ? CircleCheck : Lock;
  return (
    <main className="public-missing">
      <div className="card sign-card sign-gate" role="status">
        <Icon size={22} aria-hidden className={end === 'signed' ? 'sign-done' : 'muted'} />
        <h1 className="heading">{title}</h1>
        <p className="muted">{words}</p>
      </div>
    </main>
  );
}

/** A button, then the code. While a code is on its way the box is there at once: coming back from the mail app sends no second one. */
function Gate({ path, open, notice, look, read, over }: { path: string; open: SigningOpen; notice: string | null; look: () => Promise<SigningOpen | null>; read: () => Promise<void>; over: (err: unknown) => boolean }) {
  const [asked, setAsked] = useState(open.code !== null && !open.code.unsent);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!asked) return;
    // Whether the email went isn't known at once.
    const t = setTimeout(() => { void look().then((o) => { if (o?.code?.unsent) { setAsked(false); setProblem('The code couldn’t be sent. Try again in a moment.'); } }); }, 12_000);
    return () => clearTimeout(t);
  }, [asked, look]);

  async function ask(again: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      await api(`${path}/code`, { method: 'POST', body: { again } });
      setAsked(true);
      setCode('');
    } catch (err) {
      if (!over(err)) setProblem(wordsFor(err));
    }
    setBusy(false);
  }
  async function check(given: string) {
    setBusy(true);
    setProblem(null);
    try {
      await api(`${path}/code/check`, { method: 'POST', body: { code: given } });
      await read();
      return;
    } catch (err) {
      if (!over(err)) setProblem(wordsFor(err));
      setCode('');
    }
    setBusy(false);
  }

  return (
    <div className="card sign-card sign-gate">
      <p className="small muted">{open.company}</p>
      <h1 className="title">You have a document to sign</h1>
      {notice && !problem && <p className="muted" role="status">{notice}</p>}
      {problem && <div className="alert alert-critical" role="alert">{problem}</div>}
      {!asked ? (
        <>
          <p>To open it, get a code by email at <b>{open.to}</b>.</p>
          {open.canSend
            ? <button type="button" className="btn btn-primary btn-block" disabled={busy} onClick={() => void ask(false)}>{busy ? 'Sending…' : 'Email me a code'}</button>
            : <p className="muted">Codes can’t be sent just now. Try again later, or write to {open.company}.</p>}
        </>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void check(code); }}>
          <div className="field">
            <label className="label" htmlFor="code">The code sent to {open.to}</label>
            <input id="code" className="input code-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus value={code} aria-invalid={Boolean(problem)}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
            <span className="hint">It comes from Axyon and works for 10 minutes.</span>
          </div>
          <button className="btn btn-primary btn-block" disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Open the document'}</button>
          <button type="button" className="link-btn sign-quiet" disabled={busy} onClick={() => void ask(true)}>Send another code</button>
        </form>
      )}
      {open.draft && <p className="small muted">{DRAFT}</p>}
    </div>
  );
}

/** Small enough to open without asking, on a phone's data. */
const OPEN_AT_ONCE = 1_500_000;

function Reading({ path, open, page, over, onEnd }: { path: string; open: SigningOpen; page: SigningPage; over: (err: unknown) => boolean; onEnd: (end: Ended) => void }) {
  const [file, setFile] = useState<{ bytes: Uint8Array; sha256: string; url: string } | null>(null);
  const [state, setState] = useState<'waiting' | 'loading' | 'failed'>('waiting');
  const [declining, setDeclining] = useState(false);
  const asked = useRef(false);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const res = await fetch(`${path}/file`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        const e = (await res.json().catch(() => null))?.error;
        throw new ApiError(res.status, e?.code ?? 'ERROR', e?.message ?? '');
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      setFile({ bytes, sha256: await fingerprint(bytes), url: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })) });
    } catch (err) {
      if (!over(err)) setState('failed');
    }
  }, [path, over]);
  useEffect(() => { if (!asked.current && page.bytes <= OPEN_AT_ONCE) { asked.current = true; void load(); } }, [page.bytes, load]);
  const url = file?.url;
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  const until = new Date(page.until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  return (
    <div className="sign-column">
      <section className="card sign-card">
        <div className="stack" style={{ gap: 6 }}>
          <p className="small muted">{open.company}</p>
          <h1 className="title">{page.title}</h1>
          <p className="muted">{page.sender} asks you to read this and sign it, {page.name}, for {page.forName}. You have until {until}.</p>
        </div>
        {page.message && <p className="sign-message">{page.message}</p>}
        {page.others.length > 0 && (
          <ul className="sign-others" aria-label="Who else signs">
            {page.others.map((o, i) => <li key={i}><b>{o.name}</b><span className={o.state === 'signed' ? 'done' : 'muted'}>{o.state === 'signed' ? 'Has signed' : 'Not yet'}</span></li>)}
          </ul>
        )}
      </section>

      <section className="stack" aria-label="The document">
        <div className="sign-row">
          <h2 className="heading">The document <span className="small muted">{formatSize(page.bytes)}</span></h2>
          {file && <a className="btn btn-sm" href={file.url} download="document.pdf"><Download size={15} aria-hidden /> Download</a>}
        </div>
        {file ? <SignPages bytes={file.bytes} />
          : state === 'loading' ? <p className="muted" aria-busy>Opening…</p>
            : (
              <div className="card sign-card">
                {state === 'failed' && <div className="alert alert-critical" role="alert">The document couldn’t be opened. Try again.</div>}
                <button type="button" className="btn btn-primary btn-block" onClick={() => void load()}>Open the document ({formatSize(page.bytes)})</button>
              </div>
            )}
      </section>

      {file && (declining
        ? <Decline path={path} company={open.company} over={over} onEnd={onEnd} onBack={() => setDeclining(false)} />
        : <Sign path={path} page={page} sha256={file.sha256} draft={open.draft} over={over} onEnd={onEnd} onDecline={() => setDeclining(true)} />)}
    </div>
  );
}

function Sign({ path, page, sha256, draft, over, onEnd, onDecline }: { path: string; page: SigningPage; sha256: string; draft: boolean; over: (err: unknown) => boolean; onEnd: (end: Ended) => void; onDecline: () => void }) {
  const [agreed, setAgreed] = useState(false);
  const [how, setHow] = useState<'typed' | 'drawn'>('typed');
  const [text, setText] = useState('');
  const [strokes, setStrokes] = useState<Strokes>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function sign(e: React.FormEvent) {
    e.preventDefault();
    if (!agreed) return setProblem('Tick the box to say that you agree.');
    if (how === 'typed' ? !text.trim() : !drawnEnough(strokes)) return setProblem(how === 'typed' ? 'Type your name to sign.' : 'Draw your signature in the box.');
    setBusy(true);
    setProblem(null);
    try {
      await api(`${path}/sign`, { method: 'POST', body: { kind: how, ...(how === 'typed' ? { text: text.trim() } : { strokes }), authorised: true, consentVersion: page.consent.version, sha256 } });
      onEnd('signed');
    } catch (err) {
      if (!over(err)) setProblem(wordsFor(err));
      setBusy(false);
    }
  }

  return (
    <form className="card sign-card" onSubmit={sign}>
      <h2 className="heading">Sign</h2>
      <label className="sign-agree">
        <input type="checkbox" checked={agreed} onChange={(e) => { setAgreed(e.target.checked); setProblem(null); }} />
        <span>{page.consent.body}</span>
      </label>
      {how === 'typed' ? (
        <div className="field">
          <label className="label" htmlFor="signature">Your signature</label>
          <input id="signature" className="input sign-typed" maxLength={120} autoComplete="name" placeholder="Type your name" value={text} onChange={(e) => { setText(e.target.value); setProblem(null); }} />
        </div>
      ) : (
        <div className="field">
          <span className="label">Your signature</span>
          <SignaturePad strokes={strokes} onChange={(s) => { setStrokes(s); setProblem(null); }} />
        </div>
      )}
      <div className="sign-row">
        <button type="button" className="link-btn" onClick={() => { setHow(how === 'typed' ? 'drawn' : 'typed'); setProblem(null); }}>{how === 'typed' ? 'Draw instead' : 'Type instead'}</button>
        {how === 'drawn' && strokes.length > 0 && <button type="button" className="link-btn" onClick={() => setStrokes([])}>Clear</button>}
      </div>
      {problem && <div className="alert alert-critical" role="alert">{problem}</div>}
      <button className="btn btn-primary btn-block" disabled={busy}>{busy ? 'Signing…' : 'Sign'}</button>
      <button type="button" className="link-btn sign-quiet" disabled={busy} onClick={onDecline}>I don’t want to sign this</button>
      {draft && <p className="small muted">{DRAFT}</p>}
    </form>
  );
}

const WRONG_NAME = 'My name is wrong';

function Decline({ path, company, over, onEnd, onBack }: { path: string; company: string; over: (err: unknown) => boolean; onEnd: (end: Ended) => void; onBack: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 3) return setProblem('Say why, in a few words.');
    setBusy(true);
    setProblem(null);
    try {
      await api(`${path}/decline`, { method: 'POST', body: { reason: reason.trim() } });
      onEnd('declined');
    } catch (err) {
      if (!over(err)) setProblem(wordsFor(err));
      setBusy(false);
    }
  }

  return (
    <form className="card sign-card" onSubmit={send}>
      <h2 className="heading">Decline to sign</h2>
      <p className="muted">This ends it for everyone who was asked. {company} can send a new one.</p>
      <div className="field">
        <label className="label" htmlFor="why">Why? {company} will see this.</label>
        <textarea id="why" className="input textarea" rows={3} maxLength={500} autoFocus value={reason} onChange={(e) => { setReason(e.target.value); setProblem(null); }} />
      </div>
      <button type="button" className="btn btn-sm" style={{ justifySelf: 'start' }} onClick={() => { setReason(WRONG_NAME); setProblem(null); }}>{WRONG_NAME}</button>
      {problem && <div className="alert alert-critical" role="alert">{problem}</div>}
      <div className="sign-row">
        <button type="button" className="btn" disabled={busy} onClick={onBack}>Go back</button>
        <button className="btn btn-danger" disabled={busy}>{busy ? 'Sending…' : 'Decline to sign'}</button>
      </div>
    </form>
  );
}

'use client';

import { Check, Mail, Send, ShieldCheck } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { kenyaDateTime } from '@/lib/etims';
import { useApi } from '@/lib/useApi';
import '@/app/etims.css';
import '@/app/messages.css';

interface MailSettings {
  mode: 'off' | 'smtp'; host: string | null; port: 465 | 587 | null; username: string | null; hasPassword: boolean;
  fromName: string | null; fromAddress: string | null; replyTo: string | null; verifiedAt: string | null; testTo: string;
  trouble: { words: string; nextTryAt: string | null } | null;
}
interface LogMessage {
  id: string; kind: string; kindWords: string; to: string; status: 'draft' | 'queued' | 'sent' | 'failed' | 'held' | 'cancelled';
  heldReason: 'off' | 'company_limit' | 'address_limit' | 'person' | null; attempts: number; at: string; nextAttemptAt: string | null; error: string | null; canSend: boolean; canCancel: boolean;
}

/**
 * Settings › Email: the company owner connects the company's own mail server, tries it, turns email
 * on, and sees what was sent. Off until then: every page that would send still offers "Copy link".
 */
export default function EmailSettingsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const path = `/v1/companies/${companyId}/settings/email`;
  const { data, error, setData } = useApi<MailSettings>(path);
  const log = useApi<{ messages: LogMessage[] }>(`${path}/messages`);
  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const refresh = () => { log.reload(); api<MailSettings>(path).then(setData).catch(() => undefined); };
  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div>
        <div className="eyebrow">Settings · Company</div>
        <h1 className="title" style={{ marginTop: 8 }}>Email</h1>
        <p className="lead" style={{ marginTop: 8 }}>Axyon sends email through your company’s own mail server, from your own address, so your clients see it comes from you. While it’s off, nothing is sent, and you copy links and share them yourself.</p>
      </div>
      <Connection path={path} s={data} onSaved={(s) => { setData(s); log.reload(); }} onTested={refresh} />
      <Log path={path} messages={log.data?.messages} error={log.error} onChanged={log.reload} />
      <p className="small muted row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <ShieldCheck size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>The password is encrypted before it is stored and never shown again. Axyon connects only to a mail server on the public internet, and only over a secure connection. Your company can send 500 messages in 24 hours, and 10 to any one address in an hour. Only you, the company’s owner, can open this page.</span>
      </p>
    </main>
  );
}

function Connection({ path, s, onSaved, onTested }: { path: string; s: MailSettings; onSaved: (s: MailSettings) => void; onTested: () => void }) {
  const [host, setHost] = useState(s.host ?? '');
  const [port, setPort] = useState<465 | 587>(s.port ?? 465);
  const [username, setUsername] = useState(s.username ?? '');
  const [password, setPassword] = useState('');
  const [fromName, setFromName] = useState(s.fromName ?? '');
  const [fromAddress, setFromAddress] = useState(s.fromAddress ?? '');
  const [replyTo, setReplyTo] = useState(s.replyTo ?? '');
  const [busy, setBusy] = useState<'save' | 'mode' | 'test' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);

  const details = { host: host.trim().toLowerCase(), port, username: username.trim(), fromName: fromName.trim(), fromAddress: fromAddress.trim(), replyTo: replyTo.trim() };
  const changed = !!password || details.host !== (s.host ?? '') || port !== (s.port ?? 465) || details.username !== (s.username ?? '')
    || details.fromName !== (s.fromName ?? '') || details.fromAddress !== (s.fromAddress ?? '') || details.replyTo !== (s.replyTo ?? '');
  const complete = !!(s.host && s.port && s.username && s.hasPassword && s.fromName && s.fromAddress);
  const again = s.hasPassword && !password && (details.host !== (s.host ?? '') || details.username !== (s.username ?? ''));

  async function run(what: 'save' | 'mode' | 'test', fn: () => Promise<void>) {
    setBusy(what);
    setError(null);
    setSaved(false);
    setTest(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
    } finally {
      setBusy(null);
    }
  }
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run('save', async () => {
      onSaved(await api<MailSettings>(path, { method: 'PUT', body: { ...details, ...(password ? { password } : {}) } }));
      setPassword('');
      setSaved(true);
    });
  };
  const turn = (mode: MailSettings['mode']) => run('mode', async () => onSaved(await api<MailSettings>(path, { method: 'PUT', body: { mode } })));
  const tryIt = () => run('test', async () => { setTest(await api<{ ok: boolean; message: string }>(`${path}/test`, { method: 'POST', body: {} })); onTested(); });

  return (
    <section className="card stack pay-card">
      <div className="row-between">
        <div className="row" style={{ gap: 12 }}>
          <span className="share-icon"><Mail size={18} aria-hidden /></span>
          <div><h2 className="heading" style={{ fontSize: 16 }}>Your mail server</h2><span className="small muted">Your email provider calls these the outgoing (SMTP) settings.</span></div>
        </div>
        <span className={`chip ${s.mode === 'smtp' ? 'tone-success' : ''}`}><span className="dot" />{s.mode === 'smtp' ? 'On' : 'Off'}</span>
      </div>
      <ErrorNote message={error} />
      {s.trouble && <div className="alert alert-warning" role="status"><span>{s.trouble.words} Messages are waiting.{s.trouble.nextTryAt ? ` Axyon tries again after ${kenyaDateTime(s.trouble.nextTryAt)}, or as soon as you change the settings or a test works.` : ''}</span></div>}
      <form className="stack" onSubmit={save}>
        <div className="grid-2">
          <label className="field"><span className="label">Mail server</span>
            <input className="input mono" value={host} maxLength={253} onChange={(e) => setHost(e.target.value)} placeholder="mail.example.co.ke" spellCheck={false} autoCapitalize="none" /></label>
          <label className="field"><span className="label">Port</span>
            <select className="select" value={port} onChange={(e) => setPort(e.target.value === '587' ? 587 : 465)}><option value={465}>465 (most common)</option><option value={587}>587</option></select></label>
          <label className="field"><span className="label">Username</span>
            <input className="input mono" value={username} maxLength={254} autoComplete="off" onChange={(e) => setUsername(e.target.value)} placeholder="accounts@example.co.ke" spellCheck={false} autoCapitalize="none" /></label>
          <label className="field"><span className="label">Password</span>
            <input className="input" type="password" autoComplete="new-password" value={password} maxLength={500} onChange={(e) => setPassword(e.target.value)} placeholder={s.hasPassword ? 'Saved. Type to replace' : ''} />
            {again && <span className="hint">Type it again: the saved one is only used with the server and username it was typed for.</span>}</label>
          <label className="field"><span className="label">Sender’s name</span>
            <input className="input" value={fromName} maxLength={100} onChange={(e) => setFromName(e.target.value)} placeholder="Your company’s name" /></label>
          <label className="field"><span className="label">Sender’s address</span>
            <input className="input" type="email" value={fromAddress} maxLength={254} onChange={(e) => setFromAddress(e.target.value)} placeholder="accounts@example.co.ke" /></label>
          <label className="field"><span className="label">Replies go to (optional)</span>
            <input className="input" type="email" value={replyTo} maxLength={254} onChange={(e) => setReplyTo(e.target.value)} placeholder="The sender’s address" /></label>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          {saved && !changed && <span className="small muted row" style={{ gap: 4 }} role="status"><Check size={14} aria-hidden /> Saved</span>}
          <button className="btn" disabled={busy !== null || !changed || again}>{busy === 'save' ? 'Checking…' : 'Save'}</button>
        </div>
      </form>
      <div className="stack" style={{ gap: 8 }}>
        <div className="mail-test">
          <button type="button" className="btn" disabled={busy !== null || !complete || changed} onClick={tryIt}><Send size={16} aria-hidden /> {busy === 'test' ? 'Sending…' : 'Send a test message to myself'}</button>
          <span className="small muted">{!complete ? 'Save the details above first.' : changed ? 'Save your changes first.' : s.verifiedAt ? `Worked on ${kenyaDateTime(s.verifiedAt)}.` : `Goes to ${s.testTo}.`}</span>
        </div>
        {test && <div className={`alert ${test.ok ? 'alert-success' : 'alert-warning'}`} role="status"><span>{test.message}</span></div>}
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <span className="label">Sending</span>
        <div className="segmented" role="group" aria-label="Sending email">
          <button type="button" aria-pressed={s.mode === 'off'} disabled={busy !== null} onClick={() => s.mode !== 'off' && turn('off')}>Off</button>
          <button type="button" aria-pressed={s.mode === 'smtp'} disabled={busy !== null || !complete} onClick={() => s.mode !== 'smtp' && turn('smtp')}>On</button>
        </div>
        <p className="small muted" style={{ margin: 0 }}>{s.mode === 'smtp' ? 'On: Axyon sends each message within a minute or so. Turning it off holds whatever hasn’t gone yet.' : 'Off: messages are held, not sent. Send yourself a test first, then turn it on. Turning it on sends nothing old by itself.'}</p>
      </div>
    </section>
  );
}

const STATUS: Record<LogMessage['status'], { label: string; tone: string }> = {
  draft: { label: 'Draft', tone: '' }, queued: { label: 'Waiting', tone: 'tone-warning' }, sent: { label: 'Sent', tone: 'tone-success' },
  failed: { label: 'Failed', tone: 'tone-critical' }, held: { label: 'Held', tone: 'tone-warning' }, cancelled: { label: 'Cancelled', tone: '' },
};
const HELD = { off: 'Email was off.', company_limit: 'Your company had sent 500 in 24 hours.', address_limit: 'This address had 10 in an hour.', person: 'Held by hand.' };
const why = (m: LogMessage): string | null => {
  if (m.status === 'held') return m.heldReason ? HELD[m.heldReason] : null;
  if (m.status === 'failed') return m.error;
  if (m.status === 'queued' && m.error) return `${m.error}${m.nextAttemptAt ? ` Trying again after ${kenyaDateTime(m.nextAttemptAt)}.` : ''}`;
  return null;
};

function Log({ path, messages, error, onChanged }: { path: string; messages: LogMessage[] | undefined; error: string | null; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  async function act(m: LogMessage, what: 'send' | 'cancel') {
    setBusy(m.id);
    setProblem(null);
    try {
      await api(`${path}/messages/${m.id}/${what}`, { method: 'POST', body: {} });
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
    } finally {
      setBusy(null);
      onChanged();
    }
  }
  return (
    <section aria-labelledby="mail-log" className="stack" style={{ gap: 12 }}>
      <div>
        <h2 id="mail-log" className="heading" style={{ fontSize: 16 }}>What was sent</h2>
        <span className="small muted">The last 200 messages, newest first. What they say isn’t shown here.</span>
      </div>
      <ErrorNote message={problem ?? error} />
      {messages && (messages.length === 0
        ? <div className="card empty"><p className="muted" style={{ margin: 0 }}>Nothing yet. Messages appear here as Axyon sends them.</p></div>
        : (
          <div className="table-wrap">
            <table className="table mail-log">
              <thead><tr><th scope="col">Message</th><th scope="col">To</th><th scope="col">Time</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {messages.map((m) => (
                  <tr key={m.id}>
                    <td>{m.kindWords}</td>
                    <td className="mail-to">{m.to}</td>
                    <td className="figure">{kenyaDateTime(m.at)}</td>
                    <td><span className={`chip ${STATUS[m.status].tone}`}><span className="dot" />{STATUS[m.status].label}</span>{why(m) && <span className="mail-why">{why(m)}</span>}</td>
                    <td className="mail-acts">
                      {m.canSend && <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => act(m, 'send')} aria-label={`Send now: ${m.kindWords} to ${m.to}`}>Send now</button>}{' '}
                      {m.canCancel && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act(m, 'cancel')} aria-label={`Cancel: ${m.kindWords} to ${m.to}`}>Cancel</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </section>
  );
}

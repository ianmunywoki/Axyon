'use client';

import { CircleCheck, Laptop, ShieldCheck, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { useCompany } from '@/components/Shell';
import { api, type SessionInfo } from '@/lib/api';
import { useApi } from '@/lib/useApi';

const ago = (iso: string) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'Active now';
  if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
  return `${Math.round(s / 3600)} hours ago`;
};

export default function SecurityPage() {
  const { me } = useCompany();
  const { data, reload } = useApi<SessionInfo[]>('/v1/me/sessions');
  const [note, setNote] = useState<string | null>(null);
  const others = (data ?? []).filter((s) => !s.current);

  async function signOutOthers() {
    const r = await api<{ signedOut: number }>('/v1/me/sessions/sign-out-others', { method: 'POST', body: {} });
    setNote(r.signedOut ? `Signed out of ${r.signedOut} other device${r.signedOut === 1 ? '' : 's'}.` : 'No other devices were signed in.');
    reload();
  }

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · You</div>
        <h1 className="title" style={{ marginTop: 8 }}>Sign-in and security</h1>
        <p className="lead" style={{ marginTop: 8 }}>{me.email}</p>
      </header>
      <section className="card row" style={{ gap: 16, maxWidth: 760 }}>
        <span style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--success-soft)', color: 'var(--success)', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}><ShieldCheck size={20} aria-hidden /></span>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 600 }}>Two-step sign-in is on</div>
          <div className="small muted">Every sign-in asks for a code from your authenticator app. It can’t be turned off in Axyon. Passkeys arrive next.</div>
        </div>
      </section>
      <section className="stack" style={{ maxWidth: 760, gap: 12 }}>
        <div className="row-between">
          <h2 className="heading">Where you’re signed in</h2>
          {others.length > 0 && <button className="btn btn-sm" onClick={signOutOthers}>Sign out other devices</button>}
        </div>
        {note && <div className="alert alert-success" role="status"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>{note}</span></div>}
        <div className="card" style={{ padding: '4px 22px' }}>
          {(data ?? []).map((s) => (
            <div key={s.id} className="todo">
              <span style={{ color: 'var(--ink-muted)' }}>{/iPhone|Android/.test(s.device) ? <Smartphone size={20} aria-hidden /> : <Laptop size={20} aria-hidden />}</span>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 600 }}>{s.device}{s.current && <span className="chip tone-success" style={{ marginLeft: 8 }}><span className="dot" />This device</span>}</div>
                <div className="small muted">{ago(s.lastSeenAt)}{s.ip ? ` · ${s.ip}` : ''} · signed in {new Date(s.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>
              </div>
            </div>
          ))}
        </div>
        <p className="small muted">Sessions end after an hour without use, and after 12 hours in any case.</p>
      </section>
    </main>
  );
}

'use client';

import { Check, Copy, CreditCard, Info, Lock, Smartphone } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

interface PaymentSettings {
  /** Whether this deployment lets clients pay online at all (AXYON_ONLINE_PAYMENTS). */
  available: boolean;
  canEdit: boolean;
  publicUrl?: string;
  reachable?: boolean;
  paystack: { enabled: boolean; live?: boolean; publicKey?: string | null; secretLast4?: string | null; hasSigningSecret?: boolean; webhookUrl?: string | null; payoutAccountId?: string | null; payoutAccounts?: { id: string; name: string }[] };
  mpesa: { enabled: boolean; live?: boolean; type?: 'paybill' | 'till'; shortcode?: string | null; till?: string | null; keyLast4?: string | null; hasPasskey?: boolean };
}

/** Owner only: connect the company's own Paystack and M-Pesa accounts so clients can pay from their invoice link. */
export default function PaymentsSettingsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, setData } = useApi<PaymentSettings>(`/v1/companies/${companyId}/settings/payments`);
  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div>
        <div className="eyebrow">Settings · Money</div>
        <h1 className="title" style={{ marginTop: 8 }}>Online payments</h1>
        <p className="lead" style={{ marginTop: 8 }}>Clients pay from their invoice link, by M-Pesa or card. The money goes straight to your own Paystack or M-Pesa account; Axyon records it when the provider confirms it.</p>
      </div>
      {!data.available ? (
        <div className="soft-box row" style={{ gap: 10 }} role="note">
          <Lock size={16} aria-hidden className="muted" />
          <span>Online payments are switched off for this Axyon, so clients pay you directly, by the details on their invoice, and you record each payment in Money in. They come in their own phase; until then no keys can be saved here.</span>
        </div>
      ) : !data.canEdit ? (
        <div className="soft-box row" style={{ gap: 10 }}><Lock size={16} aria-hidden className="muted" /><span>Only the company owner can connect payment accounts. Paystack is {data.paystack.enabled ? 'on' : 'off'}; M-Pesa is {data.mpesa.enabled ? 'on' : 'off'}.</span></div>
      ) : (
        <>
          {!data.reachable && (
            <div className="alert alert-warning" role="note"><Info size={16} aria-hidden /><span>Axyon is running at {data.publicUrl}, which Paystack and Safaricom can’t reach. Payments still work here: they are confirmed when the client comes back to their invoice page. Webhooks start once Axyon runs on its public https address.</span></div>
          )}
          <PaystackCard companyId={companyId} s={data} onSaved={setData} />
          <MpesaCard companyId={companyId} s={data} onSaved={setData} />
          <p className="small muted">Keys are encrypted before they are stored and are never shown again; only their last four characters. Every change is in the audit log. Test keys move no real money, but Axyon records their payments in your books like real ones: don’t switch them on for your live company.</p>
        </>
      )}
    </main>
  );
}

function SecretField({ label, has, value, onChange, placeholder }: { label: string; has: string | boolean | null | undefined; value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <input className="input mono" type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)}
        placeholder={has ? (typeof has === 'string' ? `Saved, ends ${has}. Type to replace` : 'Saved. Type to replace') : placeholder} />
    </label>
  );
}

function PaystackCard({ companyId, s, onSaved }: { companyId: string; s: PaymentSettings; onSaved: (p: PaymentSettings) => void }) {
  const p = s.paystack;
  const [publicKey, setPublicKey] = useState(p.publicKey ?? '');
  const [secretKey, setSecretKey] = useState('');
  const [signing, setSigning] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  async function save(enabled: boolean) {
    setError(null);
    setSaved(false);
    try {
      onSaved(await api<PaymentSettings>(`/v1/companies/${companyId}/settings/payments/paystack`, {
        method: 'PUT',
        body: { enabled, publicKey: publicKey.trim() || null, ...(secretKey.trim() ? { secretKey: secretKey.trim() } : {}), ...(signing.trim() ? { signingSecret: signing.trim() } : {}) },
      }));
      setSecretKey('');
      setSigning('');
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }
  return (
    <section className="card stack pay-card">
      <div className="row-between">
        <div className="row" style={{ gap: 12 }}>
          <span className="share-icon"><CreditCard size={18} aria-hidden /></span>
          <div><h2 className="heading" style={{ fontSize: 16 }}>Paystack</h2><span className="small muted">Cards, and M-Pesa through Paystack. Fees are Paystack’s, deducted at payout.</span></div>
        </div>
        <span className={`chip ${p.enabled ? (p.live ? 'tone-success' : 'tone-warning') : ''}`}><span className="dot" />{p.enabled ? (p.live ? 'Live' : 'Test mode') : 'Off'}</span>
      </div>
      <ErrorNote message={error} />
      <div className="grid-2">
        <label className="field"><span className="label">Public key</span><input className="input mono" value={publicKey} onChange={(e) => setPublicKey(e.target.value)} placeholder="pk_test_…" spellCheck={false} autoComplete="off" /></label>
        <SecretField label="Secret key" has={p.secretLast4} value={secretKey} onChange={setSecretKey} placeholder="sk_test_…" />
      </div>
      <SecretField label="Webhook signing secret (recommended)" has={p.hasSigningSecret} value={signing} onChange={setSigning} placeholder="whsec_…" />
      {p.webhookUrl && (
        <div className="field">
          <span className="label">Webhook address: paste it in Paystack under Settings › API keys and webhooks</span>
          <div className="row" style={{ gap: 8 }}>
            <input className="input mono" readOnly value={p.webhookUrl} onFocus={(e) => e.currentTarget.select()} />
            <button type="button" className="btn" onClick={async () => { await navigator.clipboard.writeText(p.webhookUrl!).catch(() => undefined); setCopied(true); setTimeout(() => setCopied(false), 1600); }}>{copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />} {copied ? 'Copied' : 'Copy'}</button>
          </div>
        </div>
      )}
      {p.secretLast4 && <PayoutAccount companyId={companyId} p={p} onSaved={(payoutAccountId) => onSaved({ ...s, paystack: { ...p, payoutAccountId } })} />}
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        {saved && <span className="small muted row" style={{ gap: 4 }}><Check size={14} aria-hidden /> Saved</span>}
        {p.enabled && <button className="btn btn-ghost" onClick={() => save(false)}>Turn off</button>}
        <button className="btn btn-primary" onClick={() => save(true)}>{p.enabled ? 'Save' : 'Save and turn on'}</button>
      </div>
    </section>
  );
}

/** Which of the company's accounts Paystack pays into: saved as it is chosen. Without it no payout can be booked. */
function PayoutAccount({ companyId, p, onSaved }: { companyId: string; p: PaymentSettings['paystack']; onSaved: (id: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  async function choose(id: string) {
    if (!id) return;
    setError(null);
    setState('saving');
    try {
      onSaved((await api<{ id: string }>(`/v1/companies/${companyId}/settings/payments/payout-account`, { method: 'PUT', body: { moneyAccountId: id } })).id);
      setState('saved');
    } catch (err) {
      setState('idle');
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }
  return (
    <div className="field">
      <label className="label" htmlFor="payout-account">Paystack pays out to</label>
      <select id="payout-account" className="input" value={p.payoutAccountId ?? ''} disabled={state === 'saving'} aria-describedby="payout-account-hint" onChange={(e) => void choose(e.target.value)}>
        {!p.payoutAccountId && <option value="">Choose an account</option>}
        {(p.payoutAccounts ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
      <span className="hint" id="payout-account-hint" aria-live="polite">{state === 'saved' ? 'Saved. ' : ''}The account you gave Paystack for your money. Axyon records each payout there, less Paystack’s fees.</span>
      <ErrorNote message={error} />
    </div>
  );
}

function MpesaCard({ companyId, s, onSaved }: { companyId: string; s: PaymentSettings; onSaved: (p: PaymentSettings) => void }) {
  const m = s.mpesa;
  const [type, setType] = useState<'paybill' | 'till'>(m.type ?? 'paybill');
  const [live, setLive] = useState(!!m.live);
  const [shortcode, setShortcode] = useState(m.shortcode ?? '');
  const [till, setTill] = useState(m.till ?? '');
  const [key, setKey] = useState('');
  const [secret, setSecret] = useState('');
  const [passkey, setPasskey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  async function save(enabled: boolean) {
    setError(null);
    setSaved(false);
    try {
      onSaved(await api<PaymentSettings>(`/v1/companies/${companyId}/settings/payments/mpesa`, {
        method: 'PUT',
        body: { enabled, live, type, shortcode: shortcode.trim() || null, till: type === 'till' ? till.trim() || null : null,
          ...(key.trim() ? { consumerKey: key.trim() } : {}), ...(secret.trim() ? { consumerSecret: secret.trim() } : {}), ...(passkey.trim() ? { passkey: passkey.trim() } : {}) },
      }));
      setKey('');
      setSecret('');
      setPasskey('');
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }
  return (
    <section className="card stack pay-card">
      <div className="row-between">
        <div className="row" style={{ gap: 12 }}>
          <span className="share-icon wa"><Smartphone size={18} aria-hidden /></span>
          <div><h2 className="heading" style={{ fontSize: 16 }}>M-Pesa (Daraja)</h2><span className="small muted">A prompt on the client’s phone; they enter their PIN. Paid straight to your paybill or till.</span></div>
        </div>
        <span className={`chip ${m.enabled ? (m.live ? 'tone-success' : 'tone-warning') : ''}`}><span className="dot" />{m.enabled ? (m.live ? 'Live' : 'Sandbox') : 'Off'}</span>
      </div>
      <ErrorNote message={error} />
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <div className="segmented" role="group" aria-label="Account type">
          <button type="button" aria-pressed={type === 'paybill'} onClick={() => setType('paybill')}>Paybill</button>
          <button type="button" aria-pressed={type === 'till'} onClick={() => setType('till')}>Till (Buy Goods)</button>
        </div>
        <div className="segmented" role="group" aria-label="Environment">
          <button type="button" aria-pressed={!live} onClick={() => setLive(false)}>Sandbox</button>
          <button type="button" aria-pressed={live} onClick={() => setLive(true)}>Live</button>
        </div>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">{type === 'till' ? 'Store number (business short code)' : 'Paybill number'}</span><input className="input mono" inputMode="numeric" value={shortcode} onChange={(e) => setShortcode(e.target.value.replace(/\D/g, ''))} maxLength={7} /></label>
        {type === 'till' && <label className="field"><span className="label">Till number</span><input className="input mono" inputMode="numeric" value={till} onChange={(e) => setTill(e.target.value.replace(/\D/g, ''))} maxLength={7} /></label>}
      </div>
      <div className="grid-2">
        <SecretField label="Consumer key" has={m.keyLast4} value={key} onChange={setKey} placeholder="From your Daraja app" />
        <SecretField label="Consumer secret" has={!!m.keyLast4} value={secret} onChange={setSecret} placeholder="From your Daraja app" />
      </div>
      <SecretField label="Lipa na M-Pesa Online passkey" has={m.hasPasskey} value={passkey} onChange={setPasskey} placeholder="From Safaricom when the paybill or till goes live" />
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        {saved && <span className="small muted row" style={{ gap: 4 }}><Check size={14} aria-hidden /> Saved</span>}
        {m.enabled && <button className="btn btn-ghost" onClick={() => save(false)}>Turn off</button>}
        <button className="btn btn-primary" onClick={() => save(true)}>{m.enabled ? 'Save' : 'Save and turn on'}</button>
      </div>
    </section>
  );
}

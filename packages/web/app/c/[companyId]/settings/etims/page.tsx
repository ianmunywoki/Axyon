'use client';

import { BadgeCheck, Check, Lock, PlugZap, RefreshCw, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { EtimsClassPicker } from '@/components/EtimsItemCodes';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { type EtimsCodes, type EtimsMode, type EtimsSettings, kenyaDateTime, MODE_LABEL } from '@/lib/etims';
import { useApi } from '@/lib/useApi';
import '@/app/etims.css';

/**
 * Settings › eTIMS (KRA): the company owner connects the company's own device on KRA's eTIMS, so
 * every invoice and credit note goes to KRA as it is issued. Off until the owner turns it on.
 */
export default function EtimsSettingsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, setData } = useApi<EtimsSettings>(`/v1/companies/${companyId}/settings/etims`);
  const { data: codes, reload: reloadCodes } = useApi<EtimsCodes>(`/v1/companies/${companyId}/etims/codes`);
  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div>
        <div className="eyebrow">Settings · Money</div>
        <h1 className="title" style={{ marginTop: 8 }}>eTIMS (KRA)</h1>
        <p className="lead" style={{ marginTop: 8 }}>Connect your company’s device on KRA’s eTIMS and every invoice and credit note goes to KRA as you issue it, with KRA’s receipt details and QR code printed on it. Until you turn it on, you issue on KRA’s portal by hand and record the number on each invoice.</p>
      </div>
      <Connection companyId={companyId} s={data} onSaved={setData} />
      <Device companyId={companyId} s={data} mode="sandbox" onSaved={setData} />
      <Device companyId={companyId} s={data} mode="production" onSaved={setData} />
      <Lists companyId={companyId} s={data} codes={codes} onDone={(c) => { reloadCodes(); void c; api<EtimsSettings>(`/v1/companies/${companyId}/settings/etims`).then(setData).catch(() => undefined); }} />
      <DefaultItem companyId={companyId} s={data} codes={codes} onSaved={setData} />
      <Addresses companyId={companyId} s={data} onSaved={setData} />
      <p className="small muted row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <ShieldCheck size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>The communication key is encrypted before it is stored and is never shown again. It is sent only to KRA’s own addresses. Every call to KRA is in the audit log, without the key. Only you, the company’s owner, can open this page.</span>
      </p>
    </main>
  );
}

type Saved = (s: EtimsSettings) => void;

/** Save part of the settings; says what went wrong in the API's own words. */
function useSave(companyId: string, onSaved: Saved) {
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  async function run<T>(fn: () => Promise<T>, then?: (r: T) => void) {
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      const r = await fn();
      then?.(r);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }
  const put = (body: Record<string, unknown>) => run(() => api<EtimsSettings>(`/v1/companies/${companyId}/settings/etims`, { method: 'PUT', body }), onSaved);
  return { error, saved, busy, run, put, setError };
}

const SavedNote = ({ show, words = 'Saved' }: { show: boolean; words?: string }) => (show ? <span className="small muted row" style={{ gap: 4 }}><Check size={14} aria-hidden /> {words}</span> : null);

function Connection({ companyId, s, onSaved }: { companyId: string; s: EtimsSettings; onSaved: Saved }) {
  const [pin, setPin] = useState(s.kraPin ?? s.companyPin ?? '');
  const [branch, setBranch] = useState(s.branchId);
  const [serial, setSerial] = useState(s.deviceSerial ?? '');
  const f = useSave(companyId, onSaved);
  const details = { kraPin: pin.trim() || null, branchId: branch.trim(), deviceSerial: serial.trim() || null };
  const changed = (details.kraPin ?? '') !== (s.kraPin ?? '') || details.branchId !== s.branchId || (details.deviceSerial ?? '') !== (s.deviceSerial ?? '');
  const tone = s.mode === 'production' ? 'tone-success' : s.mode === 'sandbox' ? 'tone-warning' : '';
  return (
    <section className="card stack pay-card">
      <div className="row-between">
        <div className="row" style={{ gap: 12 }}>
          <span className="share-icon"><PlugZap size={18} aria-hidden /></span>
          <div><h2 className="heading" style={{ fontSize: 16 }}>Connection</h2><span className="small muted">The details KRA approved for your device (an OSCU, “Online Sales Control Unit”).</span></div>
        </div>
        <span className={`chip ${tone}`}><span className="dot" />{s.mode === 'off' ? 'Off' : s.mode === 'sandbox' ? 'Sandbox: testing' : 'Production: live'}</span>
      </div>
      <ErrorNote message={f.error} />
      <div className="grid-3">
        <label className="field"><span className="label">KRA PIN</span>
          <input className="input mono" value={pin} maxLength={11} onChange={(e) => setPin(e.target.value.toUpperCase())} placeholder="P051234567X" spellCheck={false} /></label>
        <label className="field"><span className="label">Branch ID</span>
          <input className="input mono" value={branch} maxLength={2} inputMode="numeric" onChange={(e) => setBranch(e.target.value)} placeholder="00" />
          <span className="hint">00 is the head office.</span></label>
        <label className="field"><span className="label">Device serial number</span>
          <input className="input mono" value={serial} maxLength={100} onChange={(e) => setSerial(e.target.value)} placeholder="As registered with KRA" spellCheck={false} /></label>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        <SavedNote show={f.saved} />
        <button className="btn" disabled={f.busy || !changed} onClick={() => f.put(details)}>Save details</button>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <span className="label">Mode</span>
        <div className="segmented" role="group" aria-label="eTIMS mode">
          {(['off', 'sandbox', 'production'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={s.mode === m} disabled={f.busy} onClick={() => s.mode !== m && f.put({ mode: m })}>{MODE_LABEL[m]}</button>
          ))}
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          {s.mode === 'off' && 'Off: nothing is sent to KRA. Issue on KRA’s portal and record the eTIMS number on each invoice.'}
          {s.mode === 'sandbox' && 'Sandbox: invoices go to KRA’s test system. They are marked as tests and are not tax invoices. Use it to check everything before going live.'}
          {s.mode === 'production' && 'Production: every invoice and credit note you issue goes to KRA as a tax invoice.'}
          {' '}A mode can be turned on once its device below is ready.
        </p>
      </div>
      {s.queue.waiting + s.queue.failed + s.queue.sent > 0 && (
        <p className="small muted" style={{ margin: 0 }}>
          {s.queue.sent} with KRA · {s.queue.waiting} waiting · {s.queue.failed} stuck. <Link href={`/c/${companyId}/invoices/etims`}>See the queue</Link>
        </p>
      )}
      {!s.vatRegistered && <p className="small muted" style={{ margin: 0 }}>Company details say you aren’t VAT-registered, so every line goes to KRA as tax type D (non-VAT).</p>}
    </section>
  );
}

function Device({ companyId, s, mode, onSaved }: { companyId: string; s: EtimsSettings; mode: EtimsMode; onSaved: Saved }) {
  const d = s.devices[mode];
  const f = useSave(companyId, onSaved);
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [key, setKey] = useState('');
  const [sdcId, setSdcId] = useState('');
  const [mrcNo, setMrcNo] = useState('');
  const ready = !!s.kraPin && !!s.deviceSerial;
  const base = `/v1/companies/${companyId}/settings/etims`;
  const initialise = () => { setTest(null); void f.run(() => api<EtimsSettings>(`${base}/initialise`, { method: 'POST', body: { mode } }), onSaved); };
  const check = () => { setTest(null); void f.run(() => api<{ ok: boolean; message: string }>(`${base}/test`, { method: 'POST', body: { mode } }), setTest); };
  const enter = (e: React.FormEvent) => {
    e.preventDefault();
    void f.run(() => api<EtimsSettings>(`${base}/key`, { method: 'PUT', body: { mode, key: key.trim(), sdcId: sdcId.trim(), mrcNo: mrcNo.trim() || null } }), (r) => { setKey(''); onSaved(r); });
  };
  return (
    <section className="card stack pay-card">
      <div className="row-between">
        <div>
          <h2 className="heading" style={{ fontSize: 16 }}>{MODE_LABEL[mode]} device</h2>
          <span className="small muted">{mode === 'sandbox' ? 'KRA’s test system, for trying things out.' : 'KRA’s live system.'} <span className="mono">{new URL(s.urls[mode]).host}</span></span>
        </div>
        <span className={`chip ${d.ready ? 'tone-success' : d.stale ? 'tone-warning' : ''}`}><span className="dot" />{d.ready ? 'Ready' : d.stale ? 'Set up with other details' : 'Not set up'}</span>
      </div>
      <ErrorNote message={f.error} />
      {test && <div className={`alert ${test.ok ? 'alert-success' : 'alert-warning'}`} role="status">{test.ok && <BadgeCheck size={16} aria-hidden style={{ color: 'var(--success)' }} />}<span>{test.message}</span></div>}
      {d.hasKey ? (
        <dl className="etims-kv">
          <dt>Control unit (SCU) ID</dt><dd className="mono">{d.sdcId ?? '–'}</dd>
          {d.mrcNo && <><dt>MRC number</dt><dd className="mono">{d.mrcNo}</dd></>}
          {d.taxpayerName && <><dt>KRA knows you as</dt><dd>{d.taxpayerName}{d.branchName ? ` · ${d.branchName}` : ''}</dd></>}
          <dt>Communication key</dt><dd>Saved and encrypted{d.keySource === 'entered' ? ', typed in by you' : ', from KRA'}{d.initialisedAt ? ` on ${kenyaDateTime(d.initialisedAt)}` : ''}. Never shown again.</dd>
        </dl>
      ) : (
        <ol className="etims-steps">
          <li>On KRA’s eTIMS {mode === 'sandbox' ? 'sandbox portal (etims-sbx.kra.go.ke)' : 'portal (etims.kra.go.ke)'}, ask for the OSCU solution and wait for KRA’s approval SMS.</li>
          <li>Save the KRA PIN, branch ID and device serial number above.</li>
          <li>Press “Initialise device”. KRA sends back the device’s communication key, and Axyon keeps it encrypted.</li>
        </ol>
      )}
      {d.stale && <p className="small" style={{ margin: 0 }}>This device was set up with a different PIN, branch or serial number from the ones saved now. Initialise it again, or put the old details back.</p>}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn btn-primary" disabled={f.busy || !ready} onClick={initialise}><PlugZap size={16} aria-hidden /> Initialise device</button>
        <button className="btn" disabled={f.busy || !d.ready} onClick={check}><RefreshCw size={16} aria-hidden /> Test connection</button>
        {!ready && <span className="small muted">Save the PIN and serial number first.</span>}
      </div>
      <details>
        <summary className="small">Already initialised somewhere else? Enter its key</summary>
        <form className="stack" style={{ gap: 10, marginTop: 10 }} onSubmit={enter}>
          <p className="small muted" style={{ margin: 0 }}>KRA gives a device its key once. If this device was initialised before (in another system), type the key and the control unit ID KRA gave then.</p>
          <div className="grid-3">
            <label className="field"><span className="label">Communication key</span>
              <input className="input mono" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder={d.hasKey ? 'Saved. Type to replace' : 'From the first initialisation'} /></label>
            <label className="field"><span className="label">Control unit (SCU) ID</span>
              <input className="input mono" value={sdcId} maxLength={40} onChange={(e) => setSdcId(e.target.value)} placeholder="KRACU…" spellCheck={false} /></label>
            <label className="field"><span className="label">MRC number (optional)</span>
              <input className="input mono" value={mrcNo} maxLength={40} onChange={(e) => setMrcNo(e.target.value)} spellCheck={false} /></label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" disabled={f.busy || !ready || !key.trim() || !sdcId.trim()}><Lock size={14} aria-hidden /> Save key</button></div>
        </form>
      </details>
    </section>
  );
}

function Lists({ companyId, s, codes, onDone }: { companyId: string; s: EtimsSettings; codes: EtimsCodes | undefined; onDone: (c: EtimsCodes) => void }) {
  const f = useSave(companyId, () => undefined);
  const can = s.devices.sandbox.ready || s.devices.production.ready;
  return (
    <section className="card stack pay-card">
      <div>
        <h2 className="heading" style={{ fontSize: 16 }}>KRA’s lists</h2>
        <span className="small muted">Item classifications, packaging and quantity units, tax types and credit note reasons, as KRA publishes them. Kept for your company; fetch them again whenever KRA changes them.</span>
      </div>
      <ErrorNote message={f.error} />
      <dl className="etims-kv">
        <dt>Code lists</dt><dd>{s.codes.codes ? `${s.codes.codes.count} codes, fetched ${kenyaDateTime(s.codes.codes.fetchedAt)}` : 'Not fetched yet: the lists in KRA’s specification are used until then.'}</dd>
        <dt>Item classifications</dt><dd>{s.codes.itemClasses ? `${s.codes.itemClasses.count.toLocaleString('en-KE')} classifications, fetched ${kenyaDateTime(s.codes.itemClasses.fetchedAt)}` : codes?.itemClasses ? `${codes.itemClasses} kept` : 'Not fetched yet: codes are typed by hand until then.'}</dd>
      </dl>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" disabled={f.busy || !can} onClick={() => f.run(() => api<EtimsCodes>(`/v1/companies/${companyId}/etims/codes/refresh`, { method: 'POST', body: {} }), onDone)}>
          <RefreshCw size={16} aria-hidden /> {f.busy ? 'Fetching…' : 'Fetch from KRA'}
        </button>
        <SavedNote show={f.saved} words="Fetched" />
        {!can && <span className="small muted">Needs a device that is ready.</span>}
      </div>
    </section>
  );
}

function DefaultItem({ companyId, s, codes, onSaved }: { companyId: string; s: EtimsSettings; codes: EtimsCodes | undefined; onSaved: Saved }) {
  const [itemClass, setItemClass] = useState(s.defaultItem.itemClass ?? '');
  const [pkgUnit, setPkgUnit] = useState(s.defaultItem.pkgUnit);
  const [qtyUnit, setQtyUnit] = useState(s.defaultItem.qtyUnit);
  const f = useSave(companyId, onSaved);
  return (
    <section className="card stack pay-card">
      <div>
        <h2 className="heading" style={{ fontSize: 16 }}>Lines that aren’t in your services list</h2>
        <span className="small muted">Each service can carry its own KRA codes (Sales › Services). A line typed freely on an invoice goes to KRA under the classification you choose here. Without one, such an invoice waits until its lines have codes.</span>
      </div>
      <ErrorNote message={f.error} />
      <div className="field">
        <label htmlFor="default-class">KRA item classification for other services</label>
        <EtimsClassPicker companyId={companyId} id="default-class" value={itemClass} onChange={setItemClass} hasList={(codes?.itemClasses ?? 0) > 0} />
      </div>
      {codes && (
        <div className="grid-2">
          <label className="field"><span className="label">Packaging unit</span>
            <select className="select" value={pkgUnit} onChange={(e) => setPkgUnit(e.target.value)}>{codes.pkgUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}</select></label>
          <label className="field"><span className="label">Quantity unit</span>
            <select className="select" value={qtyUnit} onChange={(e) => setQtyUnit(e.target.value)}>{codes.qtyUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}</select></label>
        </div>
      )}
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        <SavedNote show={f.saved} />
        <button className="btn" disabled={f.busy} onClick={() => f.put({ defaultItem: { itemClass: itemClass.trim() || null, pkgUnit, qtyUnit } })}>Save</button>
      </div>
    </section>
  );
}

function Addresses({ companyId, s, onSaved }: { companyId: string; s: EtimsSettings; onSaved: Saved }) {
  const [urls, setUrls] = useState(s.urls);
  const [verify, setVerify] = useState(s.verifyUrls);
  const f = useSave(companyId, onSaved);
  const reset = () => f.run(() => api<EtimsSettings>(`/v1/companies/${companyId}/settings/etims`, { method: 'PUT', body: { urls: { sandbox: null, production: null }, verifyUrls: { sandbox: null, production: null } } }),
    (r) => { setUrls(r.urls); setVerify(r.verifyUrls); onSaved(r); });
  const field = (label: string, value: string, set: (v: string) => void) => (
    <label className="field"><span className="label">{label}</span><input className="input mono" value={value} maxLength={300} spellCheck={false} onChange={(e) => set(e.target.value)} /></label>
  );
  return (
    <details className="card pay-card">
      <summary className="heading" style={{ fontSize: 16, cursor: 'pointer' }}>KRA’s addresses</summary>
      <div className="stack" style={{ marginTop: 12 }}>
        <p className="small muted" style={{ margin: 0 }}>Set to what KRA publishes. Change them only if KRA tells you to. Axyon accepts only https addresses on kra.go.ke, so the key can go nowhere else.</p>
        <ErrorNote message={f.error} />
        {field('Sandbox address', urls.sandbox, (v) => setUrls({ ...urls, sandbox: v }))}
        {field('Production address', urls.production, (v) => setUrls({ ...urls, production: v }))}
        {field('Sandbox receipt page (for the QR code)', verify.sandbox, (v) => setVerify({ ...verify, sandbox: v }))}
        {field('Production receipt page (for the QR code)', verify.production, (v) => setVerify({ ...verify, production: v }))}
        <span className="small muted">In a receipt page’s address, {'{pin}'}, {'{branch}'} and {'{signature}'} are filled in for each invoice.</span>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <SavedNote show={f.saved} />
          <button className="btn btn-ghost" disabled={f.busy} onClick={reset}>Put KRA’s back</button>
          <button className="btn" disabled={f.busy} onClick={() => f.put({ urls: { sandbox: urls.sandbox.trim(), production: urls.production.trim() }, verifyUrls: { sandbox: verify.sandbox.trim(), production: verify.production.trim() } })}>Save addresses</button>
        </div>
      </div>
    </details>
  );
}

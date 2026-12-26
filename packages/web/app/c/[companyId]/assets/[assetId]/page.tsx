'use client';

import { Pencil, Printer, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { CustodyDialog, type CustodyTarget } from '@/components/CustodyDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { Mark } from '@/components/PeopleTabs';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { type AssetDetail, CONDITION, type Condition, CONDITIONS, conditionWord, type Disposal, methodWords, monthName, renewalTone, renewalWords, toCents, toKm } from '@/lib/assets';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const km = (n: number | null) => (n === null ? '–' : `${n.toLocaleString('en-KE')} km`);
const ORIGIN: Record<string, string | undefined> = { opening: 'Brought in from before Axyon', owner: 'Put in by the owners, no bill', paid: 'Paid for, no bill' };
const DISPOSAL_STATUS = { pending: 'Waiting for approval', approved: 'Approved', declined: 'Declined', withdrawn: 'Withdrawn' } as const;

/** One asset: what it is and where, its depreciation, who has held it, its disposal, and for a vehicle its fuel and trips. */
export default function AssetPage() {
  const { companyId, assetId } = useParams<{ companyId: string; assetId: string }>();
  const api0 = `/v1/companies/${companyId}`;
  const base = `/c/${companyId}/assets`;
  const { data, error, reload, setData } = useApi<AssetDetail>(`${api0}/assets/${assetId}`);
  const [panel, setPanel] = useState<'edit' | 'dispose' | null>(null);
  const [custody, setCustody] = useState<CustodyTarget | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const a = data.asset;
  const active = a.status === 'active';
  const waiting = data.disposals.find((d) => d.status === 'pending');

  async function run<T>(fn: () => Promise<T>, said: string, after?: (r: T) => void) {
    setActionError(null);
    setDone(null);
    try {
      const r = await fn();
      setDone(said);
      if (after) after(r);
      else reload();
      return true;
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'That could not be done.');
      return false;
    }
  }
  const decide = (d: Disposal, approve: boolean, note?: string) =>
    run(() => api<AssetDetail>(`${api0}/asset-disposals/${d.id}/decision`, { method: 'POST', body: { approve, note } }), approve ? 'Approved. The asset is out of the register and the books.' : 'Declined. The asset stays in use.', setData);

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <div className="row-between" style={{ alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div className="eyebrow"><Link href={base}>Assets</Link> · <span className="code">{a.tag}</span></div>
          <h1 className="title" style={{ marginTop: 8 }}>{a.name}</h1>
          <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            {active ? <Mark tone={CONDITION[a.condition].tone}>{CONDITION[a.condition].label}</Mark> : <Mark tone="neutral">Disposed{a.disposedOn ? ` ${formatDate(a.disposedOn)}` : ''}</Mark>}
            {a.holder && <span className="tag">Held by {a.holder.name}</span>}
            {waiting && <span className="tag tag-warning">Disposal waiting</span>}
          </div>
        </div>
        <div className="row no-print" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Link className="btn" href={`${base}/${a.id}/label`}><Printer size={16} aria-hidden /> Label</Link>
          {data.can.edit && (a.holder
            ? <button className="btn" onClick={() => setCustody({ mode: 'return', custodyId: a.holder!.custodyId, name: a.name, holder: a.holder!.name, since: formatDate(a.holder!.since), condition: a.condition })}>Take back</button>
            : <button className="btn" onClick={() => setCustody({ mode: 'assign', assetId: a.id, name: a.name, condition: a.condition })}>Hand out</button>)}
          {data.can.edit && <button className="btn" aria-expanded={panel === 'edit'} onClick={() => setPanel(panel === 'edit' ? null : 'edit')}><Pencil size={16} aria-hidden /> Change</button>}
          {data.can.edit && !waiting && <button className="btn" aria-expanded={panel === 'dispose'} onClick={() => setPanel(panel === 'dispose' ? null : 'dispose')}><Trash2 size={16} aria-hidden /> Dispose</button>}
        </div>
      </div>
      <ErrorNote message={actionError} />
      {done && <div className="alert alert-success" role="status"><span>{done}</span></div>}

      {waiting && <DisposalWaiting d={waiting} onDecide={decide} onWithdraw={() => run(() => api<AssetDetail>(`${api0}/asset-disposals/${waiting.id}/withdraw`, { method: 'POST' }), 'Withdrawn.', setData)} />}
      {panel === 'edit' && <EditForm key={a.id} detail={data} onCancel={() => setPanel(null)} onSave={(body) => run(() => api<AssetDetail>(`${api0}/assets/${a.id}`, { method: 'PUT', body }), 'Saved.', (r) => { setData(r); setPanel(null); })} />}
      {panel === 'dispose' && <DisposeForm detail={data} onCancel={() => setPanel(null)} onSave={(body) => run(() => api<AssetDetail>(`${api0}/assets/${a.id}/disposals`, { method: 'POST', body }), 'Sent for approval. Nothing changes until someone else approves it.', (r) => { setData(r); setPanel(null); })} />}

      <section className="card asset-section" aria-label="Details">
        <dl className="asset-facts">
          <div><dt>Category</dt><dd>{a.category}</dd></div>
          <div><dt>Cost</dt><dd className="figure">{fig(a.cost)}</dd></div>
          <div><dt>Depreciation so far</dt><dd className="figure">{fig(a.accumulated)}</dd></div>
          <div><dt>Book value</dt><dd className="figure"><b>{active ? fig(a.bookValue) : '–'}</b></dd></div>
          <div><dt>{a.origin === 'opening' ? 'Owned since' : a.origin === 'owner' ? 'Came in' : 'Bought'}</dt><dd>{formatDate(a.acquiredOn)}{ORIGIN[a.origin] && <span className="small muted" style={{ display: 'block' }}>{ORIGIN[a.origin]}</span>}</dd></div>
          {a.bill && <div><dt>Bill</dt><dd><Link href={`/c/${companyId}/spend/bills/${a.bill.id}`}>{a.bill.number}</Link>{a.supplier ? ` · ${a.supplier}` : ''}</dd></div>}
          <div><dt>Depreciation</dt><dd>{methodWords(a)}{a.residual > 0 && <span className="small muted" style={{ display: 'block' }}>down to {fig(a.residual)}</span>}</dd></div>
          {active && <div><dt>Fully depreciated</dt><dd>{a.fullyDepreciatedIn ? monthName(a.fullyDepreciatedIn) : 'Already'}</dd></div>}
          <div><dt>Serial number</dt><dd>{a.serialNumber ?? '–'}</dd></div>
          <div><dt>Kept at</dt><dd>{a.location ?? '–'}</dd></div>
          <div><dt>Warranty ends</dt><dd>{a.warrantyEnd ? formatDate(a.warrantyEnd) : '–'}</dd></div>
          <div><dt>Insurance ends</dt><dd>{a.insuranceEnd ? formatDate(a.insuranceEnd) : '–'}</dd></div>
        </dl>
        {a.renewals.length > 0 && <p className="small" style={{ margin: 0 }}>{a.renewals.map((r) => <span key={r.what} className={`asset-due tone-${renewalTone(r)}`}>{renewalWords(r)}{r.date ? ` (${formatDate(r.date)})` : ''}</span>)}</p>}
        {a.notes && <p className="small muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{a.notes}</p>}
      </section>

      {data.isVehicle && <VehicleSection detail={data} api0={api0} companyId={companyId} run={run} />}

      <section className="asset-section" aria-labelledby="dep-h">
        <h2 className="heading" id="dep-h">Depreciation</h2>
        {data.charged.length === 0 && data.upcoming.length === 0 && <p className="small muted" style={{ margin: 0 }}>Nothing charged, and nothing left to charge.</p>}
        {(data.charged.length > 0 || data.upcoming.length > 0) && (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Month</th><th className="num">Charge</th><th>In the books</th></tr></thead>
              <tbody>
                {data.charged.map((c) => (
                  <tr key={c.month}><td>{monthName(c.month)}</td><td className="num figure">{fig(c.amount)}</td><td className="small">{formatDate(c.postedOn)}{c.atDisposal ? ' · caught up at disposal' : ''}</td></tr>
                ))}
                {data.upcoming.slice(0, 3).map((u) => (
                  <tr key={u.month}><td className="muted">{monthName(u.month)}</td><td className="num figure muted">{fig(u.amount)}</td><td className="small muted">To come · book value then {fig(u.bookValue)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {a.openingAccumulated > 0 && <p className="small muted" style={{ margin: 0 }}>{fig(a.openingAccumulated)} had been charged before Axyon.</p>}
      </section>

      <section className="asset-section" aria-labelledby="cus-h">
        <h2 className="heading" id="cus-h">Who has held it</h2>
        {data.custody.length === 0 ? <p className="small muted" style={{ margin: 0 }}>Nobody yet.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Employee</th><th>From</th><th>To</th><th>Condition</th><th>Notes</th></tr></thead>
              <tbody>
                {data.custody.map((k) => (
                  <tr key={k.id}>
                    <td>{k.name}</td>
                    <td className="small">{formatDate(k.assignedOn)}</td>
                    <td className="small">{k.returnedOn ? formatDate(k.returnedOn) : 'Now'}</td>
                    <td className="small">{conditionWord(k.conditionOut)}{k.conditionIn ? ` → ${conditionWord(k.conditionIn).toLowerCase()}` : ''}</td>
                    <td className="small muted">{[k.note, k.returnNote].filter(Boolean).join(' · ') || '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.disposals.some((d) => d.status !== 'pending') && (
        <section className="asset-section" aria-labelledby="dis-h">
          <h2 className="heading" id="dis-h">Disposal</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Asked</th><th>What</th><th className="num">Sold for</th><th className="num">Gain or loss</th><th>Decided</th><th>Status</th></tr></thead>
              <tbody>
                {data.disposals.filter((d) => d.status !== 'pending').map((d) => (
                  <tr key={d.id}>
                    <td className="small">{formatDate(d.requestedAt.slice(0, 10))}<div className="muted">{d.requestedBy}</div></td>
                    <td className="small">{d.kind === 'sale' ? 'Sale' : 'Write-off'} on {formatDate(d.date)}<div className="muted">“{d.reason}”</div></td>
                    <td className="num figure">{d.kind === 'sale' ? fig(d.proceeds) : '–'}</td>
                    <td className="num figure">{d.gain === null ? '–' : d.gain >= 0 ? `${fig(d.gain)} gain` : `${fig(-d.gain)} loss`}</td>
                    <td className="small">{d.decidedBy ?? '–'}{d.note && <div className="muted">“{d.note}”</div>}</td>
                    <td><span className={`tag ${d.status === 'approved' ? 'tag-success' : ''}`}>{DISPOSAL_STATUS[d.status]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <CustodyDialog companyId={companyId} target={custody} onClose={() => setCustody(null)} onDone={() => { setCustody(null); reload(); }} />
    </main>
  );
}

function DisposalWaiting({ d, onDecide, onWithdraw }: { d: Disposal; onDecide: (d: Disposal, approve: boolean, note?: string) => Promise<boolean>; onWithdraw: () => void }) {
  const [note, setNote] = useState('');
  const [declining, setDeclining] = useState(false);
  return (
    <section className="card asset-section" style={{ borderLeft: '3px solid var(--warning-dot)', borderRadius: 0 }} aria-label="Disposal waiting for approval">
      <b>{d.kind === 'sale' ? `Sale for ${fig(d.proceeds)}` : 'Write-off'} on {formatDate(d.date)}, waiting for approval</b>
      <p className="small" style={{ margin: 0 }}>Asked by {d.mine ? 'you' : d.requestedBy} on {formatDate(d.requestedAt.slice(0, 10))}: “{d.reason}”{d.kind === 'sale' && d.channel ? ` · paid into ${d.channel === 'mpesa' ? 'M-Pesa' : 'the bank'}` : ''}</p>
      {declining && (
        <label className="field">
          <span className="label">Why not</span>
          <input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoFocus />
        </label>
      )}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {d.canDecide && !declining && <button className="btn btn-primary btn-sm" onClick={() => onDecide(d, true)}>Approve</button>}
        {d.canDecide && !declining && <button className="btn btn-sm" onClick={() => setDeclining(true)}>Decline</button>}
        {declining && <button className="btn btn-primary btn-sm" disabled={note.trim().length < 3} onClick={() => onDecide(d, false, note.trim())}>Decline</button>}
        {declining && <button className="btn btn-sm" onClick={() => setDeclining(false)}>Back</button>}
        {d.canWithdraw && <button className="btn btn-sm" onClick={onWithdraw}>Withdraw</button>}
        {!d.canDecide && <span className="small muted">{d.mine ? 'Someone else must approve it.' : 'Someone allowed to approve disposals decides it.'}</span>}
      </div>
    </section>
  );
}

function EditForm({ detail, onCancel, onSave }: { detail: AssetDetail; onCancel: () => void; onSave: (body: Record<string, unknown>) => Promise<boolean> }) {
  const a = detail.asset;
  const [f, setF] = useState({
    name: a.name, tag: a.tag, serialNumber: a.serialNumber ?? '', location: a.location ?? '', condition: a.condition as Condition,
    warrantyEnd: a.warrantyEnd ?? '', insuranceEnd: a.insuranceEnd ?? '', residual: a.residual ? String(a.residual / 100) : '', notes: a.notes ?? '',
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF((s) => ({ ...s, [k]: e.target.value }));
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    await onSave({
      name: f.name.trim(), tag: f.tag.trim(), serialNumber: f.serialNumber.trim() || null, location: f.location.trim() || null, condition: f.condition,
      warrantyEnd: f.warrantyEnd || null, insuranceEnd: f.insuranceEnd || null, residual: f.residual.trim() ? (toCents(f.residual) ?? -1) : 0, notes: f.notes.trim() || null,
    });
    setBusy(false);
  }
  return (
    <form className="card asset-section" onSubmit={submit} aria-label="Change this asset">
      <div className="asset-form">
        <label className="field"><span className="label">Name</span><input className="input" required maxLength={120} value={f.name} onChange={set('name')} /></label>
        <label className="field"><span className="label">Tag number</span><input className="input" required maxLength={24} value={f.tag} onChange={set('tag')} /></label>
        <label className="field"><span className="label">Serial number</span><input className="input" maxLength={80} value={f.serialNumber} onChange={set('serialNumber')} /></label>
        <label className="field"><span className="label">Kept at</span><input className="input" maxLength={120} value={f.location} onChange={set('location')} /></label>
        <label className="field"><span className="label">Condition</span>
          <select className="select" value={f.condition} onChange={set('condition')}>{CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION[c].label}</option>)}</select>
        </label>
        <label className="field"><span className="label">Warranty ends</span><input className="input" type="date" value={f.warrantyEnd} onChange={set('warrantyEnd')} /></label>
        <label className="field"><span className="label">Insurance ends</span><input className="input" type="date" value={f.insuranceEnd} onChange={set('insuranceEnd')} /></label>
        <label className="field"><span className="label">Worth at the end of its life (KES)</span><input className="input figure" inputMode="decimal" value={f.residual} onChange={set('residual')} placeholder="0" />
          <span className="hint">Depreciation stops here. A change applies from the next month run.</span>
        </label>
        <label className="field wide"><span className="label">Notes</span><textarea className="input textarea" maxLength={1000} value={f.notes} onChange={set('notes')} /></label>
      </div>
      <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
        <span className="small muted">The cost and the category never change.</span>
        <div className="row" style={{ gap: 8 }}><button type="button" className="btn" onClick={onCancel}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
      </div>
    </form>
  );
}

function DisposeForm({ detail, onCancel, onSave }: { detail: AssetDetail; onCancel: () => void; onSave: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [kind, setKind] = useState<'sale' | 'write_off'>('sale');
  const [date, setDate] = useState(todayIso());
  const [proceeds, setProceeds] = useState('');
  const { vatRegistered } = useCompany();
  const [vat, setVat] = useState('exempt');
  const [channel, setChannel] = useState('bank');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    await onSave(kind === 'sale' ? { kind, date, proceeds: toCents(proceeds) ?? 0, vat, channel, reason: reason.trim() } : { kind, date, reason: reason.trim() });
    setBusy(false);
  }
  return (
    <form className="card asset-section" onSubmit={submit} aria-label="Dispose of this asset">
      <div className="asset-form">
        <label className="field"><span className="label">What happened</span>
          <select className="select" value={kind} onChange={(e) => setKind(e.target.value as 'sale' | 'write_off')}><option value="sale">Sold</option><option value="write_off">Written off (lost, stolen, scrapped)</option></select>
        </label>
        <label className="field"><span className="label">On</span><input className="input" type="date" required max={todayIso()} min={detail.asset.acquiredOn} value={date} onChange={(e) => setDate(e.target.value)} /></label>
        {kind === 'sale' && (
          <>
            <label className="field"><span className="label">Sold for, before VAT (KES)</span><input className="input figure" inputMode="decimal" required value={proceeds} onChange={(e) => setProceeds(e.target.value)} /></label>
            <label className="field"><span className="label">VAT on the sale</span>
              <select className="select" value={vat} onChange={(e) => setVat(e.target.value)}><option value="exempt">None</option>{vatRegistered && <option value="standard">Standard rate</option>}<option value="zero">Zero rate</option></select>
              <span className="hint">{vatRegistered ? 'Ask your accountant if you are not sure.' : 'Axyon adds no VAT: Company details say you aren’t registered for it.'}</span>
            </label>
            <label className="field"><span className="label">Paid into</span>
              <select className="select" value={channel} onChange={(e) => setChannel(e.target.value)}><option value="bank">Bank</option><option value="mpesa">M-Pesa</option></select>
            </label>
          </>
        )}
        <label className="field wide"><span className="label">Why</span><input className="input" required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === 'sale' ? 'Replaced by a newer one' : 'Stolen from the Mombasa office; police abstract on file'} /></label>
      </div>
      <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
        <span className="small muted">Book value today {fig(detail.asset.bookValue)}. Someone else approves it; then the gain or loss is posted and the asset leaves the register.</span>
        <div className="row" style={{ gap: 8 }}><button type="button" className="btn" onClick={onCancel}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send for approval'}</button></div>
      </div>
    </form>
  );
}

type Run = <T>(fn: () => Promise<T>, said: string, after?: (r: T) => void) => Promise<boolean>;

function VehicleSection({ detail, api0, companyId, run }: { detail: AssetDetail; api0: string; companyId: string; run: Run }) {
  const v = detail.vehicle?.details ?? null;
  const a = detail.asset;
  const [editing, setEditing] = useState(!v && detail.can.edit);
  const [adding, setAdding] = useState<'fuel' | 'trip' | null>(null);
  const [d, setD] = useState({
    registration: v?.registration ?? '', logbookNumber: v?.logbookNumber ?? '', makeModel: v?.makeModel ?? '', inspectionDue: v?.inspectionDue ?? '', serviceDueOn: v?.serviceDueOn ?? '',
    serviceDueKm: v?.serviceDueKm != null ? String(v.serviceDueKm) : '', odometerKm: v?.odometerKm != null ? String(v.odometerKm) : '', ratePerKm: v?.ratePerKm != null ? String(v.ratePerKm / 100) : '',
  });
  const set = (k: keyof typeof d) => (e: React.ChangeEvent<HTMLInputElement>) => setD((s) => ({ ...s, [k]: e.target.value }));
  const { data: projects } = useApi<{ projects?: { id: string; name: string }[] } | { id: string; name: string }[]>(adding === 'trip' && detail.can.seeProjects ? `${api0}/projects` : null);
  const projectList = Array.isArray(projects) ? projects : projects?.projects ?? [];
  const [fuel, setFuel] = useState({ date: todayIso(), litres: '', amount: '', odometerKm: '', note: '' });
  const [trip, setTrip] = useState({ date: todayIso(), startKm: '', endKm: '', purpose: '', driver: '', projectId: '', billable: false });

  async function saveDetails(e: React.FormEvent) {
    e.preventDefault();
    const ok = await run(() => api(`${api0}/assets/${a.id}/vehicle`, {
      method: 'PUT',
      body: {
        registration: d.registration, logbookNumber: d.logbookNumber.trim() || null, makeModel: d.makeModel.trim() || null, inspectionDue: d.inspectionDue || null, serviceDueOn: d.serviceDueOn || null,
        serviceDueKm: d.serviceDueKm.trim() ? toKm(d.serviceDueKm) ?? -1 : null, odometerKm: d.odometerKm.trim() ? toKm(d.odometerKm) ?? -1 : null, ratePerKm: d.ratePerKm.trim() ? toCents(d.ratePerKm) ?? -1 : null,
      },
    }), 'Saved.');
    if (ok) setEditing(false);
  }
  async function saveFuel(e: React.FormEvent) {
    e.preventDefault();
    const ok = await run(() => api(`${api0}/assets/${a.id}/fuel`, {
      method: 'POST', body: { date: fuel.date, litres: Number(fuel.litres), amount: toCents(fuel.amount) ?? 0, odometerKm: fuel.odometerKm.trim() ? toKm(fuel.odometerKm) ?? -1 : undefined, note: fuel.note.trim() || undefined },
    }), 'Fuel logged.');
    if (ok) { setAdding(null); setFuel({ date: todayIso(), litres: '', amount: '', odometerKm: '', note: '' }); }
  }
  async function saveTrip(e: React.FormEvent) {
    e.preventDefault();
    const ok = await run(() => api(`${api0}/assets/${a.id}/trips`, {
      method: 'POST',
      body: { date: trip.date, startKm: toKm(trip.startKm) ?? -1, endKm: toKm(trip.endKm) ?? -1, purpose: trip.purpose.trim(), driver: trip.driver.trim() || undefined, projectId: trip.projectId || undefined, billable: trip.billable },
    }), 'Trip logged.');
    if (ok) { setAdding(null); setTrip({ date: todayIso(), startKm: '', endKm: '', purpose: '', driver: '', projectId: '', billable: false }); }
  }
  const fuelRows = detail.vehicle?.fuel ?? [];
  const trips = detail.vehicle?.trips ?? [];

  return (
    <section className="asset-section" aria-labelledby="veh-h">
      <div className="row-between">
        <h2 className="heading" id="veh-h">Vehicle</h2>
        <div className="row no-print" style={{ gap: 8 }}>
          {detail.can.edit && v && !editing && <button className="btn btn-sm" onClick={() => setEditing(true)}>Change details</button>}
          {detail.can.log && v && <button className="btn btn-sm" aria-expanded={adding === 'fuel'} onClick={() => setAdding(adding === 'fuel' ? null : 'fuel')}>Log fuel</button>}
          {detail.can.log && v && <button className="btn btn-sm" aria-expanded={adding === 'trip'} onClick={() => setAdding(adding === 'trip' ? null : 'trip')}>Log a trip</button>}
        </div>
      </div>
      {!v && !editing && <p className="small muted" style={{ margin: 0 }}>No registration recorded yet.</p>}
      {v && !editing && (
        <dl className="asset-facts card">
          <div><dt>Registration</dt><dd className="code">{v.registration}</dd></div>
          <div><dt>Make and model</dt><dd>{v.makeModel ?? '–'}</dd></div>
          <div><dt>Logbook number</dt><dd>{v.logbookNumber ?? '–'}</dd></div>
          <div><dt>Odometer</dt><dd className="figure">{km(v.odometerKm)}</dd></div>
          <div><dt>Inspection due</dt><dd>{v.inspectionDue ? formatDate(v.inspectionDue) : '–'}</dd></div>
          <div><dt>Service due</dt><dd>{[v.serviceDueOn ? formatDate(v.serviceDueOn) : null, v.serviceDueKm !== null ? `at ${km(v.serviceDueKm)}` : null].filter(Boolean).join(' or ') || '–'}</dd></div>
          <div><dt>Billable rate</dt><dd className="figure">{v.ratePerKm !== null ? `${fig(v.ratePerKm)} a km` : '–'}</dd></div>
        </dl>
      )}
      {editing && (
        <form className="card asset-section" onSubmit={saveDetails} aria-label="Vehicle details">
          <div className="asset-form">
            <label className="field"><span className="label">Registration</span><input className="input" required maxLength={15} value={d.registration} onChange={set('registration')} placeholder="KDA 123A" /></label>
            <label className="field"><span className="label">Make and model</span><input className="input" maxLength={80} value={d.makeModel} onChange={set('makeModel')} /></label>
            <label className="field"><span className="label">Logbook number</span><input className="input" maxLength={40} value={d.logbookNumber} onChange={set('logbookNumber')} /></label>
            <label className="field"><span className="label">Odometer (km)</span><input className="input figure" inputMode="numeric" value={d.odometerKm} onChange={set('odometerKm')} /></label>
            <label className="field"><span className="label">Inspection due</span><input className="input" type="date" value={d.inspectionDue} onChange={set('inspectionDue')} /></label>
            <label className="field"><span className="label">Service due on</span><input className="input" type="date" value={d.serviceDueOn} onChange={set('serviceDueOn')} /></label>
            <label className="field"><span className="label">Or service due at (km)</span><input className="input figure" inputMode="numeric" value={d.serviceDueKm} onChange={set('serviceDueKm')} /></label>
            <label className="field"><span className="label">Billable rate a km (KES)</span><input className="input figure" inputMode="decimal" value={d.ratePerKm} onChange={set('ratePerKm')} /><span className="hint">Used for trips marked billable to a project.</span></label>
          </div>
          <p className="small muted" style={{ margin: 0 }}>Insurance is on the asset itself: choose Change above. Home reminds you 30 days before each date.</p>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>{v && <button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button>}<button className="btn btn-primary">Save</button></div>
        </form>
      )}
      {adding === 'fuel' && (
        <form className="card asset-section" onSubmit={saveFuel} aria-label="Log fuel">
          <div className="asset-form">
            <label className="field"><span className="label">Date</span><input className="input" type="date" required max={todayIso()} value={fuel.date} onChange={(e) => setFuel({ ...fuel, date: e.target.value })} /></label>
            <label className="field"><span className="label">Litres</span><input className="input figure" inputMode="decimal" required value={fuel.litres} onChange={(e) => setFuel({ ...fuel, litres: e.target.value })} /></label>
            <label className="field"><span className="label">Paid (KES)</span><input className="input figure" inputMode="decimal" required value={fuel.amount} onChange={(e) => setFuel({ ...fuel, amount: e.target.value })} /></label>
            <label className="field"><span className="label">Odometer (km, optional)</span><input className="input figure" inputMode="numeric" value={fuel.odometerKm} onChange={(e) => setFuel({ ...fuel, odometerKm: e.target.value })} /></label>
            <label className="field wide"><span className="label">Note (optional)</span><input className="input" maxLength={300} value={fuel.note} onChange={(e) => setFuel({ ...fuel, note: e.target.value })} placeholder="Shell Westlands" /></label>
          </div>
          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            <span className="small muted">This is a log, not a payment: the money goes through a bill, petty cash or an expense claim as usual.</span>
            <div className="row" style={{ gap: 8 }}><button type="button" className="btn" onClick={() => setAdding(null)}>Cancel</button><button className="btn btn-primary">Log fuel</button></div>
          </div>
        </form>
      )}
      {adding === 'trip' && (
        <form className="card asset-section" onSubmit={saveTrip} aria-label="Log a trip">
          <div className="asset-form">
            <label className="field"><span className="label">Date</span><input className="input" type="date" required max={todayIso()} value={trip.date} onChange={(e) => setTrip({ ...trip, date: e.target.value })} /></label>
            <label className="field"><span className="label">Odometer at the start (km)</span><input className="input figure" inputMode="numeric" required value={trip.startKm} onChange={(e) => setTrip({ ...trip, startKm: e.target.value })} placeholder={v?.odometerKm != null ? String(v.odometerKm) : ''} /></label>
            <label className="field"><span className="label">Odometer at the end (km)</span><input className="input figure" inputMode="numeric" required value={trip.endKm} onChange={(e) => setTrip({ ...trip, endKm: e.target.value })} /></label>
            <label className="field"><span className="label">Driver (optional)</span><input className="input" maxLength={120} value={trip.driver} onChange={(e) => setTrip({ ...trip, driver: e.target.value })} /></label>
            <label className="field wide"><span className="label">What for</span><input className="input" required maxLength={300} value={trip.purpose} onChange={(e) => setTrip({ ...trip, purpose: e.target.value })} placeholder="Site visit, Kisumu road" /></label>
            {detail.can.seeProjects && (
              <label className="field"><span className="label">Project (optional)</span>
                <select className="select" value={trip.projectId} onChange={(e) => setTrip({ ...trip, projectId: e.target.value, billable: e.target.value ? trip.billable : false })}>
                  <option value="">None</option>
                  {projectList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            )}
            {trip.projectId && (
              <label className="check"><input type="checkbox" checked={trip.billable} onChange={(e) => setTrip({ ...trip, billable: e.target.checked })} />
                <span>Billable to the project{v?.ratePerKm != null ? ` at ${fig(v.ratePerKm)} a km` : ' (set a rate a km on the vehicle first)'}</span>
              </label>
            )}
          </div>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={() => setAdding(null)}>Cancel</button><button className="btn btn-primary">Log trip</button></div>
        </form>
      )}
      {trips.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Trips</caption>
            <thead><tr><th>Trip</th><th>What for</th><th className="num">Distance</th><th>Project</th><th className="num">Billable</th></tr></thead>
            <tbody>
              {trips.map((t) => (
                <tr key={t.id}>
                  <td className="small">{formatDate(t.date)}{t.driver && <div className="muted">{t.driver}</div>}</td>
                  <td className="small">{t.purpose}<div className="muted figure">{t.startKm.toLocaleString('en-KE')} to {t.endKm.toLocaleString('en-KE')}</div></td>
                  <td className="num figure">{km(t.km)}</td>
                  <td className="small">{t.project ? (detail.can.seeProjects && t.projectId ? <Link href={`/c/${companyId}/projects/${t.projectId}`}>{t.project}</Link> : t.project) : '–'}</td>
                  <td className="num figure">
                    {t.billable ? fig(t.amount) : '–'}
                    {t.billable && t.amount > 0 && (
                      <span className="small muted" style={{ display: 'block' }}>
                        {t.invoice ? <Link href={`/c/${companyId}/invoices/${t.invoice.id}`}>{t.invoice.number}</Link> : t.billed ? 'Billed' : detail.can.billMileage && t.clientId ? <Link href={`/c/${companyId}/invoices/new?client=${t.clientId}`}>Bill it</Link> : 'Not billed'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {fuelRows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Fuel</caption>
            <thead><tr><th>Fuel</th><th className="num">Litres</th><th className="num">Paid</th><th className="num">Odometer</th><th>Note</th></tr></thead>
            <tbody>
              {fuelRows.map((f) => (
                <tr key={f.id}>
                  <td className="small">{formatDate(f.date)}</td>
                  <td className="num figure">{f.litres.toLocaleString('en-KE')}</td>
                  <td className="num figure">{fig(f.amount)}</td>
                  <td className="num figure">{km(f.odometerKm)}</td>
                  <td className="small muted">{[f.note, f.claimId ? 'On an expense claim' : null, f.voucherId ? 'On a petty cash voucher' : null].filter(Boolean).join(' · ') || '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

'use client';

import { CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { BACKUP_WORDS } from '@/lib/documents';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { formatSize } from '@/lib/attachments';
import { useApi } from '@/lib/useApi';

interface FileSpace {
  allowance: number;
  used: number;
  perPersonPerDay: number;
  perPersonPerDayLimits: { min: number; max: number; recommended: number };
  canFree: number;
  people: { id: string; name: string; shown: number; waiting: number; removed: number; addedToday: number }[];
}
interface Freed { removedFiles: number; waitingFiles: number; freed: number; deleted: number }

/** The daily shares on offer, in MB; the owner's current one is added if it isn't among them. */
const SHARES_MB = [10, 25, 50, 100, 250, 500, 1024, 2048];
const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GB` : n === 0 ? 'nothing' : formatSize(n));

/**
 * The company's space for files, for the owner alone: how much is used, by whom, and freeing what
 * removed files and files never posted hold. The API refuses everyone else, so the card stays hidden.
 */
export function FileSpaceCard({ companyId }: { companyId: string }) {
  const { data, error: loadError, reload } = useApi<FileSpace>(`/v1/companies/${companyId}/attachments/space`);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!data) return loadError ? <ErrorNote message={loadError} /> : null;
  const share = Math.min(1, data.used / data.allowance);
  const nearlyFull = share >= 0.9;

  async function free() {
    setError(null);
    try {
      const r = await api<Freed>(`/v1/companies/${companyId}/attachments/space/free`, { method: 'POST' });
      const files = r.removedFiles + r.waitingFiles;
      setDone(files === 0 ? 'There was nothing to free.' : `Freed ${size(r.freed)} from ${files} ${files === 1 ? 'file' : 'files'}.`);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not free the space. Try again.');
    } finally {
      setAsking(false);
    }
  }

  async function setShare(bytes: number) {
    setError(null);
    setDone(null);
    setSaving(true);
    try {
      await api(`/v1/companies/${companyId}/attachments/space/daily-share`, { method: 'PUT', body: { bytes } });
      setDone(`Each person can now add up to ${size(bytes)} of files a day.`);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not change the daily share. Try again.');
    } finally {
      setSaving(false);
    }
  }
  const limits = data.perPersonPerDayLimits;
  const shares = [...new Set([...SHARES_MB.map((mb) => mb * 1024 * 1024), data.perPersonPerDay])]
    .filter((b) => b >= limits.min && b <= limits.max)
    .sort((a, b) => a - b);

  return (
    <section className="card stack" aria-labelledby="fs" style={{ gap: 12, maxWidth: 760, marginTop: 18 }}>
      <div>
        <h2 id="fs" className="heading" style={{ fontSize: 15 }}>Space for files</h2>
        <p className="small muted">
          {size(data.used)} of {size(data.allowance)} used. A removed file keeps its space for 30 days, so adding and removing files can’t fill it; you can free it sooner here. Each person can add up to {size(data.perPersonPerDay)} of files a day.
        </p>
      </div>
      <div role="img" aria-label={`${Math.round(share * 100)}% of the space used`} style={{ height: 8, borderRadius: 4, background: 'var(--line)', overflow: 'hidden' }}>
        <div style={{ width: `${share * 100}%`, height: '100%', background: nearlyFull ? 'var(--warning-dot)' : 'var(--axis)', transition: 'width 300ms ease' }} />
      </div>
      <label className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="small">Each person may add up to</span>
        <select className="select select-sm" style={{ width: 120 }} value={data.perPersonPerDay} disabled={saving} onChange={(e) => setShare(Number(e.target.value))} aria-label="Most one person may add in a day">
          {shares.map((b) => <option key={b} value={b}>{size(b)}{b === limits.recommended ? ' (usual)' : ''}</option>)}
        </select>
        <span className="small muted">of files in 24 hours. Lower stops one person filling the space; higher suits teams that share large files.</span>
      </label>
      {data.people.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Person</th><th className="figure">In files</th><th className="figure">Waiting to be posted</th><th className="figure">Removed, still counted</th><th className="figure">Added today</th></tr>
            </thead>
            <tbody>
              {data.people.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td className="figure small">{size(p.shown)}</td>
                  <td className="figure small">{size(p.waiting)}</td>
                  <td className="figure small">{size(p.removed)}</td>
                  <td className="figure small">{size(p.addedToday)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ErrorNote message={error} />
      {done && <div className="alert alert-success" role="status"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>{done}</span></div>}
      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
        <button type="button" className="btn" disabled={data.canFree === 0} onClick={() => { setDone(null); setAsking(true); }}>
          {data.canFree === 0 ? 'Nothing to free' : `Free ${size(data.canFree)}`}
        </button>
        <span className="small muted">From removed files, and files added for a comment or note that wasn’t posted within a day.</span>
      </div>
      {asking && (
        <ConfirmDialog
          title="Free this space?"
          body={<>Removed files, and files nobody posted within a day, are deleted. Who added and removed each one stays in the record. This can’t be undone. {BACKUP_WORDS}</>}
          confirm={`Free ${size(data.canFree)}`}
          danger
          onConfirm={free}
          onCancel={() => setAsking(false)}
        />
      )}
    </section>
  );
}

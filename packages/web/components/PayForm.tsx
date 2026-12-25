'use client';

import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { TAX_LIMITS, certificateCovers, type EmployeeDetail, type EmployeePay } from '@/lib/people';
import { ErrorNote } from './ErrorNote';
import '@/app/payroll-rules.css';

interface Row { label: string; amount: string; kind?: 'helb' | 'advance' | 'other' }
const plain = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, '');
const whole = (cents: number) => formatMoney(cents).replace(/\.00$/, '');

/**
 * What decides someone's tax, as rows of a `dl.kv`: only what differs from the usual (a resident in
 * their main job with nothing else). For the employee page and the person's own record.
 */
export function PayTaxRows({ pay }: { pay: EmployeePay }) {
  const cert = pay.disabilityCertificate;
  const valid = cert ? certificateCovers(cert.expires, todayIso().slice(0, 7)) : false;
  return (
    <>
      {!pay.resident && <div><dt>Tax residence</dt><dd>Not resident in Kenya: no personal relief</dd></div>}
      {pay.employmentType === 'secondary' && <div><dt>Kind of job</dt><dd>A second job: 35% of taxable pay, no personal relief</dd></div>}
      {cert && (
        <div><dt>Disability exemption</dt>
          <dd><span className="mono">{cert.number}</span>
            <span className="small" style={{ display: 'block', color: valid ? 'var(--ink-muted)' : 'var(--warning-ink)' }}>
              {valid ? `Valid to ${formatDate(cert.expires)}` : `Ran out on ${formatDate(cert.expires)}: no exemption this month`}
            </span></dd></div>
      )}
      {pay.postRetirementMedical > 0 && (
        <div><dt>Post-retirement medical fund</dt><dd className="figure">{formatMoney(pay.postRetirementMedical)}
          {pay.postRetirementMedical > TAX_LIMITS.postRetirementMedical && <span className="small muted" style={{ display: 'block' }}>{whole(TAX_LIMITS.postRetirementMedical)} of it lowers the tax</span>}</dd></div>
      )}
      {pay.mortgageInterest > 0 && (
        <div><dt>Mortgage interest</dt><dd className="figure">{formatMoney(pay.mortgageInterest)}
          {pay.mortgageInterest > TAX_LIMITS.mortgageInterest && <span className="small muted" style={{ display: 'block' }}>{whole(TAX_LIMITS.mortgageInterest)} of it lowers the tax</span>}</dd></div>
      )}
      {pay.reliefNote && <div style={{ gridColumn: '1 / -1' }}><dt>Documents seen</dt><dd>{pay.reliefNote}</dd></div>}
    </>
  );
}

/** What someone is paid each month: basic salary, allowances, what is taken off every month, and what decides their tax. */
export function PayForm({ companyId, employeeId, pay, onSaved, onCancel }: { companyId: string; employeeId: string; pay: EmployeePay | null; onSaved: (d: EmployeeDetail) => void; onCancel: () => void }) {
  const [basic, setBasic] = useState(pay ? plain(pay.basicSalary) : '');
  const [allowances, setAllowances] = useState<Row[]>(pay?.allowances.map((a) => ({ label: a.label, amount: plain(a.amount) })) ?? []);
  const [deductions, setDeductions] = useState<Row[]>(pay?.deductions.map((d) => ({ label: d.label, amount: plain(d.amount), kind: d.kind })) ?? []);
  const [resident, setResident] = useState(pay?.resident ?? true);
  const [job, setJob] = useState<'primary' | 'secondary'>(pay?.employmentType ?? 'primary');
  const [certNumber, setCertNumber] = useState(pay?.disabilityCertificate?.number ?? '');
  const [certExpires, setCertExpires] = useState(pay?.disabilityCertificate?.expires ?? '');
  const [medical, setMedical] = useState(pay?.postRetirementMedical ? plain(pay.postRetirementMedical) : '');
  const [mortgage, setMortgage] = useState(pay?.mortgageInterest ? plain(pay.mortgageInterest) : '');
  const [note, setNote] = useState(pay?.reliefNote ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Open already when anything in it is set, so nothing that changes someone's tax is hidden.
  const special = Boolean(pay && (!pay.resident || pay.employmentType === 'secondary' || pay.disabilityCertificate || pay.postRetirementMedical || pay.mortgageInterest || pay.reliefNote));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const basicSalary = basic.trim() === '0' ? 0 : parseMoney(basic);
    if (basicSalary === null) return setError('Enter the basic salary as an amount, like 85,000');
    const optional = (text: string, what: string) => {
      if (!text.trim()) return 0;
      const amount = parseMoney(text);
      if (amount === null) throw new Error(`Enter ${what} as an amount, like 12,500, or leave it empty`);
      return amount;
    };
    setError(null);
    let body: Record<string, unknown>;
    try {
      const rows = (list: Row[], what: string) => list.map((r) => {
        const amount = parseMoney(r.amount);
        if (!r.label.trim() || amount === null) throw new Error(`Give each ${what} a name and an amount`);
        return { label: r.label.trim(), amount, ...(r.kind ? { kind: r.kind } : {}) };
      });
      if (Boolean(certNumber.trim()) !== Boolean(certExpires)) throw new Error('A disability exemption certificate needs both its number and the day it runs out');
      body = {
        basicSalary, allowances: rows(allowances, 'allowance'), deductions: rows(deductions, 'deduction'),
        resident, employmentType: job,
        disabilityCertificate: certNumber.trim() ? { number: certNumber.trim(), expires: certExpires } : null,
        postRetirementMedical: optional(medical, 'the medical fund contribution'), mortgageInterest: optional(mortgage, 'the mortgage interest'),
        reliefNote: note.trim() || null,
      };
    } catch (err) {
      return setError(err instanceof Error ? err.message : 'Check the amounts.');
    }
    setBusy(true);
    try {
      onSaved(await api<EmployeeDetail>(`/v1/companies/${companyId}/people/employees/${employeeId}/pay`, { method: 'PUT', body }));
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const list = (rows: Row[], setRows: (r: Row[]) => void, withKind: boolean, add: string) => (
    <div className="stack" style={{ gap: 8 }}>
      {rows.map((r, i) => (
        <div className="row" key={i} style={{ gap: 8 }}>
          <input className="input" aria-label="Name" placeholder={withKind ? 'HELB, sacco, loan…' : 'House, transport…'} value={r.label} maxLength={80} style={{ flex: 2 }}
            onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
          {withKind && (
            <select className="select" aria-label="Kind" value={r.kind ?? 'other'} style={{ flex: 1 }} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, kind: e.target.value as Row['kind'] } : x)))}>
              <option value="other">Other</option><option value="helb">HELB loan</option><option value="advance">Advance taken back</option>
            </select>
          )}
          <input className="input figure" aria-label="Amount a month" inputMode="decimal" placeholder="0.00" value={r.amount} style={{ flex: 1, textAlign: 'right' }}
            onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
          <button type="button" className="btn btn-ghost" aria-label={`Remove ${r.label || 'this row'}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 size={16} aria-hidden /></button>
        </div>
      ))}
      <div><button type="button" className="btn btn-ghost" onClick={() => setRows([...rows, { label: '', amount: '', ...(withKind ? { kind: 'other' as const } : {}) }])}><Plus size={16} aria-hidden /> {add}</button></div>
    </div>
  );

  return (
    <form className="stack" onSubmit={save}>
      <ErrorNote message={error} />
      <label className="field" style={{ maxWidth: 280 }}><span className="label">Basic salary a month (KES)</span>
        <input className="input figure" inputMode="decimal" required value={basic} onChange={(e) => setBasic(e.target.value)} placeholder="85,000" autoFocus />
      </label>
      <div className="field"><span className="label">Allowances every month</span><span className="hint">Paid in cash and taxed with the salary.</span>{list(allowances, setAllowances, false, 'Add an allowance')}</div>
      <div className="field"><span className="label">Taken off every month</span><span className="hint">After tax. PAYE, NSSF, SHIF and the housing levy are worked out for you.</span>{list(deductions, setDeductions, true, 'Add a deduction')}</div>

      <details className="pay-tax" open={special || undefined}>
        <summary>Their tax: residence, a second job, disability, mortgage</summary>
        <div className="stack" style={{ gap: 16, marginTop: 14 }}>
          <div className="pay-tax-grid">
            <div className="field"><span className="label">Lives in</span>
              <div className="segmented" role="group" aria-label="Tax residence">
                <button type="button" aria-pressed={resident} onClick={() => setResident(true)}>Kenya (resident)</button>
                <button type="button" aria-pressed={!resident} onClick={() => setResident(false)}>Abroad (non-resident)</button>
              </div>
              <span className="hint">Only residents get the personal relief of KES&nbsp;2,400 a month.</span>
            </div>
            <div className="field"><span className="label">This job is their</span>
              <div className="segmented" role="group" aria-label="Main or second job">
                <button type="button" aria-pressed={job === 'primary'} onClick={() => setJob('primary')}>Main job</button>
                <button type="button" aria-pressed={job === 'secondary'} onClick={() => setJob('secondary')}>Second job</button>
              </div>
              <span className="hint">A second job gets no personal relief and is taxed at 35% of taxable pay, as KRA’s PAYE return does. An accountant is still to confirm this rule.</span>
            </div>
          </div>
          <div className="field"><span className="label">Disability exemption certificate</span>
            <div className="pay-tax-grid">
              <input className="input" aria-label="Certificate number" placeholder="Certificate number" maxLength={40} value={certNumber} onChange={(e) => setCertNumber(e.target.value)} />
              <label className="row small" style={{ gap: 8 }}><span className="muted" style={{ whiteSpace: 'nowrap' }}>Runs out on</span><input className="input" type="date" aria-label="The day the certificate runs out" value={certExpires} onChange={(e) => setCertExpires(e.target.value)} /></label>
            </div>
            <span className="hint">With a certificate from KRA that is still valid at the end of the month, the first {whole(TAX_LIMITS.disabilityExemption)} of the month’s taxable pay is not taxed. Check the certificate on iTax before you record it.</span>
          </div>
          <div className="pay-tax-grid">
            <label className="field"><span className="label">Post-retirement medical fund, a month (KES)</span>
              <input className="input figure" inputMode="decimal" placeholder="0" value={medical} onChange={(e) => setMedical(e.target.value)} />
              <span className="hint">Lowers taxable pay by up to {whole(TAX_LIMITS.postRetirementMedical)} a month.</span>
            </label>
            <label className="field"><span className="label">Mortgage interest, a month (KES)</span>
              <input className="input figure" inputMode="decimal" placeholder="0" value={mortgage} onChange={(e) => setMortgage(e.target.value)} />
              <span className="hint">On the home they live in. Lowers taxable pay by up to {whole(TAX_LIMITS.mortgageInterest)} a month.</span>
            </label>
          </div>
          <p className="small muted">These two only lower the tax: Axyon does not take them from pay. If you pay the fund or the lender for them, add it under “Taken off every month” as well.</p>
          <label className="field"><span className="label">Documents seen</span>
            <textarea className="input" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="The lender’s statement for 2026, the fund’s certificate, the KRA exemption certificate…" />
            <span className="hint">You keep the documents. Say here what you saw and when.</span>
          </label>
        </div>
      </details>

      {pay && <p className="small muted">Now: {formatMoney(pay.basicSalary)} basic. A change applies from the next pay run you create or work out again.</p>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save pay'}</button>
      </div>
    </form>
  );
}

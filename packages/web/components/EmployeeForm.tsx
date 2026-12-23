'use client';

import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { CONTRACTS, type Employee, type EmployeeDetail } from '@/lib/people';
import { ErrorNote } from './ErrorNote';

type Draft = Omit<Partial<Employee>, 'nextOfKin'> & { nextOfKin: { name: string; phone: string; relation: string } };

const blank = (e?: Employee): Draft => ({
  ...(e ?? { startDate: '', contractType: 'permanent', status: 'active', idType: 'national_id' }),
  nextOfKin: { name: e?.nextOfKin.name ?? '', phone: e?.nextOfKin.phone ?? '', relation: e?.nextOfKin.relation ?? '' },
});

/** Add or change an employee's record. Pay is set on its own, by someone who runs payroll. */
export function EmployeeForm({ companyId, employee, divisions, onSaved, onCancel }: { companyId: string; employee?: Employee; divisions: string[]; onSaved: (d: EmployeeDetail) => void; onCancel?: () => void }) {
  const [f, setF] = useState<Draft>(() => blank(employee));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when the API refuses to mark someone as left because they still hold company equipment.
  const [holds, setHolds] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const set = (patch: Partial<Draft>) => setF((cur) => ({ ...cur, ...patch }));
  const kin = (patch: Partial<Draft['nextOfKin']>) => setF((cur) => ({ ...cur, nextOfKin: { ...cur.nextOfKin, ...patch } }));
  const text = (k: keyof Employee) => ((f[k] as string | null | undefined) ?? '');
  const allDivisions = [...new Set([...DIVISIONS, ...divisions, ...(f.division ? [f.division] : [])])];

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const equipmentOverride = holds && overrideReason.trim() ? { reason: overrideReason.trim() } : undefined;
      const body = { ...f, number: employee ? undefined : f.number || undefined, account: undefined, id: undefined, equipmentOverride };
      const saved = await api<EmployeeDetail>(`/v1/companies/${companyId}/people/employees${employee ? `/${employee.id}` : ''}`, { method: employee ? 'PUT' : 'POST', body });
      onSaved(saved);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HOLDS_EQUIPMENT') setHolds(true);
      setError(err instanceof ApiError ? err.message : 'Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, k: keyof Employee, extra: React.InputHTMLAttributes<HTMLInputElement> = {}, hint?: string) => (
    <label className="field"><span className="label">{label}</span>
      <input className="input" value={text(k)} onChange={(e) => set({ [k]: e.target.value } as Partial<Draft>)} {...extra} />
      {hint && <span className="hint">{hint}</span>}
    </label>
  );

  return (
    <form className="stack" onSubmit={save}>
      <ErrorNote message={error} />
      <h2 className="heading">The person</h2>
      <div className="grid-2">
        {field('Full name', 'name', { required: true, maxLength: 200, autoFocus: !employee })}
        {!employee ? field('Employee number', 'number', { maxLength: 20, placeholder: 'Leave empty for the next one' }) : <div className="field"><span className="label">Employee number</span><span className="mono">{employee.number}</span></div>}
      </div>
      <div className="grid-3">
        <label className="field"><span className="label">ID</span>
          <select className="select" value={f.idType ?? 'national_id'} onChange={(e) => set({ idType: e.target.value as Employee['idType'] })}>
            <option value="national_id">National ID</option><option value="passport">Passport</option>
          </select>
        </label>
        {field(f.idType === 'passport' ? 'Passport number' : 'ID number', 'idNumber', { maxLength: 30 })}
        {field('Date of birth', 'dateOfBirth', { type: 'date' })}
      </div>
      <div className="grid-2">
        {field('Phone', 'phone', { maxLength: 40, placeholder: '+254 712 345 678' })}
        {field('Email', 'email', { type: 'email', maxLength: 200 })}
      </div>
      <div className="grid-3">
        <label className="field"><span className="label">Next of kin</span><input className="input" value={f.nextOfKin.name} onChange={(e) => kin({ name: e.target.value })} maxLength={200} /></label>
        <label className="field"><span className="label">Their phone</span><input className="input" value={f.nextOfKin.phone} onChange={(e) => kin({ phone: e.target.value })} maxLength={40} /></label>
        <label className="field"><span className="label">Relationship</span><input className="input" value={f.nextOfKin.relation} onChange={(e) => kin({ relation: e.target.value })} maxLength={60} placeholder="Spouse, parent, sibling" /></label>
      </div>

      <h2 className="heading">The job</h2>
      <div className="grid-2">
        {field('Job title', 'jobTitle', { maxLength: 120 })}
        <label className="field"><span className="label">Division</span>
          <select className="select" value={f.division ?? ''} onChange={(e) => set({ division: e.target.value || null })}>
            <option value="">None</option>
            {allDivisions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
      </div>
      <div className="grid-3">
        {field('Start date', 'startDate', { type: 'date', required: true })}
        <label className="field"><span className="label">Contract</span>
          <select className="select" value={f.contractType ?? 'permanent'} onChange={(e) => set({ contractType: e.target.value as Employee['contractType'] })}>
            {Object.entries(CONTRACTS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        {field('End date', 'endDate', { type: 'date', required: f.contractType === 'fixed_term' }, f.contractType === 'fixed_term' ? 'A fixed-term contract needs one.' : 'Only if the contract has one.')}
      </div>

      <h2 className="heading">Statutory numbers</h2>
      <div className="grid-3">
        {field('KRA PIN', 'kraPin', { maxLength: 11, placeholder: 'A012345678Z', className: 'input mono' }, 'Needed for the PAYE return.')}
        {field('NSSF number', 'nssfNumber', { maxLength: 30 })}
        {field('SHIF number', 'shifNumber', { maxLength: 30 })}
      </div>

      <h2 className="heading">Where pay goes</h2>
      <div className="grid-3">
        <label className="field"><span className="label">Paid by</span>
          <select className="select" value={f.payMethod ?? ''} onChange={(e) => set({ payMethod: (e.target.value || null) as Employee['payMethod'] })}>
            <option value="">Not set</option><option value="bank">Bank transfer</option><option value="mpesa">M-Pesa</option>
          </select>
        </label>
        {f.payMethod === 'bank' && field('Bank', 'bankName', { maxLength: 100 })}
        {f.payMethod === 'bank' && field('Account number', 'bankAccount', { maxLength: 40, className: 'input mono' })}
        {f.payMethod === 'mpesa' && field('M-Pesa number', 'mpesaPhone', { maxLength: 40, placeholder: '+254 712 345 678' })}
      </div>
      {f.payMethod === 'bank' && <div className="grid-3">{field('Branch', 'bankBranch', { maxLength: 100 })}</div>}

      {employee && (
        <>
          <h2 className="heading">Status</h2>
          <div className="grid-3">
            <label className="field"><span className="label">Status</span>
              <select className="select" value={f.status ?? 'active'} onChange={(e) => set({ status: e.target.value as Employee['status'] })}>
                <option value="active">Active</option><option value="on_leave">On leave</option><option value="left">Left the company</option>
              </select>
            </label>
            {f.status === 'left' && field('Last day', 'leftOn', { type: 'date', required: true })}
            {f.status === 'left' && field('Why they left', 'leftReason', { maxLength: 300, required: true, placeholder: 'Resigned, contract ended…' })}
          </div>
          {f.status === 'left' && <p className="small muted">Their record, payslips and leave history are kept. Nobody is ever deleted.</p>}
          {f.status === 'left' && holds && (
            <label className="field">
              <span className="label">Go ahead anyway (the company’s owner only): why?</span>
              <input className="input" maxLength={300} value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} placeholder="They are buying the laptop; invoice to follow" />
              <span className="hint">Better: take the equipment back first, under Company equipment on their record. A reason given here is kept with the owner’s name.</span>
            </label>
          )}
        </>
      )}

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : employee ? 'Save changes' : 'Add employee'}</button>
      </div>
    </form>
  );
}

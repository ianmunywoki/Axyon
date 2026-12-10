'use client';

import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { formatMoney, parseMoney } from '@/lib/money';
import type { EmployeeDetail, EmployeePay } from '@/lib/people';
import { ErrorNote } from './ErrorNote';

interface Row { label: string; amount: string; kind?: 'helb' | 'advance' | 'other' }
const plain = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, '');

/** What someone is paid each month: basic salary, allowances, and what is taken off every month. */
export function PayForm({ companyId, employeeId, pay, onSaved, onCancel }: { companyId: string; employeeId: string; pay: EmployeePay | null; onSaved: (d: EmployeeDetail) => void; onCancel: () => void }) {
  const [basic, setBasic] = useState(pay ? plain(pay.basicSalary) : '');
  const [allowances, setAllowances] = useState<Row[]>(pay?.allowances.map((a) => ({ label: a.label, amount: plain(a.amount) })) ?? []);
  const [deductions, setDeductions] = useState<Row[]>(pay?.deductions.map((d) => ({ label: d.label, amount: plain(d.amount), kind: d.kind })) ?? []);
  const [relief, setRelief] = useState(pay?.personalRelief ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const basicSalary = basic.trim() === '0' ? 0 : parseMoney(basic);
    if (basicSalary === null) return setError('Enter the basic salary as an amount, like 85,000');
    const rows = (list: Row[], what: string) => list.map((r) => {
      const amount = parseMoney(r.amount);
      if (!r.label.trim() || amount === null) throw new Error(`Give each ${what} a name and an amount`);
      return { label: r.label.trim(), amount, ...(r.kind ? { kind: r.kind } : {}) };
    });
    setBusy(true);
    setError(null);
    try {
      onSaved(await api<EmployeeDetail>(`/v1/companies/${companyId}/people/employees/${employeeId}/pay`, {
        method: 'PUT', body: { basicSalary, allowances: rows(allowances, 'allowance'), deductions: rows(deductions, 'deduction'), personalRelief: relief },
      }));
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
      <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={relief} onChange={(e) => setRelief(e.target.checked)} /> This is their main job (they get the personal tax relief here)</label>
      {pay && <p className="small muted">Now: {formatMoney(pay.basicSalary)} basic. A change applies from the next pay run you create or recalculate.</p>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save pay'}</button>
      </div>
    </form>
  );
}

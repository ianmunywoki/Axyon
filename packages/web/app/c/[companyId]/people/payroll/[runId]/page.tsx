'use client';

import { Download, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { BackLink } from '@/components/Connected';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { DraftRulesNote, Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, moneyDigits, parseMoney, todayIso } from '@/lib/money';
import { ITEM_KINDS, monthName, type PayRunDetail } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import '@/app/people.css';
import { PageSkeleton } from '@/components/Skeleton';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function PayRunPage() {
  const { companyId, runId } = useParams<{ companyId: string; runId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const base = `/v1/companies/${companyId}/payroll/runs/${runId}`;
  const { data, error, setData, reload } = useApi<PayRunDetail>(base);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'approve' | 'cancel' | null>(null);
  const [item, setItem] = useState({ employeeId: '', kind: 'bonus', label: '', amount: '' });
  const [payment, setPayment] = useState({ kind: '', date: todayIso(), channel: 'bank', reference: '', amount: '' });

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;
  const { run, totals: t } = data;
  // The housing levy return is paid in whole shillings, rounded up: the company bears the cents.
  const rounding = t.housingLevyRounding ?? 0;
  const toScheme = t.nssfToScheme ?? 0;
  const employerCost = t.nssfEmployer + t.housingLevyEmployer + rounding + t.nita;
  const stillToPay = data.owed.reduce((s, o) => s + o.left, 0);

  async function call(path: string, method: 'POST' | 'DELETE', body?: unknown): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    try {
      const res = await api<PayRunDetail | { status: string }>(`${base}${path}`, { method, body: method === 'POST' ? body ?? {} : undefined });
      if ('run' in res) setData(res);
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That didn’t work. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addItem(e: React.FormEvent) {
    e.preventDefault();
    const amount = parseMoney(item.amount);
    if (!item.employeeId || amount === null) return setProblem('Choose the employee and enter an amount.');
    if (await call('/items', 'POST', { ...item, amount })) setItem({ ...item, label: '', amount: '' });
  }

  async function pay(e: React.FormEvent) {
    e.preventDefault();
    const amount = parseMoney(payment.amount);
    if (!payment.kind || amount === null) return setProblem('Choose what was paid and enter the amount.');
    if (await call('/payments', 'POST', { ...payment, amount })) setPayment({ ...payment, kind: '', reference: '', amount: '' });
  }

  async function download(kind: 'paye' | 'shif' | 'nssf' | 'housing_levy') {
    setProblem(null);
    try {
      const file = await api<{ filename: string; csv: string }>(`${base}/returns/${kind}`);
      const url = URL.createObjectURL(new Blob([file.csv], { type: 'text/csv' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: file.filename });
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not make the file.');
    }
  }

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `/c/${companyId}/people/payroll`, label: 'Payroll' }} name={`${monthName(run.period)} payroll`} />
        <div className="row-between">
          <h1 className="title">{monthName(run.period)}</h1>
          {run.status === 'draft' ? <Mark tone="warning">Draft</Mark> : run.status === 'cancelled' ? <Mark tone="neutral">Cancelled</Mark> : stillToPay > 0 ? <Mark tone="axis">Approved</Mark> : <Mark tone="success">Paid</Mark>}
        </div>
      </div>
      <p className="lead">
        Paying {t.employees} {t.employees === 1 ? 'person' : 'people'} costs <b className="figure" style={{ color: 'var(--ink)' }}>{fig(t.gross + employerCost)}</b>: <span className="figure">{fig(t.netPay)}</span> to them,{' '}
        <span className="figure">{fig(t.paye + t.nssfEmployee + t.nssfEmployer - toScheme + t.shif + t.housingLevyEmployee + t.housingLevyEmployer + rounding + t.nita)}</span> to KRA, NSSF and SHA
        {toScheme > 0 && <>, <span className="figure">{fig(toScheme)}</span> to your pension scheme</>}
        {t.helb + t.advances + t.otherDeductions > 0 && <>, and <span className="figure">{fig(t.helb + t.advances + t.otherDeductions)}</span> in other deductions</>}.
      </p>
      <p className="small muted">
        Prepared by {run.preparedBy}.{run.approvedBy && <> Approved by {run.approvedBy}{run.approvedAt ? ` on ${formatDate(run.approvedAt.slice(0, 10))}` : ''}.</>}
        {run.selfApproved && <b> One person prepared and approved this run: the company’s only owner.</b>}
        {run.status === 'approved' && <> Posted to the books on {formatDate(run.journalDate)}. An approved run can’t be changed: put a correction in next month’s run.</>}
      </p>
      <DraftRulesNote note={data.rulePack.note} />
      <ErrorNote message={problem} />
      {data.skipped.length > 0 && <p className="note note-warning">Not in this run: {data.skipped.map((s) => `${s.name} (${s.why.toLowerCase()})`).join('; ')}.</p>}
      {data.notes.length > 0 && run.status === 'draft' && (
        <ul className="note note-info" style={{ display: 'grid', gap: 4, paddingLeft: 28 }}>{data.notes.map((n, i) => <li key={i}><b>{n.name}</b>: {n.note}</li>)}</ul>
      )}

      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Employee</th><th className="num">Gross pay</th><th className="num">PAYE</th><th className="num">NSSF</th><th className="num">SHIF</th><th className="num">Housing levy</th><th className="num">Other</th><th className="num">Net pay</th><th /></tr></thead>
          <tbody>
            {data.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.employee.name}<span className="code" style={{ display: 'block' }}>{l.employee.number}{l.detail.days && l.detail.days.worked < l.detail.days.inMonth && ` · ${l.detail.days.worked} of ${l.detail.days.inMonth} days`}
                  {l.detail.tax.employment === 'secondary' && ' · second job'}{l.detail.tax.resident === false && ' · non-resident'}{(l.detail.tax.disabilityExemption ?? 0) > 0 && ' · disability exemption'}
                  {!l.employee.kraPin && <span style={{ color: 'var(--warning-ink)' }}> · no KRA PIN</span>}</span></td>
                <td className="num figure">{moneyDigits(l.gross)}</td>
                <td className="num figure">{moneyDigits(l.paye)}</td>
                <td className="num figure">{moneyDigits(l.nssf)}</td>
                <td className="num figure">{moneyDigits(l.shif)}</td>
                <td className="num figure">{moneyDigits(l.housingLevy)}</td>
                <td className="num figure">{l.otherDeductions ? moneyDigits(l.otherDeductions) : '–'}</td>
                <td className="num figure" style={{ fontWeight: 600, color: l.net < 0 ? 'var(--critical)' : undefined }}>{moneyDigits(l.net)}</td>
                <td className="num"><Link className="small" href={`/c/${companyId}/people/payroll/${runId}/payslips/${l.id}`}>Payslip</Link></td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>{t.employees} {t.employees === 1 ? 'person' : 'people'}</td>
              <td className="num figure">{moneyDigits(t.gross)}</td><td className="num figure">{moneyDigits(t.paye)}</td><td className="num figure">{moneyDigits(t.nssfEmployee)}</td>
              <td className="num figure">{moneyDigits(t.shif)}</td><td className="num figure">{moneyDigits(t.housingLevyEmployee)}</td>
              <td className="num figure">{moneyDigits(t.helb + t.advances + t.otherDeductions)}</td><td className="num figure">{moneyDigits(t.netPay)}</td><td />
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="small muted">The table is in Kenyan shillings (KES). On top, the company pays NSSF {formatMoney(t.nssfEmployer)}, housing levy {formatMoney(t.housingLevyEmployer)} and NITA {formatMoney(t.nita)}.
        {rounding > 0 && <> KRA takes the housing levy in whole shillings, so the total is rounded up by {formatMoney(rounding)}, which the company pays.</>}
        {toScheme > 0 && <> NSSF Tier II ({formatMoney(toScheme)}, from staff and the company together) goes to your pension scheme, not to NSSF.</>}</p>

      {(data.items.length > 0 || data.can.change) && (
        <section className="card stack">
          <h2 className="heading">One-off items this month</h2>
          {data.items.length === 0 && <p className="muted">Overtime, a bonus, a deduction or an advance to take back: add it here and the person’s pay is worked out again.</p>}
          {data.items.map((i) => (
            <div className="row-between" key={i.id}>
              <span>{data.lines.find((l) => l.employeeId === i.employeeId)?.employee.name ?? 'Employee'} · {i.label} <span className="small muted">({ITEM_KINDS[i.kind]})</span></span>
              <span className="row" style={{ gap: 8 }}><span className="figure">{i.kind === 'deduction' || i.kind === 'advance' ? '−' : '+'}{formatMoney(i.amount)}</span>
                {data.can.change && <button className="btn btn-ghost" aria-label={`Remove ${i.label}`} disabled={busy} onClick={() => call(`/items/${i.id}`, 'DELETE')}><Trash2 size={16} aria-hidden /></button>}</span>
            </div>
          ))}
          {data.can.change && (
            <form className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={addItem}>
              <label className="field" style={{ flex: 2, minWidth: 180 }}><span className="label">Employee</span>
                <select className="select" required value={item.employeeId} onChange={(e) => setItem({ ...item, employeeId: e.target.value })}>
                  <option value="">Choose…</option>{data.lines.map((l) => <option key={l.employeeId} value={l.employeeId}>{l.employee.name}</option>)}
                </select></label>
              <label className="field" style={{ flex: 1, minWidth: 150 }}><span className="label">What</span>
                <select className="select" value={item.kind} onChange={(e) => setItem({ ...item, kind: e.target.value })}>{Object.entries(ITEM_KINDS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
              <label className="field" style={{ flex: 2, minWidth: 160 }}><span className="label">Note</span><input className="input" maxLength={80} value={item.label} onChange={(e) => setItem({ ...item, label: e.target.value })} placeholder="Optional" /></label>
              <label className="field" style={{ flex: 1, minWidth: 120 }}><span className="label">Amount (KES)</span><input className="input figure" inputMode="decimal" required value={item.amount} onChange={(e) => setItem({ ...item, amount: e.target.value })} /></label>
              <button className="btn" disabled={busy}>Add</button>
            </form>
          )}
        </section>
      )}

      {run.status === 'draft' && (
        <section className="card stack">
          <h2 className="heading">Approve</h2>
          {data.can.approveNote && <p className="note note-info">{data.can.approveNote}</p>}
          {!data.can.approve && !data.can.approveNote && <p className="muted">The owner approves a pay run. Tell them this one is ready.</p>}
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
            {data.can.change && <button className="btn btn-ghost" disabled={busy} onClick={() => setConfirm('cancel')}>Cancel this run</button>}
            {data.can.change && <button className="btn" disabled={busy} onClick={() => call('/recalculate', 'POST')}>Work it out again</button>}
            {data.can.approve && <button className="btn btn-primary" disabled={busy} onClick={() => setConfirm('approve')}>Approve and post</button>}
          </div>
        </section>
      )}

      {run.status === 'approved' && (
        <section className="card stack">
          <h2 className="heading">What this run owes</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>To pay</th><th>Due</th><th className="num">Owed</th><th className="num">Paid</th><th className="num">Left</th></tr></thead>
              <tbody>
                {data.owed.map((o) => (
                  <tr key={o.kind}>
                    <td>{o.name}</td><td className="small">{o.dueDate ? formatDate(o.dueDate) : o.kind === 'pension_scheme' ? 'As your scheme’s rules say' : '–'}</td>
                    <td className="num figure">{formatMoney(o.owed)}</td><td className="num figure">{formatMoney(o.paid)}</td>
                    <td className="num figure" style={{ fontWeight: o.left ? 600 : undefined }}>{o.left ? formatMoney(o.left) : 'Paid'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.can.pay && stillToPay > 0 && (
            <form className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={pay}>
              <label className="field" style={{ flex: 2, minWidth: 160 }}><span className="label">What was paid</span>
                <select className="select" required value={payment.kind} onChange={(e) => { const o = data.owed.find((x) => x.kind === e.target.value); setPayment({ ...payment, kind: e.target.value, amount: o ? (o.left / 100).toFixed(2) : '' }); }}>
                  <option value="">Choose…</option>{data.owed.filter((o) => o.left > 0).map((o) => <option key={o.kind} value={o.kind}>{o.name}</option>)}
                </select></label>
              <label className="field" style={{ flex: 1, minWidth: 140 }}><span className="label">Date</span><input className="input" type="date" required max={todayIso()} value={payment.date} onChange={(e) => setPayment({ ...payment, date: e.target.value })} /></label>
              <label className="field" style={{ flex: 1, minWidth: 130 }}><span className="label">Paid from</span>
                <select className="select" value={payment.channel} onChange={(e) => setPayment({ ...payment, channel: e.target.value })}><option value="bank">Bank</option><option value="mpesa">M-Pesa</option></select></label>
              <label className="field" style={{ flex: 1, minWidth: 130 }}><span className="label">Reference</span><input className="input" maxLength={80} value={payment.reference} onChange={(e) => setPayment({ ...payment, reference: e.target.value })} /></label>
              <label className="field" style={{ flex: 1, minWidth: 130 }}><span className="label">Amount (KES)</span><input className="input figure" inputMode="decimal" required value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} /></label>
              <button className="btn btn-primary" disabled={busy}>Record payment</button>
            </form>
          )}
          {data.owed.some((o) => o.kind === 'housing_levy') && <p className="small muted">PAYE, SHIF, NSSF and NITA are due on the 9th. The housing levy is due on the ninth working day of the month, counting neither weekends nor public holidays; paying it with the rest on the 9th is always in time.</p>}
          {data.payments.length > 0 && <p className="small muted">Paid so far: {data.payments.map((p) => `${p.name} ${formatMoney(p.amount)} on ${formatDate(p.date)}${p.reference ? ` (${p.reference})` : ''}`).join('; ')}.</p>}
        </section>
      )}

      {data.can.export && (
        <section className="card stack">
          <h2 className="heading">Files for the monthly returns</h2>
          <p className="note note-warning">To verify: these files hold the right figures, but their column order has not been checked against the official iTax, SHA and NSSF upload templates. Use them to fill the returns in, and compare before uploading.</p>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => download('paye')}><Download size={16} aria-hidden /> PAYE (iTax P10)</button>
            <button className="btn" onClick={() => download('shif')}><Download size={16} aria-hidden /> SHIF</button>
            <button className="btn" onClick={() => download('nssf')}><Download size={16} aria-hidden /> NSSF</button>
            <button className="btn" onClick={() => download('housing_levy')}><Download size={16} aria-hidden /> Housing levy</button>
          </div>
          <p className="small muted">Each file lists everyone’s pay and ID numbers. Every download is recorded. Keep the files safe and delete them when the return is filed.</p>
        </section>
      )}

      {confirm === 'approve' && (
        <ConfirmDialog title={`Approve payroll for ${monthName(run.period)}?`} confirm="Approve and post"
          body={<>This posts {fig(t.gross + employerCost)} of staff costs to the books, dated {formatDate(run.journalDate)}, and lets each person see their payslip. It can’t be changed afterwards.{!data.rulePack.reviewed && ' The tax figures are still a draft, not reviewed by an accountant.'}</>}
          onCancel={() => setConfirm(null)} onConfirm={async () => {
            // The approval covers exactly the figures on this page. If the run changed since, the API refuses and the page shows the new figures.
            if (!(await call('/approve', 'POST', { version: run.version }))) reload();
            setConfirm(null);
          }} />
      )}
      {confirm === 'cancel' && (
        <ConfirmDialog danger title="Cancel this pay run?" confirm="Cancel the run" body="The draft is dropped and nothing is posted. You can create the month again."
          onCancel={() => setConfirm(null)} onConfirm={async () => { if (await call('/cancel', 'POST')) router.push(`/c/${companyId}/people/payroll`); else setConfirm(null); }} />
      )}
    </main>
  );
}

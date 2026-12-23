'use client';

import { ArrowLeft, Printer } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';
import { formatDate, formatMoney } from '@/lib/money';
import { monthName, type PayslipData } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';
import { useCompany } from './Shell';
import '@/app/people.css';

const pct = (bp: number) => `${(bp / 100).toString()}%`;

/** One payslip at A4 size, for printing or "Save as PDF", in the company's colours with its logo. */
export function PayslipPage({ path, back }: { path: string; back: string }) {
  const { logoUrl, look } = useCompany();
  const { data: p, error } = useApi<PayslipData>(path);
  useEffect(() => {
    if (p) document.title = `Payslip ${p.period} · ${p.employee.name}`;
  }, [p]);
  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!p) return <main className="page muted" aria-busy>Preparing the payslip…</main>;
  const statutory = p.detail.deductions.filter((d) => ['paye', 'nssf', 'shif', 'housing_levy'].includes(d.kind));
  const others = p.detail.deductions.filter((d) => !['paye', 'nssf', 'shif', 'housing_levy'].includes(d.kind));
  const totalDeductions = p.detail.deductions.reduce((t, d) => t + d.amount, 0);
  // Shown on their own lines in the working, so the first line stays NSSF, SHIF and the levy.
  const beforeTaxExtras = (p.detail.tax.postRetirementMedical ?? 0) + (p.detail.tax.mortgageInterest ?? 0);
  return (
    <main className="print-view">
      <div className="print-bar no-print">
        <Link className="btn btn-ghost" href={back}><ArrowLeft size={16} aria-hidden /> Back</Link>
        <span className="small muted">To save a PDF, choose “Save as PDF” as the printer.</span>
        <button className="btn btn-primary" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save PDF</button>
      </div>
      <article className="payslip" style={{ ['--slip-brand' as string]: look.primaryColor }}>
        {p.draft && <p className="payslip-draft">Draft: this pay run is not approved yet</p>}
        <header className="payslip-head">
          <div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {logoUrl ? <img src={logoUrl} alt={p.company.name} className="payslip-logo" /> : <p className="payslip-company">{p.company.name}</p>}
            <p className="small muted">{p.company.legalName}{p.company.kraPin ? ` · PIN ${p.company.kraPin}` : ''}</p>
            {p.company.address && <p className="small muted">{p.company.address}</p>}
          </div>
          <div style={{ textAlign: 'right' }}>
            <h1 className="payslip-title">Payslip</h1>
            <p className="payslip-period">{monthName(p.period)}</p>
            <p className="small muted">Paid {formatDate(p.payDate)}</p>
          </div>
        </header>

        <dl className="payslip-who">
          <div><dt>Employee</dt><dd>{p.employee.name}</dd></div>
          <div><dt>Number</dt><dd>{p.employee.number}</dd></div>
          <div><dt>Job</dt><dd>{p.employee.jobTitle ?? '–'}{p.employee.division ? ` · ${p.employee.division}` : ''}</dd></div>
          <div><dt>KRA PIN</dt><dd>{p.employee.kraPin ?? 'Not on record'}</dd></div>
          <div><dt>NSSF</dt><dd>{p.employee.nssfNumber ?? '–'}</dd></div>
          <div><dt>SHIF</dt><dd>{p.employee.shifNumber ?? '–'}</dd></div>
          {p.detail.days && <div><dt>Days paid</dt><dd>{p.detail.days.worked} of {p.detail.days.inMonth}{p.detail.days.worked < p.detail.days.inMonth ? `, ${formatDate(p.detail.days.from)} to ${formatDate(p.detail.days.to)}` : ''}</dd></div>}
        </dl>

        <div className="payslip-cols">
          <table className="payslip-table">
            <thead><tr><th>Pay</th><th className="num">KES</th></tr></thead>
            <tbody>{p.detail.earnings.map((e, i) => <tr key={i}><td>{e.label}</td><td className="num">{formatMoney(e.amount, '').trim()}</td></tr>)}</tbody>
            <tfoot><tr><td>Gross pay</td><td className="num">{formatMoney(p.gross, '').trim()}</td></tr></tfoot>
          </table>
          <table className="payslip-table">
            <thead><tr><th>Taken off</th><th className="num">KES</th></tr></thead>
            <tbody>
              {statutory.map((d, i) => <tr key={i}><td>{d.label}</td><td className="num">{formatMoney(d.amount, '').trim()}</td></tr>)}
              {others.map((d, i) => <tr key={`o${i}`}><td>{d.label}</td><td className="num">{formatMoney(d.amount, '').trim()}</td></tr>)}
            </tbody>
            <tfoot><tr><td>Total taken off</td><td className="num">{formatMoney(totalDeductions, '').trim()}</td></tr></tfoot>
          </table>
        </div>

        <p className="payslip-net"><span>Net pay{p.employee.payTo ? <span className="small muted"> · to {p.employee.payTo}</span> : null}</span><b>{formatMoney(p.net)}</b></p>

        <section className="payslip-working">
          <h2>How PAYE was worked out</h2>
          <table className="payslip-table">
            <tbody>
              <tr><td>Gross pay</td><td className="num">{formatMoney(p.gross, '').trim()}</td></tr>
              <tr><td>Less NSSF, SHIF and housing levy (not taxed)</td><td className="num">−{formatMoney(p.detail.tax.deductionsBeforeTax - beforeTaxExtras, '').trim()}</td></tr>
              {(p.detail.tax.postRetirementMedical ?? 0) > 0 && <tr><td>Less post-retirement medical fund (up to the monthly limit)</td><td className="num">−{formatMoney(p.detail.tax.postRetirementMedical!, '').trim()}</td></tr>}
              {(p.detail.tax.mortgageInterest ?? 0) > 0 && <tr><td>Less mortgage interest (up to the monthly limit)</td><td className="num">−{formatMoney(p.detail.tax.mortgageInterest!, '').trim()}</td></tr>}
              {(p.detail.tax.disabilityExemption ?? 0) > 0 && <tr><td>Less disability exemption{p.detail.tax.disabilityCertificate ? ` (certificate ${p.detail.tax.disabilityCertificate})` : ''}</td><td className="num">−{formatMoney(p.detail.tax.disabilityExemption!, '').trim()}</td></tr>}
              <tr><td><b>Taxable pay</b></td><td className="num"><b>{formatMoney(p.detail.tax.taxablePay, '').trim()}</b></td></tr>
              {p.detail.tax.bands.map((b, i) => <tr key={i}><td className="muted">{pct(b.rate)} of {formatMoney(b.onMinor, '').trim()}{p.detail.tax.employment === 'secondary' ? ' (a second job: one rate, no bands)' : ''}</td><td className="num">{formatMoney(b.taxMinor, '').trim()}</td></tr>)}
              <tr><td>Less personal relief{p.detail.tax.employment === 'secondary' ? ' (none for a second job)' : p.detail.tax.resident === false ? ' (none for a non-resident)' : ''}</td><td className="num">−{formatMoney(p.detail.tax.personalRelief, '').trim()}</td></tr>
              {p.detail.tax.insuranceRelief > 0 && <tr><td>Less insurance relief</td><td className="num">−{formatMoney(p.detail.tax.insuranceRelief, '').trim()}</td></tr>}
            </tbody>
            <tfoot><tr><td>PAYE</td><td className="num">{formatMoney(p.paye, '').trim()}</td></tr></tfoot>
          </table>
          <p className="small muted">Your employer also pays for you: NSSF {formatMoney(p.detail.employer.nssf)}, housing levy {formatMoney(p.detail.employer.housingLevy)}, NITA {formatMoney(p.detail.employer.nita)}.
            {(p.detail.nssfToScheme ?? 0) > 0 && <> Of the NSSF, Tier II ({formatMoney(p.detail.nssfToScheme!)}, yours and your employer’s together) goes to the company’s pension scheme.</>}</p>
        </section>

        <footer className="payslip-foot small muted">
          {p.approval && <p>Prepared by {p.approval.preparedBy ?? '–'}{p.approval.approvedBy ? `, approved by ${p.approval.approvedBy}` : ''}.{p.approval.selfApproved ? ' One person prepared and approved this run: the company’s only owner.' : ''}</p>}
          {!p.rulePack.reviewed && <p>Worked out with Axyon’s Kenyan payroll rules {p.rulePack.id}: a draft, not yet reviewed by an accountant.</p>}
        </footer>
      </article>
    </main>
  );
}

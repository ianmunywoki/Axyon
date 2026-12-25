'use client';

import { AlertTriangle, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { FileSpaceCard } from '@/components/FileSpaceCard';
import { GoodsCard } from '@/components/GoodsCard';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type BrandControl, type CompanyDetails } from '@/lib/api';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

const FRAMEWORKS: Record<string, string> = {
  ifrs_sme: 'IFRS for SMEs',
  ifrs_full: 'Full IFRS',
  ipsas_accrual: 'IPSAS (accrual)',
  non_profit: 'Non-profit',
};

export default function CompanyDetailsPage() {
  const { companyId, can, vatRegistered, setVatRegistered } = useCompany();
  const admin = can('settings:edit');
  const { data, setData } = useApi<CompanyDetails>(`/v1/companies/${companyId}/settings/company`);
  // Only the owner can change how clients pay: it is printed on every invoice.
  const { data: control } = useApi<BrandControl>(`/v1/companies/${companyId}/settings/brand`);
  const isOwner = Boolean(control?.isOwner);
  const [draft, setDraft] = useState<CompanyDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // What to look at after the VAT box changed: services, goods and repeating invoices keep the VAT they had.
  const [checkVat, setCheckVat] = useState<'on' | 'off' | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(data ?? null), [data]);
  if (!draft) return <PageSkeleton />;

  const f = (k: keyof CompanyDetails) => ({
    value: (draft[k] as string | null) ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setSaved(false);
      setDraft({ ...draft, [k]: e.target.value });
    },
  });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api<CompanyDetails>(`/v1/companies/${companyId}/settings/company`, { method: 'PUT', body: draft });
      setData(next);
      setCheckVat(next.vatRegistered === vatRegistered ? null : next.vatRegistered ? 'on' : 'off');
      setVatRegistered(next.vatRegistered);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · Company</div>
        <h1 className="title" style={{ marginTop: 8 }}>Company details and tax</h1>
        <p className="lead" style={{ marginTop: 8 }}>Printed on invoices and quotes, and used for Kenyan tax.</p>
      </header>
      <form onSubmit={save} className="stack" style={{ gap: 18, maxWidth: 760 }}>
        <ErrorNote message={error} />
        {saved && <div className="alert alert-success" role="status"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>Saved.</span></div>}
        {saved && checkVat && (
          <div className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>
            {checkVat === 'on'
              ? <>New lines now start with VAT at the standard rate. Your services keep the VAT they had, so <Link href={`/c/${companyId}/invoices/services`}>check each one</Link>.</>
              : <>Axyon adds no VAT to what you sell from now on. <Link href={`/c/${companyId}/recurring`}>Repeating invoices</Link> that charge VAT wait: end each one and set it up again without VAT. VAT on new bills stays in the cost.</>}
          </span></div>
        )}
        <fieldset disabled={!admin} className="stack" style={{ border: 0, padding: 0, margin: 0, gap: 18 }}>
          <section className="card stack">
            <h2 className="heading" style={{ fontSize: 15 }}>Company</h2>
            <div className="grid-2">
              <div className="field"><label htmlFor="ln">Legal name</label><input id="ln" className="input" required maxLength={200} {...f('legalName')} /></div>
              <div className="field"><label htmlFor="tn">Trading name <span className="muted">(optional)</span></label><input id="tn" className="input" maxLength={200} {...f('tradingName')} /></div>
            </div>
            <div className="field"><label htmlFor="ad">Address</label><input id="ad" className="input" maxLength={300} placeholder="Building, street, Nairobi" {...f('address')} /></div>
            <div className="grid-3">
              <div className="field"><label htmlFor="ph">Phone</label><input id="ph" className="input" maxLength={40} {...f('phone')} /></div>
              <div className="field"><label htmlFor="em">Email</label><input id="em" type="email" className="input" maxLength={200} {...f('email')} /></div>
              <div className="field"><label htmlFor="wb">Website</label><input id="wb" className="input" maxLength={200} {...f('website')} /></div>
            </div>
          </section>
          <section className="card stack">
            <h2 className="heading" style={{ fontSize: 15 }}>Tax</h2>
            <div className="grid-2">
              <div className="field"><label htmlFor="kp">KRA PIN</label><input id="kp" className="input mono" maxLength={11} placeholder="P051234567A" {...f('kraPin')} onChange={(e) => { setSaved(false); setDraft({ ...draft, kraPin: e.target.value.toUpperCase() }); }} /></div>
              <div className="field">
                <span className="label">VAT</span>
                <label className="row" style={{ minHeight: 42, cursor: 'pointer' }}>
                  <input type="checkbox" checked={draft.vatRegistered} onChange={(e) => { setSaved(false); setDraft({ ...draft, vatRegistered: e.target.checked }); }} style={{ width: 18, height: 18, accentColor: 'var(--axis)' }} />
                  Registered for VAT
                </label>
                <span className="hint">Ticked: new lines start with VAT at the standard rate, and the monthly return is on your Home calendar. Not ticked: Axyon adds no VAT to what you sell, and keeps VAT you pay in the cost.</span>
              </div>
            </div>
            <div className="grid-2">
              <div className="field"><span className="label">Accounting standard</span><span style={{ minHeight: 42, display: 'flex', alignItems: 'center' }}>{FRAMEWORKS[draft.reportingFramework] ?? draft.reportingFramework}</span></div>
              <div className="field"><span className="label">Base currency</span><span style={{ minHeight: 42, display: 'flex', alignItems: 'center' }}>{draft.baseCurrency}</span></div>
            </div>
          </section>
        </fieldset>
        <section className="card stack" aria-labelledby="pay" style={{ gap: 12 }}>
          <div>
            <h2 id="pay" className="heading" style={{ fontSize: 15 }}>How clients pay you</h2>
            <p className="small muted">Printed on every invoice, with the invoice number as the reference. Only the company owner can change it, because a wrong paybill or account sends money to the wrong place.</p>
          </div>
          <textarea
            id="pi"
            aria-labelledby="pay"
            className="input textarea"
            rows={3}
            maxLength={500}
            disabled={!isOwner}
            placeholder={'M-Pesa paybill 123456, account: your invoice number\nKCB, account 1234567890, branch Upper Hill'}
            {...f('paymentInstructions')}
          />
          {!isOwner && control && <p className="small muted">Ask {control.owner?.name ?? 'the owner'} to change this.</p>}
        </section>
        {admin ? (
          <div><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</button></div>
        ) : (
          <p className="small muted">Only your company’s owners and admins can change these details.</p>
        )}
      </form>
      <GoodsCard companyId={companyId} admin={admin} />
      {isOwner && <FileSpaceCard companyId={companyId} />}
    </main>
  );
}

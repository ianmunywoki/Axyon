'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { type AdditionList, type AssetList, type BillLine, type CategoryList, CONDITION, type Condition, CONDITIONS, methodWords, toCents } from '@/lib/assets';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

/**
 * A new asset. From a bill's line (?bill=…&line=…): the cost is the bill's, and it moves to the asset
 * account if the bill booked it elsewhere. From before Axyon (?opening=1, the owner only): cost, date
 * and the depreciation charged so far. With no bill (?from=paid or ?from=owner): cost, date and what
 * paid for it; recorded at once by the company's owner, sent for approval by anyone else. With none of
 * these, how to choose, and the bill lines waiting to be registered.
 */
export default function NewAssetPage() {
  return <Suspense fallback={<PageSkeleton narrow />}><NewAsset /></Suspense>;
}

function NewAsset() {
  const { companyId } = useParams<{ companyId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const { can } = useCompany();
  const api0 = `/v1/companies/${companyId}`;
  const base = `/c/${companyId}/assets`;
  const billId = params.get('bill');
  const lineNo = Number(params.get('line') ?? '');
  const opening = params.get('opening') === '1' && can('roles:edit');
  const fromBill = !!billId && Number.isInteger(lineNo) && lineNo > 0;
  const from = !fromBill && !opening ? (['paid', 'owner'] as const).find((k) => k === params.get('from')) ?? null : null;
  const noBill = opening || from !== null;
  const allowed = can('assets:create') && (!fromBill || can('bills:view'));

  const { data: cats, error: catError } = useApi<CategoryList>(allowed && (fromBill || noBill) ? `${api0}/assets/categories` : null);
  const { data: line, error: lineError } = useApi<BillLine>(allowed && fromBill ? `${api0}/assets/bill-lines/${billId}/${lineNo}` : null);
  const { data: list } = useApi<AssetList>(allowed && !fromBill && !noBill ? `${api0}/assets` : null);
  const { data: plain, error: plainError } = useApi<AdditionList>(allowed && from ? `${api0}/assets/additions` : null);

  const [categoryId, setCategoryId] = useState('');
  const [name, setName] = useState<string | null>(null);
  const [count, setCount] = useState('1');
  const [tag, setTag] = useState('');
  const [serialNumber, setSerial] = useState('');
  const [location, setLocation] = useState('');
  const [condition, setCondition] = useState<Condition>('new');
  const [warrantyEnd, setWarranty] = useState('');
  const [insuranceEnd, setInsurance] = useState('');
  const [notes, setNotes] = useState('');
  // From before Axyon.
  const [cost, setCost] = useState('');
  const [acquiredOn, setAcquired] = useState('');
  const [accumulated, setAccumulated] = useState('');
  const [asAt, setAsAt] = useState('');
  const [inBooks, setInBooks] = useState(false);
  // With no bill.
  const [entryDate, setEntryDate] = useState('');
  const [paidFrom, setPaidFrom] = useState('');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!allowed) return <main className="page page-narrow"><ErrorNote message="Your role does not allow you to add assets. Ask your company admin." /></main>;

  const categories = cats?.categories.filter((c) => !c.archived) ?? [];
  const category = categories.find((c) => c.id === categoryId);
  const many = Number(count) > 1;
  // Acquired in a month already locked: it goes into the books on a day still open.
  const closed = !!plain?.openFrom && !!acquiredOn && acquiredOn < plain.openFrom;
  const details = {
    tag: many ? undefined : tag.trim() || undefined, serialNumber: many ? undefined : serialNumber.trim() || undefined, location: location.trim() || undefined, condition,
    warrantyEnd: warrantyEnd || undefined, insuranceEnd: insuranceEnd || undefined, notes: notes.trim() || undefined,
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!categoryId) return setError('Choose a category.');
    setBusy(true);
    setError(null);
    try {
      if (opening) {
        const c = toCents(cost);
        if (c === null) throw new ApiError(400, 'INVALID_AMOUNT', 'Enter what it cost.');
        const acc = accumulated.trim() ? toCents(accumulated) : 0;
        if (acc === null) throw new ApiError(400, 'INVALID_AMOUNT', 'Enter the depreciation charged so far, or leave it empty for none.');
        const r = await api<{ asset: { id: string } }>(`${api0}/assets/opening`, {
          method: 'POST', body: { ...details, categoryId, name: (name ?? '').trim(), cost: c, acquiredOn, accumulated: acc, asAt, inBooks },
        });
        router.push(`${base}/${r.asset.id}`);
      } else if (from) {
        const c = toCents(cost);
        if (c === null) throw new ApiError(400, 'INVALID_AMOUNT', from === 'owner' ? 'Enter what it was worth.' : 'Enter what was paid.');
        const r = await api<{ asset: { asset: { id: string } } | null }>(`${api0}/assets/additions`, {
          method: 'POST',
          body: { ...details, kind: from, categoryId, name: (name ?? '').trim(), cost: c, acquiredOn, entryDate: closed && entryDate ? entryDate : undefined, moneyAccountId: from === 'paid' ? paidFrom : undefined, reference: reference.trim() || undefined, reason: reason.trim() },
        });
        router.push(r.asset ? `${base}/${r.asset.asset.id}` : base);
      } else {
        const r = await api<{ assets: string[] }>(`${api0}/assets`, {
          method: 'POST', body: { ...details, billId, line: lineNo, categoryId, name: (name ?? line?.description ?? '').trim(), count: Number(count) || 1 },
        });
        router.push(r.assets.length === 1 ? `${base}/${r.assets[0]}` : base);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The asset could not be saved.');
      setBusy(false);
    }
  }

  if (!fromBill && !noBill) {
    return (
      <main className="page page-narrow">
        <AssetTabs companyId={companyId} />
        <h1 className="title">New asset</h1>
        <p className="lead">How did it come to the company? Its cost goes into the register and the books together.</p>
        <section className="card asset-section">
          <ul className="held-list">
            {can('bills:view') && (
              <li>
                <span style={{ flex: '1 1 260px' }}><b>There is a bill</b><span className="small muted" style={{ display: 'block' }}>Open the bill and choose “Make this an asset” on its line. {can('bills:create') && <>Not recorded yet? <Link href={`/c/${companyId}/spend/bills/new`}>Record it first.</Link></>} A bill is also how VAT is claimed.</span></span>
                <Link className="btn btn-sm" href={`/c/${companyId}/spend`}>Go to bills</Link>
              </li>
            )}
            <li>
              <span style={{ flex: '1 1 260px' }}><b>Paid for, with no bill</b><span className="small muted" style={{ display: 'block' }}>Bought second-hand or from someone who gives no bill, and paid from the bank, M-Pesa or Wise.</span></span>
              <Link className="btn btn-sm" href={`${base}/new?from=paid`}>Add it</Link>
            </li>
            <li>
              <span style={{ flex: '1 1 260px' }}><b>Put in by the owners</b><span className="small muted" style={{ display: 'block' }}>An owner gave the company something of their own, a car or a laptop, for good.</span></span>
              <Link className="btn btn-sm" href={`${base}/new?from=owner`}>Add it</Link>
            </li>
            {list?.can.addOpening && (
              <li>
                <span style={{ flex: '1 1 260px' }}><b>Owned before Axyon</b><span className="small muted" style={{ display: 'block' }}>The company already had it when you started here. Add it with its depreciation to date.</span></span>
                <Link className="btn btn-sm" href={`${base}/new?opening=1`}>Add it</Link>
              </li>
            )}
          </ul>
          {list && list.toRegister.length > 0 && (
            <>
              <p className="small muted" style={{ margin: 0 }}>Or register one of these bill lines, already booked to an asset account:</p>
              <ul className="held-list">
                {list.toRegister.map((l) => (
                  <li key={`${l.billId}.${l.line}`}>
                    <span><b>{l.description}</b><span className="small muted" style={{ display: 'block' }}>{l.billNumber} · {l.supplier} · {formatDate(l.billDate)} · <span className="figure">{fig(l.cost)}</span></span></span>
                    <Link className="btn btn-sm" href={`${base}/new?bill=${l.billId}&line=${l.line}`}>Register</Link>
                  </li>
                ))}
              </ul>
            </>
          )}
          {list && <p className="small muted" style={{ margin: 0 }}>Something that cost {fig(list.limit)} or less is a <Link href={`${base}/equipment`}>small item</Link>, not an asset: its cost is an expense.</p>}
        </section>
      </main>
    );
  }

  if (catError || lineError || plainError) return <main className="page page-narrow"><ErrorNote message={catError ?? lineError ?? plainError} /></main>;
  if (!cats || (fromBill && !line) || (from && !plain)) return <PageSkeleton narrow />;
  const typed = from ? toCents(cost) : null;
  const small = line ? line.cost <= line.limit : typed !== null && !!plain && typed <= plain.limit;
  const each = line && many ? Math.floor(line.cost / Number(count)) : null;

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <h1 className="title">{opening ? 'An asset from before Axyon' : from === 'paid' ? 'An asset paid for with no bill' : from === 'owner' ? 'An asset put in by the owners' : 'Make this an asset'}</h1>
      {line && (
        <p className="lead">
          {line.description} on <Link href={`/c/${companyId}/spend/bills/${line.billId}`}>{line.billNumber}</Link> from {line.supplier}, {formatDate(line.billDate)}: <b className="figure" style={{ color: 'var(--ink)' }}>{fig(line.cost)}</b>.
        </p>
      )}
      {opening && <p className="lead">Something the company already owned. Its cost and the depreciation charged so far go into the books as one opening entry, unless your opening balances already hold them.</p>}
      {from === 'paid' && <p className="lead">Its cost goes to the asset’s account, and comes off the account it was paid from.</p>}
      {from === 'owner' && <p className="lead">Its worth goes to the asset’s account, and to capital introduced by the owners. If the company is to pay the owner back for it, ask your accountant first: that is a debt, not capital.</p>}
      {from && plain && !plain.alone && <p className="note" role="note">Someone else approves this before it goes into the books.</p>}
      {small && from && plain && typed !== null && (
        <p className="note note-warning" role="note">
          {fig(typed)} is not more than {fig(plain.limit)}, so this is a small item, not an asset. <Link href={`${base}/equipment`}>Add it under Small items</Link> instead, and book what was paid as an expense.
        </p>
      )}
      {line?.alreadyAsset && <p className="note note-warning" role="note">This line is already in the register.</p>}
      {small && line && (
        <p className="note note-warning" role="note">
          {fig(line.cost)} is not more than {fig(line.limit)}, so this is a small item, not an asset. <Link href={`${base}/equipment`}>Add it under Small items</Link> instead; the limit is changed under Settings › Approval limits.
        </p>
      )}
      <ErrorNote message={error} />
      <form className="card asset-section" onSubmit={submit}>
        <div className="asset-form" style={{ alignItems: 'start' }}>
          <label className="field">
            <span className="label">Category</span>
            <select className="select" required value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Choose a category</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {category && <span className="hint">{methodWords(category)}, in account {category.assetAccount}.</span>}
          </label>
          <label className="field">
            <span className="label">Name</span>
            <input className="input" required maxLength={120} value={name ?? line?.description ?? ''} onChange={(e) => setName(e.target.value)} placeholder="Dell Latitude 7450" />
          </label>
          {fromBill && (
            <label className="field">
              <span className="label">How many</span>
              <input className="input figure" type="number" min={1} max={50} required value={count} onChange={(e) => setCount(e.target.value)} />
              <span className="hint">{each !== null ? `About ${fig(each)} each; every one gets its own tag.` : 'More than one of the same? The cost is shared equally.'}</span>
            </label>
          )}
          {opening && (
            <>
              <label className="field">
                <span className="label">Cost (KES)</span>
                <input className="input figure" inputMode="decimal" required value={cost} onChange={(e) => setCost(e.target.value)} placeholder="1,800,000" />
              </label>
              <label className="field">
                <span className="label">Bought on</span>
                <input className="input" type="date" required max={todayIso()} value={acquiredOn} onChange={(e) => setAcquired(e.target.value)} />
              </label>
              <label className="field">
                <span className="label">Depreciation so far (KES)</span>
                <input className="input figure" inputMode="decimal" value={accumulated} onChange={(e) => setAccumulated(e.target.value)} placeholder="0" />
              </label>
              <label className="field">
                <span className="label">As at</span>
                <input className="input" type="date" required max={todayIso()} value={asAt} onChange={(e) => setAsAt(e.target.value)} />
                <span className="hint">The date those figures are true: usually the day before you started with Axyon. Depreciation carries on from the next month.</span>
              </label>
              <label className="check wide">
                <input type="checkbox" checked={inBooks} onChange={(e) => setInBooks(e.target.checked)} />
                <span>My opening balances already include this asset and its depreciation. Register it without posting anything.</span>
              </label>
            </>
          )}
          {from && (
            <>
              <label className="field">
                <span className="label">{from === 'owner' ? 'Worth the day it came in (KES)' : 'Paid (KES)'}</span>
                <input className="input figure" inputMode="decimal" required value={cost} onChange={(e) => setCost(e.target.value)} placeholder="45,000" />
                <span className="hint">{from === 'owner' ? 'Its fair value that day, not what the owner once paid.' : 'All that was paid. With a VAT invoice, record a bill instead.'}</span>
              </label>
              <label className="field">
                <span className="label">{from === 'owner' ? 'Came in on' : 'Bought on'}</span>
                <input className="input" type="date" required max={todayIso()} value={acquiredOn} onChange={(e) => { setAcquired(e.target.value); setEntryDate(''); }} />
              </label>
              {closed && (
                <label className="field">
                  <span className="label">In the books on</span>
                  <input className="input" type="date" required min={plain!.openFrom!} max={todayIso()} value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
                  <span className="hint">That month is locked, so choose a day from {formatDate(plain!.openFrom!)}. Depreciation still counts from when it came.</span>
                </label>
              )}
              {from === 'paid' && (
                <>
                  <label className="field">
                    <span className="label">Paid from</span>
                    <select className="select" required value={paidFrom} onChange={(e) => setPaidFrom(e.target.value)}>
                      <option value="">Choose an account</option>
                      {plain!.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span className="label">Reference (optional)</span>
                    <input className="input" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="M-Pesa code or bank reference" />
                  </label>
                </>
              )}
              <label className="field wide">
                <span className="label">{from === 'owner' ? 'Who put it in, and how its worth was set' : 'Who it was bought from, and why there is no bill'}</span>
                <input className="input" required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={from === 'owner' ? 'Put in by Wanjiru; valued by AA Kenya on 3 December' : 'Bought second-hand from Otieno Furniture, who gives no bills'} />
              </label>
            </>
          )}
          {!many && (
            <>
              <label className="field">
                <span className="label">Tag number (optional)</span>
                <input className="input" maxLength={24} value={tag} onChange={(e) => setTag(e.target.value)} placeholder="Next free: AST-…" />
              </label>
              <label className="field">
                <span className="label">Serial number (optional)</span>
                <input className="input" maxLength={80} value={serialNumber} onChange={(e) => setSerial(e.target.value)} />
              </label>
            </>
          )}
          <label className="field">
            <span className="label">Where it is kept (optional)</span>
            <input className="input" maxLength={120} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Head office" />
          </label>
          <label className="field">
            <span className="label">Condition</span>
            <select className="select" value={condition} onChange={(e) => setCondition(e.target.value as Condition)}>
              {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION[c].label}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="label">Warranty ends (optional)</span>
            <input className="input" type="date" value={warrantyEnd} onChange={(e) => setWarranty(e.target.value)} />
          </label>
          <label className="field">
            <span className="label">Insurance ends (optional)</span>
            <input className="input" type="date" value={insuranceEnd} onChange={(e) => setInsurance(e.target.value)} />
          </label>
          <label className="field wide">
            <span className="label">Notes (optional)</span>
            <textarea className="input textarea" maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>
        <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
          <span className="small muted">
            {from ? 'The cost never changes afterwards. Depreciation starts in the month it came.' : opening ? 'The cost never changes afterwards. Correct a mistake by disposing of the asset and adding it again.' : line && category && line.account !== category.assetAccount
              ? `The cost moves from account ${line.account} to ${category.assetAccount}, dated ${formatDate(line.billDate)}.`
              : 'Nothing is posted: the bill already booked it to the asset account.'}
          </span>
          <div className="row" style={{ gap: 8 }}>
            <Link className="btn" href={base}>Cancel</Link>
            <button className="btn btn-primary" disabled={busy || small || line?.alreadyAsset}>{busy ? 'Saving…' : many ? `Add ${count} assets` : from && !plain?.alone ? 'Send for approval' : 'Add to the register'}</button>
          </div>
        </div>
      </form>
    </main>
  );
}

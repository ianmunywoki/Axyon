'use client';

import { CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PickChip } from '@/components/viz/VizFrame';
import { Seats } from '@/components/viz/Seats';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError, type PlanOffer, type PlanPage, type SeatPerson } from '@/lib/api';
import { pickMatches, useCheckedPick, useLinked } from '@/lib/linked';
import { formatDate } from '@/lib/money';
import { canPick, kes, planSentence } from '@/lib/plan';
import { useApi } from '@/lib/useApi';
import { keyOf, parseKey } from '@/lib/viz/pick';
import '@/app/plan.css';

const WHY: Record<SeatPerson['why'], string> = { seat: 'Takes a seat', view_only: 'Free: only views', nothing: 'Free: only their own records' };

/** Settings › Plan: what the company is on, who takes its seats, and (for its owner) choosing a plan. */
export default function PlanSettings() {
  const { companyId, can } = useCompany();
  const path = `/v1/companies/${companyId}/plan`;
  const { data, error, setData, reload } = useApi<PlanPage>(path);
  const [cycle, setCycle] = useState<'yearly' | 'monthly' | null>(null);
  const [asked, setAsked] = useState<PlanOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const linked = useLinked();
  const people = data?.seats.people ?? null;
  useCheckedPick(linked, !!data, (p) => pickMatches(p, ['person'], people ?? [], (q, s) => q.id === s.id));

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const pay = cycle ?? data.plan.cycle ?? 'yearly';
  const hot = parseKey(linked.hover)?.id;
  const shown = linked.pick ? people?.filter((p) => p.id === linked.pick!.id) : people;
  const offers = data.offers.filter((o) => o.selfServe);

  async function choose(o: PlanOffer) {
    setBusy(true);
    setProblem(null);
    setDone(null);
    try {
      setData(await api<PlanPage>(`${path}/choice`, { method: 'POST', body: { plan: o.code, cycle: pay, version: o.version } }));
      setDone(`${o.name} it is, paid ${pay === 'yearly' ? 'by the year' : 'by the month'}.`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be saved. Try again.');
      reload();
    } finally {
      setBusy(false);
      setAsked(null);
    }
  }

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · Company</div>
        <h1 className="title" style={{ marginTop: 8 }}>Plan</h1>
        <p className="lead" style={{ marginTop: 8 }}>{planSentence(data)}</p>
      </header>
      <ErrorNote message={problem} />
      {done && <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden /><span>{done}</span></div>}

      <Seats used={data.seats.used} limit={data.seats.limit} people={people} linked={linked} onPick={linked.setPick} peopleHref={can('users:view') ? `/c/${companyId}/settings/people` : null} />

      {people && (
        <section className="stack" style={{ gap: 10 }} aria-label="Who takes the seats">
          <PickChip pick={linked.pick} onClear={() => linked.setPick(null)} label={people.find((p) => p.id === linked.pick?.id)?.name} />
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Person</th><th>Role</th><th>Seat</th></tr></thead>
              <tbody>
                {(shown ?? []).map((p) => (
                  <tr key={p.id} data-hot={hot === p.id || undefined} onPointerEnter={() => linked.setHover(keyOf('person', p.id))} onPointerLeave={() => linked.setHover(null)}>
                    <td>{p.name}{p.invited && <span className="small muted"> · invited</span>}</td>
                    <td>{p.role}</td>
                    <td>{WHY[p.why]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!data.neverCharged && (
        <section className="stack" style={{ gap: 12 }} aria-labelledby="plans-h">
          <h2 className="heading" id="plans-h">{data.plan.version === null || !data.plan.cycle ? 'Choose a plan' : 'Change plan'}</h2>
          {offers.length === 0 ? (
            <p className="muted">Prices aren’t published yet. Nothing is charged, and the number of people isn’t limited.</p>
          ) : (
            <>
              <div className="segmented plan-cycle" role="group" aria-label="How to pay">
                <button type="button" aria-pressed={pay === 'yearly'} onClick={() => setCycle('yearly')}>By the year</button>
                <button type="button" aria-pressed={pay === 'monthly'} onClick={() => setCycle('monthly')}>By the month</button>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Plan</th><th className="num">People</th><th className="num">{pay === 'yearly' ? 'For a year' : 'For a month'}</th><th><span className="sr-only">Choose</span></th></tr></thead>
                  <tbody>
                    {offers.map((o) => {
                      const c = canPick(data, o, pay);
                      return (
                        <tr key={o.code}>
                          <td><b style={{ fontWeight: 600 }}>{o.name}</b>{c.why && <span className="small muted plan-why">{c.why}</span>}</td>
                          <td className="num figure">{o.seats}</td>
                          <td className="num figure">{kes((pay === 'yearly' ? o.yearly : o.monthly) ?? 0)}</td>
                          <td className="num">{data.canChoose && c.ok && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setAsked(o)}>Choose</button>}</td>
                        </tr>
                      );
                    })}
                    <tr><td><b style={{ fontWeight: 600 }}>Enterprise</b></td><td className="num muted">Agreed</td><td className="num muted">Agreed</td><td className="num small muted">Talk to RADD</td></tr>
                  </tbody>
                </table>
              </div>
              <p className="small muted">
                {offers[0]!.vatIncluded ? 'VAT is included.' : 'VAT is added on top.'} Payroll is {kes(offers[0]!.payrollPerson)} for each person paid, each month, whatever the plan.
                {!data.canChoose && (data.plan.how === 'agreed' ? ' Your terms were agreed with RADD, so they are changed with RADD.' : ' The company’s owner chooses.')}
              </p>
              {asked && (
                <div className="card stack" style={{ gap: 12 }} role="group" aria-label={`Choose ${asked.name}`}>
                  <p style={{ margin: 0 }}>
                    <b>{asked.name}, {kes((pay === 'yearly' ? asked.yearly : asked.monthly) ?? 0)} {pay === 'yearly' ? 'a year' : 'a month'}</b>{asked.vatIncluded ? ', VAT included' : ', plus VAT'}, for {asked.seats} people. Choosing it takes no payment today.
                  </p>
                  <div className="row" style={{ gap: 8 }}>
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => choose(asked)}>{busy ? 'Saving…' : `Choose ${asked.name}`}</button>
                    <button type="button" className="btn" disabled={busy} onClick={() => setAsked(null)}>Not now</button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {data.payrollCounted && data.payrollCounted.length > 0 && (
        <section className="stack" style={{ gap: 8 }} aria-labelledby="pay-h">
          <h2 className="heading" id="pay-h">People paid through Axyon</h2>
          <p className="small muted" style={{ margin: 0 }}>Each person counts once for each month they are paid for, in the month their pay run is approved or soon after.</p>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Counted in</th><th className="num">People</th></tr></thead>
              <tbody>{data.payrollCounted.map((m) => <tr key={m.month}><td>{formatDate(`${m.month}-01`).replace(/^\S+ /, '')}</td><td className="num figure">{m.people}</td></tr>)}</tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}

'use client';

import { Car } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { SortTh } from '@/components/SortTh';
import type { VehicleList, VehicleRow } from '@/lib/assets';
import { formatDate, formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const days = (today: string, date: string) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
const COLUMNS: Record<'vehicle' | 'holder' | 'odometer' | 'insurance' | 'inspection' | 'service' | 'fuel' | 'km' | 'billable', Column<VehicleRow>> = {
  vehicle: { value: (v) => v.registration ?? v.name },
  holder: { value: (v) => v.holder },
  odometer: { value: (v) => v.odometerKm, first: 'desc' },
  insurance: { value: (v) => v.insuranceEnd },
  inspection: { value: (v) => v.inspectionDue },
  service: { value: (v) => v.serviceDueOn },
  fuel: { value: (v) => v.fuelThisYear, first: 'desc' },
  km: { value: (v) => v.kmThisYear, first: 'desc' },
  billable: { value: (v) => v.billableThisYear, first: 'desc' },
};

/** A date that is coming up: red once past, amber within 30 days. */
function Due({ today, date }: { today: string; date: string | null }) {
  if (!date) return <>–</>;
  const d = days(today, date);
  return <span className={`asset-due tone-${d < 0 ? 'critical' : d <= 30 ? 'warning' : 'neutral'}`} style={{ display: 'inline' }}>{formatDate(date)}{d < 0 ? ' · overdue' : ''}</span>;
}

/** The company's vehicles: registration, who has each, what is due, and this year's fuel and distance. */
export default function VehiclesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const base = `/c/${companyId}/assets`;
  const { data, error, loading } = useApi<VehicleList>(`/v1/companies/${companyId}/assets/vehicles`);
  const rows = useMemo(() => data?.vehicles, [data]);
  const { sorted, sort, toggle } = useSort('vehicles', rows, COLUMNS, { key: 'vehicle', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((v) => v.id).join());
  const active = rows?.filter((v) => v.status === 'active') ?? [];
  const fuel = active.reduce((t, v) => t + v.fuelThisYear, 0);
  const year = data?.today.slice(0, 4);

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <h1 className="title">Vehicles</h1>
      <p className="lead">
        {data && active.length > 0 && <>You have <b className="figure" style={{ color: 'var(--ink)' }}>{active.length}</b> {active.length === 1 ? 'vehicle' : 'vehicles'}{fuel > 0 && <>, with <span className="figure">{fig(fuel)}</span> of fuel logged in {year}</>}. </>}
        A vehicle is an asset in the Vehicles category: open one to record its registration, log fuel and trips, and bill mileage to a project. Billable trips are offered when you invoice the project’s client.
      </p>
      <ErrorNote message={error} />
      {data && data.vehicles.length === 0 && !loading ? (
        <div className="card empty"><Car size={24} aria-hidden className="muted" /><p className="heading">No vehicles yet</p><p className="muted">Add a vehicle to the <Link href={base}>asset register</Link> in the Vehicles category and it appears here.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Vehicles. Column headers with buttons can be sorted. Fuel, distance and billable mileage are for this year.</caption>
            <thead>
              <tr>
                <SortTh k="vehicle" sort={sort} onSort={toggle}>Vehicle</SortTh>
                <SortTh k="holder" sort={sort} onSort={toggle}>Held by</SortTh>
                <SortTh k="odometer" sort={sort} onSort={toggle} num>Odometer</SortTh>
                <SortTh k="insurance" sort={sort} onSort={toggle}>Insurance ends</SortTh>
                <SortTh k="inspection" sort={sort} onSort={toggle}>Inspection due</SortTh>
                <SortTh k="service" sort={sort} onSort={toggle}>Service due</SortTh>
                <SortTh k="fuel" sort={sort} onSort={toggle} num>Fuel {year}</SortTh>
                <SortTh k="km" sort={sort} onSort={toggle} num>Distance {year}</SortTh>
                <SortTh k="billable" sort={sort} onSort={toggle} num>Billable {year}</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((v) => {
                const gone = v.status === 'disposed';
                const toService = v.serviceDueKm !== null && v.odometerKm !== null ? v.serviceDueKm - v.odometerKm : null;
                return (
                  <tr key={v.id} data-key={v.id} className="link" onClick={() => router.push(`${base}/${v.id}`)}>
                    <td><Link href={`${base}/${v.id}`}>{v.registration ?? 'No registration yet'}</Link><span className="small muted" style={{ display: 'block' }}>{v.tag} · {v.makeModel ?? v.name}{gone ? ' · disposed' : ''}</span></td>
                    <td className="small">{v.holder ?? '–'}</td>
                    <td className="num figure">{v.odometerKm !== null ? `${v.odometerKm.toLocaleString('en-KE')} km` : '–'}</td>
                    <td className="small">{gone ? '–' : <Due today={data!.today} date={v.insuranceEnd} />}</td>
                    <td className="small">{gone ? '–' : <Due today={data!.today} date={v.inspectionDue} />}</td>
                    <td className="small">
                      {gone ? '–' : <Due today={data!.today} date={v.serviceDueOn} />}
                      {!gone && toService !== null && <span className={`asset-due tone-${toService <= 1000 ? 'warning' : 'neutral'}`}>{toService <= 0 ? 'due now by mileage' : `in ${toService.toLocaleString('en-KE')} km`}</span>}
                    </td>
                    <td className="num figure">{v.fuelThisYear ? fig(v.fuelThisYear) : '–'}{v.litresThisYear > 0 && <span className="small muted" style={{ display: 'block' }}>{v.litresThisYear.toLocaleString('en-KE')} litres</span>}</td>
                    <td className="num figure">{v.kmThisYear ? `${v.kmThisYear.toLocaleString('en-KE')} km` : '–'}</td>
                    <td className="num figure">{v.billableThisYear ? fig(v.billableThisYear) : '–'}{v.toBill > 0 && <span className="small muted" style={{ display: 'block' }}>{fig(v.toBill)} to bill</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

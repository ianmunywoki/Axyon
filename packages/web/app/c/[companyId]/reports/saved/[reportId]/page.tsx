'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { ReportBuilder } from '@/components/ReportBuilder';
import { api, ApiError } from '@/lib/api';
import { CLOSED, type OpenedReport } from '@/lib/builtReports';
import { useApi } from '@/lib/useApi';

export default function SavedReportPage() {
  const { companyId, reportId } = useParams<{ companyId: string; reportId: string }>();
  const router = useRouter();
  const url = `/v1/companies/${companyId}/built-reports/${encodeURIComponent(reportId)}`;
  const { data, error, setData } = useApi<OpenedReport>(url);
  const [failed, setFailed] = useState<string | null>(null);

  // Its choices are read once: saving again starts the page from what was saved.
  if (data?.definition) return <ReportBuilder key={`${data.id} ${data.revision}`} saved={data} onSaved={setData} />;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">{data?.name ?? 'Saved report'}</h1>
      </div>
      <ErrorNote message={error ?? failed} />
      {data?.closed && (
        <div className="card stack" style={{ gap: 14, justifyItems: 'start' }}>
          <p>{CLOSED[data.closed]}</p>
          {data.can.putAway && (
            <button className="btn" onClick={() => api(`${url}/put-away`, { method: 'POST', body: {} }).then(() => router.push(`/c/${companyId}/reports`)).catch((err) => setFailed(err instanceof ApiError ? err.message : 'Something went wrong. Try again.'))}>Put it away</button>
          )}
        </div>
      )}
      {!data && !error && <p className="muted" role="status">Opening it…</p>}
    </main>
  );
}

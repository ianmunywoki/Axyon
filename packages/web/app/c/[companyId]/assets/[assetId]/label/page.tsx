'use client';

import { Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import type { AssetDetail } from '@/lib/assets';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

/**
 * A sticker for the asset: its tag number, the company's name, and a code that opens the asset's
 * page in Axyon for someone signed in. The code holds only that address: no cost, no holder.
 */
export default function AssetLabelPage() {
  const { companyId, assetId } = useParams<{ companyId: string; assetId: string }>();
  const { companyName } = useCompany();
  const { data, error } = useApi<AssetDetail>(`/v1/companies/${companyId}/assets/${assetId}`);
  const [qr, setQr] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const address = `${window.location.origin}/c/${companyId}/assets/${assetId}`;
    QRCode.toDataURL(address, { margin: 0, width: 264, errorCorrectionLevel: 'M' }).then(setQr, () => setQrError('The code could not be drawn. The tag number alone still identifies the asset.'));
  }, [data, companyId, assetId]);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const a = data.asset;

  return (
    <main className="page page-narrow">
      <div className="row-between no-print" style={{ gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div className="eyebrow"><Link href={`/c/${companyId}/assets`}>Assets</Link> · <Link href={`/c/${companyId}/assets/${a.id}`}>{a.tag}</Link></div>
          <h1 className="title" style={{ marginTop: 8 }}>Label</h1>
        </div>
        <button className="btn btn-primary" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print</button>
      </div>
      <p className="lead no-print">Print it on a 62 mm label, or on plain paper and tape it on. Scanning the code opens this asset for someone signed in to Axyon.</p>
      <ErrorNote message={qrError} />
      <div className="asset-label" aria-label={`Label for ${a.tag}`}>
        {/* A data: image made in the browser; nothing is fetched. */}
        {qr ? <img src={qr} alt={`Code for ${a.tag}`} width={88} height={88} /> : <span />}
        <div>
          <div className="tag-no">{a.tag}</div>
          <div className="what">{a.name}{a.serialNumber ? ` · ${a.serialNumber}` : ''}</div>
          <div className="who">Property of {companyName}</div>
        </div>
      </div>
    </main>
  );
}

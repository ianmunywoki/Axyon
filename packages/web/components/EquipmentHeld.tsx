'use client';

import Link from 'next/link';
import { useState } from 'react';
import { type CustodyRecord, type EmployeeCustody, type MyEquipment } from '@/lib/assets';
import { formatDate } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { CustodyDialog, type CustodyTarget } from './CustodyDialog';
import { useCompany } from './Shell';
import '@/app/assets.css';

/**
 * The company equipment a person holds. On an employee's record (for HR and people who see assets)
 * it also shows what they gave back; on your own record, just what you hold now. Nothing is asked
 * for unless this person may see it.
 */
export function EquipmentHeld({ companyId, employeeId, name: holderName, mine }: { companyId: string; employeeId?: string; /** The employee's name, for the take-back dialog. */ name?: string; mine?: boolean }) {
  const { can } = useCompany();
  const allowed = mine || can('hr:view') || can('assets:view');
  const path = !allowed ? null : mine ? `/v1/companies/${companyId}/custody/mine` : employeeId ? `/v1/companies/${companyId}/custody/employees/${employeeId}` : null;
  const { data, reload } = useApi<EmployeeCustody & Partial<MyEquipment>>(path);
  const [target, setTarget] = useState<CustodyTarget | null>(null);
  if (!data || (mine && data.linked === false)) return null;
  const holding = data.holding ?? [];
  const returned = data.returned ?? [];
  // On your own record, nothing to show until you hold something.
  if (mine && holding.length === 0) return null;
  const seesAssets = can('assets:view');
  const name = (k: CustodyRecord) => {
    const text = `${k.tag ? `${k.tag} · ` : ''}${k.name}`;
    return k.assetId && seesAssets ? <Link href={`/c/${companyId}/assets/${k.assetId}`}>{text}</Link> : text;
  };

  return (
    <section className="card asset-section" aria-labelledby="held-h">
      <h2 className="heading" id="held-h">{mine ? 'Company equipment you hold' : 'Company equipment'}</h2>
      {holding.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>Holds nothing now.</p>
      ) : (
        <ul className="held-list">
          {holding.map((k) => (
            <li key={k.id}>
              <span>
                <b>{name(k)}</b>
                <span className="small muted" style={{ display: 'block' }}>
                  {k.serialNumber ? `Serial ${k.serialNumber} · ` : ''}since {formatDate(k.assignedOn)}{k.note ? ` · ${k.note}` : ''}
                </span>
              </span>
              {!mine && data.canManage && (
                <button className="btn btn-sm" onClick={() => setTarget({ mode: 'return', custodyId: k.id, name: k.name, holder: holderName ?? 'This employee', since: formatDate(k.assignedOn), condition: 'good' })}>Take back</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {mine && <p className="small muted" style={{ margin: 0 }}>Hand it back to whoever keeps the company’s equipment before you leave.</p>}
      {!mine && holding.length > 0 && <p className="small muted" style={{ margin: 0 }}>They can’t be marked as left while they hold any of this, unless the owner says so and why.</p>}
      {!mine && returned.length > 0 && (
        <details>
          <summary className="small">Returned ({returned.length})</summary>
          <ul className="held-list" style={{ marginTop: 8 }}>
            {returned.map((k) => (
              <li key={k.id}>
                <span>
                  {name(k)}
                  <span className="small muted" style={{ display: 'block' }}>
                    {formatDate(k.assignedOn)} to {k.returnedOn ? formatDate(k.returnedOn) : ''}{k.conditionIn ? ` · came back ${k.conditionIn}` : ''}{k.returnNote ? ` · ${k.returnNote}` : ''}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <CustodyDialog companyId={companyId} target={target} onClose={() => setTarget(null)} onDone={() => { setTarget(null); reload(); }} />
    </section>
  );
}

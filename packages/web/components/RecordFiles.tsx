'use client';

import { FilesSection } from '@/components/FilesSection';
import type { AttachmentList, ParentType } from '@/lib/attachments';
import { useApi } from '@/lib/useApi';

/** The Files card on a client, invoice, quote, bill or supplier (that record's own files), and the library's (`id` empty). */
export function RecordFiles({ companyId, on, id }: { companyId: string; on: Extract<ParentType, 'client' | 'invoice' | 'quote' | 'bill' | 'supplier' | 'library'>; id: string }) {
  const { data, error, reload } = useApi<AttachmentList>(`/v1/companies/${companyId}/attachments?on=${on}&id=${id}`);
  return <FilesSection companyId={companyId} on={{ on, id }} list={data} loadError={error} onChange={reload} here={on === 'library' ? 'the library' : `this ${on}`} direct />;
}

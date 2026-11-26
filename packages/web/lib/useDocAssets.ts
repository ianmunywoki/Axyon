'use client';

import { useEffect, useState } from 'react';
import { api, type CompanyDetails, type LetterheadInfo } from './api';

/** What every document needs besides its own data: the company's details and current letterhead. */
export function useDocAssets(companyId: string) {
  const [company, setCompany] = useState<CompanyDetails | null>(null);
  const [letterhead, setLetterhead] = useState<LetterheadInfo | null>(null);
  useEffect(() => {
    api<CompanyDetails>(`/v1/companies/${companyId}/settings/company`).then(setCompany).catch(() => undefined);
    api<{ active: LetterheadInfo | null }>(`/v1/companies/${companyId}/settings/letterhead`)
      .then((l) => setLetterhead(l.active))
      .catch(() => undefined);
  }, [companyId]);
  return { company, letterhead };
}

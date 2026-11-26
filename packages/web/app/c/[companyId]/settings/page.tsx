'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';

export default function SettingsIndex() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  useEffect(() => router.replace(`/c/${companyId}/settings/look`), [companyId, router]);
  return null;
}

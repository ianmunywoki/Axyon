'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { api, signInRedirect, type Me } from '@/lib/api';

/** Send people to their company, or to sign-in. */
export default function Home() {
  const router = useRouter();
  useEffect(() => {
    api<Me>('/v1/me')
      .then((me) => router.replace(me.companies[0] ? `/c/${me.companies[0].id}/invoices` : '/signup'))
      .catch((err) => router.replace(signInRedirect(err) ?? '/sign-in'));
  }, [router]);
  return null;
}

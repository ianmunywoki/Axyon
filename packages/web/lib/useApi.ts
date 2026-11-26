'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, signInRedirect } from './api';

/** Load JSON from the API; on an ended session, go to sign-in. */
export function useApi<T>(path: string | null) {
  const router = useRouter();
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));

  const reload = useCallback(() => {
    if (!path) return;
    setLoading(true);
    api<T>(path)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((err) => {
        const to = signInRedirect(err);
        if (to) return router.replace(to);
        setError(err instanceof ApiError ? err.message : 'Could not load this page.');
      })
      .finally(() => setLoading(false));
  }, [path, router]);

  useEffect(reload, [reload]);
  return { data, error, loading, reload, setData };
}

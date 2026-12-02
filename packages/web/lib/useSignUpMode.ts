'use client';

import { useEffect, useState } from 'react';
import { api, ApiError } from './api';

export type SignUpMode = 'open' | 'closed';

/**
 * Whether this Axyon takes new companies. The API decides (GET /v1/auth/options) and the API
 * enforces it; this only chooses what the page offers. Until it answers the mode is unknown, and a
 * page shows neither the trial offer nor the refusal. Anything but a clear "open" counts as closed.
 */
export function useSignUpMode(): { mode: SignUpMode | null; error: string | null } {
  const [mode, setMode] = useState<SignUpMode | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<{ signUp?: string }>('/v1/auth/options')
      .then((r) => {
        if (live) setMode(r?.signUp === 'open' ? 'open' : 'closed');
      })
      .catch((err) => {
        if (live) setError(err instanceof ApiError ? err.message : 'Axyon could not be reached. Check your connection and try again.');
      });
    return () => {
      live = false;
    };
  }, []);

  return { mode, error };
}

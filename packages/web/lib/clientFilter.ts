'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The client id in ?client=, if it is one. Anything else is ignored. */
export function clientParam(search: string): string | null {
  const id = new URLSearchParams(search).get('client');
  return id && UUID.test(id) ? id.toLowerCase() : null;
}

/** Rows for one client id, or all of them. */
export const rowsForClient = <T,>(rows: readonly T[], clientId: string | null, clientOf: (r: T) => string | null | undefined): T[] =>
  clientId ? rows.filter((r) => clientOf(r)?.toLowerCase() === clientId) : [...rows];

/**
 * ?client=<id> on a list page, read once the page is in the browser (`ready`). A page whose list is
 * cut short (invoices) passes the id on to its API call; the others filter what they loaded.
 */
export function useClientParam() {
  const [state, setState] = useState<{ clientId: string | null; ready: boolean }>({ clientId: null, ready: false });
  useEffect(() => setState({ clientId: clientParam(window.location.search), ready: true }), []);
  const clear = useCallback(() => {
    setState({ clientId: null, ready: true });
    const url = new URL(window.location.href);
    url.searchParams.delete('client');
    window.history.replaceState(window.history.state, '', url);
  }, []);
  return { ...state, clear };
}

/**
 * A list page filtered to one client, from that client's own page. Only the id comes from the
 * address; the client's name comes from the page's own rows, so a crafted link can't put words on
 * screen. The filter applies to the data before the page's visual and table see it, so both show the
 * same records.
 */
export function useClientFilter<T>(rows: readonly T[] | undefined, clientOf: (r: T) => string | null | undefined, nameOf: (r: T) => string | null | undefined) {
  const param = useClientParam();
  const { clientId } = param;
  const filtered = useMemo(() => (rows ? rowsForClient(rows, clientId, clientOf) : undefined), [rows, clientId]); // eslint-disable-line react-hooks/exhaustive-deps
  const name = useMemo(() => (clientId && filtered ? filtered.map(nameOf).find(Boolean) ?? null : null), [filtered, clientId]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...param, rows: filtered, name };
}

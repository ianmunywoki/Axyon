// The month-end close rail's words, and the Repeating invoices sentence. Pure. (The rail itself is
// eight equal segments in a CSS grid: there is no geometry to work out.)

export type StepState = 'done' | 'skipped' | 'open';

/** "5 done · 1 skipped · 2 open", leaving out a state with none. */
export function railSummary(steps: readonly { state: StepState }[]): string {
  const n = (st: StepState) => steps.filter((s) => s.state === st).length;
  const parts = [`${n('done')} done`, n('skipped') ? `${n('skipped')} skipped` : null, n('open') ? `${n('open')} open` : null];
  return parts.filter(Boolean).join(' · ');
}

type Schedule = { status: string; frequency: 'monthly' | 'quarterly' | 'yearly'; gross: number | null; foreign?: { gross: number }; nextDate: string | null; client: string };

/**
 * About what the running repeating invoices bill each month, from their gross: monthly × 1,
 * quarterly ÷ 3, yearly ÷ 12. Cents, rounded. And the next one due.
 */
export function repeatingSummary(schedules: readonly Schedule[]): { count: number; monthly: number; monthlyDollars?: number; next: Schedule | null } {
  const per = { monthly: 1, quarterly: 3, yearly: 12 } as const;
  const active = schedules.filter((s) => s.status === 'active');
  const next = active
    .filter((s) => s.nextDate)
    .sort((a, b) => a.nextDate!.localeCompare(b.nextDate!) || (b.gross ?? 0) - (a.gross ?? 0) || a.client.localeCompare(b.client))[0] ?? null;
  // Shillings and dollars apart: a schedule in dollars has no shillings until it is issued.
  const monthly = Math.round(active.reduce((t, s) => t + (s.gross ?? 0) / per[s.frequency], 0));
  const monthlyDollars = Math.round(active.reduce((t, s) => t + (s.foreign?.gross ?? 0) / per[s.frequency], 0));
  return { count: active.length, monthly, ...(monthlyDollars > 0 ? { monthlyDollars } : {}), next };
}

import { QUOTE_STATUS, STATUS } from '@/lib/labels';

export function StatusChip({ status, quote }: { status: string; quote?: boolean }) {
  const s = (quote ? QUOTE_STATUS : STATUS)[status] ?? { label: status, tone: 'neutral' as const };
  return (
    <span key={status} className={`chip tone-${s.tone} chip-land`}>
      <span className="dot" aria-hidden />
      {s.label}
    </span>
  );
}

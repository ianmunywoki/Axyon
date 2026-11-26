import { STATUS } from '@/lib/labels';

export function StatusChip({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: 'neutral' as const };
  return (
    <span className={`chip tone-${s.tone}`}>
      <span className="dot" aria-hidden />
      {s.label}
    </span>
  );
}

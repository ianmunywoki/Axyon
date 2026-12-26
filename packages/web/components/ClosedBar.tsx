import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import '@/app/plan.css';

/** Over every page of a closed company, for everyone in it. What is refused says so itself; nothing is hidden. */
export function ClosedBar({ href }: { href: string | null }) {
  return (
    <div className="alert alert-warning closed-bar" role="status">
      <AlertTriangle size={16} aria-hidden />
      <span>This company is closed to new work. You can still see everything, pay people and file taxes. {href ? <Link href={href}>See the plan</Link> : 'The owner can open it again.'}</span>
    </div>
  );
}

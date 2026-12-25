import { Lock } from 'lucide-react';

/** A page opened by its address by someone it is closed to: its name and why, at once, and nothing to fill in. */
export function ClosedPage({ title, cannot }: { title: string; cannot: string }) {
  return (
    <main className="page page-narrow">
      <h1 className="title">{title}</h1>
      <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
        <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>Your role can’t {cannot}. Ask your company admin if you need to.</span>
      </p>
    </main>
  );
}

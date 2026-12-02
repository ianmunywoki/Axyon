'use client';

import { CircleCheck, ShieldCheck, Smartphone, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { NewPhoneFlow } from '@/components/NewPhoneFlow';

/** Settings › Sign-in and security: two-step sign-in is on, and the way to move it to a new phone. */
export function TwoStepCard({ email, recentRecovery, onChanged }: { email: string; recentRecovery: boolean; onChanged: () => void }) {
  const [moving, setMoving] = useState(false);
  const [moved, setMoved] = useState(false);

  if (moving) {
    return (
      <section className="card" style={{ maxWidth: 760 }}>
        <NewPhoneFlow
          email={email}
          recentRecovery={recentRecovery}
          onCancel={() => setMoving(false)}
          onFinished={() => {
            setMoving(false);
            setMoved(true);
            onChanged();
          }}
        />
      </section>
    );
  }

  return (
    <section className="card stack" style={{ maxWidth: 760, gap: 16 }} aria-labelledby="two-step-title">
      <div className="row" style={{ gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <span style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--success-soft)', color: 'var(--success)', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}>
          <ShieldCheck size={20} aria-hidden />
        </span>
        <div style={{ flex: 1, minWidth: 220 }}>
          <h2 id="two-step-title" style={{ fontWeight: 600, fontSize: 'inherit', margin: 0 }}>Two-step sign-in is on</h2>
          <div className="small muted">
            Every sign-in asks for a code from your authenticator app, or one of your recovery codes. It can’t be turned off in Axyon.
            Passkeys arrive next.
          </div>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => setMoving(true)}>
          <Smartphone size={14} aria-hidden /> Move to a new phone
        </button>
      </div>
      {moved && (
        <div className="alert alert-success" role="status">
          <CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden />
          <span>Two-step sign-in now uses your new phone.</span>
        </div>
      )}
      {recentRecovery && !moved && (
        <div className="alert alert-warning">
          <TriangleAlert size={16} aria-hidden />
          <span>
            You signed in with a recovery code. If your phone is lost or replaced, move to a new phone now: for a few more minutes your
            password is all that’s needed.
          </span>
        </div>
      )}
    </section>
  );
}

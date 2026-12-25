'use client';

import { useEffect, useRef, useState } from 'react';
import { startAuthMotion } from '@/lib/authMotion';
import { AuthInk } from './AuthInk';
import { AxyonLogo } from './AxyonLogo';
import { MotionToggle } from './MotionToggle';
import '@/app/auth.css';
import '@/app/auth-motion.css';

/** Whether the picture has already arrived in this visit. Only ever set in the browser. */
let seen = false;

/**
 * The frame of every page before the app: sign-in, two-step sign-in, sign-up and invitations.
 * One picture and one form, in Axyon's own fixed colours (app/auth.css). The page is complete as it
 * comes from the server; nothing in the frame touches what the form sends, checks or says.
 */
export function AuthFrame({ children }: { children: React.ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const [arrived] = useState(() => seen);
  useEffect(() => {
    seen = true;
    return startAuthMotion(frame.current!);
  }, []);

  return (
    <div className="auth" ref={frame} data-arrived={arrived || undefined}>
      <div className="auth-scene">
        <AuthInk />
        <header className="auth-brand">
          <AxyonLogo kind="wordmark" tone="dark" height={22} className="auth-brand-word" />
          <AxyonLogo tone="dark" height={24} className="auth-brand-full" />
        </header>
        <div className="auth-pitch">
          <p className="auth-tag">One platform.<br />Complete operational control.</p>
          <p className="auth-sub">Invoices, payments, stock, payroll and your books in one place, built for Kenyan tax.</p>
        </div>
      </div>
      <main className="auth-main">
        <div className="auth-card">{children}</div>
        <p className="auth-by">Axyon by RADD</p>
      </main>
      <MotionToggle />
    </div>
  );
}

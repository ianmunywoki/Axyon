import { Check } from 'lucide-react';
import { AxyonLogo } from './AxyonLogo';

/** Sign-in and sign-up layout: a quiet brand panel and one form. */
export function AuthFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <aside className="auth-panel">
        <div className="halftone" aria-hidden style={{ opacity: 0.35 }} />
        <div style={{ position: 'relative' }}>
          <AxyonLogo tone="dark" height={30} />
        </div>
        <div className="stack" style={{ position: 'relative' }}>
          <p className="display">One platform. Complete operational control.</p>
          <ul className="auth-points" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            <li><Check size={16} aria-hidden /> Invoices, payments and your books in one place, built for Kenyan tax.</li>
            <li><Check size={16} aria-hidden /> M-Pesa, bank and Paystack payments matched to invoices, withholding tax included.</li>
            <li><Check size={16} aria-hidden /> Two-step sign-in for everyone. Your company’s data is never visible to another.</li>
          </ul>
        </div>
        <p className="small muted">Axyon by RADD</p>
      </aside>
      <main className="auth-main">
        {/* On narrow screens the brand panel is hidden, so the logo sits above the form. */}
        <AxyonLogo className="auth-mobile-logo" height={26} />
        {children}
      </main>
    </div>
  );
}

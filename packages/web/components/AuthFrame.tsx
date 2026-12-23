import { AuthInk } from './AuthInk';
import { AxyonLogo } from './AxyonLogo';
import '@/app/auth.css';

/**
 * The frame of every page before the app: sign-in, two-step sign-in, sign-up and invitations.
 * One picture and one form, in Axyon's own fixed colours (app/auth.css). The page is complete as it
 * comes from the server; nothing in the frame touches what the form sends, checks or says.
 */
export function AuthFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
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
    </div>
  );
}

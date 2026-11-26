import Link from 'next/link';
import { AuthFrame } from '@/components/AuthFrame';
import { CodeForm } from '@/components/CodeForm';

export const metadata = { title: 'Two-step sign-in' };

export default function VerifyPage() {
  return (
    <AuthFrame>
      <div className="auth-form">
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <h1 className="title">Enter your code</h1>
          <p className="muted">Open your authenticator app and enter the 6-digit code for Axyon.</p>
        </div>
        <CodeForm />
        <p className="small muted">
          Lost your phone? Ask your company admin to reset two-step sign-in. <Link href="/sign-in">Use a different account</Link>
        </p>
      </div>
    </AuthFrame>
  );
}

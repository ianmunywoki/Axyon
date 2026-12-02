import { AuthFrame } from '@/components/AuthFrame';
import { VerifyStep } from '@/components/VerifyStep';

export const metadata = { title: 'Two-step sign-in' };

export default function VerifyPage() {
  return (
    <AuthFrame>
      <VerifyStep />
    </AuthFrame>
  );
}

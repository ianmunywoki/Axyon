import { notFound } from 'next/navigation';
import { DemoCheckout } from './DemoCheckout';

/**
 * The local demo of a Paystack checkout. Only `next dev` serves it: a production build answers 404
 * (security review of 10 Dec 2026, I3), so RADD's domain never shows a page that looks like
 * Paystack's. Its API route exists only with the demo providers and online payments on (dev.ts).
 */
export default function DemoCheckoutPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <DemoCheckout />;
}

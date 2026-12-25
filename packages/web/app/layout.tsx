import '@fontsource-variable/inter';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import './globals.css';
import './viz.css';
import './viz-sales.css';
import './viz-spend.css';
import './reports-hub.css';
import './command.css';
// Last, so they win: surfaces for controls over the page background, and motion that explains change.
import './surfaces.css';
import './motion.css';

export const metadata: Metadata = {
  title: { default: 'Axyon', template: '%s · Axyon' },
  description: 'One platform. Complete operational control.',
  robots: { index: false, follow: false },
};

/** Light, dark or automatic (follow the device). Read on the server so the page never flashes the wrong colours. */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  const theme = jar.get('axyon_theme')?.value;
  // The picture behind sign-in was paused on this device: sent still, so it never starts to move (app/auth-motion.css).
  const still = jar.get('axyon_motion')?.value === 'still';
  return (
    <html lang="en-KE" {...(theme === 'light' || theme === 'dark' ? { 'data-theme': theme } : {})} {...(still ? { 'data-motion': 'still' } : {})}>
      <body>{children}</body>
    </html>
  );
}

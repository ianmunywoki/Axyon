import '@fontsource-variable/inter';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'Axyon', template: '%s · Axyon' },
  description: 'One platform. Complete operational control.',
  robots: { index: false, follow: false },
};

/** Light, dark or automatic (follow the device). Read on the server so the page never flashes the wrong colours. */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const theme = (await cookies()).get('axyon_theme')?.value;
  return (
    <html lang="en-KE" {...(theme === 'light' || theme === 'dark' ? { 'data-theme': theme } : {})}>
      <body>{children}</body>
    </html>
  );
}

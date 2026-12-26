import { readFileSync } from 'node:fs';
import type { NextConfig } from 'next';

// Shown in the app's "About Axyon" popover (lib/version.ts): this package's own version.
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

const api = process.env.AXYON_API_URL ?? 'http://127.0.0.1:8080';

const securityHeaders = [
  // No inline script except what Next.js itself needs; no third-party origins at all.
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'" + (process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''),
      "style-src 'self' 'unsafe-inline'",
      // blob: lets pdf.js draw a letterhead PDF into an image in the browser, before upload.
      "img-src 'self' data: blob:",
      "worker-src 'self'",
      "font-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const config: NextConfig = {
  poweredByHeader: false,
  env: { AXYON_VERSION: version },
  // The container image (Dockerfile) builds a self-contained server in .next/standalone. Only when it
  // asks: `next dev`, local `next build` and `next start` stay exactly as they were.
  ...(process.env.AXYON_WEB_STANDALONE === '1' ? { output: 'standalone' as const } : {}),
  // The browser talks to one origin; /v1 is passed to the API, so the session cookie stays SameSite=Strict.
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${api}/v1/:path*` }];
  },
  async headers() {
    // Client links and invitations: the address is the key, so never cache or index those pages.
    const privateLink = [
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
      { key: 'Cache-Control', value: 'no-store' },
    ];
    return [
      { source: '/:path*', headers: securityHeaders },
      { source: '/d/:path*', headers: privateLink },
      { source: '/join/:path*', headers: privateLink },
      { source: '/rate/:path*', headers: privateLink },
      { source: '/sign/:path*', headers: privateLink },
      { source: '/pay/:path*', headers: privateLink },
    ];
  },
};

export default config;

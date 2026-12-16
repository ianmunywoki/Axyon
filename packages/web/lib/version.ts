/**
 * Axyon's version, from packages/web/package.json, set at build time by next.config.ts (`env`).
 * Outside a Next.js build (the unit tests) it reads "development".
 */
export const AXYON_VERSION: string = process.env.AXYON_VERSION || 'development';

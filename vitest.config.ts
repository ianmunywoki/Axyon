import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));
const web = fileURLToPath(new URL('./packages/web/', import.meta.url));

export default defineConfig({
  resolve: {
    // Tests run straight from source; production runs the compiled dist/ of each package.
    // "@/" is the web app's own root, as in its tsconfig, so its pure functions can be tested.
    alias: [
      { find: '@axyon/ledger', replacement: src('ledger') },
      { find: '@axyon/db', replacement: src('db') },
      { find: /^@\/(.*)$/, replacement: `${web}$1` },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    testTimeout: 30000,
    // Setting up the embedded database runs every migration, which takes over ten seconds on a busy machine.
    hookTimeout: 60000,
  },
});

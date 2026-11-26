// pdf.js reads letterhead PDFs in the browser in a web worker. Serve that worker from our own origin
// (public/), so the Content-Security-Policy can stay at 'self' with no third-party scripts.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const src = join(dirname(require.resolve('pdfjs-dist/package.json')), 'build', 'pdf.worker.min.mjs');
mkdirSync(join(here, '..', 'public'), { recursive: true });
copyFileSync(src, join(here, '..', 'public', 'pdf.worker.min.mjs'));

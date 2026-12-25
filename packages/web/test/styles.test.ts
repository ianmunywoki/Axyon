import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const web = fileURLToPath(new URL('../', import.meta.url));
const read = (dir: string, ext: RegExp) => readdirSync(`${web}${dir}`, { recursive: true, encoding: 'utf8' }).filter((f) => ext.test(f)).map((f) => ({ file: `${dir}/${f}`, text: readFileSync(`${web}${dir}/${f}`, 'utf8') }));
const pages = [...read('app', /\.tsx$/), ...read('components', /\.tsx$/)];

describe('shared styles', () => {
  it('the key style is for a key on the keyboard and nothing else', () => {
    // A report's total rows once shared the class, and were drawn as small boxes with the figures cut off.
    const others = pages.flatMap(({ file, text }) => text.split('\n').flatMap((l, i) =>
      ([...l.matchAll(/(?:className|cls)="([^"]*)"/g)].some((m) => m[1]!.split(' ').includes('key')) && !/<kbd className="key">/.test(l) ? [`${file}:${i + 1}`] : [])));
    expect(others).toEqual([]);
  });

  it('every section’s tabs are the one shared strip, which scrolls inside itself', () => {
    expect(pages.filter((p) => /className="[^"]*\bsales-tabs\b/.test(p.text)).map((p) => p.file)).toEqual(['components/SectionTabs.tsx']);
    const css = readFileSync(`${web}app/globals.css`, 'utf8');
    expect(css).toMatch(/\.segmented, \.sales-tabs \{ max-width: 100%; overflow-x: auto;/);
  });

  it('a class that draws a shared surface is set in globals.css alone: no other file gives it another shape', () => {
    // The People card on a client once took over `people-list`, the card Settings › People is drawn on.
    const elsewhere = read('app', /\.css$/).filter((f) => f.file !== 'app/globals.css').flatMap(({ file, text }) =>
      [...text.matchAll(/^\.(people-list|person|card|stat-strip|table-wrap|segmented|pl-line)(?= *\{)/gm)].map((m) => `${file} .${m[1]}`));
    expect(elsewhere).toEqual([]);
  });
});

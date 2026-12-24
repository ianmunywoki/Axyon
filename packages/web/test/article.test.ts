import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { applyMark, articleBlocks, articleSummary, inlineParts, insertAt, unfilled } from '../lib/article';
import { textParts } from '../lib/desk';
import { layoutReads } from '../lib/viz/reads';
import { ArticleText } from '../components/ArticleText';

const html = (text: string) => renderToStaticMarkup(createElement(ArticleText, { text }));
const inner = (text: string) => html(text).replace(/^<div class="article-text">|<\/div>$/g, '');

describe('an article’s text', () => {
  it('knows headings, lists, bold, italic, code and links', () => {
    expect(inner('# Top\n## Next\n### Under\n#### Four')).toBe('<h2>Top</h2><h2>Next</h2><h3>Under</h3><p>#### Four</p>');
    expect(inner('Read **this** and *that*, then `ls -l`.')).toBe('<p>Read <strong>this</strong> and <em>that</em>, then <code>ls -l</code>.</p>');
    expect(inner('**both *of* them**')).toBe('<p><strong>both <em>of</em> them</strong></p>');
    expect(inner('- one\n- two\n  and more\n\n- three\n\nAfter')).toBe('<ul><li>one</li><li>two\nand more</li><li>three</li></ul><p>After</p>');
    expect(inner('3. three\n4) four')).toBe('<ol start="3"><li>three</li><li>four</li></ol>');
    expect(inner('```\n**as typed** <b>\n\n# too\n```\nAfter')).toBe('<pre tabindex="0"><code>**as typed** &lt;b&gt;\n\n# too</code></pre><p>After</p>');
    expect(inner('one\ntwo')).toBe('<p>one\ntwo</p>');
  });

  it('leaves everything else as the characters typed', () => {
    for (const t of ['2 * 3 * 4', 'a ** b', '**open', '`', '[words]', '[](x)', '****', '#hashtag', '-5 degrees', '1.5 litres', '| a | b |', '> said', '![x](y)']) {
      expect(inner(t), t).toBe(`<p>${t.replace('>', '&gt;')}</p>`);
    }
  });

  it('never makes an element of HTML someone typed', () => {
    for (const t of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '**<svg onload=alert(1)>**', '`</code><script>`', '# <iframe src="https://x.example">', '- <a href="javascript:alert(1)">x</a>', '```\n</pre><script>\n```']) {
      const out = html(t);
      expect(out, t).not.toMatch(/<(script|img|svg|iframe)/);
      expect(out, t).not.toMatch(/<a href="javascript/);
    }
    expect(inner('&lt;b&gt;')).toBe('<p>&amp;lt;b&amp;gt;</p>');
  });

  it('links only to https:// addresses that are what they say', () => {
    const a = (words: string) => `<a href="https://radd.co.ke/a" title="https://radd.co.ke/a" target="_blank" rel="noopener noreferrer nofollow"><bdi>${words}</bdi></a>`;
    const site = '<bdi class="article-site"> (radd.co.ke)</bdi>';
    expect(inner('[our site](https://radd.co.ke/a)')).toBe(`<p>${a('our site')}${site}</p>`);
    expect(inner('See https://radd.co.ke/a.')).toBe(`<p>See ${a('https://radd.co.ke/a')}.</p>`);
    expect(inner('[https://radd.co.ke/a](https://radd.co.ke/a)')).toBe(`<p>${a('https://radd.co.ke/a')}</p>`);
    expect(inner('**[radd.co.ke](https://radd.co.ke/a)**')).toBe(`<p><strong>${a('radd.co.ke')}${site}</strong></p>`);
    for (const t of [
      '[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](http://radd.co.ke)', '[x](//radd.co.ke)', '[x](https://radd.co.ke@evil.example)', '[x](https://localhost)', '[x](JAVASCRIPT:alert(1))',
      '[x](https://radd.co.ke" onclick="alert(1))', '[x]( https://radd.co.ke)',
    ]) expect(articleBlocks(t).flatMap((b) => ('parts' in b ? b.parts : [])).filter((p) => p.kind === 'link' && p.text === 'x'), t).toEqual([]);
  });

  it('always shows the site a link opens, whatever its words look like (review, Low 1)', () => {
    const invisible = ['\u200C', '\u200D', '\u034F', '\uFE0F', '\u{E0001}'].map((c) => `radd${c}.co${c}.ke`);
    for (const label of ['radd.co.ke', 'https://radd.co.ke', 'www.radd.co.ke', 'radd.co.ke/pay', 'radd.co.ke.', '(radd.co.ke)', 'radd.co.ke:443', 'Sign in at https://radd.co.ke', 'evil.example or radd.co.ke',
      'info@radd.co.ke', 'RADD．co．ke', 'radd。co。ke', 'рadd.co.ke', '192.168.1.1', 'http://radd.co.ke', ...invisible, 'radd·co·ke', 'radd\uA4F8co\uA4F8ke', 'radd\u2027co\u2027ke', 'our site (radd.co.ke)',
      'our site', 'Version 2.10', 'evil.example', 'https://evil.example', 'https://evil.example/x ', 'https://evil.example/x\u200C']) {
      expect(inlineParts(`[${label}](https://evil.example/x)`), label).toEqual([{ kind: 'link', text: label, href: 'https://evil.example/x', site: 'evil.example' }]);
    }
    expect(inlineParts('[https://evil.example/x](https://evil.example/x)')).toEqual([{ kind: 'link', text: 'https://evil.example/x', href: 'https://evil.example/x', site: null }]);
    // Letters of another alphabet in the address itself: shown as the browser asks for it, written out or not.
    const cyrillic = 'https://р\u0430dd.co.ke/x';
    for (const t of [`[radd](${cyrillic})`, `[${cyrillic}](${cyrillic})`, cyrillic]) {
      const [p] = inlineParts(t);
      expect(p, t).toMatchObject({ kind: 'link', site: expect.stringMatching(/^xn--[a-z0-9-]+\.co\.ke$/) });
    }
    expect(inlineParts('[x](https://evil.example:8443/x)')).toMatchObject([{ site: 'evil.example:8443' }]);
  });

  it('reads fifty thousand awkward characters quickly', () => {
    const many = (s: string) => s.repeat(Math.ceil(50_000 / s.length)).slice(0, 50_000);
    const cases = [many('*'), many('**a '), many('['), `${many('[')}](`, many('[a]('), many('`a'), many('* '), many('# '), many('- x\n'), many('\n'), `https://${many('.')}a`, many('https://'), many('[a](https://x.example)'), many('**a**'), `${many('*a')}*`, `#${many(' ')}`, many('```\n')];
    for (const c of cases) {
      const from = performance.now();
      articleBlocks(c);
      expect(performance.now() - from, c.slice(0, 20)).toBeLessThan(1500);
    }
    expect(textParts('https://radd.co.ke/a).').map((p) => p.text)).toEqual(['https://radd.co.ke/a', ').']);
  });
});

describe('an address typed as it is', () => {
  const site = (t: string) => inlineParts(t).flatMap((p) => (p.kind === 'link' ? [p.site] : []));
  it('shows its real site when it reads as another', () => {
    expect(site('https://evil.example\\@radd.co.ke/pay')).toEqual(['evil.example']);
    expect(site('https://radd.co.ke%2Eevil.example/pay')).toEqual(['radd.co.ke.evil.example']);
    expect(site('https://radd.co.ke/pay?a=1')).toEqual([null]);
    expect(site('https://RADD.co.ke')).toEqual([null]);
  });
});

describe('writing', () => {
  it('puts a mark where the selection is', () => {
    expect(applyMark('make this bold', 5, 9, 'bold')).toEqual({ text: 'make **this** bold', start: 7, end: 11 });
    expect(applyMark('', 0, 0, 'bold')).toEqual({ text: '**important**', start: 2, end: 11 });
    const link = applyMark('see here', 4, 8, 'link');
    expect(link.text).toBe('see [here](https://)');
    expect(link.text.slice(0, link.start)).toBe('see [here](https://');
    expect(applyMark('a\nb', 0, 3, 'list').text).toBe('- a\n- b');
    expect(applyMark('Do:\none\ntwo', 5, 9, 'steps').text).toBe('Do:\n\n1. one\n2. two');
    expect(applyMark('- a\nb', 5, 5, 'list').text).toBe('- a\n- b');
    expect(applyMark('Title\nrest', 2, 2, 'heading').text).toBe('## Title\nrest');
    expect(insertAt('Dear , hi', 5, 5, '{{client.name}}')).toEqual({ text: 'Dear {{client.name}}, hi', at: 20 });
  });

  it('sees a name still to be filled in', () => {
    expect(unfilled('Dear {{client.name}}')).toBe('{{client.name}}');
    expect(unfilled('Dear {{name}} {client.name}')).toBeNull();
  });

  it('says in one sentence what is published', () => {
    const a = (status: 'published' | 'draft', audience: 'staff' | 'clients', unpublished = false) => ({ status, audience, unpublished });
    expect(articleSummary([])).toBe('Nothing is published yet.');
    expect(articleSummary([a('published', 'staff')])).toBe('One article is published, for staff.');
    expect(articleSummary([a('published', 'staff'), a('published', 'clients', true), a('published', 'clients'), a('draft', 'staff')])).toBe('Three articles are published: one for staff and two for clients. One has changes not published yet.');
  });
});

describe('Reads', () => {
  it('draws the most opened first, on one scale, and counts what it leaves out', () => {
    const art = (id: string, weeks: number[]) => ({ id, title: id, weeks });
    const l = layoutReads([art('a', [0, 1, 1]), art('b', [10, 0, 0]), art('c', [0, 0, 0]), art('d', [0, 4, 0])], { rows: 2, height: 20 });
    expect([l.total, l.hidden, l.peak, l.rows.map((r) => [r.id, r.total])]).toEqual([16, 1, 10, [['b', 10], ['d', 4]]]);
    expect(l.rows[1]!.bars.map((b) => b.h)).toEqual([0, 8, 0]);
    expect(l.rows[0]!.bars.every((b) => b.x >= 0 && b.x < 100)).toBe(true);
    expect(layoutReads([art('a', [100, 1])], { rows: 6, height: 20 }).rows[0]!.bars.map((b) => b.h)).toEqual([20, 3]);
    expect(layoutReads([], { rows: 6, height: 20 })).toMatchObject({ rows: [], total: 0, hidden: 0 });
  });
});

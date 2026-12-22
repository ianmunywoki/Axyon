import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AXYON_BLUE, DOT_SIZES, DOT_SPACINGS, dotVars, lookVars } from '@/lib/brand';
import { TAX_LIMITS, certificateCovers } from '@/lib/people';

// Company look (the dots' size and spacing, the save bar at the bottom) and the pay form's tax details.

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const look = { actionColor: '#26399B', primaryColor: '#26399B', neutralColor: '#E7E3DA', warmth: 30 };

describe('the dots, sized and spaced', () => {
  it('medium and normal are the look Axyon started with', () => {
    expect(dotVars('medium', 'normal')).toEqual({ '--dot-r': '1.3px', '--dot-fade': '1.7px', '--dot-gap': '11px' });
    expect(dotVars()).toEqual(dotVars('medium', 'normal'));
  });

  it('each size and spacing has its own figures, in order', () => {
    expect(Object.keys(DOT_SIZES)).toEqual(['small', 'medium', 'large']);
    expect(Object.keys(DOT_SPACINGS)).toEqual(['tight', 'normal', 'airy']);
    expect(DOT_SIZES.small.r).toBeLessThan(DOT_SIZES.medium.r);
    expect(DOT_SIZES.medium.r).toBeLessThan(DOT_SIZES.large.r);
    expect(DOT_SPACINGS.tight).toBeLessThan(DOT_SPACINGS.normal);
    expect(DOT_SPACINGS.normal).toBeLessThan(DOT_SPACINGS.airy);
    // A dot always fits its grid with room to spare, even the largest in the tightest.
    expect(DOT_SIZES.large.fade * 2).toBeLessThan(DOT_SPACINGS.tight);
    expect(dotVars('large', 'airy')).toEqual({ '--dot-r': '1.9px', '--dot-fade': '2.3px', '--dot-gap': '16px' });
    expect(dotVars('small', 'tight')).toEqual({ '--dot-r': '1px', '--dot-fade': '1.4px', '--dot-gap': '8px' });
  });

  it('anything else falls back to medium and normal: nothing from the server reaches the CSS as written', () => {
    expect(dotVars('huge', '11px; background: url(x)')).toEqual(dotVars('medium', 'normal'));
    expect(dotVars('constructor', 'toString')).toEqual(dotVars('medium', 'normal'));
  });

  it('the whole app gets them with the look, beside the dot colour', () => {
    const vars = lookVars({ ...look, patternTone: 'axyon', patternDotSize: 'large', patternSpacing: 'tight' });
    expect(vars).toMatchObject({ '--dots': AXYON_BLUE, '--dot-r': '1.9px', '--dot-gap': '8px', '--action': '#26399B' });
    expect(lookVars(look)).toMatchObject({ '--dot-r': '1.3px', '--dot-gap': '11px' });
  });

  it('the backdrop draws from the variables, with today’s figures when none is set', () => {
    const css = read('app/globals.css');
    expect(css).toContain('radial-gradient(circle, var(--dots, var(--brand)) var(--dot-r, 1.3px), transparent var(--dot-fade, 1.7px))');
    expect(css).toContain('background-size: var(--dot-gap, 11px) var(--dot-gap, 11px)');
  });
});

describe('Company look: the save bar', () => {
  const page = read('app/c/[companyId]/settings/look/page.tsx');
  const css = read('app/look.css');

  it('“Save look” is at the bottom of the form, not in the page’s header', () => {
    const header = page.slice(page.indexOf('<header'), page.indexOf('</header>'));
    expect(header).not.toContain('Save look');
    expect(page.indexOf('look-savebar')).toBeGreaterThan(page.indexOf('LIVE PREVIEW'));
    expect(page.match(/Save look/g)).toHaveLength(1);
    // Its companion, and what saving said, are in the same bar.
    const bar = page.slice(page.indexOf('<div className="look-savebar"'));
    expect(bar).toContain('Undo changes');
    expect(bar).toContain('role="status"');
    expect(bar).toContain("data-dirty={dirty ? 'true' : 'false'}");
  });

  it('only the owner or the brand manager gets the bar and the controls', () => {
    expect(page).toContain("const admin = can('brand:edit');");
    expect(page).toMatch(/\{admin && \(\s*<div className="look-savebar"/);
    expect(page).toContain('<fieldset disabled={!admin}');
  });

  it('stays at the bottom of the window only while there are unsaved changes, without motion when asked', () => {
    expect(css).toMatch(/\.look-savebar\[data-dirty='true'\] \{[^}]*position: sticky;[^}]*bottom: 16px;/);
    expect(css.slice(css.indexOf('.look-savebar {'), css.indexOf('.look-savebar-note'))).not.toContain('sticky');
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.look-savebar\[data-dirty='true'\] \{ animation: none; \}/);
    expect(css).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\)/);
    expect(css).toMatch(/@media print \{ \.look-savebar \{ display: none; \} \}/);
  });

  it('offers the three sizes and the three spacings, sends both, and shows them in the preview', () => {
    for (const word of ["['small', 'Small']", "['medium', 'Medium']", "['large', 'Large']", "['tight', 'Tight']", "['normal', 'Normal']", "['airy', 'Airy']"]) expect(page).toContain(word);
    expect(page).toContain('patternDotSize: draft.patternDotSize, patternSpacing: draft.patternSpacing');
    expect(page).toContain('...dotVars(draft.patternDotSize, draft.patternSpacing)');
  });
});

describe('tax details on someone’s pay', () => {
  it('a certificate counts for a month only if it is valid to the month’s last day', () => {
    expect(certificateCovers('2026-12-31', '2026-12')).toBe(true);
    expect(certificateCovers('2027-06-30', '2026-12')).toBe(true);
    expect(certificateCovers('2026-12-30', '2026-12')).toBe(false);
    expect(certificateCovers('2026-12-15', '2026-12')).toBe(false);
    expect(certificateCovers('2028-02-28', '2028-02')).toBe(false); // a leap year: the 29th is the last day
    expect(certificateCovers('2028-02-29', '2028-02')).toBe(true);
  });

  it('the hints carry the limits of the rule pack', () => {
    expect(TAX_LIMITS).toEqual({ postRetirementMedical: 1_500_000, mortgageInterest: 3_000_000, disabilityExemption: 15_000_000 });
  });

  it('the pay form sends every tax detail, and says the second-job rule is still to be confirmed', () => {
    const form = read('components/PayForm.tsx');
    for (const field of ['resident, employmentType: job', 'disabilityCertificate:', 'postRetirementMedical:', 'mortgageInterest:', 'reliefNote:']) expect(form).toContain(field);
    expect(form).toContain('An accountant is still to confirm this rule.');
    expect(form).toContain('Axyon does not take them from pay');
  });

  it('Home’s calendar names the housing levy on its own day', () => {
    const home = read('app/c/[companyId]/page.tsx');
    expect(home).toContain("i.kind === 'housing_levy'");
    expect(home).toContain("'PAYE, SHIF, NSSF, NITA'");
  });
});

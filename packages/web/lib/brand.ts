/** Colour checks shared by Company look and the shell (same rules as the API). */

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

export const contrastOnWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

export function readableShade(hex: string): string {
  let [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  let out = hex.toUpperCase();
  for (let i = 0; i < 40 && contrastOnWhite(out) < 4.5; i++) {
    r = Math.round(r * 0.92);
    g = Math.round(g * 0.92);
    b = Math.round(b * 0.92);
    out = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  }
  return out;
}

/** The CSS variables the whole app reads. */
/** Axyon's own blue: the logo's colour, and the dots behind every page unless a company picks its own. */
export const AXYON_BLUE = '#2D4BD8';

/** The dots behind every page: each size's radius and soft edge, and each spacing's grid, in pixels. Medium and normal are the look Axyon started with. */
export const DOT_SIZES = { small: { r: 1, fade: 1.4 }, medium: { r: 1.3, fade: 1.7 }, large: { r: 1.9, fade: 2.3 } } as const;
export const DOT_SPACINGS = { tight: 8, normal: 11, airy: 16 } as const;
export type DotSize = keyof typeof DOT_SIZES;
export type DotSpacing = keyof typeof DOT_SPACINGS;

/** The CSS variables that draw the dots at a size and spacing. Anything unknown falls back to medium and normal. */
export function dotVars(size?: string, spacing?: string): Record<string, string> {
  const s = DOT_SIZES[(size && Object.hasOwn(DOT_SIZES, size) ? size : 'medium') as DotSize];
  const gap = DOT_SPACINGS[(spacing && Object.hasOwn(DOT_SPACINGS, spacing) ? spacing : 'normal') as DotSpacing];
  return { '--dot-r': `${s.r}px`, '--dot-fade': `${s.fade}px`, '--dot-gap': `${gap}px` };
}

export function lookVars(look: { actionColor: string; primaryColor: string; neutralColor: string; warmth: number; patternTone?: 'axyon' | 'brand'; patternDotSize?: string; patternSpacing?: string }): Record<string, string> {
  return {
    '--action': look.actionColor,
    '--brand': look.primaryColor,
    '--dots': look.patternTone === 'brand' ? look.primaryColor : AXYON_BLUE,
    ...dotVars(look.patternDotSize, look.patternSpacing),
    '--neutral': look.neutralColor,
    '--warmth-pct': `${Math.round(look.warmth * 0.3)}%`,
  };
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter((w) => w && !/^(ltd|limited|plc|llc|inc)\.?$/i.test(w))
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}

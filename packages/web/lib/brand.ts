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

export function lookVars(look: { actionColor: string; primaryColor: string; neutralColor: string; warmth: number; patternTone?: 'axyon' | 'brand' }): Record<string, string> {
  return {
    '--action': look.actionColor,
    '--brand': look.primaryColor,
    '--dots': look.patternTone === 'brand' ? look.primaryColor : AXYON_BLUE,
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

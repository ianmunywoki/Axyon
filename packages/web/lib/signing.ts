// The page behind a signing link: what the API sends, and a drawn signature as points in a box of 1000 by 300.

export interface SigningOpen { company: string; to: string; draft: boolean; canSend: boolean; code: { until: string; unsent: boolean } | null; actionColor: string | null }
export interface SigningPage {
  title: string; sender: string; message: string | null; name: string; forName: string; bytes: number; until: string; passUntil: string;
  others: { name: string; state: 'waiting' | 'signed' | 'declined' }[];
  consent: { version: number; body: string };
}

export type Point = [number, number];
export type Strokes = Point[][];
export const PAD = { width: 1000, height: 300 };
/** The database takes 200 strokes and 2,000 points. */
const MOST_STROKES = 200;
const MOST_POINTS = 2000;
/** Closer than this to the last point adds nothing that shows. */
const STEP = 5;

/** Where a finger is on the pad, whatever size it is drawn at. Outside it counts as at its edge. */
export function padPoint(x: number, y: number, box: { left: number; top: number; width: number; height: number }): Point {
  const to = (v: number, from: number, size: number, max: number) => Math.max(0, Math.min(max, Math.round(((v - from) / (size || 1)) * max)));
  return [to(x, box.left, box.width, PAD.width), to(y, box.top, box.height, PAD.height)];
}

/** The drawing with one more point. The same drawing when there is no room, or the point is where the last one was. */
export function addPoint(strokes: Strokes, p: Point, starts: boolean): Strokes {
  const points = strokes.reduce((n, s) => n + s.length, 0);
  if (points >= MOST_POINTS || (starts && strokes.length >= MOST_STROKES)) return strokes;
  if (starts || strokes.length === 0) return [...strokes, [p]];
  const stroke = strokes[strokes.length - 1]!;
  const last = stroke[stroke.length - 1]!;
  if (Math.hypot(p[0] - last[0], p[1] - last[1]) < STEP) return strokes;
  return [...strokes.slice(0, -1), [...stroke, p]];
}

/** Enough to be a signature and not a dot: the API's own rule (strokesOk). */
export function drawnEnough(strokes: Strokes): boolean {
  const all = strokes.flat();
  if (all.length < 2) return false;
  const span = (i: 0 | 1) => Math.max(...all.map((p) => p[i])) - Math.min(...all.map((p) => p[i]));
  return span(0) >= 40 || span(1) >= 20;
}

/** The drawing as the lines of an SVG path. */
export const strokePath = (strokes: Strokes) => strokes.map((s) => `M${s.map((p) => p.join(' ')).join('L')}${s.length === 1 ? 'h1' : ''}`).join('');

/** The fingerprint of the very bytes this browser was sent, worked out here: what is signed is what was opened. */
export async function fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

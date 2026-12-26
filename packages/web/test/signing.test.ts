import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { addPoint, drawnEnough, fingerprint, padPoint, strokePath, type Strokes } from '../lib/signing';

describe('a drawn signature', () => {
  it('is points in a box of its own size, whatever the screen’s', () => {
    const box = { left: 10, top: 20, width: 500, height: 150 };
    expect(padPoint(10, 20, box)).toEqual([0, 0]);
    expect(padPoint(260, 95, box)).toEqual([500, 150]);
    expect(padPoint(-50, 900, box)).toEqual([0, 300]);
    expect(padPoint(5, 5, { left: 0, top: 0, width: 0, height: 0 }).every(Number.isInteger)).toBe(true);
  });

  it('drops points that add nothing, and never holds more than the server takes', () => {
    let s: Strokes = addPoint([], [10, 10], true);
    expect(addPoint(s, [12, 12], false)).toBe(s);
    s = addPoint(s, [40, 10], false);
    s = addPoint(s, [500, 200], true);
    expect(s).toEqual([[[10, 10], [40, 10]], [[500, 200]]]);
    let long: Strokes = [];
    for (let i = 0; i < 5000; i++) long = addPoint(long, [(i * 7) % 1000, (i * 11) % 300], i % 4 === 0);
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.flat().length).toBeLessThanOrEqual(2000);
  });

  it('is more than a dot, and drawn as lines', () => {
    expect([[], [[[5, 5]]], [[[5, 5], [20, 9]]]].map((s) => drawnEnough(s as Strokes))).toEqual([false, false, false]);
    expect(drawnEnough([[[5, 5], [60, 9]]])).toBe(true);
    expect(strokePath([[[1, 2], [3, 4]], [[5, 6]]])).toBe('M1 2L3 4M5 6h1');
  });
});

it('the fingerprint is of the bytes as they came', async () => {
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
  expect(await fingerprint(bytes.subarray(1))).toBe(createHash('sha256').update(bytes.subarray(1)).digest('hex'));
});

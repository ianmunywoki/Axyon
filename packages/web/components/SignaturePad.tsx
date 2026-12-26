'use client';

import { useRef } from 'react';
import { addPoint, PAD, padPoint, strokePath, type Strokes } from '@/lib/signing';

/** A box to draw a signature in, with a finger, a pen or a mouse. Kept as points, never as a picture. */
export function SignaturePad({ strokes, onChange }: { strokes: Strokes; onChange: (next: Strokes) => void }) {
  const drawing = useRef(false);
  // Moves come faster than the page draws: the newest drawing is kept here.
  const now = useRef(strokes);
  now.current = strokes;
  const add = (e: React.PointerEvent<SVGSVGElement>, starts: boolean) => {
    const next = addPoint(now.current, padPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect()), starts);
    if (next !== now.current) { now.current = next; onChange(next); }
  };
  const stop = () => { drawing.current = false; };
  return (
    <svg
      className="sign-pad" viewBox={`0 0 ${PAD.width} ${PAD.height}`} role="img" aria-label={strokes.length ? 'Your drawn signature' : 'A box to draw your signature in'}
      onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); drawing.current = true; add(e, true); }}
      onPointerMove={(e) => { if (drawing.current) add(e, false); }}
      onPointerUp={stop} onPointerCancel={stop}
    >
      <line x1="60" x2="940" y1="232" y2="232" className="sign-pad-line" />
      <path d={strokePath(strokes)} className="sign-pad-ink" />
    </svg>
  );
}

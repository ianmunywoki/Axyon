'use client';

import { Pause, Play } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isHeldStill, setHeldStill } from '@/lib/authMotion';

/**
 * Pause and play for the picture behind sign-in (WCAG 2.2.2: motion that starts by itself and goes on
 * can be stopped). It needs a script, so the server doesn't send it, and there is nothing to pause
 * where the device already asks for less motion.
 */
export function MotionToggle() {
  const [state, setState] = useState<'none' | 'moving' | 'still'>('none');

  useEffect(() => {
    const less = window.matchMedia('(prefers-reduced-motion: reduce)');
    const read = () => setState(less.matches ? 'none' : isHeldStill() ? 'still' : 'moving');
    read();
    less.addEventListener('change', read);
    return () => less.removeEventListener('change', read);
  }, []);

  if (state === 'none') return null;
  const moving = state === 'moving';
  const name = moving ? 'Pause the animation' : 'Play the animation';
  const Icon = moving ? Pause : Play;
  return (
    <button
      type="button"
      className="auth-motion-toggle"
      aria-label={name}
      title={name}
      onClick={(e) => {
        setHeldStill(e.currentTarget.closest<HTMLElement>('.auth')!, moving);
        setState(moving ? 'still' : 'moving');
      }}
    >
      <Icon size={14} aria-hidden />
    </button>
  );
}

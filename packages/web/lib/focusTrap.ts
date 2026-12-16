/**
 * Keyboard rules for a small dialog that keeps focus inside it (the "About Axyon" popover).
 * Plain functions, so they can be tested without a browser.
 */

/** What the dialog does with a key: close on Escape, keep Tab inside, otherwise nothing. */
export function dialogKey(key: string): 'close' | 'tab' | null {
  if (key === 'Escape' || key === 'Esc') return 'close';
  if (key === 'Tab') return 'tab';
  return null;
}

/**
 * Where Tab goes when it would leave the dialog. `current` is the index of the focused element
 * among the dialog's `count` focusable elements, or -1 when the dialog itself has focus.
 * Returns the index to focus instead, or null to let the browser move as usual.
 */
export function trapTab(count: number, current: number, back: boolean): number | null {
  if (count === 0) return -1; // nothing to move to: stay on the dialog
  if (back) return current <= 0 ? count - 1 : null;
  return current === count - 1 ? 0 : null;
}

/** The elements a keyboard can reach inside `root`, in order. */
export const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

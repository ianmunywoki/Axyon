/**
 * Something on screen that leaving would lose for good: a new set of recovery codes not yet saved,
 * which can't be shown again (review of 34d7183, L12). While a page holds itself:
 * - the command bar's one-key shortcuts ("/", "G then …", "N then …") are off, and opening a page
 *   from the command bar asks first (`pageHeld`, `confirmLeave`);
 * - the browser's Back button asks first (`guardBack`).
 * Reloading, closing the tab and links are asked about by the page itself (beforeunload, clicks).
 */

const holds = new Map<number, string>();
let next = 0;

/** Hold the page with this question; returns the release. */
export function holdPage(question: string): () => void {
  const id = ++next;
  holds.set(id, question);
  return () => void holds.delete(id);
}

/** Whether anything on the page would be lost by leaving it. */
export function pageHeld(): boolean {
  return holds.size > 0;
}

/** Before moving to another page in the app: true to go on (nothing held, or the person said so). */
export function confirmLeave(ask: (question: string) => boolean = (q) => window.confirm(q)): boolean {
  const question = [...holds.values()].pop();
  return question === undefined || ask(question);
}

/** The parts of the browser the Back guard uses (a stand-in in tests). */
export interface BackGuardWindow {
  history: Pick<History, 'pushState' | 'back' | 'state'>;
  addEventListener(type: 'popstate', fn: () => void): void;
  removeEventListener(type: 'popstate', fn: () => void): void;
  confirm(question: string): boolean;
}

let marks = 0;
/** An extra entry left by a guard just released, about to be taken away (unless a new guard takes it over). */
let dropping: { mark: string; timer: ReturnType<typeof setTimeout> } | null = null;

const markOf = (win: BackGuardWindow) => (win.history.state as { axyonHold?: unknown } | null)?.axyonHold;

/**
 * Ask before the Back button leaves this page. An extra history entry for the same address is added,
 * so Back first lands on this same page, where the question is asked. Staying puts the entry back;
 * leaving goes on back (calling `onLeave` first, so the page can drop its own reload warning).
 * The release takes the extra entry away again if the person is still on it, so a later Back goes
 * where they expect: just after, so that a guard started straight away (a box ticked and unticked,
 * or React running an effect twice in development) takes the same entry over instead of racing it.
 * Next.js copies its own state onto the entry, so it restores this page as it is.
 */
export function guardBack(question: string, onLeave?: () => void, win: BackGuardWindow = window): () => void {
  let mark: string;
  if (dropping && markOf(win) === dropping.mark) {
    clearTimeout(dropping.timer);
    mark = dropping.mark;
  } else {
    mark = `axyon-hold-${++marks}`;
    win.history.pushState({ axyonHold: mark }, '');
  }
  if (dropping) clearTimeout(dropping.timer);
  dropping = null;
  const ours = () => markOf(win) === mark;
  let active = true;
  const onPop = () => {
    if (!active || ours()) return;
    if (win.confirm(question)) {
      active = false;
      win.removeEventListener('popstate', onPop);
      onLeave?.();
      win.history.back();
    } else {
      win.history.pushState({ axyonHold: mark }, '');
    }
  };
  win.addEventListener('popstate', onPop);
  return () => {
    if (!active) return;
    active = false;
    win.removeEventListener('popstate', onPop);
    if (!ours()) return;
    const timer = setTimeout(() => {
      if (dropping?.mark !== mark) return;
      dropping = null;
      if (ours()) win.history.back();
    }, 0);
    dropping = { mark, timer };
  };
}

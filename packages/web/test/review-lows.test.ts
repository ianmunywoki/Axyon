import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmLeave, guardBack, holdPage, pageHeld, type BackGuardWindow } from '../lib/leaveGuard';
import { serializeRecents, stripOldRecents } from '../lib/recents';
import { securityPage, wrongCodesSentence } from '../lib/signInNotice';

// The web side of the Low findings batched for Gate 1: the session's end arriving from another tab
// and old recents rewritten (review of pull request 19, N6); new recovery codes guarded against the
// command bar and the Back button (review of 34d7183, L12); the wrong-codes notice (L15).

/** Stored items are the object's own keys, as in a browser's localStorage. */
function fakeStorage(items: Record<string, string>) {
  const storage: Record<string, string> = { ...items };
  Object.defineProperties(storage, {
    getItem: { value: (k: string) => (Object.hasOwn(storage, k) ? storage[k] : null) },
    setItem: { value: (k: string, v: string) => void (storage[k] = v) },
    removeItem: { value: (k: string) => void delete storage[k] },
  });
  return storage as Record<string, string> & Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}

describe('the end of a session, heard from another tab (N6)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** A storage event as the browser delivers it to the other tabs of the site. */
  const storageEvent = (key: string | null, newValue: string | null) => Object.assign(new Event('storage'), { key, newValue });

  it('tells this tab when another tab signs out or finds the session gone, and ignores everything else', async () => {
    const win = new EventTarget();
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', fakeStorage({}));
    const { onSessionEnd } = await import('../lib/session');
    const heard: [string, boolean][] = [];
    const stop = onSessionEnd((why, elsewhere) => heard.push([why, elsewhere]));

    win.dispatchEvent(storageEvent('axyon.session.signal', JSON.stringify({ why: 'signed-out', at: 1 })));
    // The other tab removes the signal straight after writing it: that change is not a new end.
    win.dispatchEvent(storageEvent('axyon.session.signal', null));
    win.dispatchEvent(storageEvent('axyon.session.signal', JSON.stringify({ why: 'ended', at: 2 })));
    // Not ours, not readable, or not a way a session ends.
    win.dispatchEvent(storageEvent('axyon.recent.c1', JSON.stringify({ why: 'signed-out' })));
    win.dispatchEvent(storageEvent('axyon.session.signal', 'not json'));
    win.dispatchEvent(storageEvent('axyon.session.signal', JSON.stringify({ why: 'hello' })));
    win.dispatchEvent(storageEvent(null, null)); // storage cleared altogether
    expect(heard).toEqual([['signed-out', true], ['ended', true]]);

    // Once stopped, nothing more is heard.
    stop();
    win.dispatchEvent(storageEvent('axyon.session.signal', JSON.stringify({ why: 'signed-out', at: 3 })));
    expect(heard).toHaveLength(2);
  });

  it('listens once however many parts of the page ask, and every one of them hears', async () => {
    const win = new EventTarget();
    const added = vi.spyOn(win, 'addEventListener');
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', fakeStorage({}));
    const { onSessionEnd } = await import('../lib/session');
    const heard: string[] = [];
    onSessionEnd(() => heard.push('command bar'));
    onSessionEnd(() => {
      throw new Error('one listener failing');
    });
    onSessionEnd(() => heard.push('shell'));
    expect(added).toHaveBeenCalledTimes(1);
    win.dispatchEvent(storageEvent('axyon.session.signal', JSON.stringify({ why: 'ended' })));
    expect(heard).toEqual(['command bar', 'shell']);
  });
});

describe('old recents are rewritten without names (N6)', () => {
  it('keeps kind and id only, for whoever wrote them, and removes what can’t be read', () => {
    const fresh = serializeRecents('u2', [{ kind: 'bill', id: 'b1' }]);
    const storage = fakeStorage({
      'axyon.recent.c1': JSON.stringify({
        by: 'u1',
        items: [
          { kind: 'client', id: 'c1', label: 'Kilima Logistics', detail: 'CL-26-0001 · P051400001A · KES 120,000.00 owed', href: '/c/x/clients/c1' },
          { kind: 'invoice', id: 'i1', label: 'INV-2026-0014', detail: 'Kilima · KES 58,000.00 · 3 days late' },
        ],
      }),
      'axyon.recent.c2': '{"label": "Jua Solar", broken',
      'axyon.recent.c3': JSON.stringify({ items: [{ kind: 'client', id: 'c9', label: 'No owner' }] }),
      'axyon.recent.c4': fresh,
      'axyon.draft.invoice.c1': '{"label":"a draft keeps its words"}',
      'axyon.shortcuts': 'off',
    });
    stripOldRecents(storage);

    expect(JSON.parse(storage['axyon.recent.c1']!)).toEqual({ by: 'u1', items: [{ kind: 'client', id: 'c1' }, { kind: 'invoice', id: 'i1' }] });
    expect(storage).not.toHaveProperty('axyon.recent.c2');
    expect(storage).not.toHaveProperty('axyon.recent.c3');
    expect(storage['axyon.recent.c4']).toBe(fresh);
    // Only recents are touched.
    expect(storage['axyon.draft.invoice.c1']).toBe('{"label":"a draft keeps its words"}');
    expect(storage['axyon.shortcuts']).toBe('off');
    const recents = Object.keys(storage).filter((k) => k.startsWith('axyon.recent.')).map((k) => storage[k]).join('');
    for (const word of ['Kilima', 'P051400001A', 'KES', 'INV-', 'label', 'detail', 'href']) expect(recents).not.toContain(word);

    // A second pass changes nothing.
    const before = { ...storage };
    stripOldRecents(storage);
    expect({ ...storage }).toEqual(before);
  });
});

describe('new recovery codes can’t be lost by the command bar (L12)', () => {
  it('holds the page while the codes are unsaved, and asks before the command bar leaves it', () => {
    expect(pageHeld()).toBe(false);
    const asked: string[] = [];
    const say = (answer: boolean) => (q: string) => (asked.push(q), answer);
    expect(confirmLeave(say(false))).toBe(true);
    expect(asked).toEqual([]);

    const release = holdPage('Leave without saving your recovery codes?');
    expect(pageHeld()).toBe(true);
    expect(confirmLeave(say(false))).toBe(false);
    expect(confirmLeave(say(true))).toBe(true);
    expect(asked).toEqual(['Leave without saving your recovery codes?', 'Leave without saving your recovery codes?']);
    release();
    release(); // twice is harmless
    expect(pageHeld()).toBe(false);
    expect(confirmLeave(say(false))).toBe(true);
  });
});

describe('new recovery codes can’t be lost by the Back button (L12)', () => {
  /** A browser's history for one tab: the page before, then the page showing the codes. */
  function browser(answers: boolean[] = []) {
    const entries: unknown[] = [{ page: 'before' }, { page: 'codes' }];
    let at = 1;
    const listeners = new Set<() => void>();
    const asked: string[] = [];
    const win: BackGuardWindow = {
      history: {
        get state() {
          return entries[at];
        },
        pushState(state: unknown) {
          entries.splice(at + 1);
          entries.push(state);
          at = entries.length - 1;
        },
        back() {
          if (at === 0) return;
          at -= 1;
          for (const fn of [...listeners]) fn();
        },
      },
      addEventListener: (_type, fn) => void listeners.add(fn),
      removeEventListener: (_type, fn) => void listeners.delete(fn),
      confirm: (q) => (asked.push(q), answers.shift() ?? false),
    };
    return {
      win,
      asked,
      page: () => (entries[at] as { page?: string; axyonHold?: string }).page ?? 'codes (again)',
      length: () => entries.length,
      pressBack: () => win.history.back(),
      listening: () => listeners.size,
    };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('asks when Back is pressed; staying keeps the codes on screen, leaving goes back', async () => {
    const b = browser([false, true]);
    const left = vi.fn();
    const release = guardBack('Leave without saving?', left, b.win);
    expect(b.length()).toBe(3);

    b.pressBack();
    expect(b.asked).toEqual(['Leave without saving?']);
    expect(b.page()).toBe('codes (again)');
    expect(left).not.toHaveBeenCalled();

    b.pressBack();
    expect(b.asked).toHaveLength(2);
    expect(left).toHaveBeenCalledOnce();
    expect(b.page()).toBe('before');
    expect(b.listening()).toBe(0);
    release();
    await tick();
    expect(b.page()).toBe('before');
  });

  it('takes its extra entry away once the codes are saved, without asking', async () => {
    const b = browser();
    const release = guardBack('Leave without saving?', undefined, b.win);
    release();
    await tick();
    expect(b.page()).toBe('codes');
    expect(b.asked).toEqual([]);
    expect(b.listening()).toBe(0);
  });

  it('hands its entry to a guard started straight after, instead of adding another', async () => {
    const b = browser([false]);
    guardBack('Leave without saving?', undefined, b.win)();
    const release = guardBack('Leave without saving?', undefined, b.win);
    await tick();
    expect(b.length()).toBe(3);
    b.pressBack();
    expect(b.asked).toHaveLength(1);
    expect(b.page()).toBe('codes (again)');
    release();
    await tick();
    expect(b.page()).toBe('codes');
  });

  it('leaves history alone when the page was left another way', async () => {
    const b = browser();
    const release = guardBack('Leave without saving?', undefined, b.win);
    b.win.history.pushState({ page: 'elsewhere' }, ''); // a confirmed link or command bar jump
    release();
    await tick();
    expect(b.page()).toBe('elsewhere');
    expect(b.asked).toEqual([]);
  });
});

describe('the wrong-codes notice after sign-in (L15)', () => {
  it('says how many and how often sign-in was paused, in plain words', () => {
    expect(wrongCodesSentence({ wrongCodes: 1, pauses: 0 })).toBe('Since you last signed in, one wrong code was entered for your account.');
    expect(wrongCodesSentence({ wrongCodes: 4, pauses: 0 })).toBe('Since you last signed in, 4 wrong codes were entered for your account.');
    expect(wrongCodesSentence({ wrongCodes: 5, pauses: 1 })).toBe('Since you last signed in, 5 wrong codes were entered for your account, and sign-in was paused once.');
    expect(wrongCodesSentence({ wrongCodes: 12, pauses: 2 })).toBe('Since you last signed in, 12 wrong codes were entered for your account, and sign-in was paused 2 times.');
  });

  it('sends a change of password to Sign-in and security', () => {
    expect(securityPage([{ id: 'c1' }, { id: 'c2' }])).toBe('/c/c1/settings/security');
    expect(securityPage([])).toBe('/');
  });
});

'use client';

import { CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CHARACTER_SHORTCUTS, characterShortcutsOn, commandBarShortcut, setCharacterShortcuts } from '@/components/CommandBar';
import { useCompany } from '@/components/Shell';

/**
 * Settings › Keyboard shortcuts. The one-key shortcuts ("/", "G then a letter", "N then a letter")
 * can be switched off on this device, as WCAG 2.1.4 asks: speech input that says a word with an
 * "n" and an "i" in it would otherwise open a new invoice. ⌘K / Ctrl K always works.
 */
export default function KeyboardPage() {
  const { can } = useCompany();
  const [on, setOn] = useState<boolean | null>(null);
  const [shortcut, setShortcut] = useState('Ctrl K');
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    setOn(characterShortcutsOn());
    setShortcut(commandBarShortcut());
  }, []);

  const go = CHARACTER_SHORTCUTS.filter((s) => s.keys[0] === 'G' && (!s.perm || can(s.perm)));
  const make = CHARACTER_SHORTCUTS.filter((s) => s.keys[0] === 'N' && (!s.perm || can(s.perm)));

  function change(next: boolean) {
    setCharacterShortcuts(next);
    setOn(next);
    setNote(next ? 'One-key shortcuts are on for this device.' : `One-key shortcuts are off for this device. ${commandBarShortcut()} still opens the command bar.`);
  }

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · You</div>
        <h1 className="title" style={{ marginTop: 8 }}>Keyboard shortcuts</h1>
        <p className="lead" style={{ marginTop: 8 }}>Find anything and move around Axyon without the mouse. <kbd className="key">{shortcut}</kbd> always opens the command bar.</p>
      </header>

      <section className="card stack" style={{ maxWidth: 760, gap: 12 }} aria-labelledby="one-key">
        <h2 id="one-key" className="heading" style={{ fontSize: 15 }}>One-key shortcuts</h2>
        <label className="check" style={{ fontSize: 14 }}>
          <input type="checkbox" checked={on ?? true} disabled={on === null} onChange={(e) => change(e.target.checked)} />
          <span>
            Use one-key shortcuts on this device
            <span className="small muted" style={{ display: 'block', marginTop: 2 }}>
              <kbd className="key">/</kbd> to search, <kbd className="key">G</kbd> then a letter to go to a page, <kbd className="key">N</kbd> then a letter to create something. They never act while you type in a field. Turn them off if you use speech input or a screen reader, or if they get in your way.
            </span>
          </span>
        </label>
        <div role="status" aria-live="polite">
          {note && <div className="alert alert-success"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>{note}</span></div>}
        </div>
        <p className="small muted">Saved on this computer and browser only, so each device can be set its own way.</p>
      </section>

      <section className="stack" style={{ maxWidth: 760, gap: 12 }} aria-labelledby="list">
        <h2 id="list" className="heading">The shortcuts{on === false ? ', while they are on' : ''}</h2>
        <div className="card key-list">
          <dl>
            <div><dt><kbd className="key">{shortcut}</kbd></dt><dd>Open the command bar (always on)</dd></div>
            <div><dt><kbd className="key">/</kbd></dt><dd>Open the command bar</dd></div>
            {go.map((s) => (
              <div key={s.title}><dt><kbd className="key">{s.keys[0]}</kbd> then <kbd className="key">{s.keys[1]}</kbd></dt><dd>Go to {s.title}</dd></div>
            ))}
            {make.map((s) => (
              <div key={s.title}><dt><kbd className="key">{s.keys[0]}</kbd> then <kbd className="key">{s.keys[1]}</kbd></dt><dd>{s.title}</dd></div>
            ))}
          </dl>
        </div>
      </section>
    </main>
  );
}

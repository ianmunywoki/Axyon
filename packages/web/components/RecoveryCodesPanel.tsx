'use client';

import { Check, Copy, Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { guardBack, holdPage } from '@/lib/leaveGuard';

const LEAVE_QUESTION = 'Leave without saving your recovery codes? They can’t be shown again.';

const MONO = "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

const longDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

/** The text file people keep: who it's for, when it was made, then the codes. */
function fileText(codes: string[], email: string, made: Date): string {
  return [
    'Axyon recovery codes',
    `Account: ${email || 'your Axyon account'}`,
    `Made: ${longDate(made)}`,
    '',
    'If you lose your phone, each of these codes lets you sign in once,',
    'in place of the code from your authenticator app.',
    'Keep this file somewhere safe and private.',
    '',
    ...codes.map((c, i) => `${String(i + 1).padStart(2, ' ')}. ${c}`),
    '',
    'Making a new set (Settings > Sign-in and security) stops all of these working.',
    '',
  ].join('\n');
}

/**
 * Recovery codes, shown once: right after two-step setup, or after making a new set in Settings.
 * The codes live only in this component's state; nothing stores them in the browser.
 */
export function RecoveryCodesPanel({
  codes,
  email,
  createdAt,
  onDone,
  doneLabel = 'Continue',
  heading = 'section',
}: {
  codes: string[];
  email: string;
  createdAt?: string | null;
  onDone: () => void;
  doneLabel?: string;
  /** `page` on the sign-in screens (the panel is the page), `section` inside Settings. */
  heading?: 'page' | 'section';
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const made = createdAt ? new Date(createdAt) : new Date();

  // Move focus to the new content so a screen reader announces it.
  useEffect(() => titleRef.current?.focus(), []);

  // The codes can't be shown again: ask before a reload, a closed tab, a link in the app, the Back
  // button or the command bar loses them unsaved, and switch the one-key shortcuts off meanwhile
  // (lib/leaveGuard.ts). Links are caught on the way down (capture), before Next's own link handling.
  useEffect(() => {
    if (saved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const onLink = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download') || link.target === '_blank') return;
      if (window.confirm(LEAVE_QUESTION)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', onLink, true);
    const release = holdPage(LEAVE_QUESTION);
    // Leaving by Back, once confirmed, may unload the page: don't ask a second time.
    const releaseBack = guardBack(LEAVE_QUESTION, () => window.removeEventListener('beforeunload', warn));
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', onLink, true);
      release();
      releaseBack();
    };
  }, [saved]);

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      setNote('Copied. Paste them into your password manager, then copy something else so they don’t stay on the clipboard.');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setNote('Copying isn’t allowed here. Use “Download as .txt” instead.');
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([fileText(codes, email, made)], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'axyon-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const Title = heading === 'page' ? 'h1' : 'h2';

  return (
    <section className="stack" aria-labelledby="rc-title" style={{ gap: 'var(--space-4)' }}>
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <Title id="rc-title" ref={titleRef} tabIndex={-1} className={heading === 'page' ? 'title' : 'heading'} style={{ outline: 'none' }}>
          Save your recovery codes
        </Title>
        <p className="muted">
          If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe, such as a password
          manager or a printed copy at home.
        </p>
      </div>

      <ol
        aria-label="Your recovery codes"
        style={{
          listStyle: 'none',
          margin: 0,
          padding: '18px 20px',
          borderRadius: 14,
          background: 'var(--surface)',
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: '12px 24px',
        }}
      >
        {codes.map((code, i) => (
          <li key={code} style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
            <span className="small muted" aria-hidden style={{ minWidth: 16, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
              {i + 1}
            </span>
            <span style={{ fontFamily: MONO, fontSize: 15, letterSpacing: '0.06em', userSelect: 'all', whiteSpace: 'nowrap' }}>{code}</span>
          </li>
        ))}
      </ol>

      <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--space-2)' }}>
        <button type="button" className="btn btn-sm" onClick={copyAll}>
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />} {copied ? 'Copied' : 'Copy all'}
        </button>
        <button type="button" className="btn btn-sm" onClick={download}>
          <Download size={14} aria-hidden /> Download as .txt
        </button>
        <span className="sr-only" role="status">{copied ? 'Codes copied' : ''}</span>
      </div>
      {note && <p className="small muted" role="status">{note}</p>}

      <p className="small muted">
        This is the only time Axyon shows these codes. You can make a new set at any time in Settings › Sign-in and security,
        which stops these ones working.
      </p>

      <label className="check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <span>I’ve saved these somewhere safe</span>
      </label>

      <button type="button" className={`btn btn-primary${heading === 'page' ? ' btn-block' : ''}`} disabled={!saved} onClick={onDone} style={heading === 'page' ? undefined : { justifySelf: 'start' }}>
        {doneLabel}
      </button>
    </section>
  );
}

import type { SinceLastSignIn } from '@/lib/api';

/**
 * What to tell someone who has just signed in when wrong codes were entered for their account since
 * their last sign-in (review of 34d7183, L15). Plain words, one sentence.
 */
export function wrongCodesSentence(s: SinceLastSignIn): string {
  const codes = s.wrongCodes === 1 ? 'one wrong code was' : `${s.wrongCodes} wrong codes were`;
  const paused = s.pauses === 0 ? '' : s.pauses === 1 ? ', and sign-in was paused once' : `, and sign-in was paused ${s.pauses} times`;
  return `Since you last signed in, ${codes} entered for your account${paused}.`;
}

/** Where to change the password: Sign-in and security in the person's first company, or the start page. */
export function securityPage(companies: readonly { id: string }[]): string {
  return companies[0] ? `/c/${companies[0].id}/settings/security` : '/';
}

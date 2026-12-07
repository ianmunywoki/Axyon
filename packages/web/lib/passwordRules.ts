/**
 * The password rules as the API applies them at sign-up, on joining a team and when changing a
 * password (packages/api/src/security/password.ts, `brokenPasswordRule`), so they can be shown as
 * people type. The API always checks again. packages/api/test/password-change.test.ts keeps the two
 * in step.
 */

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
export const MIN_DISTINCT_CHARACTERS = 5;

export type PasswordRuleId = 'too_short' | 'too_long' | 'repetitive' | 'has_email_name';

/** The first part of an email address (before the @), as the rules read it. */
export const emailName = (email: string) => email.split('@')[0]!.toLowerCase();

/** The first rule a password breaks, in the API's order, or null. */
export function brokenPasswordRule(password: string, email?: string): PasswordRuleId | null {
  if (password.length < MIN_PASSWORD_LENGTH) return 'too_short';
  if (password.length > MAX_PASSWORD_LENGTH) return 'too_long';
  if (new Set(password).size < MIN_DISTINCT_CHARACTERS) return 'repetitive';
  if (email && password.toLowerCase().includes(emailName(email))) return 'has_email_name';
  return null;
}

export interface PasswordCheck {
  id: 'length' | 'distinct' | 'email_name' | 'different';
  label: string;
  met: boolean;
}

/**
 * Each rule, and whether the password meets it, for the list under a new-password field. With
 * `current`, also "different from your current password". An empty password meets none.
 */
export function passwordChecks(password: string, email: string, current?: string): PasswordCheck[] {
  const typed = password !== '';
  const name = emailName(email);
  const tooLong = password.length > MAX_PASSWORD_LENGTH;
  const checks: PasswordCheck[] = [
    {
      id: 'length',
      label: tooLong ? `At most ${MAX_PASSWORD_LENGTH} characters` : `At least ${MIN_PASSWORD_LENGTH} characters`,
      met: password.length >= MIN_PASSWORD_LENGTH && !tooLong,
    },
    { id: 'distinct', label: `At least ${MIN_DISTINCT_CHARACTERS} different characters`, met: new Set(password).size >= MIN_DISTINCT_CHARACTERS },
    { id: 'email_name', label: `Doesn’t include “${name}” from your email address`, met: typed && !password.toLowerCase().includes(name) },
  ];
  if (current !== undefined) {
    checks.push({ id: 'different', label: 'Different from your current password', met: typed && password.normalize('NFKC') !== current.normalize('NFKC') });
  }
  return checks;
}

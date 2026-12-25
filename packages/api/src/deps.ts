import { realProviders, type PaymentProviders } from './payments/providers.js';
import { randomUUID } from 'node:crypto';
import type { Database } from './db.js';
import { dnsResolver, type ResolveHost } from './mail/address.js';
import type { CodeMail } from './signing-switch.js';
import { smtpSender, type MailSender } from './mail/sender.js';
import type { SecretBox } from './security/crypto.js';
import { DEFAULT_PARAMS, type HashParams } from './security/password.js';
import { signInThrottle, type SignInThrottle } from './security/throttle.js';
import { tenancyFromEnv, type Tenancy } from './tenancy.js';

export interface Deps {
  db: Database;
  box: SecretBox;
  now: () => Date;
  newId: () => string;
  passwordParams: HashParams;
  session: {
    /** Absolute lifetime of a session. */
    maxAgeMs: number;
    /** A session unused for this long ends. */
    idleMs: number;
    /** Send the cookie only over HTTPS. Off only for local development. */
    secureCookie: boolean;
  };
  /**
   * Wrong second-step codes in a row before the account locks, and how long: the first lock lasts
   * `lockMs`, each further one twice as long as the last, up to `maxLockMs`.
   */
  lockout: { maxAttempts: number; lockMs: number; maxLockMs: number };
  /** Wrong passwords, counted per network address and per address and email. Never locks an account. */
  signInThrottle: SignInThrottle;
  /** Paystack and M-Pesa. Tests pass fakes. */
  providers: PaymentProviders;
  /**
   * Whether clients may pay online here (Paystack, the M-Pesa prompt). Off unless the server is
   * started with AXYON_ONLINE_PAYMENTS=on (online-payments.ts). While off, the public pay routes,
   * both webhooks and the demo checkout are not served at all, and no provider keys can be saved.
   */
  onlinePayments: boolean;
  /** Whether documents may go out for signature here. Off unless the server is started with AXYON_SIGNING=on (signing-switch.ts). */
  signing: boolean;
  /**
   * The platform's own mail server, for the codes signers give (services/signing-codes.ts). Never a company's: whoever
   * runs that could read both the link and the code. Null: no code can go, so nobody can sign.
   */
  codeMail: CodeMail | null;
  /** The address clients and providers reach Axyon on (for payment return pages and M-Pesa callbacks). */
  publicUrl: string;
  /** Work started after a reply has gone (webhook processing). Tests wait on it. */
  later: (job: () => Promise<void>) => void;
  /** Which email domains may hold an account here, and whether the deployment is private to one company. */
  tenancy: Tenancy;
  /**
   * Called when a request finds that the settings no longer match the database: it was made a
   * private deployment (npm run provision) while this API ran with open settings. The server logs it
   * and stops, so that it is restarted with the right settings; elsewhere it is only logged. The
   * message names no address.
   */
  settingsMismatch: (message: string) => void;
  /**
   * How Axyon reaches KRA's eTIMS (services/etims-oscu.ts). Unset: the real network. Tests pass one
   * that answers from a local mock, so no test ever calls KRA.
   */
  etimsFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Hands one message to the company's own mail server (mail/sender.ts). Tests pass a fake: no test ever reaches one. */
  mail: MailSender;
  /** The addresses a mail server's name has now. Asked when the settings are saved, and by the sender at every send. */
  resolveHost: ResolveHost;
}

export function defaultDeps(db: Database, box: SecretBox, overrides: Partial<Deps> = {}): Deps {
  const deps: Deps = {
    db,
    box,
    now: () => new Date(),
    newId: randomUUID,
    passwordParams: DEFAULT_PARAMS,
    session: { maxAgeMs: 12 * 60 * 60 * 1000, idleMs: 60 * 60 * 1000, secureCookie: true },
    lockout: { maxAttempts: 5, lockMs: 15 * 60 * 1000, maxLockMs: 24 * 60 * 60 * 1000 },
    // Follows deps.now, including a clock that tests override.
    signInThrottle: signInThrottle(() => deps.now()),
    providers: realProviders(),
    onlinePayments: false,
    signing: false,
    codeMail: null,
    publicUrl: process.env.AXYON_PUBLIC_URL ?? 'http://localhost:3000',
    later: (job) => {
      setImmediate(() => {
        job().catch((err) => console.error('Background job failed:', err instanceof Error ? err.message : err));
      });
    },
    // Read only when the caller has not already read it (the server reads it first, more strictly).
    tenancy: overrides.tenancy ?? tenancyFromEnv(process.env),
    settingsMismatch: (message) => console.error(message),
    mail: smtpSender({ resolve: (host) => deps.resolveHost(host) }),
    resolveHost: dnsResolver(),
    ...overrides,
  };
  return deps;
}

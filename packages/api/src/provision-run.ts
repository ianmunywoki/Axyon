import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';
import { ApiError } from './errors.js';
import { assertNotSetUp, NOT_PRIVATE, provisionCompany, type CompanyDeps } from './services/onboarding.js';
import { describeTenancy } from './tenancy.js';

/** How the set-up command talks to the person running it. Tests pass scripted answers. */
export interface ProvisionIo {
  /**
   * True only when a person is typing at a terminal. The command asks for a password, so it runs
   * nowhere else: see NOT_A_TERMINAL.
   */
  readonly interactive: boolean;
  ask(question: string, options?: { hidden?: boolean }): Promise<string>;
  say(line: string): void;
}

/**
 * Said when the answers would come from a pipe, a file or another program. A password supplied that
 * way has been written down somewhere first: in a shell history (`echo … | npm run provision`), a
 * script or a file. At a terminal it is typed, hidden, and kept nowhere.
 */
export const NOT_A_TERMINAL =
  'Run this yourself at a terminal and type the answers. The password is never read from a pipe, a file or another program, because it would be left behind in a shell history or a script. Nothing was changed.';

/**
 * The real terminal. Typed passwords are not echoed. When `input` is not a terminal nothing is read
 * from it at all, so whatever was piped in stays unread: `interactive` is false, and every question
 * is refused.
 */
export function terminalIo(input: NodeJS.ReadableStream & { isTTY?: boolean }, out: NodeJS.WritableStream): ProvisionIo & { close(): void } {
  const interactive = input.isTTY === true;
  let muted = false;
  let rl: Interface | undefined;
  let lines: AsyncIterator<string> | undefined;
  if (interactive) {
    const output = new Writable({
      write(chunk, _encoding, done) {
        if (!muted) out.write(chunk);
        done();
      },
    });
    rl = createInterface({ input, output, terminal: true });
    lines = rl[Symbol.asyncIterator]();
  }
  return {
    interactive,
    async ask(question, options) {
      if (!lines) throw new Error(NOT_A_TERMINAL);
      out.write(question);
      muted = Boolean(options?.hidden);
      const next = await lines.next();
      muted = false;
      if (options?.hidden) out.write('\n');
      return next.done ? '' : next.value;
    },
    say: (line) => void out.write(`${line}\n`),
    close: () => rl?.close(),
  };
}

/**
 * The questions and answers of `npm run provision`. Returns the process exit code: 0 when the company
 * was created, 1 when nothing was changed. The password is asked for at the prompt and nowhere else:
 * never an argument, never an environment variable, never piped in, never printed.
 */
export async function runProvision(io: ProvisionIo, deps: CompanyDeps): Promise<number> {
  // Before anything is asked, read or looked up.
  if (!io.interactive) {
    io.say(NOT_A_TERMINAL);
    return 1;
  }
  const owner = deps.tenancy.ownerEmail;
  if (!owner) {
    io.say(NOT_PRIVATE);
    return 1;
  }
  io.say(describeTenancy(deps.tenancy));

  try {
    // Say so before asking anyone to type a password for nothing.
    await assertNotSetUp(deps);
    io.say(`This creates the one company of this Axyon, owned by ${owner}. It runs once.`);
    io.say('');

    const companyName = (await io.ask('Company name: ')).trim();
    const kraPin = (await io.ask('KRA PIN (optional, press Enter to skip): ')).trim();
    const ownerName = (await io.ask('Owner’s full name: ')).trim();
    const password = await io.ask('Password for the owner (at least 12 characters; a short sentence works well): ', { hidden: true });
    const again = await io.ask('Type the password again: ', { hidden: true });
    if (password !== again) {
      io.say('The two passwords did not match. Nothing was changed. Run the command again.');
      return 1;
    }

    const made = await provisionCompany(deps, { companyName, ownerName, password, ...(kraPin ? { kraPin } : {}) });
    io.say('');
    io.say(`Done. ${companyName} is set up and will never be charged.`);
    io.say(`Next: open Axyon, sign in as ${made.ownerEmail} with the password you chose, and set up your authenticator app.`);
    return 0;
  } catch (err) {
    if (err instanceof ApiError) {
      // The two "already there" answers say so themselves. The rest are a slip in what was typed.
      const done = err.code === 'ALREADY_SET_UP' || err.code === 'EMAIL_TAKEN';
      io.say(done ? err.message : `${err.message.replace(/\.$/, '')}. Nothing was changed. Run the command again.`);
      return 1;
    }
    // 42703: the no_charge column is missing. 42P01: the private_deployment table is missing.
    // Either way the migrations have not all been applied.
    const code = (err as { code?: unknown } | null)?.code;
    if (code === '42703' || code === '42P01') {
      io.say('The database is missing the latest migrations. Apply packages/db/migrations in order, then run this again. Nothing was changed.');
      return 1;
    }
    throw err;
  }
}

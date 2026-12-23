import type { ConnectionOptions } from 'node:tls';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { isMailHost, isPublicAddress, type ResolveHost } from './address.js';

/** The mail server to use, as its company saved it. The password is in the clear only here, for the length of one send. */
export interface MailServer { host: string; port: number; username: string; password: string }
/** One message to one person. Plain text only. */
export interface MailMessage {
  /** Kept the same for every try, so a mail server that already has the message can tell. */
  messageId: string;
  from: { name: string; address: string };
  replyTo: string | null;
  to: { name: string | null; address: string };
  subject: string;
  text: string;
}
/** How mail leaves Axyon. Tests pass one that keeps the messages instead (Deps.mail). */
export interface MailSender {
  /**
   * Answers once the server has accepted the message. Throws a MailError otherwise. `patienceMs`:
   * how long the server has to get as far as letting Axyon sign in, before it counts as silent.
   */
  send: (server: MailServer, message: MailMessage, patienceMs?: number) => Promise<void>;
}

/**
 * Why a message wasn't accepted.
 *   no_answer  nothing usable came back (no connection, a timeout, dropped): the server's trouble, not the message's
 *   setup      the server or the company's settings refused before any message was named (sign-in, certificate, no TLS, a host that isn't public)
 *   message    the server refused this message
 * `code` is a short word, or the server's reply code (SMTP_550). Never the server's text: it can repeat an address.
 */
export class MailError extends Error {
  constructor(readonly kind: 'no_answer' | 'setup' | 'message', readonly code: string) {
    super(`Mail: ${code}`);
    this.name = 'MailError';
  }
}

/** Settings for tests alone, given in code to smtpSender(). Nothing reads them from the environment. */
export interface SenderOptions {
  resolve: ResolveHost;
  /** Which addresses may be connected to. Left out: public ones only. */
  permits?: (address: string) => boolean;
  /** The port to connect to in place of the saved one. */
  port?: number;
  /** Certificates to trust besides the usual ones. Checks stay on. */
  ca?: string;
  deadlineMs?: number;
}

/** The longest one send may take, whatever the server does: well inside the five minutes a message is held for. */
export const DEADLINE_MS = 30_000;
const CONNECT_MS = 10_000;
const QUIET_MS = 15_000;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Every address of the host, or a MailError if it has none, if any one of them isn't public, or if the name servers don't say. */
export async function checkedAddresses(host: string, resolve: ResolveHost, permits: (address: string) => boolean = isPublicAddress): Promise<string[]> {
  if (!isMailHost(host)) throw new MailError('setup', 'HOST_NOT_ALLOWED');
  let found: string[];
  try {
    found = await resolve(host);
  } catch {
    throw new MailError('no_answer', 'NO_ANSWER');
  }
  // A name with no address and a name that leads inside get the same answer, so nobody can use this to
  // find out which names exist inside the network.
  if (found.length === 0 || !found.every(permits)) throw new MailError('setup', 'HOST_NOT_ALLOWED');
  return found;
}

interface SmtpError { code?: string; originalCode?: string; responseCode?: number }
const TLS_CODES = /^(ETLS|ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|ERR_OSSL)/;

/**
 * Submit over SMTP with nodemailer's connection, one connection for each message.
 *
 *   * The host's addresses are looked up and checked here, and the connection is made to one of them
 *     by number. The name is not looked up again, so an answer that changes between the check and the
 *     connection changes nothing. The certificate is still checked against the name.
 *   * TLS always: from the first byte on 465, and on 587 the connection is given up unless the server
 *     takes STARTTLS. The username and password are never sent before that.
 *   * SMTP has no redirects. No proxy, no pool, no logging, no files or addresses fetched for a body.
 */
export function smtpSender(opts: SenderOptions): MailSender {
  return {
    async send(server, message, patienceMs) {
      if (server.port !== 465 && server.port !== 587) throw new MailError('setup', 'PORT_NOT_ALLOWED');
      const headers = [message.messageId, message.from.name, message.from.address, message.replyTo ?? '', message.to.name ?? '', message.to.address, message.subject, server.username];
      if (headers.some((h) => CONTROL.test(h))) throw new MailError('message', 'BAD_HEADER');
      const addresses = await checkedAddresses(server.host, opts.resolve, opts.permits);
      // IPv4 first: many hosts have no IPv6 route. One at random, so a retry may reach another server.
      const v4 = addresses.filter((a) => !a.includes(':'));
      const pool = v4.length ? v4 : addresses;
      const address = pool[Math.floor(Math.random() * pool.length)]!;

      const raw = await new MailComposer({
        messageId: message.messageId,
        from: message.from, to: { name: message.to.name ?? '', address: message.to.address },
        ...(message.replyTo ? { replyTo: { name: '', address: message.replyTo } } : {}),
        subject: message.subject, text: message.text,
        headers: { 'Auto-Submitted': 'auto-generated' },
        disableFileAccess: true, disableUrlAccess: true, newline: 'windows',
      }).compile().build();

      const tls: ConnectionOptions = { servername: server.host, rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(opts.ca ? { ca: opts.ca } : {}) };
      const conn = new SMTPConnection({
        host: address, port: opts.port ?? server.port,
        secure: server.port === 465, requireTLS: true, servername: server.host, tls,
        // The name Axyon gives itself: the sender's own domain, never this machine's name.
        name: message.from.address.slice(message.from.address.indexOf('@') + 1),
        connectionTimeout: CONNECT_MS, greetingTimeout: CONNECT_MS, socketTimeout: QUIET_MS, socketCloseTimeout: 2_000, maxResponseSize: 64 * 1024,
        logger: false, debug: false, transactionLog: false,
      });
      let stage: 'connect' | 'login' | 'send' = 'connect';
      let timer: NodeJS.Timeout | undefined;
      let patience: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => reject(new MailError('no_answer', 'NO_ANSWER')), opts.deadlineMs ?? DEADLINE_MS);
          if (patienceMs !== undefined) patience = setTimeout(() => reject(new MailError('no_answer', 'NO_ANSWER')), patienceMs);
          // Kept for the connection's whole life: an error after the message was accepted changes nothing.
          conn.on('error', reject);
          conn.once('end', () => reject(new MailError('no_answer', 'NO_ANSWER')));
          conn.connect((failed) => {
            if (failed) return reject(failed);
            stage = 'login';
            conn.login({ user: server.username, pass: server.password }, (refused) => {
              if (refused) return reject(refused);
              stage = 'send';
              // From here the message may get through, so it has the whole time: giving up early could send it twice.
              clearTimeout(patience);
              conn.send({ from: message.from.address, to: [message.to.address] }, raw, (err) => (err ? reject(err) : resolve()));
            });
          });
        });
        conn.quit();
        setTimeout(() => conn.close(), 3_000).unref();
      } catch (err) {
        conn.close();
        throw mailErrorFrom(err, stage);
      } finally {
        clearTimeout(timer);
        clearTimeout(patience);
      }
    },
  };
}

/** What nodemailer threw, cut to a kind and a short code. */
function mailErrorFrom(err: unknown, stage: 'connect' | 'login' | 'send'): MailError {
  if (err instanceof MailError) return err;
  const e = (err ?? {}) as SmtpError;
  if (typeof e.responseCode === 'number' && e.responseCode >= 400 && e.responseCode <= 599) {
    return new MailError(stage === 'send' ? 'message' : 'setup', stage === 'login' ? 'LOGIN_REFUSED' : `SMTP_${e.responseCode}`);
  }
  if ([e.code, e.originalCode].some((c) => typeof c === 'string' && TLS_CODES.test(c))) return new MailError('setup', 'TLS_FAILED');
  if (stage === 'login' && e.code === 'EAUTH') return new MailError('setup', 'LOGIN_REFUSED');
  if (stage === 'send' && (e.code === 'EENVELOPE' || e.code === 'EMESSAGE')) return new MailError('message', 'NOT_ACCEPTED');
  return new MailError('no_answer', 'NO_ANSWER');
}

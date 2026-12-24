import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { smtpSender, type MailMessage, type MailServer, type SenderOptions } from '../src/mail/sender.js';

// What the real sender (mail/sender.ts) puts on the wire, against a small SMTP listener on 127.0.0.1
// inside this process. "No private addresses" is lifted for these tests alone, in code
// (SenderOptions.permits); the first test shows that without that the listener can't be reached.
// The certificate is made for the run and thrown away.

const HOST = 'mail.duka.co.ke';
let dir: string;
let key: string;
let cert: string;
let open: Server | null = null;
const sockets = new Set<Socket>();

/** What the listener saw: each command, whether it came over TLS, and the message. */
interface Seen { connections: number; commands: { line: string; tls: boolean }[]; data: string }
interface Behaviour { starttls?: boolean; login?: string; rcpt?: string; greeting?: string | null; afterData?: string | null; afterDataMs?: number; trickle?: boolean }

async function listen(implicitTls: boolean, b: Behaviour = {}): Promise<{ port: number; seen: Seen }> {
  const seen: Seen = { connections: 0, commands: [], data: '' };
  const talk = (socket: Socket, tls: boolean, greet: boolean) => {
    let buffer = '';
    let inData = false;
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    const say = (line: string) => socket.write(`${line}\r\n`);
    if (greet && b.trickle) {
      const t = setInterval(() => socket.write('2'), 20);
      socket.on('close', () => clearInterval(t));
      return;
    }
    if (greet && b.greeting !== null) say(b.greeting ?? '220 listener ESMTP');
    const onData = (chunk: string) => {
      buffer += chunk;
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end < 0) return;
        seen.data = buffer.slice(0, end + 2);
        buffer = buffer.slice(end + 5);
        inData = false;
        if (b.afterData !== null) setTimeout(() => say(b.afterData ?? '250 queued'), b.afterDataMs ?? 0);
      }
      for (let i = buffer.indexOf('\r\n'); i >= 0 && !inData; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        seen.commands.push({ line, tls });
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') { say('250-listener'); if (!tls && b.starttls) say('250-STARTTLS'); say('250 AUTH PLAIN'); }
        else if (verb === 'STAR' && !b.starttls) say('502 not here');
        else if (verb === 'STAR') {
          say('220 go on');
          socket.removeAllListeners('data');
          const secure = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext({ key, cert }) });
          sockets.add(secure);
          return talk(secure, true, false);
        } else if (verb === 'AUTH') say(b.login ?? '235 welcome');
        else if (verb === 'RCPT') say(b.rcpt ?? '250 ok');
        else if (verb === 'DATA') { inData = true; say('354 go on'); }
        else if (verb === 'QUIT') { say('221 bye'); socket.end(); }
        else say('250 ok');
      }
    };
    socket.on('data', onData);
  };
  const greet = (tls: boolean) => (s: Socket) => { seen.connections += 1; sockets.add(s); talk(s, tls, true); };
  open = implicitTls ? createTlsServer({ key, cert }, greet(true)) : createServer(greet(false));
  open.on('tlsClientError', () => undefined);
  open.on('connection', (s: Socket) => { sockets.add(s); s.on('error', () => undefined); });
  await new Promise<void>((r) => open!.listen(0, '127.0.0.1', r));
  return { port: (open.address() as AddressInfo).port, seen };
}

const SECRET = 'not-a-real-password';
const server = (port: 465 | 587, host = HOST): MailServer => ({ host, port, username: 'accounts@duka.co.ke', password: SECRET });
const message: MailMessage = {
  messageId: '<11111111-1111-4111-8111-111111111111@duka.co.ke>', from: { name: 'Duka "Best" Ltd, Nairobi', address: 'accounts@duka.co.ke' }, replyTo: 'help@duka.co.ke',
  to: { name: 'Wanjirũ, <evil@x.co.ke>', address: 'client@client.co.ke' }, subject: 'Habari – your statement', text: 'Hello\n.\n.hidden\nRCPT TO:<x@y.co.ke>\nBye',
};
const local = (port: number, more: Partial<SenderOptions> = {}) => smtpSender({ resolve: async () => ['127.0.0.1'], permits: () => true, port, ca: cert, ...more });
const outcome = (p: Promise<void>) => p.then(() => 'sent', (e: { kind: string; code: string }) => `${e.kind} ${e.code}`);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'axyon-mail-test-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`, '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
  key = readFileSync(join(dir, 'k.pem'), 'utf8');
  cert = readFileSync(join(dir, 'c.pem'), 'utf8');
});
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await new Promise<void>((r) => (open ? open.close(() => r()) : r()));
  open = null;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the SMTP sender', () => {
  it('never connects to an address that isn’t public, or to a port other than 465 and 587', async () => {
    const { port, seen } = await listen(true);
    const real = (addresses: string[]) => smtpSender({ resolve: async () => addresses, port, ca: cert });
    for (const a of [['127.0.0.1'], ['8.8.8.8', '127.0.0.1'], ['::1'], ['::ffff:127.0.0.1'], ['169.254.169.254']]) expect(await outcome(real(a).send(server(465), message)), a.join()).toBe('setup HOST_NOT_ALLOWED');
    expect(await outcome(local(port).send(server(465, '127.0.0.1'), message))).toBe('setup HOST_NOT_ALLOWED');
    expect(await outcome(local(port).send({ ...server(465), port: 25 }, message))).toBe('setup PORT_NOT_ALLOWED');
    // A name with no address reads the same as one that leads inside.
    expect(await outcome(real([]).send(server(465), message))).toBe('setup HOST_NOT_ALLOWED');
    expect(seen.connections).toBe(0);
  });

  it('connects to the address it checked, and asks for the name once', async () => {
    const { port, seen } = await listen(true);
    let asked = 0;
    // A name server that answers with a good address first and another one after that.
    const resolve = async () => (++asked === 1 ? ['127.0.0.1'] : ['127.0.0.2']);
    const checked: string[] = [];
    expect(await outcome(local(port, { resolve, permits: (a) => { checked.push(a); return a === '127.0.0.1'; } }).send(server(465), message))).toBe('sent');
    expect([asked, checked, seen.connections]).toEqual([1, ['127.0.0.1'], 1]);
  });

  it('sends one message to one person over TLS on 465, with every value where it belongs', async () => {
    const { port, seen } = await listen(true);
    expect(await outcome(local(port).send(server(465), message))).toBe('sent');
    const lines = seen.commands.map((c) => c.line);
    expect(seen.commands.every((c) => c.tls)).toBe(true);
    expect(lines[0]).toBe('EHLO duka.co.ke');
    expect(lines.filter((l) => /^(MAIL|RCPT)/.test(l)).map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual(['MAIL FROM:<accounts@duka.co.ke>', 'RCPT TO:<client@client.co.ke>']);
    const [head, ...rest] = seen.data.split('\r\n\r\n');
    const headers = head!.replace(/\r\n[ \t]+/g, ' ').split('\r\n').map((h) => h.slice(0, h.indexOf(':')).toLowerCase()).sort();
    expect(headers).toEqual(['auto-submitted', 'content-transfer-encoding', 'content-type', 'date', 'from', 'message-id', 'mime-version', 'reply-to', 'subject', 'to']);
    expect(head).toContain(message.messageId);
    expect(head).toMatch(/^Content-Type: text\/plain; charset=utf-8/m);
    // A line that is only a dot doesn't end the message, and nothing in the text became a command.
    expect(rest.join('\r\n\r\n')).toContain('Hello\r\n..\r\n..hidden\r\nRCPT TO:<x@y.co.ke>\r\nBye');
  });

  it('on 587 signs in only once TLS is on, and gives up when the server offers none', async () => {
    const good = await listen(false, { starttls: true });
    expect(await outcome(local(good.port).send(server(587), message))).toBe('sent');
    expect(good.seen.commands.filter((c) => !c.tls).map((c) => c.line.slice(0, 4))).toEqual(['EHLO', 'STAR']);
    await new Promise<void>((r) => { for (const s of sockets) s.destroy(); open!.close(() => r()); });
    const bare = await listen(false);
    expect(await outcome(local(bare.port).send(server(587), message))).toMatch(/^setup (SMTP_502|TLS_FAILED)$/);
    expect(bare.seen.commands.filter((c) => /^(AUTH|MAIL)/.test(c.line))).toEqual([]);
  });

  it('refuses a certificate that is for another name, or that nobody vouches for, before signing in', async () => {
    const { port, seen } = await listen(true);
    expect(await outcome(local(port).send(server(465, 'mail.other.co.ke'), message))).toBe('setup TLS_FAILED');
    expect(await outcome(local(port, { ca: undefined }).send(server(465), message))).toBe('setup TLS_FAILED');
    expect(seen.commands).toEqual([]);
  });

  it('tells apart a refused password, a refused message, and no answer; keeps only the reply code', async () => {
    const tries: [Behaviour, string][] = [[{ login: '535 no such user accounts@duka.co.ke' }, 'setup LOGIN_REFUSED'], [{ rcpt: '550 client@client.co.ke unknown' }, 'message SMTP_550'], [{ rcpt: '451 later' }, 'message SMTP_451'],
      [{ afterData: '554 looks like spam' }, 'message SMTP_554'], [{ afterData: null }, 'no_answer NO_ANSWER'], [{ greeting: null }, 'no_answer NO_ANSWER'], [{ trickle: true }, 'no_answer NO_ANSWER']];
    for (const [b, want] of tries) {
      const { port } = await listen(true, b);
      const at = Date.now();
      expect(await outcome(local(port, { deadlineMs: 700 }).send(server(465), message)), JSON.stringify(b)).toBe(want);
      expect(Date.now() - at).toBeLessThan(3000);
      await new Promise<void>((r) => { for (const s of sockets) s.destroy(); open!.close(() => r()); });
    }
    const gone = await listen(true);
    await new Promise<void>((r) => open!.close(() => r()));
    open = null;
    expect(await outcome(local(gone.port).send(server(465), message))).toBe('no_answer NO_ANSWER');
  });

  it('waits for a silent server only as long as it is told, but gives a message on its way the whole time', async () => {
    const quiet = await listen(true, { greeting: null });
    const at = Date.now();
    expect(await outcome(local(quiet.port).send(server(465), message, 300))).toBe('no_answer NO_ANSWER');
    expect(Date.now() - at).toBeLessThan(2000);
    await new Promise<void>((r) => { for (const s of sockets) s.destroy(); open!.close(() => r()); });
    const slow = await listen(true, { afterDataMs: 900 });
    expect(await outcome(local(slow.port).send(server(465), message, 600))).toBe('sent');
  });

  it('refuses a line break in any header before it looks for the server', async () => {
    let asked = 0;
    const s = smtpSender({ resolve: async () => { asked += 1; return ['127.0.0.1']; }, permits: () => true });
    for (const m of [{ subject: 'a\r\nBcc: x@y.co.ke' }, { from: { name: 'a\nb', address: 'a@b.co.ke' } }, { to: { name: 'a\rb', address: 'a@b.co.ke' } }, { to: { name: null, address: 'a@b.co.ke\r\nDATA' } }, { replyTo: 'a@b.co.ke\n' }]) {
      expect(await outcome(s.send(server(465), { ...message, ...m }))).toBe('message BAD_HEADER');
    }
    expect(asked).toBe(0);
  });
});

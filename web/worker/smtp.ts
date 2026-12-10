// Sending over SMTP with STARTTLS (iCloud on 587). A port of mail-core's
// icloud/smtp.rs: the dialogue works over any stream, so tests script it.

import { fromBinary, LineReader, type Stream } from './imap';

export class SmtpError extends Error {
  constructor(
    message: string,
    /** The server answered with a refusal, so nothing was sent. */
    readonly refused: boolean,
  ) {
    super(message);
  }
}

class Dialogue {
  private reader: LineReader;
  constructor(private stream: Stream) {
    this.reader = new LineReader(stream);
  }

  async send(line: string) {
    await this.stream.write(fromBinary(`${line}\r\n`));
  }

  /** Reads a reply, which may span lines (250-… then 250 …); 251 counts as 250. */
  async expect(code: number): Promise<void> {
    let text = '';
    for (;;) {
      const line = await this.reader.line();
      const got = Number(line.slice(0, 3));
      if (!Number.isFinite(got)) throw new SmtpError('Not an SMTP reply', false);
      text += `${line.slice(4)} `;
      if (line[3] !== '-') {
        if (got === code || (code === 250 && got === 251)) return;
        throw new SmtpError(`${got} ${text.trim()}`, true);
      }
    }
  }

  async command(line: string, code: number) {
    await this.send(line);
    try {
      await this.expect(code);
    } catch (e) {
      if (e instanceof SmtpError) throw new SmtpError(`iCloud refused ${line.split(' ')[0]}: ${e.message}`, e.refused);
      throw e;
    }
  }

  /** The message after DATA: a dot doubled at the start of a line, then a lone dot. */
  async data(raw: string) {
    const body = raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    await this.stream.write(fromBinary(`${body}${body.endsWith('\r\n') ? '' : '\r\n'}.\r\n`));
  }
}

/** Plain until STARTTLS, then everything else over TLS. */
export interface Connection {
  stream: Stream;
  upgrade(): Stream;
}

export async function send(connection: Connection, from: string, password: string, recipients: string[], raw: string): Promise<void> {
  if (!recipients.length) throw new SmtpError('The message has no recipients.', true);
  for (const address of [from, ...recipients]) {
    // An address can't carry a command of its own.
    if (/[\r\n<>]/.test(address)) throw new SmtpError(`Not an email address: ${address}`, true);
  }
  const plain = new Dialogue(connection.stream);
  await plain.expect(220);
  await plain.command('EHLO mail.local', 250);
  await plain.command('STARTTLS', 220);
  const secure = new Dialogue(connection.upgrade());
  await secure.command('EHLO mail.local', 250);
  const bytes = new TextEncoder().encode(`\0${from}\0${password}`);
  await secure.send(`AUTH PLAIN ${btoa(String.fromCharCode(...bytes))}`);
  try {
    await secure.expect(235);
  } catch {
    throw new SmtpError("iCloud didn't accept the app-specific password for sending.", true);
  }
  await secure.command(`MAIL FROM:<${from}>`, 250);
  for (const r of recipients) await secure.command(`RCPT TO:<${r}>`, 250);
  await secure.command('DATA', 354);
  await secure.data(raw);
  // Once the message has gone the final reply may be lost. Only a reply code
  // is a refusal; anything else may have gone through, and the text says so.
  try {
    await secure.expect(250);
  } catch (e) {
    if (e instanceof SmtpError && e.refused) throw e;
    throw new SmtpError('iCloud did not confirm the message after it was sent, so it may have gone: check Sent before sending again.', false);
  }
  await secure.command('QUIT', 221).catch(() => {});
  connection.stream.close();
}

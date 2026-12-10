// A small IMAP client over any byte stream: the commands iCloud needs and a
// reader for its responses, literals included. Message bytes are kept as
// "binary strings" (one char per byte, 0–255) so nothing is lost before the
// MIME parser decodes them.

export interface Stream {
  read(): Promise<Uint8Array | undefined>;
  write(bytes: Uint8Array): Promise<void>;
  close(): void;
}

/** An atom or string, or a parenthesised list of them. NIL is the string "NIL". */
export type Value = string | Value[];

export interface Response {
  /** "*", "+" or the command's tag. */
  tag: string;
  values: Value[];
  /** The first line as sent, for status text. */
  line: string;
}

export class ImapError extends Error {
  constructor(
    message: string,
    /** NO (refused) rather than BAD or a broken connection. */
    readonly refused = false,
  ) {
    super(message);
  }
}

export function toBinary(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
}

export function fromBinary(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

/** Reads lines and counted bytes from a stream. */
export class LineReader {
  private buffer = '';
  private ended = false;

  constructor(private readonly stream: Stream) {}

  private async more(): Promise<void> {
    if (this.ended) throw new ImapError('The server closed the connection.');
    const chunk = await this.stream.read();
    if (!chunk) {
      this.ended = true;
      throw new ImapError('The server closed the connection.');
    }
    this.buffer += toBinary(chunk);
  }

  async line(): Promise<string> {
    let end: number;
    while ((end = this.buffer.indexOf('\r\n')) < 0) await this.more();
    const line = this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end + 2);
    return line;
  }

  async bytes(n: number): Promise<string> {
    while (this.buffer.length < n) await this.more();
    const out = this.buffer.slice(0, n);
    this.buffer = this.buffer.slice(n);
    return out;
  }
}

type Token = { t: 'open' } | { t: 'close' } | { t: 'value'; v: string };

/** Splits response text into tokens. `[…]` stays inside its atom, as in BODY[HEADER.FIELDS (FROM)]. */
export function tokenize(text: string, out: Token[] = []): Token[] {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ') i++;
    else if (c === '(') {
      out.push({ t: 'open' });
      i++;
    } else if (c === ')') {
      out.push({ t: 'close' });
      i++;
    } else if (c === '"') {
      let v = '';
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
        v += text[i++];
      }
      i++;
      out.push({ t: 'value', v });
    } else {
      let v = '';
      let depth = 0;
      while (i < text.length) {
        const d = text[i];
        if (d === '[') depth++;
        else if (d === ']') depth--;
        else if (depth === 0 && (d === ' ' || d === '(' || d === ')')) break;
        v += d;
        i++;
      }
      out.push({ t: 'value', v });
    }
  }
  return out;
}

function nest(tokens: Token[]): Value[] {
  const root: Value[] = [];
  const stack: Value[][] = [root];
  for (const token of tokens) {
    const top = stack[stack.length - 1];
    if (token.t === 'open') {
      const list: Value[] = [];
      top.push(list);
      stack.push(list);
    } else if (token.t === 'close') {
      if (stack.length > 1) stack.pop();
    } else top.push(token.v);
  }
  return root;
}

/** Reads one whole response, with any literals it carries. */
export async function readResponse(reader: LineReader): Promise<Response> {
  const tokens: Token[] = [];
  const first = await reader.line();
  let line = first;
  for (;;) {
    const literal = /\{(\d+)\+?\}$/.exec(line);
    if (!literal) {
      tokenize(line, tokens);
      break;
    }
    tokenize(line.slice(0, literal.index), tokens);
    tokens.push({ t: 'value', v: await reader.bytes(Number(literal[1])) });
    line = await reader.line();
  }
  const values = nest(tokens);
  const tag = typeof values[0] === 'string' ? values.shift() as string : '';
  return { tag, values, line: first };
}

/** `"name"`, escaped for a command. */
export const quote = (text: string) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export interface Done {
  untagged: Response[];
  /** The tagged line's words after OK, response code included, e.g. "[APPENDUID 1 5] Done". */
  text: string;
}

export class Imap {
  private readonly reader: LineReader;
  private n = 0;
  capabilities = new Set<string>();

  constructor(private readonly stream: Stream) {
    this.reader = new LineReader(stream);
  }

  async greeting(): Promise<void> {
    const r = await readResponse(this.reader);
    if (r.tag !== '*' || !/^(OK|PREAUTH)$/i.test(String(r.values[0]))) throw new ImapError(`The server said: ${r.line}`);
  }

  private async send(text: string) {
    await this.stream.write(fromBinary(text));
  }

  /** Runs a command; `literal` is sent once the server asks for it (APPEND). */
  async command(command: string, literal?: string): Promise<Done> {
    const tag = `A${++this.n}`;
    await this.send(literal === undefined ? `${tag} ${command}\r\n` : `${tag} ${command} {${literal.length}}\r\n`);
    const untagged: Response[] = [];
    let waiting = literal !== undefined;
    for (;;) {
      const r = await readResponse(this.reader);
      if (r.tag === '+' && waiting) {
        waiting = false;
        await this.send(`${literal}\r\n`);
      } else if (r.tag === tag) {
        const status = String(r.values[0]).toUpperCase();
        const text = r.line.slice(tag.length + 1 + status.length).trim();
        if (status !== 'OK') throw new ImapError(text || status, status === 'NO');
        return { untagged, text };
      } else if (r.tag === '*') {
        untagged.push(r);
      }
    }
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(`LOGIN ${quote(user)} ${quote(password)}`);
    const caps = await this.command('CAPABILITY');
    for (const r of caps.untagged) {
      if (String(r.values[0]).toUpperCase() === 'CAPABILITY') for (const v of r.values.slice(1)) this.capabilities.add(String(v).toUpperCase());
    }
  }

  async logout(): Promise<void> {
    try {
      await this.command('LOGOUT');
    } catch {
      // Closing anyway.
    }
    this.stream.close();
  }
}

/** FETCH data as a map: { UID: "12", FLAGS: [...], "BODY[...]": "..." }. */
export function fetchData(r: Response): Map<string, Value> | undefined {
  if (r.values.length < 3 || String(r.values[1]).toUpperCase() !== 'FETCH' || !Array.isArray(r.values[2])) return undefined;
  const list = r.values[2];
  const out = new Map<string, Value>();
  for (let i = 0; i + 1 < list.length; i += 2) out.set(String(list[i]).toUpperCase(), list[i + 1]);
  return out;
}

/** The first BODY[…] item of a FETCH, whatever its section. */
export function bodyOf(data: Map<string, Value>): string | undefined {
  for (const [key, value] of data) if (key.startsWith('BODY[') && typeof value === 'string') return value;
  return undefined;
}

/** A response code such as [COPYUID 7 1:3 9:11] or [APPENDUID 7 12] from status text. */
export function responseCode(text: string, name: string): string[] | undefined {
  const m = new RegExp(`\\[${name} ([^\\]]*)\\]`, 'i').exec(text);
  return m ? m[1].trim().split(/\s+/) : undefined;
}

/** Expands a UID set such as "1:3,7" in order. */
export function uidSet(set: string): number[] {
  const out: number[] = [];
  for (const piece of set.split(',')) {
    const [a, b] = piece.split(':').map(Number);
    if (b === undefined) out.push(a);
    else for (let n = Math.min(a, b); n <= Math.max(a, b); n++) out.push(n);
  }
  return out;
}

// Raw RFC 5322 messages, as IMAP serves them, into the shape Gmail's API
// returns (worker/mime.ts reads that). Input is a binary string, one char
// per byte. Headers come out decoded (RFC 2047, RFC 2231); bodies come out
// transfer-decoded as base64url, and text keeps its charset in Content-Type.

import { fromBinary } from './imap';
import { bytesBase64url, type GmailHeader, type GmailPart } from './mime';

const utf8 = new TextDecoder();

function decodeBytes(binary: string, charset: string): string {
  try {
    return new TextDecoder(charset || 'utf-8').decode(fromBinary(binary));
  } catch {
    return utf8.decode(fromBinary(binary));
  }
}

function qp(text: string, header = false): string {
  const s = header ? text.replace(/_/g, ' ') : text.replace(/=\r?\n/g, '');
  return s.replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function base64Binary(text: string): string {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, '');
  try {
    return atob(clean + '='.repeat((4 - (clean.length % 4)) % 4));
  } catch {
    return '';
  }
}

/** A header value with its encoded words decoded; raw 8-bit bytes read as UTF-8. */
export function decodeHeader(value: string): string {
  const words = value.replace(/\?=\s+=\?/g, '?==?');
  const decoded = words.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, text: string) =>
    // Marked so the UTF-8 pass below leaves the result alone.
    `\u0000${decodeBytes(enc.toUpperCase() === 'B' ? base64Binary(text) : qp(text, true), charset.split('*')[0])}\u0000`,
  );
  return decoded
    .split('\u0000')
    .map((piece, i) => (i % 2 === 1 || !/[\x80-\xff]/.test(piece) ? piece : decodeBytes(piece, 'utf-8')))
    .join('');
}

/** Headers, unfolded, in order. */
export function parseHeaders(block: string): GmailHeader[] {
  const out: GmailHeader[] = [];
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    out.push({ name: line.slice(0, colon).trim(), value: decodeHeader(line.slice(colon + 1).trim()) });
  }
  return out;
}

function headerOf(headers: GmailHeader[], name: string): string {
  const lower = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

/** `type/sub; a=b; c="d"` → value and parameters, RFC 2231 continuations and charsets joined. */
export function parseParams(value: string): { value: string; params: Record<string, string> } {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const c of value) {
    if (c === '"') quoted = !quoted;
    if (c === ';' && !quoted) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  parts.push(current);
  const params: Record<string, string> = {};
  const continued: Record<string, { n: number; v: string; encoded: boolean }[]> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    const key = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(key);
    if (m) (continued[m[1]] ??= []).push({ n: Number(m[2] ?? 0), v, encoded: !!m[3] || (!m[2] && key.endsWith('*')) });
    else params[key] = v;
  }
  for (const [key, pieces] of Object.entries(continued)) {
    pieces.sort((a, b) => a.n - b.n);
    let charset = 'utf-8';
    const joined = pieces
      .map((p, i) => {
        let v = p.v;
        if (p.encoded) {
          if (i === 0) {
            const m = /^([^']*)'[^']*'(.*)$/.exec(v);
            if (m) {
              charset = m[1] || charset;
              v = m[2];
            }
          }
          v = v.replace(/%([0-9A-Fa-f]{2})/g, (_x, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        }
        return v;
      })
      .join('');
    params[key] = decodeBytes(joined, charset);
  }
  return { value: parts[0].trim().toLowerCase(), params };
}

function split(raw: string): { head: string; body: string } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { head: raw.slice(0, crlf), body: raw.slice(crlf + 4) };
  if (lf >= 0) return { head: raw.slice(0, lf), body: raw.slice(lf + 2) };
  return { head: raw, body: '' };
}

function children(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const out: string[] = [];
  const lines = body.split(/(?<=\n)/);
  let current: string[] | undefined;
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    if (bare === marker || bare === `${marker}--` || bare.trimEnd() === marker || bare.trimEnd() === `${marker}--`) {
      if (current) out.push(current.join('').replace(/\r?\n$/, ''));
      if (bare.trimEnd().endsWith('--')) return out;
      current = [];
    } else current?.push(line);
  }
  if (current?.length) out.push(current.join('').replace(/\r?\n$/, ''));
  return out;
}

function part(raw: string, partId: string, depth = 0): GmailPart {
  const { head, body } = split(raw);
  const headers = parseHeaders(head);
  const type = parseParams(headerOf(headers, 'Content-Type') || 'text/plain');
  const disposition = parseParams(headerOf(headers, 'Content-Disposition'));
  const filename = disposition.params.filename ?? type.params.name ?? '';
  const mimeType = type.value || 'text/plain';
  if (mimeType.startsWith('multipart/') && type.params.boundary && depth < 20) {
    return {
      partId,
      mimeType,
      filename: '',
      headers,
      body: { size: 0 },
      parts: children(body, type.params.boundary).map((child, i) => part(child, partId ? `${partId}.${i + 1}` : String(i + 1), depth + 1)),
    };
  }
  const encoding = headerOf(headers, 'Content-Transfer-Encoding').trim().toLowerCase();
  const bytes = encoding === 'base64' ? base64Binary(body) : encoding === 'quoted-printable' ? qp(body) : body;
  const named = filename || (mimeType === 'message/rfc822' ? 'message.eml' : '');
  return { partId, mimeType, filename: named, headers, body: { size: bytes.length, data: bytesBase64url(fromBinary(bytes)) } };
}

/** The message's MIME tree, Gmail style. The top part's ID is "". */
export function parseRaw(raw: string): GmailPart {
  return part(raw, '');
}

/** The decoded bytes of the part with this ID. */
export function partBytes(raw: string, partId: string): Uint8Array | undefined {
  const find = (p: GmailPart): GmailPart | undefined => (p.partId === partId ? p : p.parts?.map(find).find(Boolean));
  const found = find(parseRaw(raw));
  if (!found?.body?.data) return undefined;
  const b64 = found.body.data.replace(/-/g, '+').replace(/_/g, '/');
  return fromBinary(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
}

/** A header of a raw message (or its header block), decoded. */
export function rawHeader(raw: string, name: string): string {
  return headerOf(parseHeaders(split(raw).head), name);
}

/** Every address in To, Cc and Bcc, for SMTP. */
export function recipients(raw: string): string[] {
  const headers = parseHeaders(split(raw).head);
  const out: string[] = [];
  for (const name of ['To', 'Cc', 'Bcc']) {
    for (const m of headerOf(headers, name).matchAll(/<([^<>\s]+@[^<>\s]+)>|([^\s,<>"]+@[^\s,<>"]+)/g)) {
      const address = (m[1] ?? m[2]).trim();
      if (!out.some((a) => a.toLowerCase() === address.toLowerCase())) out.push(address);
    }
  }
  return out;
}

/** The raw message without its Bcc line, as it goes out. */
export function withoutBcc(raw: string): string {
  const { head, body } = split(raw);
  const kept = head.replace(/\r?\n[ \t]+/g, (m) => m.replace(/\r?\n/, '\u0001')).split(/\r?\n/).filter((l) => !/^bcc:/i.test(l));
  return `${kept.join('\r\n').replace(/\u0001/g, '\r\n')}\r\n\r\n${body}`;
}

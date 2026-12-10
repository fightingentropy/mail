// Gmail's API message (format=full) → the reader's Message. Gmail has already
// parsed the MIME tree and decoded the headers; bodies are base64url.

import type { Attachment, Message, Unsubscribe } from '../src/api';
import { decodeEntities, hasRemoteImages, htmlToText, replaceCids, stripTrackers } from './html';
import { quotedFrom } from './quotes';

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

export function base64urlBytes(data: string): Uint8Array {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesBase64url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function header(headers: GmailHeader[] | undefined, name: string): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

function charset(part: GmailPart): string {
  const type = header(part.headers, 'Content-Type');
  return /charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1] ?? 'utf-8';
}

function decodeText(part: GmailPart, data: string): string {
  const bytes = base64urlBytes(data);
  try {
    return new TextDecoder(charset(part)).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Every leaf part, depth first. */
export function leaves(part: GmailPart | undefined, out: GmailPart[] = []): GmailPart[] {
  if (!part) return out;
  if (part.parts?.length) for (const child of part.parts) leaves(child, out);
  else out.push(part);
  return out;
}

/** Text parts whose body Gmail left out of the message; their data must be fetched. */
export function missingBodies(message: GmailMessage): GmailPart[] {
  return leaves(message.payload).filter(
    (p) => !p.filename && (p.mimeType === 'text/plain' || p.mimeType === 'text/html') && !p.body?.data && p.body?.attachmentId,
  );
}

/** "Ana Lima <ana@x.org>" → "Ana Lima"; a bare address → its name part. */
export function displayName(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from);
  if (m && m[1].trim()) return m[1].trim();
  const address = (m?.[2] ?? from).trim();
  return address.split('@')[0] || address;
}

export function parseUnsubscribe(headers: GmailHeader[] | undefined): Unsubscribe | undefined {
  const list = header(headers, 'List-Unsubscribe');
  if (!list) return undefined;
  const targets = [...list.matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  const https = targets.find((t) => /^https:\/\//i.test(t));
  const mailto = targets.find((t) => /^mailto:/i.test(t));
  const oneClick = /one-click/i.test(header(headers, 'List-Unsubscribe-Post'));
  const result: Unsubscribe = {};
  if (https && oneClick) result.oneClick = https;
  else if (https) result.url = https;
  if (mailto) result.mailto = mailto;
  return result.oneClick || result.url || result.mailto ? result : undefined;
}

/** A file or picture in a message, with what it takes to fetch it. */
export interface StoredPart {
  partId: string;
  attachmentId?: string;
  /** Small pictures Gmail sends inline, base64url. */
  data?: string;
  filename: string;
  mimeType: string;
  size: number;
  cid?: string;
}

/** A message as the store keeps it. */
export interface StoredMessage {
  id: string;
  threadId: string;
  date: number;
  from: string;
  to: string;
  cc: string;
  subject: string;
  snippet: string;
  labels: string[];
  text: string;
  html?: string;
  parts: StoredPart[];
  messageId: string;
  references: string;
  unsubscribe?: Unsubscribe;
}

/** Largest HTML kept, in characters; D1 rows stop at 2 MB. */
const MAX_HTML = 1_500_000;

export function parseMessage(message: GmailMessage, fetched: Map<string, string> = new Map()): StoredMessage {
  const headers = message.payload?.headers;
  const all = leaves(message.payload);
  const body = (p: GmailPart) => p.body?.data ?? (p.partId ? fetched.get(p.partId) : undefined);
  const textPart = all.find((p) => p.mimeType === 'text/plain' && !p.filename && body(p));
  const htmlPart = all.find((p) => p.mimeType === 'text/html' && !p.filename && body(p));
  let html = htmlPart ? decodeText(htmlPart, body(htmlPart)!) : undefined;
  let text = textPart ? decodeText(textPart, body(textPart)!) : html ? htmlToText(html) : (message.snippet ?? '');
  text = text.replace(/\r\n/g, '\n');
  if (html && html.length > MAX_HTML) html = undefined;

  const parts: StoredPart[] = [];
  for (const p of all) {
    const cid = header(p.headers, 'Content-ID').replace(/^<|>$/g, '').trim() || undefined;
    const isFile = !!p.filename || (!!cid && p.mimeType?.startsWith('image/'));
    if (!isFile || !(p.body?.attachmentId || p.body?.data) || p === textPart || p === htmlPart) continue;
    parts.push({
      partId: p.partId ?? '',
      attachmentId: p.body?.attachmentId,
      data: p.body?.attachmentId ? undefined : p.body?.data,
      filename: p.filename || 'image',
      mimeType: p.mimeType ?? 'application/octet-stream',
      size: p.body?.size ?? 0,
      cid,
    });
  }

  return {
    id: message.id,
    threadId: message.threadId,
    date: Number(message.internalDate ?? 0),
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    subject: header(headers, 'Subject'),
    snippet: decodeEntities(message.snippet ?? ''),
    labels: message.labelIds ?? [],
    text,
    html,
    parts,
    messageId: header(headers, 'Message-ID') || header(headers, 'Message-Id'),
    references: header(headers, 'References'),
    unsubscribe: parseUnsubscribe(headers),
  };
}

/** Files a message shows as attachments: everything but the pictures its HTML shows. */
export function listedFiles(parts: StoredPart[], html: string | undefined): StoredPart[] {
  return parts.filter((p) => !(p.cid && html && html.includes(`cid:${p.cid}`)));
}

/**
 * The reader's view of a stored message. `partUrl` gives the address the page
 * loads a file from.
 */
export function render(m: StoredMessage, partUrl: (part: StoredPart) => string): Message {
  let html = m.html;
  let trackers = 0;
  const files = listedFiles(m.parts, html);
  if (html) {
    const byCid = new Map(m.parts.filter((p) => p.cid).map((p) => [p.cid!, p]));
    html = replaceCids(html, (cid) => {
      const p = byCid.get(cid);
      if (!p) return undefined;
      if (p.data) return `data:${p.mimeType};base64,${p.data.replace(/-/g, '+').replace(/_/g, '/')}`;
      return partUrl(p);
    });
    const stripped = stripTrackers(html);
    html = stripped.html;
    trackers = stripped.removed;
  }
  const attachments: Attachment[] = files.map((p) => ({
    id: partUrl(p),
    filename: p.filename,
    mimeType: p.mimeType,
    size: p.size,
  }));
  return {
    id: m.id,
    from: m.from,
    to: m.to,
    cc: m.cc,
    date: m.date,
    subject: m.subject,
    labels: m.labels,
    text: m.text,
    quoteAt: quotedFrom(m.subject, m.text),
    html,
    trackers,
    remoteImages: html ? hasRemoteImages(html) : false,
    attachments,
    messageId: m.messageId,
    references: m.references,
    unsubscribe: m.unsubscribe,
  };
}

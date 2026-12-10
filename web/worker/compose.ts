// Drafts as RFC 5322 messages: UTF-8 plain text, base64 encoded. Header
// values lose their line breaks, so no field can inject headers. A port of
// mail-core's compose.rs.

import type { DraftInput } from '../src/api';

const oneLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim();

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** RFC 2047 words for non-ASCII header text. */
function encodeText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (base64(chunk + ch).length > 45) {
      words.push(`=?UTF-8?B?${base64(chunk)}?=`);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(`=?UTF-8?B?${base64(chunk)}?=`);
  return words.join('\r\n ');
}

/** Splits `a@x.com, "Lima, Ana" <ana@y.org>` at the commas between addresses. */
export function splitAddressList(list: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (const ch of list) {
    if (ch === '"') quoted = !quoted;
    else if (ch === '<' && !quoted) angle = true;
    else if (ch === '>' && !quoted) angle = false;
    if ((ch === ',' || ch === ';') && !quoted && !angle) {
      if (current.trim()) out.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** [name, address] of one entry. */
export function splitAddress(entry: string): [string, string] {
  const m = /^\s*(.*?)\s*<([^>]*)>\s*$/.exec(entry);
  if (!m) return ['', entry.trim()];
  return [m[1].replace(/^"|"$/g, '').trim(), m[2].trim()];
}

function phrase(name: string): string {
  if (!/^[\x20-\x7e]*$/.test(name)) return encodeText(name);
  return /[()<>\[\]:;@\\,."]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
}

function addressHeader(list: string): string {
  return splitAddressList(oneLine(list))
    .map((entry) => {
      const [name, address] = splitAddress(entry);
      return name ? `${phrase(name)} <${address}>` : address;
    })
    .join(', ');
}

export function invalidAddresses(list: string): string[] {
  return splitAddressList(list).filter((entry) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(splitAddress(entry)[1]));
}

/** `extra` are whole header lines to add, such as Date and Message-ID for iCloud, which adds neither. */
export function toRfc5322(draft: DraftInput, from: string, extra: string[] = []): string {
  const headers = [`From: ${addressHeader(from)}`];
  if (draft.to.trim()) headers.push(`To: ${addressHeader(draft.to)}`);
  if (draft.cc.trim()) headers.push(`Cc: ${addressHeader(draft.cc)}`);
  headers.push(`Subject: ${encodeText(oneLine(draft.subject))}`);
  headers.push(...extra.map(oneLine));
  if (draft.inReplyTo) headers.push(`In-Reply-To: ${oneLine(draft.inReplyTo)}`);
  if (draft.references) headers.push(`References: ${oneLine(draft.references)}`);
  headers.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64');
  const body = base64(draft.body.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
  const lines = body.match(/.{1,76}/g) ?? [];
  return `${headers.join('\r\n')}\r\n\r\n${lines.join('\r\n')}\r\n`;
}

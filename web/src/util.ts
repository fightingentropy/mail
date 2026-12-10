// Small helpers for the page: escaping, dates, links, the API.

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function http<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    headers: { 'x-mail': '1', ...(json !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 401 || (res.redirected && !res.url.includes(location.host))) {
    location.reload();
    throw new Error('Signing in again…');
  }
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    // Access sends its sign-in page when the session ends.
    location.reload();
    throw new Error('Signing in again…');
  }
  const body = await res.json();
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `The server answered ${res.status}.`);
  return body as T;
}

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const full = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const long = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** "14:05" today, "12 Nov" this year, else "12 Nov 2025". */
export function shortDate(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return time.format(d);
  if (d.getFullYear() === now.getFullYear()) return dayMonth.format(d);
  return full.format(d);
}

export const longDate = (ms: number) => long.format(new Date(ms));

export function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return shortDate(ms);
}

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "Ana Lima <ana@x.org>" → ["Ana Lima", "ana@x.org"]. */
export function person(from: string): [string, string] {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from);
  if (m) return [m[1].trim() || m[2].split('@')[0], m[2].trim()];
  const address = from.trim();
  return [address.split('@')[0] || address, address];
}

/** A long address shows as its site and an ellipsis: `click.shop.example/…`. */
function shortUrl(url: string): string {
  if (url.length <= 60) return url;
  try {
    const u = new URL(url);
    return `${u.host}/…`;
  } catch {
    return url.slice(0, 57) + '…';
  }
}

/** Plain text with web and email addresses made into links. */
export function linkify(text: string): string {
  const re = /\b(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(last, m.index));
    const value = m[0];
    if (value.includes('://')) {
      out += `<a href="${esc(value)}" target="_blank" rel="noopener noreferrer" title="${esc(value)}">${esc(shortUrl(value))}</a>`;
    } else {
      out += `<a href="#" data-mailto="${esc(value)}" title="Write to ${esc(value)}">${esc(value)}</a>`;
    }
    last = m.index! + value.length;
  }
  return out + esc(text.slice(last));
}

/** Whether `typed` picks out `name`: a run of its letters, or the first letters of its words ("gi" for Go to Inbox). */
export function matches(name: string, typed: string): number {
  const n = name.toLowerCase();
  const t = typed.toLowerCase().trim();
  if (!t) return 1;
  if (n.startsWith(t)) return 4;
  if (n.split(/\s+/).some((w) => w.startsWith(t))) return 3;
  const initials = n
    .split(/\s+/)
    .map((w) => w[0])
    .join('');
  if (initials.startsWith(t)) return 2;
  return n.includes(t) ? 1 : 0;
}

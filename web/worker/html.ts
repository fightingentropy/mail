// HTML handling for the reader: tracking pixels out (a port of mail-core's
// trackers.rs), `cid:` pictures pointed at the Worker, and plain text from
// HTML when a message has no text part.

const TRACKERS = [
  'list-manage.com/track/open',
  'mandrillapp.com/track/open',
  'sendgrid.net/wf/open',
  '/wf/open?upn=',
  'awstrack.me/i0/',
  'pstmrk.it/open',
  'mjt.lu/oo/',
  'exct.net/open.aspx',
  'rs6.net/on.jsp',
  'hubspotemail.net/e2t/o',
  'track.customer.io/e/o/',
  'via.intercom.io/o/',
  'open.convertkit-mail',
  'linkedin.com/emimp/',
  'google-analytics.com/collect',
  'emltrk.com',
  'mailtrack.io/trace',
  'r.superhuman.com',
  't.yesware.com/t/',
  'mailfoogae.appspot.com/t',
  'track.mixmax.com/api/track',
  'mailstat.us/tr',
  'sidekickopen',
  'tracking.cirrusinsight.com',
  'contactmonkey.com/api/v1/tracker',
  'salesloft.com/email_trackers',
  'close.io/email_opened',
  'bl-1.com',
];

/** The value of attribute `name` in the text of a tag, entities left as they are. */
export function attribute(tag: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|[\\s/"'])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

function declaration(style: string, name: string): string | undefined {
  for (const pair of style.split(';')) {
    const colon = pair.indexOf(':');
    if (colon < 0) continue;
    if (pair.slice(0, colon).trim().toLowerCase() === name) {
      return pair.slice(colon + 1).toLowerCase().replace('!important', '').trim();
    }
  }
  return undefined;
}

function pixels(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  let v = value.trim().replace(/\/$/, '').trim();
  if (v.endsWith('px')) v = v.slice(0, -2).trim();
  if (!/^[\d.]+$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const isRemote = (src: string) => /^(https?:)?\/\//i.test(src.trim());

function isTracker(tag: string): boolean {
  const src = attribute(tag, 'src');
  if (!src || !isRemote(src)) return false;
  const lower = src.trim().toLowerCase();
  if (TRACKERS.some((t) => lower.includes(t))) return true;
  const style = attribute(tag, 'style') ?? '';
  if (declaration(style, 'display') === 'none' || declaration(style, 'visibility') === 'hidden') return true;
  const side = (name: string) =>
    pixels(declaration(style, name) ?? declaration(style, `max-${name}`) ?? attribute(tag, name));
  const w = side('width');
  const h = side('height');
  return w !== undefined && h !== undefined && w <= 1 && h <= 1;
}

/** `html` without tracking pixels, and how many came out. */
export function stripTrackers(html: string): { html: string; removed: number } {
  let removed = 0;
  const out = html.replace(/<img(?=[\s/>])[^>]*>/gi, (tag) => {
    if (isTracker(tag)) {
      removed++;
      return '';
    }
    return tag;
  });
  return { html: out, removed };
}

/** Whether the HTML loads anything from the sender's servers. */
export function hasRemoteImages(html: string): boolean {
  for (const m of html.matchAll(/<img(?=[\s/>])[^>]*>/gi)) {
    const src = attribute(m[0], 'src');
    if (src && isRemote(src)) return true;
  }
  return /url\(\s*['"]?(https?:)?\/\//i.test(html) || /\sbackground\s*=\s*["']?https?:/i.test(html);
}

/** Points `cid:` pictures at `url(cid)`; a picture the message doesn't carry is left alone. */
export function replaceCids(html: string, url: (cid: string) => string | undefined): string {
  return html.replace(/(["'(])cid:([^"')\s>]+)/gi, (whole, quote: string, cid: string) => {
    const target = url(decodeURIComponent(cid));
    return target ? `${quote}${target}` : whole;
  });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Readable text from HTML, links kept as "words (address)" when they differ. */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const words = inner.replace(/<[^>]+>/g, '').trim();
      if (!/^https?:/i.test(href)) return inner;
      return words && !href.includes(words) ? `${inner} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li|table|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

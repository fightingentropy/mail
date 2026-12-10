import { describe, expect, test } from 'bun:test';
import { invalidAddresses, splitAddressList, toRfc5322 } from './compose';
import { hasRemoteImages, htmlToText, replaceCids, stripTrackers } from './html';
import { bytesBase64url, parseMessage, parseUnsubscribe, render, type GmailMessage } from './mime';
import { quotedFrom } from './quotes';
import { ftsQuery } from './store';

const b64 = (s: string) => bytesBase64url(new TextEncoder().encode(s));

describe('trackers', () => {
  test('removes one-pixel and known tracking images, keeps the rest', () => {
    const html = '<p>Hi</p><img src="https://x.example/logo.png" width="120"><img src="https://t.example/o.gif" width="1" height="1"><img src="https://list-manage.com/track/open?u=1"><img src="cid:logo">';
    const { html: out, removed } = stripTrackers(html);
    expect(removed).toBe(2);
    expect(out).toContain('logo.png');
    expect(out).toContain('cid:logo');
  });
  test('a hidden remote image is a tracker; a style size beats the attribute', () => {
    expect(stripTrackers('<img src="https://a.example/x" style="display:none">').removed).toBe(1);
    expect(stripTrackers('<img src="https://a.example/x" width="1" height="1" style="width:300px">').removed).toBe(0);
  });
  test('knows when HTML loads remote images', () => {
    expect(hasRemoteImages('<img src="cid:a">')).toBe(false);
    expect(hasRemoteImages('<img src="https://a.example/b.png">')).toBe(true);
    expect(hasRemoteImages('<td style="background:url(https://a.example/b.png)">')).toBe(true);
  });
  test('points cid pictures at the Worker', () => {
    expect(replaceCids('<img src="cid:a@b">', (cid) => (cid === 'a@b' ? '/api/part?x' : undefined))).toBe('<img src="/api/part?x">');
  });
});

describe('quotes', () => {
  test('folds a quoted reply after the attribution line', () => {
    const text = 'Sounds good.\n\nOn Thu, 12 Nov 2026 at 09:14, Sam <sam@x.test> wrote:\n> Hello\n> there';
    expect(quotedFrom('Re: hi', text)).toBe(text.indexOf('On Thu'));
  });
  test('never folds a forward or a reply between the quoted lines', () => {
    expect(quotedFrom('Fwd: hi', 'See below\n\nOn 1 Jan 2026, A <a@b.c> wrote:\n> x')).toBeUndefined();
    expect(quotedFrom('Re: hi', 'Top\n\nOn 1 Jan 2026, A <a@b.c> wrote:\n> one\nmy answer\n> two')).toBeUndefined();
  });
  test('a message that is only a quote shows whole', () => {
    expect(quotedFrom('Re: hi', 'On 1 Jan 2026, A <a@b.c> wrote:\n> x\n> y')).toBeUndefined();
  });
});

describe('compose', () => {
  test('splits address lists at the right commas', () => {
    expect(splitAddressList('a@x.com, "Lima, Ana" <ana@y.org>')).toEqual(['a@x.com', '"Lima, Ana" <ana@y.org>']);
    expect(invalidAddresses('a@x.com, nope')).toEqual(['nope']);
  });
  test('builds a reply that threads and cannot inject headers', () => {
    const raw = toRfc5322({ account: 'me@x.com', to: 'Ana Lima <ana@y.org>', cc: '', subject: 'Re: Café\r\nBcc: evil@z.com', body: 'Hi\nthere', inReplyTo: '<1@y>', references: '<0@y> <1@y>' }, 'Me <me@x.com>');
    const [head, body] = raw.split('\r\n\r\n');
    expect(head).toContain('In-Reply-To: <1@y>');
    expect(head).toContain('Subject: =?UTF-8?B?');
    expect(head.split('\r\n').some((l) => l.startsWith('Bcc:'))).toBe(false);
    expect(atob(body.replace(/\s/g, ''))).toBe('Hi\r\nthere');
  });
});

describe('messages', () => {
  const message: GmailMessage = {
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'Hello &amp; welcome',
    internalDate: '1700000000000',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Ana <ana@y.org>' },
        { name: 'Subject', value: 'Hi' },
        { name: 'List-Unsubscribe', value: '<mailto:u@y.org>, <https://y.org/u>' },
        { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
      ],
      parts: [
        {
          mimeType: 'multipart/related',
          parts: [
            { partId: '0.0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }], body: { data: b64('Hello\r\nworld') } },
            { partId: '0.1', mimeType: 'text/html', body: { data: b64('<p>Hello <img src="cid:pic"></p><img src="https://t.example/o.gif" width="1" height="1">') } },
            { partId: '0.2', mimeType: 'image/png', filename: 'pic.png', headers: [{ name: 'Content-ID', value: '<pic>' }], body: { attachmentId: 'A1', size: 10 } },
          ],
        },
        { partId: '1', mimeType: 'application/pdf', filename: 'ticket.pdf', body: { attachmentId: 'A2', size: 2048 } },
      ],
    },
  };
  test('parses text, HTML, files and unsubscribe', () => {
    const stored = parseMessage(message);
    expect(stored.text).toBe('Hello\nworld');
    expect(stored.snippet).toBe('Hello & welcome');
    expect(stored.parts.map((p) => p.filename)).toEqual(['pic.png', 'ticket.pdf']);
    expect(stored.unsubscribe).toEqual({ oneClick: 'https://y.org/u', mailto: 'mailto:u@y.org' });
    const shown = render(stored, (p) => `/part/${p.partId}`);
    expect(shown.html).toContain('src="/part/0.2"');
    expect(shown.trackers).toBe(1);
    expect(shown.attachments.map((a) => a.filename)).toEqual(['ticket.pdf']);
  });
  test('an unsubscribe link without one-click is a page to open', () => {
    expect(parseUnsubscribe([{ name: 'List-Unsubscribe', value: '<https://y.org/u>' }])).toEqual({ url: 'https://y.org/u' });
  });
  test('HTML becomes readable text', () => {
    expect(htmlToText('<style>x{}</style><p>Hi &amp; bye</p><a href="https://a.example/x">Track</a>')).toBe('Hi & bye\nTrack (https://a.example/x)');
  });
});

test('search words are prefixes', () => {
  expect(ftsQuery('flight lis"bon a')).toBe('"flight"* "lisbon"*');
});

// A made-up Gmail for trying the web version without a Google account
// (DEMO=true in .dev.vars). Every name and address is fictional; the mail is
// the desktop's demo mailbox. It answers the same calls as Gmail, so the
// real sync, store and API run against it.

import { GmailError, type Draft, type GmailApi, type GmailLabel, type HistoryRecord } from './gmail';
import { base64urlBytes, bytesBase64url, type GmailMessage, type GmailPart } from './mime';

export const DEMO_ACCOUNTS = ['you@example.com', 'you@studio.example'];

interface Mail {
  thread: string;
  hoursAgo: number;
  from: [string, string];
  subject: string;
  body: string;
  labels: string[];
  attachment?: [string, string, number];
  html?: string;
}

const NEWSLETTER_HTML = `<!DOCTYPE html>
<html><head><title>Rust Weekly</title></head>
<body style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 40px auto; color: #222">
<h1 style="font-size: 28px">Rust Weekly</h1>
<h2 style="font-size: 18px">Top stories</h2>
<ul>
<li><a href="https://rustweekly.example/issues/212#sync">Writing a sync engine that survives quota limits</a></li>
<li><a href="https://rustweekly.example/issues/212#fts5">SQLite FTS5: trigram or unicode61?</a></li>
<li><a href="https://rustweekly.example/issues/212#egui">What's new in egui 0.36</a></li>
</ul>
<p><a href="https://rustweekly.example/unsubscribe">Unsubscribe</a></p>
<img src="https://rustweekly.example/open.gif?reader=demo" width="1" height="1" alt="">
</body></html>`;

const MAILBOX: Mail[] = [
  { thread: 't-offer', hoursAgo: 1, from: ['Priya Raman', 'priya@lumen.example'], subject: 'Next steps: senior full-stack engineer', body: "Hi,\n\nThanks again for the conversation on Thursday. The team enjoyed the systems design discussion, especially the offline sync trade-offs.\n\nWe'd like to invite you to a final round next week: a pairing session in the morning and a chat with our CTO after lunch. Could you share a few times that work between Tuesday and Thursday?\n\nBest,\nPriya", labels: ['INBOX', 'UNREAD', 'IMPORTANT', 'Label_work'] },
  { thread: 't-rail', hoursAgo: 3, from: ['Northline Rail', 'tickets@northline.example'], subject: 'Your e-ticket: London to Edinburgh', body: 'Booking reference QX7-41K\n\nSat 15 Nov, depart 08:00, arrive 12:21\nCoach C, seat 42 (window, table)\n\nShow the attached ticket on your phone or print it. Your seat reservation is valid only on this train.\n\nChange seats or add a railcard at https://northline.example/booking/QX7-41K', labels: ['INBOX', 'UNREAD', 'Label_travel'], attachment: ['eticket-QX741K.pdf', 'application/pdf', 84_000] },
  { thread: 't-review', hoursAgo: 5, from: ['Sam Okafor', 'sam@buildkite.test'], subject: 'Code review: offline queue for triage', body: 'Looked through the pending-changes queue. The re-apply after sync is a nice touch; it fixes the flicker I saw when archiving during a sync.\n\nOne question: should refused changes surface somewhere, or is dropping them silently enough for v1?', labels: ['INBOX', 'Label_work'] },
  { thread: 't-review', hoursAgo: 4, from: ['Alex Rivera', 'you@example.com'], subject: 'Re: Code review: offline queue for triage', body: "Good question. For v1 the status bar reports them after sync, and the next sync shows Gmail's state anyway. I'll add a log view if it turns out to matter.\n\nOn Thu, 12 Nov 2026 at 09:14, Sam Okafor <sam@buildkite.test> wrote:\n> Looked through the pending-changes queue. The re-apply after sync is a nice touch; it fixes the flicker I saw when archiving during a sync.\n>\n> One question: should refused changes surface somewhere, or is dropping them silently enough for v1?", labels: ['SENT'] },
  { thread: 't-review', hoursAgo: 2, from: ['Sam Okafor', 'sam@buildkite.test'], subject: 'Re: Code review: offline queue for triage', body: "Works for me. Approved. Ship it.\n\nOn Thu, 12 Nov 2026 at 10:02, Alex Rivera <you@example.com> wrote:\n> Good question. For v1 the status bar reports them after sync, and the next sync shows Gmail's state anyway. I'll add a log view if it turns out to matter.", labels: ['INBOX', 'UNREAD', 'Label_work'] },
  { thread: 't-energy', hoursAgo: 26, from: ['Brightwater Energy', 'bills@brightwater.example'], subject: 'Your October bill is ready', body: 'Amount due: £64.18\nDirect debit on 18 Nov.\n\nThis month you used 9% less electricity than last October.', labels: ['INBOX', 'Label_receipts'], attachment: ['bill-october.pdf', 'application/pdf', 120_000] },
  { thread: 't-dinner', hoursAgo: 30, from: ['Maya Chen', 'maya@fastmail.test'], subject: 'Dinner Friday?', body: "There's a new Georgian place near Borough Market. 7:30? I can book for four if Leo and Ana are around.", labels: ['INBOX', 'STARRED'] },
  { thread: 't-newsletter', hoursAgo: 52, from: ['Rust Weekly', 'editor@rustweekly.example'], subject: 'This week: async traits, SQLite tips and egui 0.36', body: "Top stories\n\n- Writing a sync engine that survives quota limits\n- SQLite FTS5: trigram or unicode61?\n- What's new in egui 0.36\n\nRead online: https://rustweekly.example/issues/212\nUnsubscribe: https://rustweekly.example/unsubscribe", labels: ['INBOX', 'CATEGORY_UPDATES'], html: NEWSLETTER_HTML },
  { thread: 't-flat', hoursAgo: 72, from: ['Hollis Lettings', 'team@hollis.example'], subject: 'Inspection on 21 November', body: "Hello,\n\nA routine inspection of the flat is booked for Friday 21 November between 10:00 and 12:00. You don't need to be home. Reply if the time doesn't work.\n\nKind regards,\nHollis Lettings", labels: ['INBOX'] },
  { thread: 't-receipt', hoursAgo: 96, from: ['Paper & Co', 'orders@paperco.example'], subject: 'Receipt for order 20931', body: 'Thanks for your order.\n\n1 × A5 dot-grid notebook  £14.00\n1 × fineliner set         £9.50\nDelivery                 free\nTotal                    £23.50', labels: ['Label_receipts'] },
  { thread: 't-meetup', hoursAgo: 144, from: ['London Rust', 'hello@ldnrust.example'], subject: 'Talk accepted: building a native email client', body: 'Great news, your talk is accepted for the December meetup. 25 minutes plus questions. Slides by the 5th, please.', labels: ['INBOX', 'STARRED', 'Label_work'] },
];

const WORK_MAILBOX: Mail[] = [
  { thread: 'w-onboarding', hoursAgo: 2, from: ['Lena Brandt', 'lena@studio.example'], subject: 'Comments on the onboarding flow', body: 'Left a few comments on the second and third screens. The copy is close; the empty state needs one more pass.\n\nCan we look at it together tomorrow morning?', labels: ['INBOX', 'UNREAD', 'Label_clients'] },
  { thread: 'w-standup', hoursAgo: 8, from: ['Omar Haddad', 'omar@studio.example'], subject: 'Standup moves to 10:30', body: 'From Monday, standup is at 10:30 so the Lisbon folks can join. Same room, same link.', labels: ['INBOX', 'UNREAD'] },
  { thread: 'w-invoice', hoursAgo: 30, from: ['Ledgerly', 'billing@ledgerly.example'], subject: 'Invoice 2026-114 paid', body: 'Thanks! We received your payment for invoice 2026-114.', labels: ['INBOX'] },
];

const SYSTEM = ['INBOX', 'STARRED', 'SENT', 'DRAFT', 'SPAM', 'TRASH', 'UNREAD', 'IMPORTANT'];
const text64 = (s: string) => bytesBase64url(new TextEncoder().encode(s));

interface Box {
  labels: GmailLabel[];
  messages: Map<string, GmailMessage>;
  history: { id: number; record: HistoryRecord }[];
  historyId: number;
  drafts: Map<string, string>;
}

const boxes = new Map<string, Box>();

function seed(address: string, mail: Mail[], user: [string, string][]): Box {
  const now = Date.now();
  const messages = new Map<string, GmailMessage>();
  mail.forEach((m, i) => {
    const id = `${address.split('@')[1].split('.')[0]}-${i}`;
    const headers = [
      { name: 'From', value: `${m.from[0]} <${m.from[1]}>` },
      { name: 'To', value: m.from[1] === address ? 'Sam Okafor <sam@buildkite.test>' : `You <${address}>` },
      { name: 'Subject', value: m.subject },
      { name: 'Message-ID', value: `<${id}@demo.example>` },
    ];
    if (m.html) {
      headers.push({ name: 'List-Unsubscribe', value: '<https://rustweekly.example/leave/demo>' });
      headers.push({ name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' });
    }
    const parts: GmailPart[] = [{ partId: '0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }], body: { data: text64(m.body), size: m.body.length } }];
    if (m.html) parts.push({ partId: '1', mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: text64(m.html), size: m.html.length } });
    if (m.attachment) parts.push({ partId: '2', mimeType: m.attachment[1], filename: m.attachment[0], body: { attachmentId: `att-${id}`, size: m.attachment[2] } });
    messages.set(id, {
      id,
      threadId: m.thread,
      labelIds: m.labels,
      snippet: m.body.split(/\s+/).join(' ').slice(0, 120),
      internalDate: String(now - m.hoursAgo * 3_600_000 - (i % 7) * 60_000),
      payload: { mimeType: 'multipart/mixed', headers, parts },
    });
  });
  return {
    labels: [...SYSTEM.map((id): GmailLabel => ({ id, name: id, type: 'system' })), ...user.map(([id, name]): GmailLabel => ({ id, name, type: 'user' }))],
    messages,
    history: [],
    historyId: 1000,
    drafts: new Map(),
  };
}

function box(address: string): Box {
  let b = boxes.get(address);
  if (!b) {
    b = address === DEMO_ACCOUNTS[0] ? seed(address, MAILBOX, [['Label_receipts', 'Receipts'], ['Label_travel', 'Travel'], ['Label_work', 'Work']]) : seed(address, WORK_MAILBOX, [['Label_clients', 'Clients']]);
    boxes.set(address, b);
  }
  return b;
}

/** A tiny PDF so attachments open. */
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 52>>stream
BT /F1 18 Tf 30 60 Td (Demo attachment) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

export class DemoGmail implements GmailApi {
  constructor(private readonly address: string) {}

  private get box() {
    return box(this.address);
  }

  private changed(record: HistoryRecord) {
    this.box.history.push({ id: ++this.box.historyId, record });
  }

  private relabel(id: string, add: string[], remove: string[]) {
    const m = this.box.messages.get(id);
    if (!m) return;
    m.labelIds = [...new Set([...(m.labelIds ?? []).filter((l) => !remove.includes(l)), ...add])];
    this.changed({ labelsAdded: [{ message: { id, labelIds: m.labelIds } }] });
  }

  private inThread(threadId: string) {
    return [...this.box.messages.values()].filter((m) => m.threadId === threadId);
  }

  async profile() {
    return { historyId: String(this.box.historyId) };
  }
  async userinfo() {
    return { given_name: 'Alex' };
  }
  async labels() {
    return this.box.labels;
  }
  async listMessages(_q: string) {
    const all = [...this.box.messages.values()].filter((m) => !m.labelIds?.some((l) => l === 'SPAM' || l === 'TRASH'));
    all.sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
    return { ids: all.map((m) => m.id) };
  }
  async message(id: string) {
    const m = this.box.messages.get(id);
    if (!m) throw new GmailError(404, 'Not Found');
    return structuredClone(m);
  }
  async history(start: string) {
    const from = Number(start);
    if (from < 1000) throw new GmailError(404, 'History gone');
    return { history: this.box.history.filter((h) => h.id > from).map((h) => h.record), historyId: String(this.box.historyId) };
  }
  async modifyThread(id: string, add: string[], remove: string[]) {
    for (const m of this.inThread(id)) this.relabel(m.id, add, remove);
  }
  async trashThread(id: string) {
    for (const m of this.inThread(id)) this.relabel(m.id, ['TRASH'], ['INBOX']);
  }
  async untrashThread(id: string) {
    for (const m of this.inThread(id)) this.relabel(m.id, [], ['TRASH']);
  }
  private putDraft(draftId: string, raw: string, threadId?: string): Draft {
    const text = new TextDecoder().decode(base64urlBytes(raw));
    const [head, body64] = text.split('\r\n\r\n');
    const headers = head.split('\r\n').map((line) => {
      const colon = line.indexOf(':');
      return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
    });
    const body = new TextDecoder().decode(Uint8Array.from(atob(body64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
    const previous = this.box.drafts.get(draftId);
    if (previous) {
      this.box.messages.delete(previous);
      this.changed({ messagesDeleted: [{ message: { id: previous } }] });
    }
    const id = `draft-${crypto.randomUUID().slice(0, 8)}`;
    const message: GmailMessage = {
      id,
      threadId: threadId ?? id,
      labelIds: ['DRAFT'],
      snippet: body.slice(0, 120),
      internalDate: String(Date.now()),
      payload: { mimeType: 'text/plain', headers: [...headers, { name: 'Message-ID', value: `<${id}@demo.example>` }], body: { data: text64(body) } },
    };
    this.box.messages.set(id, message);
    this.box.drafts.set(draftId, id);
    this.changed({ messagesAdded: [{ message: { id, threadId: message.threadId, labelIds: ['DRAFT'] } }] });
    return { id: draftId, messageId: id };
  }
  async createDraft(raw: string, threadId?: string) {
    return this.putDraft(`r-${crypto.randomUUID().slice(0, 8)}`, raw, threadId);
  }
  async updateDraft(id: string, raw: string, threadId?: string) {
    if (!this.box.drafts.has(id)) throw new GmailError(404, 'Not Found');
    return this.putDraft(id, raw, threadId);
  }
  async deleteDraft(id: string) {
    const messageId = this.box.drafts.get(id);
    if (!messageId) throw new GmailError(404, 'Not Found');
    this.box.drafts.delete(id);
    this.box.messages.delete(messageId);
    this.changed({ messagesDeleted: [{ message: { id: messageId } }] });
  }
  async sendDraft(id: string) {
    const messageId = this.box.drafts.get(id);
    const m = messageId && this.box.messages.get(messageId);
    if (!m) throw new GmailError(404, 'Not Found');
    this.box.drafts.delete(id);
    this.relabel(m.id, ['SENT'], ['DRAFT']);
    return { id: m.id, threadId: m.threadId };
  }
  async drafts() {
    return [...this.box.drafts].map(([id, messageId]) => ({ id, messageId }));
  }
  async attachment() {
    return text64(PDF);
  }
}

/** The demo newsletter's one-step unsubscribe, answered here instead of on the internet. */
export const isDemoUnsubscribe = (url: string) => url.startsWith('https://rustweekly.example/');

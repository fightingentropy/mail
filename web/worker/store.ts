// The D1 copy of the mailbox: what the sync writes and the pages read.

import type { Label, ThreadSummary } from '../src/api';
import { splitAddress, splitAddressList } from './compose';
import { displayName, type StoredMessage, type StoredPart } from './mime';

const SYSTEM_LABELS = new Set(['INBOX', 'SENT', 'DRAFT', 'STARRED', 'IMPORTANT', 'SPAM', 'TRASH', 'UNREAD', 'CHAT']);
export const PAGE = 50;

const labelText = (labels: string[]) => ` ${[...new Set(labels)].join(' ')} `;
const labelList = (text: string) => text.trim().split(/\s+/).filter(Boolean);

interface MessageRow {
  account: string;
  id: string;
  thread_id: string;
  date: number;
  from_addr: string;
  to_addr: string;
  cc: string;
  subject: string;
  snippet: string;
  labels: string;
  body_text: string;
  html: string | null;
  parts: string;
  message_id: string;
  refs: string;
  unsubscribe: string | null;
}

export function fromRow(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    date: row.date,
    from: row.from_addr,
    to: row.to_addr,
    cc: row.cc,
    subject: row.subject,
    snippet: row.snippet,
    labels: labelList(row.labels),
    text: row.body_text,
    html: row.html ?? undefined,
    parts: JSON.parse(row.parts) as StoredPart[],
    messageId: row.message_id,
    references: row.refs,
    unsubscribe: row.unsubscribe ? JSON.parse(row.unsubscribe) : undefined,
  };
}

export class Store {
  constructor(readonly db: D1Database) {}

  /** `locations` is iCloud's: where the message's copies are. */
  upsert(account: string, m: StoredMessage, locations?: unknown): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO messages (account, id, thread_id, date, from_addr, to_addr, cc, subject, snippet, labels, body_text, html, parts, has_attachment, message_id, refs, unsubscribe, locations)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT (account, id) DO UPDATE SET thread_id = excluded.thread_id, date = excluded.date, from_addr = excluded.from_addr,
           to_addr = excluded.to_addr, cc = excluded.cc, subject = excluded.subject, snippet = excluded.snippet, labels = excluded.labels,
           body_text = excluded.body_text, html = excluded.html, parts = excluded.parts, has_attachment = excluded.has_attachment,
           message_id = excluded.message_id, refs = excluded.refs, unsubscribe = excluded.unsubscribe, locations = excluded.locations`,
      )
      .bind(
        account,
        m.id,
        m.threadId,
        m.date,
        m.from,
        m.to,
        m.cc,
        m.subject,
        m.snippet,
        labelText(m.labels),
        m.text,
        m.html ?? null,
        JSON.stringify(m.parts),
        m.parts.some((p) => !p.cid) ? 1 : 0,
        m.messageId,
        m.references,
        m.unsubscribe ? JSON.stringify(m.unsubscribe) : null,
        locations === undefined ? null : JSON.stringify(locations),
      );
  }

  setLabels(account: string, id: string, labels: string[]): D1PreparedStatement {
    return this.db.prepare('UPDATE messages SET labels = ? WHERE account = ? AND id = ?').bind(labelText(labels), account, id);
  }

  remove(account: string, id: string): D1PreparedStatement {
    return this.db.prepare('DELETE FROM messages WHERE account = ? AND id = ?').bind(account, id);
  }

  async has(account: string, ids: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const { results } = await this.db
        .prepare(`SELECT id FROM messages WHERE account = ? AND id IN (${chunk.map(() => '?').join(',')})`)
        .bind(account, ...chunk)
        .all<{ id: string }>();
      for (const r of results) found.add(r.id);
    }
    return found;
  }

  /** Changes the labels of every message in a thread, here, after Gmail has. */
  async relabelThread(account: string, threadId: string, add: string[], remove: string[]): Promise<void> {
    const { results } = await this.db
      .prepare('SELECT id, labels FROM messages WHERE account = ? AND thread_id = ?')
      .bind(account, threadId)
      .all<{ id: string; labels: string }>();
    if (!results.length) return;
    await this.db.batch(
      results.map((r) => {
        const labels = labelList(r.labels).filter((l) => !remove.includes(l));
        return this.setLabels(account, r.id, [...labels, ...add]);
      }),
    );
  }

  async thread(account: string, threadId: string): Promise<StoredMessage[]> {
    const { results } = await this.db
      .prepare('SELECT * FROM messages WHERE account = ? AND thread_id = ? ORDER BY date')
      .bind(account, threadId)
      .all<MessageRow>();
    return results.map(fromRow);
  }

  async message(account: string, id: string): Promise<StoredMessage | undefined> {
    const row = await this.db.prepare('SELECT * FROM messages WHERE account = ? AND id = ?').bind(account, id).first<MessageRow>();
    return row ? fromRow(row) : undefined;
  }

  async labels(account: string): Promise<Label[]> {
    const { results } = await this.db
      .prepare('SELECT id, name, type FROM labels WHERE account = ? ORDER BY type, name COLLATE NOCASE')
      .bind(account)
      .all<Label>();
    return results;
  }

  replaceLabels(account: string, labels: { id: string; name: string; type: string }[]): D1PreparedStatement[] {
    return [
      this.db.prepare('DELETE FROM labels WHERE account = ?').bind(account),
      ...labels.map((l) =>
        this.db
          .prepare('INSERT INTO labels (account, id, name, type) VALUES (?, ?, ?, ?)')
          .bind(account, l.id, l.name, SYSTEM_LABELS.has(l.id) || l.type === 'system' ? 'system' : 'user'),
      ),
    ];
  }

  /** Unread conversations per label, for the sidebar's counts. */
  async unread(accounts: string[]): Promise<Record<string, number>> {
    const { results } = await this.db
      .prepare(
        `SELECT labels, account, thread_id FROM messages
         WHERE account IN (${accounts.map(() => '?').join(',')}) AND labels LIKE '% UNREAD %'
           AND labels NOT LIKE '% TRASH %' AND labels NOT LIKE '% SPAM %'`,
      )
      .bind(...accounts)
      .all<{ labels: string; account: string; thread_id: string }>();
    const seen = new Map<string, Set<string>>();
    for (const r of results) {
      for (const l of labelList(r.labels)) {
        if (l === 'UNREAD') continue;
        // Per account always; Gmail's own labels also summed over every account.
        const keys = SYSTEM_LABELS.has(l) ? [`${r.account}/${l}`, l] : [`${r.account}/${l}`];
        for (const key of keys) {
          let set = seen.get(key);
          if (!set) seen.set(key, (set = new Set()));
          set.add(`${r.account}/${r.thread_id}`);
        }
      }
    }
    return Object.fromEntries([...seen].map(([k, v]) => [k, v.size]));
  }

  /**
   * One page of conversations newest first. `label` is a Gmail label ID or
   * ALL; `query` searches subject, people and text, each word as a prefix.
   */
  async threads(accounts: string[], label: string, query: string, offset: number): Promise<{ threads: ThreadSummary[]; more: boolean }> {
    const where = [`account IN (${accounts.map(() => '?').join(',')})`];
    const binds: unknown[] = [...accounts];
    if (label === 'TRASH' || label === 'SPAM') {
      where.push('labels LIKE ?');
      binds.push(`% ${label} %`);
    } else {
      where.push("labels NOT LIKE '% TRASH %' AND labels NOT LIKE '% SPAM %'");
    }
    const match = ftsQuery(query);
    if (match) {
      where.push('rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
      binds.push(match);
    }
    const having = label === 'ALL' || label === 'TRASH' || label === 'SPAM' || match ? '' : 'HAVING MAX(labels LIKE ?)';
    if (having) binds.push(`% ${label} %`);
    const { results: groups } = await this.db
      .prepare(
        `SELECT account, thread_id, MAX(date) AS date FROM messages WHERE ${where.join(' AND ')}
         GROUP BY account, thread_id ${having} ORDER BY date DESC LIMIT ? OFFSET ?`,
      )
      .bind(...binds, PAGE + 1, offset)
      .all<{ account: string; thread_id: string; date: number }>();
    const more = groups.length > PAGE;
    const page = groups.slice(0, PAGE);
    if (!page.length) return { threads: [], more: false };

    const ids = [...new Set(page.map((g) => g.thread_id))];
    const { results: rows } = await this.db
      .prepare(
        `SELECT account, thread_id, date, from_addr, to_addr, subject, snippet, labels, has_attachment FROM messages
         WHERE thread_id IN (${ids.map(() => '?').join(',')}) AND account IN (${accounts.map(() => '?').join(',')}) ORDER BY date`,
      )
      .bind(...ids, ...accounts)
      .all<{ account: string; thread_id: string; date: number; from_addr: string; to_addr: string; subject: string; snippet: string; labels: string; has_attachment: number }>();
    const hidden = label === 'TRASH' || label === 'SPAM' ? undefined : /\s(TRASH|SPAM)\s/;
    const threads = page.map((g): ThreadSummary => {
      const messages = rows.filter((r) => r.account === g.account && r.thread_id === g.thread_id && !(hidden && hidden.test(r.labels)));
      const labels = new Set(messages.flatMap((m) => labelList(m.labels)));
      const senders: string[] = [];
      for (const m of messages) {
        const mine = labelList(m.labels).some((l) => l === 'SENT' || l === 'DRAFT');
        // In Sent and Drafts, who you wrote to, as Gmail shows them.
        const names = mine && (label === 'SENT' || label === 'DRAFT') ? splitAddressList(m.to_addr).map((e) => `To: ${displayName(e)}`) : [mine ? 'me' : displayName(m.from_addr)];
        for (const name of names) if (!senders.includes(name)) senders.push(name);
      }
      const last = messages[messages.length - 1];
      return {
        account: g.account,
        id: g.thread_id,
        subject: messages.find((m) => m.subject)?.subject ?? '',
        senders,
        snippet: last?.snippet ?? '',
        date: g.date,
        count: messages.length,
        unread: labels.has('UNREAD'),
        starred: labels.has('STARRED'),
        attachment: messages.some((m) => m.has_attachment),
        labels: [...labels],
      };
    });
    return { threads, more };
  }

  /** People to suggest in To and Cc: those you write to first, then those who write to you. */
  async contacts(accounts: string[]): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `SELECT from_addr, to_addr, cc, labels LIKE '% SENT %' AS sent FROM messages
         WHERE account IN (${accounts.map(() => '?').join(',')}) ORDER BY date DESC LIMIT 5000`,
      )
      .bind(...accounts)
      .all<{ from_addr: string; to_addr: string; cc: string; sent: number }>();
    const own = new Set(accounts.map((a) => a.toLowerCase()));
    const score = new Map<string, { entry: string; score: number; wrote: boolean }>();
    const add = (entry: string, points: number, wrote: boolean) => {
      const [name, address] = splitAddress(entry);
      const key = address.toLowerCase();
      if (!key.includes('@') || own.has(key)) return;
      const current = score.get(key) ?? { entry: name ? `${name} <${address}>` : address, score: 0, wrote: false };
      current.score += points;
      current.wrote ||= wrote;
      if (name && !current.entry.includes('<')) current.entry = `${name} <${address}>`;
      score.set(key, current);
    };
    for (const r of results) {
      if (r.sent) for (const e of splitAddressList(`${r.to_addr}, ${r.cc}`)) add(e, 10, true);
      else add(r.from_addr, 1, false);
    }
    const automated = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounce)/i;
    return [...score.entries()]
      .filter(([key, c]) => c.wrote || !automated.test(key))
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 1000)
      .map(([, c]) => c.entry);
  }
}

/** Each word a prefix, all of them required. */
export function ftsQuery(query: string): string {
  return query
    .split(/\s+/)
    .map((w) => w.replace(/["*^():]/g, '').trim())
    .filter((w) => w.length > 1)
    .map((w) => `"${w}"*`)
    .join(' ');
}

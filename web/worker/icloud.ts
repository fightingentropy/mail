// iCloud Mail in the web version: IMAP to read and file, SMTP to send, with
// an app-specific password. A port of mail-core's icloud.rs. The store holds
// iCloud mail exactly as it holds Gmail's, plus where each message's copies
// are (folder, UIDVALIDITY, UID), so triage knows what to move.
//
// iCloud has no history to replay. Each sync asks every folder for its
// STATUS; only when one changed does it read the folders' headers again
// (with CONDSTORE that catches flag changes too), then downloads what is new.

import type { DraftInput } from '../src/api';
import { toRfc5322 } from './compose';
import {
  bestLocation,
  decodeUtf7,
  file,
  fromList,
  imapDate,
  internalDate,
  key,
  label,
  labelsOf,
  threadRoot,
  trash,
  untrash,
  type Entry,
  type Folder,
  type Location,
  type Step,
} from './icloud-index';
import { bodyOf, fetchData, Imap, ImapError, quote, responseCode, uidSet, type Value } from './imap';
import { parseMessage, type GmailMessage, type GmailPart, type StoredMessage } from './mime';
import { parseRaw, partBytes, rawHeader, recipients, withoutBcc } from './rawmime';
import { send as smtpSend } from './smtp';
import { startTls, tls } from './sockets';
import { Store } from './store';
import type { SyncResult } from './sync';

export interface Login {
  /** What IMAP accepted: the name part of the address, or all of it. */
  user: string;
  /** The app-specific password. */
  password: string;
}

const DAYS = 90;
/** Inline pictures this small are kept in the store; bigger files are read from iCloud when opened. */
const INLINE_LIMIT = 48_000;

export class IcloudError extends Error {}

// ---- A signed-in connection ------------------------------------------------

class Session {
  private open?: { name: string; write: boolean; uidValidity: number };

  constructor(readonly imap: Imap) {}

  static async start(login: Login): Promise<Session> {
    const imap = new Imap(tls('imap.mail.me.com', 993));
    try {
      await imap.greeting();
      await imap.login(login.user, login.password);
    } catch (e) {
      imap.logout().catch(() => {});
      if (e instanceof ImapError && e.refused) throw new IcloudError("iCloud didn't accept the app-specific password. Make a new one at account.apple.com and run the import again.");
      throw e;
    }
    return new Session(imap);
  }

  close() {
    return this.imap.logout();
  }

  async folders(): Promise<Folder[]> {
    const done = await this.imap.command('LIST "" "*"');
    const listed = done.untagged
      .filter((r) => String(r.values[0]).toUpperCase() === 'LIST')
      .map((r) => ({ attributes: (r.values[1] as Value[]).map(String), name: String(r.values[3]) }));
    return fromList(listed);
  }

  /** Opens a folder; returns its UIDVALIDITY and message count. */
  async select(name: string, write: boolean): Promise<{ uidValidity: number; exists: number }> {
    const done = await this.imap.command(`${write ? 'SELECT' : 'EXAMINE'} ${quote(name)}`);
    let uidValidity = 0;
    let exists = 0;
    for (const r of done.untagged) {
      if (String(r.values[1]).toUpperCase() === 'EXISTS') exists = Number(r.values[0]);
      const code = responseCode(r.line, 'UIDVALIDITY');
      if (code) uidValidity = Number(code[0]);
    }
    this.open = { name, write, uidValidity };
    return { uidValidity, exists };
  }

  /** Opens the folder a copy is in, unless it is open already. False if that copy's UID no longer means anything. */
  async openCopy(location: Location, write: boolean): Promise<boolean> {
    if (location.uid <= 0) return false;
    let uidValidity = this.open?.uidValidity;
    if (!this.open || this.open.name !== location.folder || (write && !this.open.write)) {
      uidValidity = (await this.select(location.folder, write)).uidValidity;
    }
    return uidValidity === location.uidValidity;
  }

  /** Each folder's state in one line, to tell whether anything changed since. */
  async signature(folders: Folder[]): Promise<string> {
    const modseq = this.imap.capabilities.has('CONDSTORE');
    const items = `(MESSAGES UIDNEXT UIDVALIDITY${modseq ? ' HIGHESTMODSEQ' : ''})`;
    const parts: string[] = [];
    for (const f of folders) {
      if (f.role === 'junk') continue;
      const done = await this.imap.command(`STATUS ${quote(f.name)} ${items}`);
      const status = done.untagged.find((r) => String(r.values[0]).toUpperCase() === 'STATUS');
      parts.push(`${f.name}:${JSON.stringify(status?.values[2] ?? [])}`);
    }
    // Without CONDSTORE a flag change leaves STATUS alone, so read the folders every time.
    return modseq ? parts.join('|') : `always:${Date.now()}`;
  }

  /** Every message in the folders since `days` ago, by ID. Junk is left out. */
  async index(folders: Folder[], days: number, address: string): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>();
    const since = imapDate(days);
    for (const folder of folders) {
      if (folder.role === 'junk') continue;
      const { uidValidity, exists } = await this.select(folder.name, false);
      if (!exists) continue;
      const search = await this.imap.command(`UID SEARCH SINCE ${since}`);
      const uids = search.untagged.filter((r) => String(r.values[0]).toUpperCase() === 'SEARCH').flatMap((r) => r.values.slice(1).map(Number));
      for (let i = 0; i < uids.length; i += 300) {
        const set = uids.slice(i, i + 300).join(',');
        const done = await this.imap.command(`UID FETCH ${set} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM)])`);
        for (const r of done.untagged) {
          const data = fetchData(r);
          const uid = Number(data?.get('UID'));
          if (!data || !uid) continue;
          const flags = ((data.get('FLAGS') as Value[]) ?? []).map((f) => String(f).toLowerCase());
          const headers = bodyOf(data) ?? '';
          const location: Location = { folder: folder.name, uidValidity, uid, seen: flags.includes('\\seen'), flagged: flags.includes('\\flagged') };
          const messageId = rawHeader(headers, 'Message-ID');
          // Without a Message-ID, a copy is only itself.
          const id = await key(messageId || `${folder.name}\0${uidValidity}\0${uid}`);
          const root = threadRoot(rawHeader(headers, 'References'), rawHeader(headers, 'In-Reply-To'));
          const date = internalDate(String(data.get('INTERNALDATE') ?? ''));
          let entry = entries.get(id);
          if (!entry) {
            entry = {
              id,
              threadId: root ? await key(root) : id,
              locations: [],
              date,
              fromSelf: rawHeader(headers, 'From').toLowerCase().includes(address.toLowerCase()),
            };
            entries.set(id, entry);
          }
          entry.date = Math.max(entry.date, date);
          entry.locations.push(location);
        }
      }
    }
    return entries;
  }

  /** A whole message as a binary string, or undefined if that copy is gone. */
  async raw(location: Location): Promise<string | undefined> {
    if (!(await this.openCopy(location, false))) return undefined;
    const done = await this.imap.command(`UID FETCH ${location.uid} (UID BODY.PEEK[])`);
    for (const r of done.untagged) {
      const data = fetchData(r);
      if (data && Number(data.get('UID')) === location.uid) return bodyOf(data);
    }
    return undefined;
  }

  /** Runs one filing step; returns where the copy is afterwards (undefined if removed). */
  async run(step: Step): Promise<Location | undefined> {
    const { location } = step;
    if (step.kind === 'flag') {
      if (await this.openCopy(location, true)) {
        await this.imap.command(`UID STORE ${location.uid} ${step.on ? '+' : '-'}FLAGS.SILENT (${step.flag})`);
      }
      return { ...location, ...(step.flag === '\\Seen' ? { seen: step.on } : { flagged: step.on }) };
    }
    if (step.kind === 'remove') {
      if (await this.openCopy(location, true)) await this.remove(location.uid);
      return undefined;
    }
    const moved = (text: string): Location => {
      const code = responseCode(text, 'COPYUID');
      if (code) {
        const from = uidSet(code[1]);
        const to = uidSet(code[2]);
        const at = from.indexOf(location.uid);
        if (at >= 0 && to[at]) return { ...location, folder: step.to, uidValidity: Number(code[0]), uid: to[at] };
      }
      // Moved, but iCloud didn't say where: the next sync finds it.
      return { ...location, folder: step.to, uidValidity: 0, uid: 0 };
    };
    if (!(await this.openCopy(location, step.kind === 'move'))) return { ...location, folder: step.to, uidValidity: 0, uid: 0 };
    if (step.kind === 'copy') {
      const done = await this.imap.command(`UID COPY ${location.uid} ${quote(step.to)}`);
      return moved(done.text);
    }
    if (this.imap.capabilities.has('MOVE')) {
      const done = await this.imap.command(`UID MOVE ${location.uid} ${quote(step.to)}`);
      return moved([done.text, ...done.untagged.map((r) => r.line)].join(' '));
    }
    const done = await this.imap.command(`UID COPY ${location.uid} ${quote(step.to)}`);
    await this.remove(location.uid);
    return moved(done.text);
  }

  /** Removes a message from the open folder for good. */
  async remove(uid: number) {
    await this.imap.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`);
    await this.imap.command(this.imap.capabilities.has('UIDPLUS') ? `UID EXPUNGE ${uid}` : 'EXPUNGE');
  }

  /** Saves a message to a folder, read, and as a draft if `draft`; returns where it went. */
  async append(folder: string, raw: string, draft: boolean): Promise<Location> {
    const done = await this.imap.command(`APPEND ${quote(folder)} (\\Seen${draft ? ' \\Draft' : ''})`, raw);
    this.open = undefined;
    const code = responseCode(done.text, 'APPENDUID');
    return { folder, uidValidity: code ? Number(code[0]) : 0, uid: code ? Number(code[1]) : 0, seen: true, flagged: false };
  }

  /** The UIDs in `folder` of messages with this Message-ID, read from headers (iCloud's search lags behind APPEND). */
  async find(folder: string, messageId: string): Promise<{ uidValidity: number; uids: number[] }> {
    const { uidValidity, exists } = await this.select(folder, true);
    if (!exists) return { uidValidity, uids: [] };
    const done = await this.imap.command('UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])');
    const uids: number[] = [];
    for (const r of done.untagged) {
      const data = fetchData(r);
      if (data && rawHeader(bodyOf(data) ?? '', 'Message-ID') === messageId) uids.push(Number(data.get('UID')));
    }
    return { uidValidity, uids };
  }
}

async function withSession<T>(login: Login, work: (s: Session) => Promise<T>): Promise<T> {
  const session = await Session.start(login);
  try {
    return await work(session);
  } finally {
    await session.close();
  }
}

// ---- Messages --------------------------------------------------------------

/** A raw message as the store keeps it, with iCloud's IDs and labels. */
async function toStored(raw: string, entry: Pick<Entry, 'id' | 'threadId' | 'date'>, labels: string[]): Promise<StoredMessage> {
  const payload = parseRaw(raw);
  // Files are read from iCloud when opened; only small inline pictures stay in the store.
  const slim = (p: GmailPart) => {
    if (p.parts) return p.parts.forEach(slim);
    const isText = !p.filename && (p.mimeType === 'text/plain' || p.mimeType === 'text/html');
    const cid = p.headers?.some((h) => h.name.toLowerCase() === 'content-id');
    if (isText || !p.body) return;
    if (cid && p.mimeType?.startsWith('image/') && (p.body.size ?? 0) <= INLINE_LIMIT) return;
    p.body = { size: p.body.size, attachmentId: `icloud:${p.partId}` };
  };
  slim(payload);
  const message: GmailMessage = { id: entry.id, threadId: entry.threadId, labelIds: labels, internalDate: String(entry.date), payload };
  const stored = parseMessage(message);
  stored.snippet = stored.text.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!stored.date) stored.date = Date.parse(rawHeader(raw, 'Date')) || Date.now();
  return stored;
}

interface Row {
  id: string;
  thread_id: string;
  labels: string;
  locations: string | null;
  from_addr: string;
  date: number;
  message_id: string;
}

async function folders(db: D1Database, account: string): Promise<Folder[]> {
  const row = await db.prepare('SELECT folders FROM accounts WHERE email = ?').bind(account).first<{ folders: string | null }>();
  if (!row?.folders) throw new IcloudError('iCloud has not synced yet. Try again in a minute.');
  return JSON.parse(row.folders) as Folder[];
}

const locationsOf = (row: Pick<Row, 'locations'>): Location[] => (row.locations ? (JSON.parse(row.locations) as Location[]) : []);

// ---- Sync ------------------------------------------------------------------

export async function syncIcloud(db: D1Database, email: string, login: Login, deadline: number): Promise<SyncResult> {
  const store = new Store(db);
  const now = Date.now();
  const lock = await db
    .prepare('UPDATE accounts SET lock_until = ?1 WHERE email = ?2 AND (lock_until IS NULL OR lock_until < ?3) AND (backoff_until IS NULL OR backoff_until < ?3)')
    .bind(deadline + 15_000, email, now)
    .run();
  const pendingCount = async () => (await db.prepare('SELECT COUNT(*) AS n FROM pending WHERE account = ?').bind(email).first<{ n: number }>())?.n ?? 0;
  if (!lock.meta.changes) return { account: email, changed: false, pending: await pendingCount() };

  let changed = false;
  let error: string | undefined;
  try {
    await withSession(login, async (session) => {
      const account = await db.prepare('SELECT history_id FROM accounts WHERE email = ?').bind(email).first<{ history_id: string | null }>();
      const list = await session.folders();
      const labels = [
        { id: 'UNREAD', name: 'UNREAD', type: 'system' },
        { id: 'STARRED', name: 'STARRED', type: 'system' },
        ...list.flatMap((f) => {
          const id = label(f);
          return id ? [{ id, name: f.role === 'other' ? decodeUtf7(f.name) : id, type: f.role === 'other' ? 'user' : 'system' }] : [];
        }),
      ];
      await db.batch([...store.replaceLabels(email, labels), db.prepare('UPDATE accounts SET folders = ? WHERE email = ?').bind(JSON.stringify(list), email)]);

      const signature = await session.signature(list);
      const waiting = await pendingCount();
      if (signature === account?.history_id && !waiting) return;

      const entries = await session.index(list, DAYS, email);
      const { results } = await db.prepare('SELECT id, labels, locations FROM messages WHERE account = ?').bind(email).all<Pick<Row, 'id' | 'labels' | 'locations'>>();
      const have = new Map(results.map((r) => [r.id, r]));
      const statements: D1PreparedStatement[] = [];
      for (const entry of entries.values()) {
        const row = have.get(entry.id);
        const labelText = ` ${labelsOf(list, entry).join(' ')} `;
        const locations = JSON.stringify(entry.locations);
        if (!row) {
          statements.push(db.prepare('INSERT OR IGNORE INTO pending (account, id, priority, seq) VALUES (?, ?, 1, ?)').bind(email, entry.id, -entry.date));
        } else if (row.labels !== labelText || row.locations !== locations) {
          statements.push(db.prepare('UPDATE messages SET labels = ?, locations = ? WHERE account = ? AND id = ?').bind(labelText, locations, email, entry.id));
        }
      }
      // Gone from iCloud (or older than 90 days): gone here.
      for (const id of have.keys()) if (!entries.has(id)) statements.push(store.remove(email, id));
      const { results: queued } = await db.prepare('SELECT id FROM pending WHERE account = ?').bind(email).all<{ id: string }>();
      for (const { id } of queued) if (!entries.has(id)) statements.push(db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id));
      for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
      if (statements.length) changed = true;

      // Download what is new, newest first.
      let done = true;
      for (;;) {
        if (Date.now() > deadline) {
          done = false;
          break;
        }
        const { results: next } = await db.prepare('SELECT id FROM pending WHERE account = ? ORDER BY priority, seq LIMIT 10').bind(email).all<{ id: string }>();
        if (!next.length) break;
        for (const { id } of next) {
          if (Date.now() > deadline) break;
          const entry = entries.get(id);
          const location = entry && bestLocation(list, entry);
          const raw = location && (await session.raw(location));
          if (!entry || !raw) {
            await db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id).run();
            continue;
          }
          const stored = await toStored(raw, entry, labelsOf(list, entry));
          await db.batch([store.upsert(email, stored, entry.locations), db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id)]);
          changed = true;
        }
      }
      // Only a finished pass lets the next sync skip unchanged folders.
      await db.prepare('UPDATE accounts SET history_id = ? WHERE email = ?').bind(done ? signature : null, email).run();
    });
    await db.prepare('UPDATE accounts SET synced_at = ?, error = NULL, listing = 0 WHERE email = ?').bind(Date.now(), email).run();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    await db.prepare('UPDATE accounts SET error = ? WHERE email = ?').bind(error, email).run();
  } finally {
    await db.prepare('UPDATE accounts SET lock_until = NULL WHERE email = ?').bind(email).run();
  }
  return { account: email, changed, pending: await pendingCount(), error };
}

// ---- Triage ----------------------------------------------------------------

type Plan = (folders: Folder[], entry: Entry) => Step[];

/** Plans and makes a change to every message of a thread, then records where the copies went. */
async function refile(db: D1Database, account: string, login: Login, threadId: string, plan: Plan): Promise<void> {
  const list = await folders(db, account);
  const { results } = await db.prepare('SELECT id, thread_id, locations, from_addr, date FROM messages WHERE account = ? AND thread_id = ?').bind(account, threadId).all<Row>();
  const entries: Entry[] = results.map((r) => ({
    id: r.id,
    threadId: r.thread_id,
    locations: locationsOf(r),
    date: r.date,
    fromSelf: r.from_addr.toLowerCase().includes(account.toLowerCase()),
  }));
  const steps = entries.map((e) => plan(list, e));
  if (!steps.some((s) => s.length)) return;
  let unknown = false;
  await withSession(login, async (session) => {
    for (const [i, entry] of entries.entries()) {
      for (const step of steps[i]) {
        const at = entry.locations.findIndex((l) => l.folder === step.location.folder && l.uid === step.location.uid);
        const after = await session.run(step);
        if (step.kind === 'copy') {
          if (after) entry.locations.push(after);
        } else if (at >= 0) {
          if (after) entry.locations[at] = after;
          else entry.locations.splice(at, 1);
        }
        if (after && after.uid === 0) unknown = true;
      }
    }
  });
  const statements = entries.map((e) =>
    db.prepare('UPDATE messages SET labels = ?, locations = ? WHERE account = ? AND id = ?').bind(` ${labelsOf(list, e).join(' ')} `, JSON.stringify(e.locations), account, e.id),
  );
  // A copy whose new UID iCloud didn't give: the next sync reads the folders again.
  if (unknown) statements.push(db.prepare('UPDATE accounts SET history_id = NULL WHERE email = ?').bind(account));
  await db.batch(statements);
}

export const modifyThread = (db: D1Database, account: string, login: Login, threadId: string, add: string[], remove: string[]) =>
  refile(db, account, login, threadId, (list, entry) => file(list, entry, add, remove));

export const trashThread = (db: D1Database, account: string, login: Login, threadId: string) => refile(db, account, login, threadId, trash);

export const untrashThread = (db: D1Database, account: string, login: Login, threadId: string) => refile(db, account, login, threadId, untrash);

// ---- Drafts and sending ----------------------------------------------------

const rfc2822Now = () => new Date().toUTCString().replace('GMT', '+0000');

/** Saves a draft to iCloud's Drafts. Its ID is its Message-ID, which every saved version keeps. */
export async function saveDraft(db: D1Database, account: string, login: Login, draft: DraftInput, from: string): Promise<{ draftId: string; draftMessageId: string }> {
  const list = await folders(db, account);
  const drafts = list.find((f) => f.role === 'drafts')?.name;
  if (!drafts) throw new IcloudError('iCloud has no Drafts folder.');
  const messageId = draft.draftId ?? `<${crypto.randomUUID()}@${account.split('@')[1] ?? 'icloud.com'}>`;
  const raw = toRfc5322(draft, from, [`Date: ${rfc2822Now()}`, `Message-ID: ${messageId}`]);
  const location = await withSession(login, async (session) => {
    const saved = await session.append(drafts, raw, true);
    // Earlier versions of the same draft go.
    const { uidValidity, uids } = await session.find(drafts, messageId);
    const newest = saved.uid || Math.max(0, ...uids);
    for (const uid of uids) if (uid !== newest) await session.remove(uid);
    return { ...saved, uidValidity: saved.uidValidity || uidValidity, uid: newest };
  });
  const id = await key(messageId);
  const root = threadRoot(draft.references ?? '', draft.inReplyTo ?? '');
  const threadId = draft.threadId ?? (root ? await key(root) : id);
  const stored = await toStored(raw, { id, threadId, date: Date.now() }, ['DRAFT']);
  await db.batch([new Store(db).upsert(account, stored, [location])]);
  return { draftId: messageId, draftMessageId: id };
}

export async function deleteDraft(db: D1Database, account: string, login: Login, draftId: string): Promise<void> {
  const list = await folders(db, account);
  const drafts = list.find((f) => f.role === 'drafts')?.name;
  if (drafts) {
    await withSession(login, async (session) => {
      const { uids } = await session.find(drafts, draftId);
      for (const uid of uids) await session.remove(uid);
    });
  }
  await db.batch([new Store(db).remove(account, await key(draftId))]);
}

/** Sends the saved draft over SMTP, then files a copy in Sent and removes the draft, as iCloud does neither for a client. */
export async function sendDraft(db: D1Database, account: string, login: Login, draftId: string): Promise<{ id: string; threadId: string }> {
  const list = await folders(db, account);
  const drafts = list.find((f) => f.role === 'drafts')?.name;
  const sent = list.find((f) => f.role === 'sent')?.name;
  if (!drafts) throw new IcloudError('iCloud has no Drafts folder.');
  const id = await key(draftId);
  const row = await db.prepare('SELECT thread_id FROM messages WHERE account = ? AND id = ?').bind(account, id).first<{ thread_id: string }>();
  const raw = await withSession(login, async (session) => {
    const { uids } = await session.find(drafts, draftId);
    if (!uids.length) throw new IcloudError("The draft is no longer in iCloud's Drafts.");
    const text = await session.raw({ folder: drafts, uidValidity: (await session.select(drafts, false)).uidValidity, uid: uids[uids.length - 1], seen: true, flagged: false });
    if (!text) throw new IcloudError("The draft is no longer in iCloud's Drafts.");
    return text;
  });
  await smtpSend(startTls('smtp.mail.me.com', 587), account, login.password, recipients(raw), withoutBcc(raw));
  // It went. Filing must not fail the send, or you would send it twice.
  let location: Location | undefined;
  try {
    location = await withSession(login, async (session) => {
      const copy = sent ? await session.append(sent, raw, false) : undefined;
      const { uids } = await session.find(drafts, draftId);
      for (const uid of uids) await session.remove(uid);
      return copy;
    });
  } catch {
    // The next sync sorts it out.
  }
  const threadId = row?.thread_id ?? id;
  const stored = await toStored(raw, { id, threadId, date: Date.now() }, ['SENT']);
  await db.batch([new Store(db).upsert(account, stored, location ? [location] : [])]);
  return { id, threadId };
}

/** A file from a message, read from iCloud: `partId` is what the store keeps as its attachment ID. */
export async function attachment(db: D1Database, account: string, login: Login, messageId: string, partId: string): Promise<Uint8Array | undefined> {
  const list = await folders(db, account);
  const row = await db.prepare('SELECT locations FROM messages WHERE account = ? AND id = ?').bind(account, messageId).first<Pick<Row, 'locations'>>();
  if (!row) return undefined;
  const location = bestLocation(list, { locations: locationsOf(row) });
  if (!location) throw new IcloudError('That message is moving in iCloud. Try again in a minute.');
  const raw = await withSession(login, (session) => session.raw(location));
  return raw ? partBytes(raw, partId) : undefined;
}


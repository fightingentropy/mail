// Keeps D1 in step with Gmail, the way mail-core's sync keeps the Mac's
// SQLite: a first pass over the last 90 days, then exact changes from the
// History API. Runs every minute from the cron trigger, and briefly when a
// page asks, under one lock per account and Gmail's quota of 6,000 units a
// minute.

import { GmailError, UNITS, type GmailApi, type HistoryRecord } from './gmail';
import { parseMessage } from './mime';
import { Store } from './store';

/** How far back the first pass reaches. */
const FIRST_PASS = 'newer_than:90d';
/** Units a sync may spend in a minute; the rest is left for opening mail and triage. */
const SYNC_UNITS = 4_800;
/** One full message every this many ms at most, so Gmail sees an even pace. */
const PACE_MS = 650;

export interface SyncResult {
  account: string;
  changed: boolean;
  pending: number;
  error?: string;
}

const minute = () => Math.floor(Date.now() / 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Books `units` against this minute; false when the sync's share is spent. */
async function reserve(db: D1Database, account: string, units: number, limit = SYNC_UNITS): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO quota (account, minute, units) VALUES (?1, ?2, ?3)
       ON CONFLICT (account, minute) DO UPDATE SET units = units + excluded.units RETURNING units`,
    )
    .bind(account, minute(), units)
    .first<{ units: number }>();
  return (row?.units ?? 0) <= limit;
}

/** Records units spent outside the sync (opening mail, triage, sending). */
export async function record(db: D1Database, account: string, units: number): Promise<void> {
  if (units > 0) await reserve(db, account, units, Infinity);
}

export async function ensureAccounts(db: D1Database, emails: string[]): Promise<void> {
  await db.batch(emails.map((e) => db.prepare('INSERT OR IGNORE INTO accounts (email) VALUES (?)').bind(e)));
}

interface AccountRow {
  email: string;
  history_id: string | null;
  list_token: string | null;
  listing: number;
  backoff_until: number | null;
  name: string | null;
}

/**
 * Syncs one account until `deadline` (Unix ms). Returns at once if another
 * sync holds the account.
 */
export async function syncAccount(db: D1Database, email: string, gmail: GmailApi, deadline: number): Promise<SyncResult> {
  const store = new Store(db);
  const now = Date.now();
  const lock = await db
    .prepare('UPDATE accounts SET lock_until = ?1 WHERE email = ?2 AND (lock_until IS NULL OR lock_until < ?3) AND (backoff_until IS NULL OR backoff_until < ?3)')
    .bind(deadline + 15_000, email, now)
    .run();
  if (!lock.meta.changes) return { account: email, changed: false, pending: await pendingCount(db, email) };

  let changed = false;
  let error: string | undefined;
  try {
    const account = (await db.prepare('SELECT * FROM accounts WHERE email = ?').bind(email).first<AccountRow>())!;

    const labels = await gmail.labels();
    await reserve(db, email, UNITS.labels);
    await db.batch(store.replaceLabels(email, labels));

    if (!account.name) {
      try {
        const info = await gmail.userinfo();
        await db
          .prepare('UPDATE accounts SET name = ?, photo = ? WHERE email = ?')
          .bind(info.given_name ?? info.name ?? '', info.picture?.startsWith('https://lh3.googleusercontent.com/') ? info.picture : null, email)
          .run();
      } catch {
        // Accounts signed in before Mail asked for the profile have no name; that's fine.
        await db.prepare("UPDATE accounts SET name = '' WHERE email = ?").bind(email).run();
      }
    }

    // The first pass: note where history starts, then list the last 90 days.
    let historyId = account.history_id;
    let listing = account.listing === 1 || !historyId;
    if (!historyId) {
      historyId = (await gmail.profile()).historyId;
      await db.prepare('UPDATE accounts SET history_id = ?, listing = 1, list_token = NULL WHERE email = ?').bind(historyId, email).run();
    }
    let token = account.list_token ?? undefined;
    while (listing && Date.now() < deadline) {
      if (!(await reserve(db, email, UNITS.list))) break;
      const page = await gmail.listMessages(FIRST_PASS, token);
      const have = await store.has(email, page.ids);
      const missing = page.ids.filter((id) => !have.has(id));
      const base = Date.now() * 1000;
      for (let i = 0; i < missing.length; i += 50) {
        await db.batch(
          missing
            .slice(i, i + 50)
            .map((id, j) => db.prepare('INSERT OR IGNORE INTO pending (account, id, priority, seq) VALUES (?, ?, 1, ?)').bind(email, id, base + i + j)),
        );
      }
      token = page.next;
      listing = !!token;
      await db.prepare('UPDATE accounts SET list_token = ?, listing = ? WHERE email = ?').bind(token ?? null, listing ? 1 : 0, email).run();
      if (missing.length) changed = true;
    }

    // Exact changes since the last sync.
    if (!listing) {
      try {
        let pageToken: string | undefined;
        let latest = historyId;
        do {
          if (!(await reserve(db, email, UNITS.history))) break;
          const page = await gmail.history(historyId, pageToken);
          if (await applyHistory(db, store, email, page.history)) changed = true;
          latest = page.historyId;
          pageToken = page.next;
        } while (pageToken && Date.now() < deadline);
        if (!pageToken && latest !== historyId) {
          await db.prepare('UPDATE accounts SET history_id = ? WHERE email = ?').bind(latest, email).run();
        }
      } catch (e) {
        // History that old is gone: list again; what is already here stays.
        if (e instanceof GmailError && e.status === 404) {
          await db.prepare('UPDATE accounts SET history_id = NULL, listing = 1, list_token = NULL WHERE email = ?').bind(email).run();
        } else throw e;
      }
    }

    // Download what is missing, newest news first, at an even pace.
    while (Date.now() + PACE_MS < deadline) {
      const { results } = await db
        .prepare('SELECT id FROM pending WHERE account = ? ORDER BY priority, seq LIMIT 10')
        .bind(email)
        .all<{ id: string }>();
      if (!results.length) break;
      let spent = false;
      for (const { id } of results) {
        if (Date.now() + PACE_MS >= deadline) break;
        if (!(await reserve(db, email, UNITS.message))) {
          spent = true;
          break;
        }
        const started = Date.now();
        try {
          const message = await gmail.message(id);
          await db.batch([store.upsert(email, parseMessage(message)), db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id)]);
          changed = true;
        } catch (e) {
          if (e instanceof GmailError && (e.status === 404 || e.status === 400)) {
            await db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id).run();
          } else throw e;
        }
        const wait = PACE_MS - (Date.now() - started);
        if (wait > 0) await sleep(wait);
      }
      if (spent) break;
    }

    await db.prepare('UPDATE accounts SET synced_at = ?, error = NULL WHERE email = ?').bind(Date.now(), email).run();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    const backoff = e instanceof GmailError && e.quota ? Date.now() + 60_000 : null;
    await db.prepare('UPDATE accounts SET error = ?, backoff_until = ? WHERE email = ?').bind(error, backoff, email).run();
  } finally {
    await db.prepare('UPDATE accounts SET lock_until = NULL WHERE email = ?').bind(email).run();
    await db.prepare('DELETE FROM quota WHERE minute < ?').bind(minute() - 5).run();
  }
  return { account: email, changed, pending: await pendingCount(db, email), error };
}

async function pendingCount(db: D1Database, email: string): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM pending WHERE account = ?').bind(email).first<{ n: number }>();
  return row?.n ?? 0;
}

/** Applies history records; true if anything here changed. */
async function applyHistory(db: D1Database, store: Store, email: string, history: HistoryRecord[]): Promise<boolean> {
  // The last word on each message wins: its labels now, or that it's gone.
  const labels = new Map<string, string[]>();
  const added = new Set<string>();
  const deleted = new Set<string>();
  for (const record of history) {
    for (const { message } of record.messagesAdded ?? []) {
      added.add(message.id);
      deleted.delete(message.id);
      if (message.labelIds) labels.set(message.id, message.labelIds);
    }
    for (const { message } of [...(record.labelsAdded ?? []), ...(record.labelsRemoved ?? [])]) {
      if (message.labelIds) labels.set(message.id, message.labelIds);
    }
    for (const { message } of record.messagesDeleted ?? []) {
      deleted.add(message.id);
      added.delete(message.id);
      labels.delete(message.id);
    }
  }
  const ids = [...new Set([...labels.keys(), ...added])];
  if (!ids.length && !deleted.size) return false;
  const have = await store.has(email, ids);
  const statements: D1PreparedStatement[] = [];
  const base = Date.now() * 1000;
  let n = 0;
  for (const id of ids) {
    if (have.has(id)) {
      const l = labels.get(id);
      if (l) statements.push(store.setLabels(email, id, l));
    } else {
      statements.push(db.prepare('INSERT OR IGNORE INTO pending (account, id, priority, seq) VALUES (?, ?, 0, ?)').bind(email, id, base + n++));
    }
  }
  for (const id of deleted) {
    statements.push(store.remove(email, id));
    statements.push(db.prepare('DELETE FROM pending WHERE account = ? AND id = ?').bind(email, id));
  }
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return true;
}

// mail.erlin.org: the web version of Mail. The Worker keeps a copy of the
// mailbox in D1 (see sync.ts), serves it to the page, and passes triage,
// drafts and sending on to Gmail. Cloudflare Access signs you in; the Worker
// checks its JWT on every API call too.

import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Account, DraftInput, Thread } from '../src/api';
import { invalidAddresses, toRfc5322 } from './compose';
import { DEMO_ACCOUNTS, DemoGmail, isDemoUnsubscribe } from './demo';
import { Gmail, GmailError, type Client, type Draft, type GmailApi } from './gmail';
import * as icloud from './icloud';
import { Refusal } from './icloud-index';
import { ImapError } from './imap';
import { SmtpError } from './smtp';
import { base64urlBytes, bytesBase64url, parseMessage, render, type StoredPart } from './mime';
import { PAGE, Store } from './store';
import { ensureAccounts, record, syncAccount } from './sync';

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Local development only: skip Access on loopback hosts. */
  DEV_AUTH?: string;
  /** Local development only: a made-up Gmail instead of the real one. */
  DEMO?: string;
  /** Secret: {"client_id", "client_secret"} of the Mac app's Google OAuth client. */
  GOOGLE_CLIENT?: string;
  /** Secret: [{"email", "refresh_token"} or {"email", "icloud": {"user", "password"}}], from scripts/import-accounts.sh. */
  ACCOUNTS?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// ---- Sign-in ---------------------------------------------------------------

const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function identity(req: Request, env: Env): Promise<string | null> {
  const { hostname } = new URL(req.url);
  if (env.DEV_AUTH === 'true' && (hostname === 'localhost' || hostname === '127.0.0.1')) return 'dev@localhost';
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || env.ACCESS_AUD.startsWith('__')) throw new HttpError(503, 'Sign-in is not set up yet.');
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  let keys = jwks.get(issuer);
  if (!keys) jwks.set(issuer, (keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))));
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience: env.ACCESS_AUD });
    return typeof payload.email === 'string' ? payload.email : null;
  } catch {
    return null;
  }
}

// ---- Accounts --------------------------------------------------------------

const demo = (env: Env) => env.DEMO === 'true';

interface Configured {
  email: string;
  refresh_token?: string;
  icloud?: icloud.Login;
}

function configured(env: Env): Configured[] {
  if (demo(env)) return DEMO_ACCOUNTS.map((email) => ({ email, refresh_token: '' }));
  if (!env.ACCOUNTS) return [];
  try {
    const list = JSON.parse(env.ACCOUNTS) as Configured[];
    return list.filter((a) => a.email && (a.refresh_token || (a.icloud?.user && a.icloud.password)));
  } catch {
    throw new HttpError(500, 'The ACCOUNTS secret is not valid JSON.');
  }
}

function gmailFor(env: Env, email: string, spend?: (units: number) => void): GmailApi {
  if (demo(env)) return new DemoGmail(email);
  const account = configured(env).find((a) => a.email === email);
  if (!account?.refresh_token) throw new HttpError(404, `No Gmail account ${email}.`);
  if (!env.GOOGLE_CLIENT) throw new HttpError(503, 'The GOOGLE_CLIENT secret is missing.');
  return new Gmail(email, account.refresh_token, JSON.parse(env.GOOGLE_CLIENT) as Client, spend);
}

/** Quota spent by each request's Gmail calls, recorded once the response is out. */
const spent = new WeakMap<ExecutionContext, Map<string, number>>();

/** A Gmail client for a request: its quota use counts against the sync's share. */
function interactive(env: Env, ctx: ExecutionContext, email: string): GmailApi {
  let units = spent.get(ctx);
  if (!units) spent.set(ctx, (units = new Map()));
  const tally = units;
  return gmailFor(env, email, (n) => tally.set(email, (tally.get(email) ?? 0) + n));
}

function accountParam(env: Env, value: string | null): string {
  const emails = configured(env).map((a) => a.email);
  if (!value || !emails.includes(value)) throw new HttpError(400, 'Unknown account.');
  return value;
}

/** The iCloud sign-in for an account, or undefined for Gmail. */
function icloudLogin(env: Env, email: string): icloud.Login | undefined {
  return demo(env) ? undefined : configured(env).find((a) => a.email === email)?.icloud;
}

async function syncAll(env: Env, ms: number) {
  const emails = configured(env).map((a) => a.email);
  await ensureAccounts(env.DB, emails);
  const deadline = Date.now() + ms;
  return Promise.all(
    emails.map((email) => {
      const login = icloudLogin(env, email);
      return login ? icloud.syncIcloud(env.DB, email, login, deadline) : syncAccount(env.DB, email, gmailFor(env, email), deadline);
    }),
  );
}

// ---- API -------------------------------------------------------------------

/** Puts Gmail's message `id` in the store at once, in place of `previous`. */
async function replaceHere(store: Store, gmail: GmailApi, account: string, id: string, previous?: string) {
  const fresh = parseMessage(await gmail.message(id));
  const statements = [store.upsert(account, fresh)];
  if (previous && previous !== id) statements.push(store.remove(account, previous));
  await store.db.batch(statements);
}

const partUrl = (account: string, message: string) => (p: StoredPart) =>
  `/api/part?${new URLSearchParams({ account, message, part: p.partId })}`;

async function api(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const url = new URL(req.url);
  const q = url.searchParams;
  const store = new Store(env.DB);
  const body = async <T>() => (await req.json()) as T;

  if (path === '/api/state' && req.method === 'GET') {
    const emails = configured(env).map((a) => a.email);
    await ensureAccounts(env.DB, emails);
    const { results } = await env.DB.prepare('SELECT email, name, photo, synced_at, error, listing FROM accounts').all<{
      email: string;
      name: string | null;
      photo: string | null;
      synced_at: number | null;
      error: string | null;
      listing: number;
    }>();
    const pending = await env.DB.prepare('SELECT account, COUNT(*) AS n FROM pending GROUP BY account').all<{ account: string; n: number }>();
    const accounts = emails.map((email) => {
      const row = results.find((r) => r.email === email);
      return {
        email,
        name: row?.name || undefined,
        photo: row?.photo || undefined,
        syncedAt: row?.synced_at ?? undefined,
        error: row?.error ?? undefined,
        pending: (pending.results.find((p) => p.account === email)?.n ?? 0) + (row?.listing ? 1 : 0),
      } satisfies Account & Record<string, unknown>;
    });
    const labels = Object.fromEntries(await Promise.all(emails.map(async (e) => [e, await store.labels(e)] as const)));
    return json({ accounts, labels, unread: emails.length ? await store.unread(emails) : {}, demo: demo(env) });
  }

  if (path === '/api/threads' && req.method === 'GET') {
    const account = q.get('account') ?? 'all';
    const accounts = account === 'all' ? configured(env).map((a) => a.email) : [accountParam(env, account)];
    if (!accounts.length) return json({ threads: [] });
    const offset = Math.max(0, Number(q.get('cursor') ?? 0) || 0);
    const page = await store.threads(accounts, q.get('label') ?? 'INBOX', q.get('q') ?? '', offset);
    return json({ threads: page.threads, cursor: page.more ? String(offset + PAGE) : undefined });
  }

  if (path === '/api/thread' && req.method === 'GET') {
    const account = accountParam(env, q.get('account'));
    const id = q.get('id') ?? '';
    const messages = await store.thread(account, id);
    if (!messages.length) throw new HttpError(404, 'That conversation is gone.');
    const inTrash = q.get('label') === 'TRASH' || q.get('label') === 'SPAM';
    const shown = inTrash ? messages : messages.filter((m) => !m.labels.includes('TRASH') && !m.labels.includes('SPAM'));
    const list = shown.length ? shown : messages;
    const thread: Thread = {
      account,
      id,
      subject: list.find((m) => m.subject)?.subject ?? '',
      labels: [...new Set(list.flatMap((m) => m.labels))],
      messages: list.map((m) => render(m, partUrl(account, m.id))),
    };
    return json(thread);
  }

  if (path === '/api/modify' && req.method === 'POST') {
    const { account, threads, add = [], remove = [] } = await body<{ account: string; threads: string[]; add?: string[]; remove?: string[] }>();
    const email = accountParam(env, account);
    const login = icloudLogin(env, email);
    if (login) {
      for (const id of threads.slice(0, 100)) await icloud.modifyThread(env.DB, email, login, id, add, remove);
      return json({ ok: true });
    }
    const gmail = interactive(env, ctx, email);
    for (const id of threads.slice(0, 100)) {
      await gmail.modifyThread(id, add, remove);
      await store.relabelThread(email, id, add, remove);
    }
    return json({ ok: true });
  }

  if (path === '/api/trash' && req.method === 'POST') {
    const { account, threads, undo } = await body<{ account: string; threads: string[]; undo?: boolean }>();
    const email = accountParam(env, account);
    const login = icloudLogin(env, email);
    if (login) {
      for (const id of threads.slice(0, 100)) await (undo ? icloud.untrashThread : icloud.trashThread)(env.DB, email, login, id);
      return json({ ok: true });
    }
    const gmail = interactive(env, ctx, email);
    for (const id of threads.slice(0, 100)) {
      if (undo) {
        await gmail.untrashThread(id);
        await store.relabelThread(email, id, [], ['TRASH']);
      } else {
        await gmail.trashThread(id);
        await store.relabelThread(email, id, ['TRASH'], []);
      }
    }
    return json({ ok: true });
  }

  if (path === '/api/sync' && req.method === 'POST') {
    return json(await syncAll(env, 4_000));
  }

  if (path === '/api/part' && req.method === 'GET') {
    const account = accountParam(env, q.get('account'));
    const messageId = q.get('message') ?? '';
    const stored = await store.message(account, messageId);
    const part = stored?.parts.find((p) => p.partId === q.get('part'));
    if (!stored || !part) throw new HttpError(404, 'No such attachment.');
    let data = part.data;
    const login = icloudLogin(env, account);
    if (!data && login && part.attachmentId?.startsWith('icloud:')) {
      const bytes = await icloud.attachment(env.DB, account, login, messageId, part.attachmentId.slice('icloud:'.length));
      if (!bytes) throw new HttpError(404, 'iCloud no longer has this attachment.');
      data = bytesBase64url(bytes);
    } else if (!data && part.attachmentId) {
      const gmail = interactive(env, ctx, account);
      try {
        data = await gmail.attachment(messageId, part.attachmentId);
      } catch (e) {
        // Gmail retires attachment IDs; one re-read of the message gives fresh ones.
        if (!(e instanceof GmailError) || (e.status !== 400 && e.status !== 404)) throw e;
        const fresh = parseMessage(await gmail.message(messageId));
        await env.DB.batch([store.upsert(account, { ...fresh, labels: stored.labels })]);
        const again = fresh.parts.find((p) => p.partId === part.partId);
        if (!again?.attachmentId) throw new HttpError(404, 'Gmail no longer has this attachment.');
        data = await gmail.attachment(messageId, again.attachmentId);
      }
    }
    if (!data) throw new HttpError(404, 'No such attachment.');
    const safeName = part.filename.replace(/["\\\r\n]/g, '_');
    const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/i.test(part.mimeType);
    return new Response(base64urlBytes(data), {
      headers: {
        'content-type': inline ? part.mimeType : 'application/octet-stream',
        'content-disposition': `${inline && q.get('download') !== '1' ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(part.filename)}`,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      },
    });
  }

  if (path === '/api/draft' && req.method === 'GET') {
    // Opening a message from Drafts to keep writing it.
    const account = accountParam(env, q.get('account'));
    const messageId = q.get('message') ?? '';
    const stored = await store.message(account, messageId);
    if (!stored) throw new HttpError(404, 'That draft is gone.');
    // An iCloud draft is known by its Message-ID.
    const draft = icloudLogin(env, account) ? { id: stored.messageId } : (await interactive(env, ctx, account).drafts()).find((d) => d.messageId === messageId);
    if (!draft?.id) throw new HttpError(404, 'That draft is gone.');
    const thread = await store.thread(account, stored.threadId);
    const answered = thread.filter((m) => m.id !== stored.id && !m.labels.includes('DRAFT')).pop();
    const input: DraftInput = {
      account,
      draftId: draft.id,
      draftMessageId: messageId,
      to: stored.to,
      cc: stored.cc,
      subject: stored.subject,
      body: stored.text,
      threadId: answered ? stored.threadId : undefined,
      inReplyTo: answered?.messageId,
      references: answered ? [answered.references, answered.messageId].filter(Boolean).join(' ') : undefined,
    };
    return json(input);
  }

  if (path === '/api/draft' && req.method === 'POST') {
    const draft = await body<DraftInput>();
    const email = accountParam(env, draft.account);
    const bad = invalidAddresses(`${draft.to}, ${draft.cc}`);
    if (bad.length) throw new HttpError(400, `Not an address: ${bad.join(', ')}`);
    if (draft.body.length > 1_000_000) throw new HttpError(400, 'That message is too long.');
    const account = await env.DB.prepare('SELECT name FROM accounts WHERE email = ?').bind(email).first<{ name: string | null }>();
    const from = account?.name ? `${account.name} <${email}>` : email;
    const login = icloudLogin(env, email);
    if (login) return json(await icloud.saveDraft(env.DB, email, login, draft, from));
    const gmail = interactive(env, ctx, email);
    const raw = bytesBase64url(new TextEncoder().encode(toRfc5322(draft, from)));
    let saved: Draft;
    if (draft.draftId) {
      try {
        saved = await gmail.updateDraft(draft.draftId, raw, draft.threadId);
      } catch (e) {
        if (!(e instanceof GmailError) || e.status !== 404) throw e;
        saved = await gmail.createDraft(raw, draft.threadId);
      }
    } else saved = await gmail.createDraft(raw, draft.threadId);
    // Drafts shows it now, not at the next sync.
    await replaceHere(store, gmail, email, saved.messageId, draft.draftMessageId);
    return json({ draftId: saved.id, draftMessageId: saved.messageId });
  }

  if (path === '/api/draft' && req.method === 'DELETE') {
    const account = accountParam(env, q.get('account'));
    const login = icloudLogin(env, account);
    if (login) {
      await icloud.deleteDraft(env.DB, account, login, q.get('id') ?? '');
      return json({ ok: true });
    }
    try {
      await interactive(env, ctx, account).deleteDraft(q.get('id') ?? '');
    } catch (e) {
      if (!(e instanceof GmailError) || e.status !== 404) throw e;
    }
    const message = q.get('message');
    if (message) await env.DB.batch([store.remove(account, message)]);
    return json({ ok: true });
  }

  if (path === '/api/send' && req.method === 'POST') {
    // The page sends only after you confirm who it goes to.
    const { account, draftId, draftMessageId } = await body<{ account: string; draftId: string; draftMessageId?: string }>();
    const email = accountParam(env, account);
    const login = icloudLogin(env, email);
    if (login) return json(await icloud.sendDraft(env.DB, email, login, draftId));
    const gmail = interactive(env, ctx, email);
    const sent = await gmail.sendDraft(draftId);
    // Sent shows it now; a failure here only waits for the next sync.
    await replaceHere(store, gmail, email, sent.id, draftMessageId).catch(() => {});
    return json(sent);
  }

  if (path === '/api/unsubscribe' && req.method === 'POST') {
    // Only the one-step request the sender put in its own headers, to a public HTTPS site, no redirects.
    const { account, message } = await body<{ account: string; message: string }>();
    const stored = await store.message(accountParam(env, account), message);
    const target = stored?.unsubscribe?.oneClick;
    if (!target) throw new HttpError(400, 'This sender has no one-step unsubscribe.');
    const host = new URL(target).hostname;
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(host) || !host.includes('.')) throw new HttpError(400, 'That unsubscribe address is not a public site.');
    if (demo(env) && isDemoUnsubscribe(target)) return json({ ok: true });
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    if (res.status >= 400) throw new HttpError(502, `The sender refused (${res.status}).`);
    return json({ ok: true });
  }

  if (path === '/api/contacts' && req.method === 'GET') {
    return json(await store.contacts(configured(env).map((a) => a.email)));
  }

  throw new HttpError(404, 'Not found.');
}

function failure(e: unknown): Response {
  if (e instanceof HttpError) return json({ error: e.message }, e.status);
  if (e instanceof GmailError) return json({ error: `Gmail: ${e.message}` }, e.quota ? 429 : 502);
  if (e instanceof Refusal) return json({ error: e.message }, 400);
  if (e instanceof icloud.IcloudError || e instanceof ImapError || e instanceof SmtpError) return json({ error: `iCloud: ${e.message}` }, 502);
  console.error(e);
  return json({ error: e instanceof Error ? e.message : 'Something went wrong.' }, 500);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      const who = await identity(req, env);
      if (!who) return json({ error: 'Sign in at mail.erlin.org first.' }, 401);
      if (req.method !== 'GET' && req.headers.get('x-mail') !== '1') throw new HttpError(403, 'Refused.');
      return await api(req, env, ctx, url.pathname);
    } catch (e) {
      return failure(e);
    } finally {
      const units = spent.get(ctx);
      if (units) ctx.waitUntil(Promise.all([...units].map(([email, n]) => record(env.DB, email, n))).catch(() => {}));
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(syncAll(env, 50_000).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

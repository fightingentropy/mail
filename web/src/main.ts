// The page: sidebar, conversation list, reader and compose, driven from the
// keyboard like the Mac window. Everything comes from the Worker's copy of
// the mailbox; triage shows at once and goes to Gmail behind it.

import type { DraftInput, Label, Message, Thread, ThreadPage, ThreadSummary } from './api';
import { ago, esc, http, linkify, longDate, matches, person, shortDate, size } from './util';
import './style.css';

interface AccountState {
  email: string;
  name?: string;
  photo?: string;
  syncedAt?: number;
  error?: string;
  pending: number;
}

interface State {
  accounts: AccountState[];
  labels: Record<string, Label[]>;
  unread: Record<string, number>;
  demo: boolean;
}

interface Settings {
  loadImages: boolean;
  textFirst: boolean;
}

interface Compose extends DraftInput {
  from: string;
  dirty: boolean;
  saving?: boolean;
  /** The thread this answers, to put the sent message back in view. */
  replyTo?: string;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;

const VIEWS: { id: string; name: string; key?: string }[] = [
  { id: 'INBOX', name: 'Inbox', key: 'i' },
  { id: 'STARRED', name: 'Starred', key: 's' },
  { id: 'SENT', name: 'Sent', key: 't' },
  { id: 'DRAFT', name: 'Drafts', key: 'd' },
  { id: 'ALL', name: 'All mail', key: 'a' },
  { id: 'SPAM', name: 'Spam' },
  { id: 'TRASH', name: 'Trash' },
];

const settings: Settings = { loadImages: true, textFirst: false, ...JSON.parse(localStorage.getItem('mail.settings') ?? '{}') };
const saveSettings = () => localStorage.setItem('mail.settings', JSON.stringify(settings));

let state: State = { accounts: [], labels: {}, unread: {}, demo: false };
let scope: string = localStorage.getItem('mail.scope') ?? 'all';
let label = 'INBOX';
let query = '';
let threads: ThreadSummary[] = [];
let cursor: string | undefined;
let selected = 0;
let open: Thread | undefined;
/** Messages switched between their original look and text with `v`. */
const flipped = new Set<string>();
const imagesFor = new Set<string>();
const unfolded = new Set<string>();
let compose: Compose | undefined;
let contacts: string[] | undefined;
const undo: { label: string; run: () => Promise<void> }[] = [];
let listToken = 0;
let threadToken = 0;

// ---- Shell -------------------------------------------------------------------

document.body.innerHTML = `
  <div id="app">
    <aside id="sidebar"></aside>
    <section id="list">
      <header class="list-head">
        <button class="icon only-mobile" id="menu" title="Mailboxes">☰</button>
        <div class="search"><input id="search" type="search" placeholder="Search  ⌘K" autocomplete="off" spellcheck="false"></div>
        <button class="icon" id="new" title="New message (c)">✎</button>
      </header>
      <div id="threads" tabindex="-1"></div>
    </section>
    <main id="reader"></main>
  </div>
  <div id="toasts"></div>
  <div id="overlay" hidden></div>`;

const sidebar = $('#sidebar');
const list = $('#threads');
const reader = $('#reader');
const search = $<HTMLInputElement>('#search');
const overlay = $('#overlay');

// ---- Toasts --------------------------------------------------------------------

function toast(text: string, action?: { label: string; run: () => void }, kind: 'info' | 'error' = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<span>${esc(text)}</span>${action ? `<button>${esc(action.label)}</button>` : ''}`;
  if (action) el.querySelector('button')!.onclick = () => {
    action.run();
    el.remove();
  };
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 8000 : 5000);
}

const fail = (e: unknown) => toast(e instanceof Error ? e.message : String(e), undefined, 'error');

// ---- Loading -------------------------------------------------------------------

const accountEmails = () => state.accounts.map((a) => a.email);
const scopeAccounts = () => (scope === 'all' ? accountEmails() : [scope]);

async function loadState() {
  state = await http<State>('/api/state');
  if (scope !== 'all' && !accountEmails().includes(scope)) scope = 'all';
  renderSidebar();
}

async function loadThreads(more = false) {
  const token = ++listToken;
  const params = new URLSearchParams({ account: scope, label, q: query });
  if (more && cursor) params.set('cursor', cursor);
  const page = await http<ThreadPage>(`/api/threads?${params}`);
  if (token !== listToken) return;
  const keep = threads[selected]?.id;
  threads = more ? [...threads, ...page.threads] : page.threads;
  cursor = page.cursor;
  if (!more) {
    const at = threads.findIndex((t) => t.id === keep);
    selected = at >= 0 ? at : Math.min(selected, Math.max(0, threads.length - 1));
  }
  renderList();
}

let syncing = false;
async function sync(quiet = true) {
  if (syncing) return;
  syncing = true;
  renderStatus();
  try {
    const results = await http<{ changed: boolean; error?: string }[]>('/api/sync', { method: 'POST' });
    await loadState();
    if (results.some((r) => r.changed)) {
      await loadThreads();
      if (open) await refreshOpen();
    }
    const error = results.find((r) => r.error)?.error;
    if (error && !quiet) toast(error, undefined, 'error');
  } catch (e) {
    if (!quiet) fail(e);
  } finally {
    syncing = false;
    renderStatus();
  }
}

// ---- Sidebar -------------------------------------------------------------------

function initial(a: AccountState) {
  return (a.name || a.email)[0].toUpperCase();
}

function avatar(a: AccountState) {
  return a.photo ? `<img class="avatar" src="${esc(a.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar">${esc(initial(a))}</span>`;
}

function renderSidebar() {
  const current = state.accounts.find((a) => a.email === scope);
  const first = state.accounts[0];
  const who = scope === 'all' ? (state.accounts.length > 1 ? 'All' : (first?.name || first?.email || '')) : current?.name || current?.email || '';
  const count = (id: string) => (scope === 'all' ? state.unread[id] : state.unread[`${scope}/${id}`]) ?? 0;
  const views = VIEWS.map((v) => {
    const n = v.id === 'INBOX' || v.id === 'SPAM' ? count(v.id) : 0;
    return `<a class="view ${label === v.id && !query ? 'on' : ''}" data-label="${v.id}">${esc(v.name)}${n ? `<span class="count">${n}</span>` : ''}</a>`;
  }).join('');
  const groups = (scope === 'all' ? accountEmails() : [scope])
    .map((email) => {
      const user = (state.labels[email] ?? []).filter((l) => l.type === 'user');
      if (!user.length) return '';
      const head = scope === 'all' && state.accounts.length > 1 ? `<div class="group">${esc(email)}</div>` : '<div class="group">Labels</div>';
      return (
        head +
        user
          .map((l) => {
            const n = state.unread[`${email}/${l.id}`] ?? 0;
            return `<a class="view ${label === l.id && !query && (scope === email || scope === 'all') ? 'on' : ''}" data-label="${esc(l.id)}" data-account="${esc(email)}">${esc(l.name)}${n ? `<span class="count">${n}</span>` : ''}</a>`;
          })
          .join('')
      );
    })
    .join('');
  sidebar.innerHTML = `
    <div class="brand">Mail</div>
    <button class="account" id="account-button">${current ? avatar(current) : first && state.accounts.length === 1 ? avatar(first) : '<span class="avatar all">∗</span>'}<span>${esc(who)}</span><span class="chev">▾</span></button>
    <nav>${views}${groups}</nav>
    <div id="status"></div>`;
  for (const a of sidebar.querySelectorAll<HTMLElement>('[data-label]')) {
    a.onclick = () => {
      if (a.dataset.account && scope !== a.dataset.account && scope !== 'all') setScope(a.dataset.account);
      if (a.dataset.account && scope === 'all' && state.accounts.length > 1) setScope(a.dataset.account, false);
      go(a.dataset.label!);
      document.body.classList.remove('drawer');
    };
  }
  $('#account-button').onclick = accountMenu;
  renderStatus();
}

function renderStatus() {
  const el = document.getElementById('status');
  if (!el) return;
  const pending = state.accounts.reduce((n, a) => n + a.pending, 0);
  const error = state.accounts.find((a) => a.error);
  const synced = Math.min(...state.accounts.map((a) => a.syncedAt ?? 0));
  let text = state.accounts.length ? (synced ? `Synced ${ago(synced)}` : 'Not synced yet') : 'No accounts yet';
  if (pending) text = `Downloading mail… ${pending > 1 ? `${pending} to go` : ''}`;
  if (syncing) text = 'Syncing…';
  el.innerHTML = `<button id="sync" title="Sync now">⟳</button><span>${esc(text)}</span>${error && !syncing ? `<div class="err" title="${esc(error.error!)}">${esc(error.email)}: ${esc(error.error!.slice(0, 80))}</div>` : ''}${state.demo ? '<div class="demo">Demo mailbox</div>' : ''}`;
  $('#sync').onclick = () => sync(false);
}

function accountMenu() {
  const items = [
    ...(state.accounts.length > 1 ? [{ label: 'All accounts', run: () => setScope('all') }] : []),
    ...state.accounts.map((a) => ({ label: a.email, run: () => setScope(a.email) })),
    { label: settings.loadImages ? '✓ Load remote images' : 'Load remote images', run: () => toggleSetting('loadImages') },
    { label: settings.textFirst ? '✓ Show mail as text' : 'Show mail as text', run: () => toggleSetting('textFirst') },
    { label: 'Keyboard shortcuts', run: shortcutsHelp },
  ];
  popup($('#account-button'), items);
}

function toggleSetting(key: keyof Settings) {
  settings[key] = !settings[key];
  saveSettings();
  renderReader();
}

function setScope(email: string, reload = true) {
  scope = email;
  localStorage.setItem('mail.scope', scope);
  if (!VIEWS.some((v) => v.id === label)) label = 'INBOX';
  renderSidebar();
  if (reload) {
    selected = 0;
    closeThread();
    loadThreads().catch(fail);
  }
}

function go(id: string) {
  label = id;
  query = '';
  search.value = '';
  selected = 0;
  closeThread();
  renderSidebar();
  threads = [];
  renderList();
  loadThreads().catch(fail);
}

// ---- Popups --------------------------------------------------------------------

function popup(anchor: HTMLElement, items: { label: string; run: () => void; keys?: string }[]) {
  closePopup();
  const r = anchor.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'popup';
  el.style.left = `${Math.min(r.left, innerWidth - 260)}px`;
  el.style.top = `${r.bottom + 4}px`;
  el.innerHTML = items.map((it, i) => `<button data-i="${i}">${esc(it.label)}${it.keys ? `<kbd>${esc(it.keys)}</kbd>` : ''}</button>`).join('');
  for (const b of el.querySelectorAll<HTMLElement>('button')) {
    b.onclick = () => {
      closePopup();
      items[Number(b.dataset.i)].run();
    };
  }
  document.body.append(el);
  setTimeout(() => document.addEventListener('click', closePopup, { once: true }));
}

function closePopup() {
  document.querySelectorAll('.popup').forEach((p) => p.remove());
}

// ---- List ----------------------------------------------------------------------

/** Your own labels (Gmail's) or folders (iCloud's), as opposed to INBOX, UNREAD and the like. */
function isUserLabel(account: string, id: string) {
  return !!state.labels[account]?.some((l) => l.id === id && l.type === 'user');
}

function labelName(account: string, id: string) {
  return state.labels[account]?.find((l) => l.id === id)?.name ?? id;
}

/** What tells accounts apart in the list: the name before the @, or the site when those match. */
function accountTag(email: string) {
  const [local, site] = email.split('@');
  const clash = accountEmails().some((e) => e !== email && e.split('@')[0] === local);
  return clash ? site : local;
}

function renderList() {
  const title = query ? `Results for “${query}”` : VIEWS.find((v) => v.id === label)?.name ?? labelName(scope === 'all' ? accountEmails().find((e) => state.labels[e]?.some((l) => l.id === label)) ?? '' : scope, label);
  if (!threads.length) {
    const empty = query ? 'Nothing matches.' : label === 'INBOX' ? 'Inbox zero.' : 'Nothing here.';
    const first = state.accounts.some((a) => a.pending) ? ' Mail is still downloading.' : '';
    list.innerHTML = `<div class="list-title">${esc(title)}</div><div class="empty">${state.accounts.length ? esc(empty + first) : 'No accounts yet. Run <code>bun run accounts</code> on the Mac.'}</div>`;
    return;
  }
  const many = state.accounts.length > 1 && scope === 'all';
  list.innerHTML =
    `<div class="list-title">${esc(title)}</div>` +
    threads
      .map((t, i) => {
        const chips = t.labels
          .filter((l) => isUserLabel(t.account, l) && l !== label)
          .map((l) => `<span class="chip">${esc(labelName(t.account, l))}</span>`)
          .join('');
        const who = t.senders.slice(-3).join(', ') || '(nobody)';
        return `<div class="row ${i === selected ? 'sel' : ''} ${t.unread ? 'unread' : ''} ${open?.id === t.id ? 'open' : ''}" data-i="${i}">
          <span class="dot"></span>
          <div class="row-main">
            <div class="row-top"><span class="who">${esc(who)}${t.count > 1 ? ` <span class="n">${t.count}</span>` : ''}</span>
              ${many ? `<span class="acct" title="${esc(t.account)}">${esc(accountTag(t.account))}</span>` : ''}
              <span class="date">${t.attachment ? '<span class="clip" title="Attachment">📎</span>' : ''}${esc(shortDate(t.date))}</span></div>
            <div class="subject">${t.starred ? '<span class="star">★</span>' : ''}${esc(t.subject || '(no subject)')}</div>
            <div class="snippet">${chips}${esc(t.snippet)}</div>
          </div>
        </div>`;
      })
      .join('') +
    (cursor ? '<button class="more" id="more">Show more</button>' : '');
  for (const row of list.querySelectorAll<HTMLElement>('.row')) {
    row.onclick = () => {
      selected = Number(row.dataset.i);
      openSelected();
    };
    row.oncontextmenu = (e) => {
      e.preventDefault();
      selected = Number(row.dataset.i);
      renderList();
      contextMenu(row);
    };
  }
  const more = document.getElementById('more');
  if (more) more.onclick = () => loadThreads(true).catch(fail);
  list.querySelector('.row.sel')?.scrollIntoView({ block: 'nearest' });
}

function contextMenu(anchor: HTMLElement) {
  const t = threads[selected];
  if (!t) return;
  popup(anchor, [
    { label: 'Archive', keys: 'e', run: () => archive() },
    { label: 'Move to Trash', keys: '⌘⌫', run: () => trash() },
    { label: t.unread ? 'Mark as read' : 'Mark as unread', keys: 'u', run: () => toggleUnread() },
    { label: t.starred ? 'Unstar' : 'Star', keys: 's', run: () => toggleStar() },
    { label: 'Label…', keys: 'l', run: () => labelPicker() },
  ]);
}

function move(by: number) {
  if (!threads.length) return;
  selected = Math.max(0, Math.min(threads.length - 1, selected + by));
  if (open) openSelected();
  else renderList();
  if (selected >= threads.length - 3 && cursor) loadThreads(true).catch(fail);
}

// ---- Reader --------------------------------------------------------------------

async function openSelected() {
  const t = threads[selected];
  if (!t) return;
  const token = ++threadToken;
  document.body.classList.add('reading');
  if (open?.id !== t.id) {
    open = undefined;
    reader.innerHTML = `<div class="reader-empty">Loading…</div>`;
  }
  renderList();
  try {
    const thread = await http<Thread>(`/api/thread?${new URLSearchParams({ account: t.account, id: t.id, label })}`);
    if (token !== threadToken) return;
    open = thread;
    renderReader();
    if (t.unread) {
      t.unread = false;
      renderList();
      triage(t, ['UNREAD'], [], true);
    }
  } catch (e) {
    if (token === threadToken) reader.innerHTML = `<div class="reader-empty">${esc(e instanceof Error ? e.message : String(e))}</div>`;
  }
}

async function refreshOpen() {
  if (!open) return;
  try {
    open = await http<Thread>(`/api/thread?${new URLSearchParams({ account: open.account, id: open.id, label })}`);
    renderReader();
  } catch {
    closeThread();
  }
}

function closeThread() {
  open = undefined;
  threadToken++;
  document.body.classList.remove('reading');
  renderReader();
}

const showsHtml = (m: Message, only: boolean) => !!m.html && (only ? !settings.textFirst : false) !== flipped.has(m.id);

function renderReader() {
  if (!open) {
    reader.innerHTML = `<div class="reader-empty">${threads.length ? 'No conversation selected' : ''}</div>`;
    return;
  }
  const t = open;
  const only = t.messages.length === 1;
  const userLabels = t.labels.filter((l) => isUserLabel(t.account, l)).map((l) => `<span class="chip">${esc(labelName(t.account, l))}</span>`);
  const unsub = [...t.messages].reverse().find((m) => m.unsubscribe);
  reader.innerHTML = `
    <header class="reader-head">
      <button class="icon only-mobile" id="back" title="Back">‹</button>
      <h1>${esc(t.subject || '(no subject)')}</h1>
      <div class="actions">
        <button class="icon" data-act="archive" title="Archive (e)">⤓</button>
        <button class="icon" data-act="trash" title="Move to Trash (#)">🗑</button>
        <button class="icon" data-act="unread" title="Mark unread (u)">◉</button>
        <button class="icon ${t.labels.includes('STARRED') ? 'starred' : ''}" data-act="star" title="Star (s)">★</button>
        <button class="icon" data-act="label" title="Label (l)">🏷</button>
      </div>
      <div class="meta">${userLabels.join('')}${state.accounts.length > 1 ? `<span class="acct-full">${esc(t.account)}</span>` : ''}${unsub ? `<button class="link" id="unsub">Unsubscribe</button>` : ''}</div>
    </header>
    <div class="messages">${t.messages.map((m, i) => messageHtml(m, i === t.messages.length - 1, only)).join('')}</div>
    <div class="reply-bar">
      <button data-act="reply">Reply <kbd>r</kbd></button>
      <button data-act="all">Reply all <kbd>a</kbd></button>
      <button data-act="forward">Forward <kbd>f</kbd></button>
    </div>`;
  for (const b of reader.querySelectorAll<HTMLElement>('[data-act]')) {
    b.onclick = () => act(b.dataset.act!);
  }
  const back = document.getElementById('back');
  if (back) back.onclick = closeThread;
  if (unsub) $('#unsub').onclick = () => unsubscribe(unsub);
  for (const m of t.messages) mountMessage(m, only);
}

function act(name: string) {
  const actions: Record<string, () => void> = {
    archive,
    trash,
    unread: toggleUnread,
    star: toggleStar,
    label: labelPicker,
    reply: () => reply(false),
    all: () => reply(true),
    forward,
  };
  actions[name]?.();
}

function messageHtml(m: Message, last: boolean, only: boolean): string {
  const [name, address] = person(m.from);
  const html = showsHtml(m, only);
  const isDraft = m.labels.includes('DRAFT');
  const files = m.attachments
    .map((a) => `<a class="file" href="${esc(a.id)}" target="_blank" rel="noopener" title="Open"><span>${esc(a.filename)}</span><small>${esc(size(a.size))}</small></a><a class="file-dl" href="${esc(a.id)}&download=1" title="Download">↓</a>`)
    .join('');
  const notes = [
    m.trackers ? `${m.trackers} tracker${m.trackers > 1 ? 's' : ''} blocked` : '',
    html && m.remoteImages && !settings.loadImages && !imagesFor.has(m.id) ? `<button class="link" data-images="${esc(m.id)}">Load images</button>` : '',
    m.html ? `<button class="link" data-flip="${esc(m.id)}">${html ? 'Show as text' : 'Show original'} <kbd>v</kbd></button>` : '',
  ].filter(Boolean);
  let body: string;
  if (html) body = `<iframe class="mail-html" data-frame="${esc(m.id)}" sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin" referrerpolicy="no-referrer"></iframe>`;
  else if (m.quoteAt !== undefined && !unfolded.has(m.id)) {
    body = `<div class="text">${linkify(m.text.slice(0, m.quoteAt).trimEnd())}</div><button class="fold" data-unfold="${esc(m.id)}" title="Show the quoted message">•••</button>`;
  } else body = `<div class="text">${linkify(m.text)}</div>`;
  return `<article class="message ${last ? 'last' : ''}" data-id="${esc(m.id)}">
    <div class="from"><span class="name">${esc(name)}</span> <span class="addr">${esc(address)}</span>${isDraft ? ' <span class="chip draft">Draft</span>' : ''}<span class="when">${esc(longDate(m.date))}</span></div>
    <div class="to">to ${esc([m.to, m.cc].filter(Boolean).join(', ') || '—')}</div>
    ${files ? `<div class="files">${files}</div>` : ''}
    ${notes.length ? `<div class="notes">${notes.join(' · ')}</div>` : ''}
    ${isDraft ? `<button class="link" data-edit="${esc(m.id)}">Edit draft</button>` : ''}
    ${body}
  </article>`;
}

function mountMessage(m: Message, only: boolean) {
  const el = reader.querySelector<HTMLElement>(`.message[data-id="${CSS.escape(m.id)}"]`);
  if (!el) return;
  el.querySelector<HTMLElement>('[data-images]')?.addEventListener('click', () => {
    imagesFor.add(m.id);
    renderReader();
  });
  el.querySelector<HTMLElement>('[data-flip]')?.addEventListener('click', () => flip(m.id));
  el.querySelector<HTMLElement>('[data-unfold]')?.addEventListener('click', () => {
    unfolded.add(m.id);
    renderReader();
  });
  el.querySelector<HTMLElement>('[data-edit]')?.addEventListener('click', () => editDraft(m.id));
  for (const a of el.querySelectorAll<HTMLElement>('[data-mailto]')) {
    a.onclick = (e) => {
      e.preventDefault();
      startCompose({ to: a.dataset.mailto! });
    };
  }
  const frame = el.querySelector<HTMLIFrameElement>('iframe');
  if (!frame || !m.html || !showsHtml(m, only)) return;
  const images = settings.loadImages || imagesFor.has(m.id);
  const csp = images ? '' : `<meta http-equiv="Content-Security-Policy" content="img-src 'self' data:; font-src 'self' data:">`;
  frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<meta name="referrer" content="no-referrer"><base target="_blank"><style>html,body{margin:0;padding:0;background:#fff;color:#222;font:15px/1.5 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere}body{padding:16px}img{max-width:100%;height:auto}</style></head><body>${m.html}</body></html>`;
  frame.onload = () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    const fit = () => (frame.style.height = `${Math.max(doc.documentElement.scrollHeight, 60)}px`);
    fit();
    new ResizeObserver(fit).observe(doc.body);
    doc.addEventListener('keydown', onKey);
    for (const a of doc.querySelectorAll('a[href^="mailto:"]')) {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        startCompose({ to: decodeURIComponent((a as HTMLAnchorElement).href.slice(7).split('?')[0]) });
      });
    }
  };
}

function flip(id?: string) {
  if (!open) return;
  const m = id ? open.messages.find((x) => x.id === id) : [...open.messages].reverse().find((x) => x.html);
  if (!m?.html) return;
  if (flipped.has(m.id)) flipped.delete(m.id);
  else flipped.add(m.id);
  renderReader();
}

async function unsubscribe(m: Message) {
  const u = m.unsubscribe!;
  const [name] = person(m.from);
  if (u.oneClick) {
    const host = new URL(u.oneClick).host;
    if (!(await confirmDialog(`Unsubscribe from ${name}?`, `Mail sends one request to ${host}, with nothing of yours in it.`, 'Unsubscribe'))) return;
    try {
      await http('/api/unsubscribe', { method: 'POST', json: { account: open!.account, message: m.id } });
      toast(`Unsubscribed from ${name}.`);
    } catch (e) {
      fail(e);
    }
  } else if (u.mailto) {
    const url = new URL(u.mailto);
    if (!(await confirmDialog(`Unsubscribe from ${name}?`, `This opens an email to ${url.pathname} from ${open!.account}. Send it to leave the list.`, 'Write it'))) return;
    startCompose({ to: decodeURIComponent(url.pathname), subject: url.searchParams.get('subject') ?? 'unsubscribe', body: url.searchParams.get('body') ?? '' });
  } else if (u.url) {
    if (!(await confirmDialog(`Unsubscribe from ${name}?`, `This opens their page at ${new URL(u.url).host}.`, 'Open page'))) return;
    window.open(u.url, '_blank', 'noopener,noreferrer');
  }
}

// ---- Triage --------------------------------------------------------------------

/** Whether a thread with these labels still belongs in the current view. */
function belongs(labels: string[]) {
  if (query) return !labels.includes('TRASH') && !labels.includes('SPAM');
  if (label === 'TRASH' || label === 'SPAM') return labels.includes(label);
  if (labels.includes('TRASH') || labels.includes('SPAM')) return false;
  return label === 'ALL' || labels.includes(label);
}

function applyLocally(t: ThreadSummary, add: string[], remove: string[]) {
  t.labels = [...new Set([...t.labels.filter((l) => !remove.includes(l)), ...add])];
  t.unread = t.labels.includes('UNREAD');
  t.starred = t.labels.includes('STARRED');
  if (open?.id === t.id) open.labels = [...new Set([...open.labels.filter((l) => !remove.includes(l)), ...add])];
}

/** Takes the thread out of the list if it no longer belongs, keeping the selection in place. */
function settle(t: ThreadSummary) {
  const at = threads.indexOf(t);
  if (at >= 0 && !belongs(t.labels)) {
    threads.splice(at, 1);
    if (selected >= threads.length) selected = Math.max(0, threads.length - 1);
    if (open?.id === t.id) {
      if (threads.length && window.innerWidth > 800) openSelected();
      else closeThread();
    }
  }
  renderList();
  renderReaderActions();
}

function renderReaderActions() {
  if (!open) return;
  reader.querySelector('[data-act="star"]')?.classList.toggle('starred', open.labels.includes('STARRED'));
}

async function triage(t: ThreadSummary, remove: string[], adding: string[], silent = false, message?: string) {
  applyLocally(t, adding, remove);
  settle(t);
  try {
    await http('/api/modify', { method: 'POST', json: { account: t.account, threads: [t.id], add: adding, remove } });
    if (!silent) {
      const inverse = async () => {
        applyLocally(t, remove, adding);
        if (!threads.includes(t) && belongs(t.labels)) {
          threads.push(t);
          threads.sort((a, b) => b.date - a.date);
          selected = threads.indexOf(t);
        }
        renderList();
        await http('/api/modify', { method: 'POST', json: { account: t.account, threads: [t.id], add: remove, remove: adding } });
      };
      undo.push({ label: message ?? 'Changed', run: inverse });
      if (message) toast(message, { label: 'Undo', run: () => runUndo() });
    }
    loadState().catch(() => {});
  } catch (e) {
    fail(e);
    loadThreads().catch(() => {});
  }
}

const current = () => (open ? (threads.find((t) => t.id === open!.id && t.account === open!.account) ?? summaryOf(open)) : threads[selected]);

function summaryOf(t: Thread): ThreadSummary {
  const last = t.messages[t.messages.length - 1];
  return { account: t.account, id: t.id, subject: t.subject, senders: [], snippet: '', date: last?.date ?? 0, count: t.messages.length, unread: t.labels.includes('UNREAD'), starred: t.labels.includes('STARRED'), attachment: false, labels: t.labels };
}

function archive() {
  const t = current();
  if (!t) return;
  if (!t.labels.includes('INBOX')) return toast('Not in the inbox.');
  triage(t, ['INBOX'], [], false, 'Archived');
}

async function trash() {
  const t = current();
  if (!t) return;
  if (t.labels.includes('TRASH')) return toast('Already in Trash.');
  const before = [...t.labels];
  applyLocally(t, ['TRASH'], []);
  settle(t);
  try {
    await http('/api/trash', { method: 'POST', json: { account: t.account, threads: [t.id] } });
    undo.push({
      label: 'Moved to Trash',
      run: async () => {
        t.labels = before;
        applyLocally(t, [], []);
        if (!threads.includes(t) && belongs(t.labels)) {
          threads.push(t);
          threads.sort((a, b) => b.date - a.date);
          selected = threads.indexOf(t);
        }
        renderList();
        await http('/api/trash', { method: 'POST', json: { account: t.account, threads: [t.id], undo: true } });
      },
    });
    toast('Moved to Trash', { label: 'Undo', run: () => runUndo() });
    loadState().catch(() => {});
  } catch (e) {
    fail(e);
    loadThreads().catch(() => {});
  }
}

function toggleUnread() {
  const t = current();
  if (!t) return;
  if (t.unread) triage(t, ['UNREAD'], [], true);
  else {
    triage(t, [], ['UNREAD'], true);
    if (open?.id === t.id) closeThread();
  }
}

function toggleStar() {
  const t = current();
  if (!t) return;
  if (t.starred) triage(t, ['STARRED'], [], true);
  else triage(t, [], ['STARRED'], true);
}

async function runUndo() {
  const last = undo.pop();
  if (!last) return toast('Nothing to undo.');
  try {
    await last.run();
    toast(`Undone: ${last.label.toLowerCase()}`);
    loadState().catch(() => {});
  } catch (e) {
    fail(e);
  }
}

function labelPicker() {
  const t = current();
  if (!t) return;
  const labels = (state.labels[t.account] ?? []).filter((l) => l.type === 'user');
  if (!labels.length) return toast('This account has no labels. Make them in Gmail.');
  showOverlay(`<div class="dialog picker"><input id="pick" placeholder="Label…" autocomplete="off"><div id="pick-list"></div></div>`);
  const input = $<HTMLInputElement>('#pick');
  let at = 0;
  const draw = () => {
    const shown = labels.filter((l) => matches(l.name, input.value) > 0);
    at = Math.min(at, Math.max(0, shown.length - 1));
    $('#pick-list').innerHTML = shown.map((l, i) => `<button class="${i === at ? 'sel' : ''}" data-id="${esc(l.id)}">${t.labels.includes(l.id) ? '✓ ' : ''}${esc(l.name)}</button>`).join('');
    for (const b of $('#pick-list').querySelectorAll<HTMLElement>('button')) b.onclick = () => choose(b.dataset.id!);
    return shown;
  };
  const choose = (id: string) => {
    hideOverlay();
    const name = labelName(t.account, id);
    if (t.labels.includes(id)) triage(t, [id], [], false, `Removed “${name}”`);
    else triage(t, [], [id], false, `Labelled “${name}”`);
  };
  input.oninput = () => {
    at = 0;
    draw();
  };
  input.onkeydown = (e) => {
    const shown = labels.filter((l) => matches(l.name, input.value) > 0);
    if (e.key === 'ArrowDown') at = Math.min(at + 1, shown.length - 1);
    else if (e.key === 'ArrowUp') at = Math.max(at - 1, 0);
    else if (e.key === 'Enter' && shown[at]) return choose(shown[at].id);
    else if (e.key === 'Escape') return hideOverlay();
    else return;
    e.preventDefault();
    draw();
  };
  draw();
  input.focus();
}

// ---- Overlays ------------------------------------------------------------------

function showOverlay(html: string) {
  overlay.innerHTML = html;
  overlay.hidden = false;
  overlay.onclick = (e) => {
    if (e.target === overlay) hideOverlay();
  };
}

function hideOverlay() {
  overlay.hidden = true;
  overlay.innerHTML = '';
}

function confirmDialog(title: string, text: string, ok: string): Promise<boolean> {
  return new Promise((resolve) => {
    showOverlay(`<div class="dialog confirm"><h2>${esc(title)}</h2><p>${esc(text)}</p><div class="buttons"><button id="no">Cancel</button><button id="yes" class="primary">${esc(ok)}</button></div></div>`);
    const done = (v: boolean) => {
      hideOverlay();
      document.removeEventListener('keydown', keys, true);
      resolve(v);
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        done(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      }
    };
    document.addEventListener('keydown', keys, true);
    $('#yes').onclick = () => done(true);
    $('#no').onclick = () => done(false);
    $('#yes').focus();
  });
}

// ---- Compose -------------------------------------------------------------------

function reSubject(subject: string, prefix: 'Re' | 'Fwd') {
  const stripped = subject.replace(/^((re|fwd?|aw|sv)\s*:\s*)+/i, '');
  return `${prefix}: ${stripped}`;
}

function startCompose(init: Partial<Compose> = {}) {
  if (compose?.dirty && !confirm('Discard the message you are writing?')) return;
  const from = init.account ?? (scope === 'all' ? accountEmails()[0] : scope);
  if (!from) return toast('No account to write from.');
  compose = { account: from, from, to: '', cc: '', subject: '', body: '', dirty: false, ...init };
  renderCompose();
}

function reply(all: boolean) {
  if (!open) return;
  const t = open;
  const received = [...t.messages].reverse().find((m) => !m.labels.includes('DRAFT')) ?? t.messages[t.messages.length - 1];
  const own = t.account.toLowerCase();
  const isMine = person(received.from)[1].toLowerCase() === own;
  const split = (s: string) => s.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((x) => x.trim()).filter(Boolean);
  let to = isMine ? split(received.to) : [received.from];
  let cc = all ? (isMine ? split(received.cc) : [...split(received.to), ...split(received.cc)]) : [];
  const seen = new Set([own]);
  const keep = (e: string) => {
    const a = person(e)[1].toLowerCase();
    if (seen.has(a)) return false;
    seen.add(a);
    return true;
  };
  to = to.filter(keep);
  cc = cc.filter(keep);
  const [name] = person(received.from);
  const quoted = received.text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');
  startCompose({
    account: t.account,
    to: to.join(', '),
    cc: cc.join(', '),
    subject: reSubject(received.subject || t.subject, 'Re'),
    body: `\n\nOn ${longDate(received.date)}, ${name} wrote:\n${quoted}\n`,
    threadId: t.id,
    inReplyTo: received.messageId,
    references: [received.references, received.messageId].filter(Boolean).join(' '),
    replyTo: t.id,
  });
}

function forward() {
  if (!open) return;
  const m = open.messages[open.messages.length - 1];
  startCompose({
    account: open.account,
    subject: reSubject(m.subject || open.subject, 'Fwd'),
    body: `\n\n---------- Forwarded message ---------\nFrom: ${m.from}\nDate: ${longDate(m.date)}\nSubject: ${m.subject}\nTo: ${m.to}\n\n${m.text}\n`,
  });
}

async function editDraft(messageId: string) {
  if (!open) return;
  try {
    const draft = await http<DraftInput>(`/api/draft?${new URLSearchParams({ account: open.account, message: messageId })}`);
    startCompose({ ...draft, from: draft.account });
  } catch (e) {
    fail(e);
  }
}

function renderCompose() {
  document.getElementById('compose')?.remove();
  if (!compose) return;
  const c = compose;
  const el = document.createElement('div');
  el.id = 'compose';
  const fromChoice = !c.threadId && state.accounts.length > 1;
  el.innerHTML = `
    <header><span>${c.threadId ? 'Reply' : 'New message'}</span><button class="icon" id="c-close" title="Close (Esc)">✕</button></header>
    <label class="field"><span>From</span>${fromChoice ? `<select id="c-from">${accountEmails().map((e) => `<option ${e === c.account ? 'selected' : ''}>${esc(e)}</option>`).join('')}</select>` : `<b>${esc(c.account)}</b>`}</label>
    <label class="field"><span>To</span><input id="c-to" value="${esc(c.to)}" autocomplete="off" spellcheck="false"></label>
    <label class="field"><span>Cc</span><input id="c-cc" value="${esc(c.cc)}" autocomplete="off" spellcheck="false"></label>
    <label class="field"><span>Subject</span><input id="c-subject" value="${esc(c.subject)}"></label>
    <textarea id="c-body" spellcheck="true">${esc(c.body)}</textarea>
    <div id="suggest" hidden></div>
    <footer>
      <button class="primary" id="c-send">Send <kbd>⌘↩</kbd></button>
      <button id="c-save">Save draft <kbd>⌘S</kbd></button>
      <span class="spacer"></span>
      <button id="c-discard" title="Discard (⇧⌘D)">Discard</button>
    </footer>`;
  document.body.append(el);
  const fields = ['to', 'cc', 'subject', 'body'] as const;
  for (const f of fields) {
    const input = $<HTMLInputElement>(`#c-${f}`);
    input.oninput = () => {
      c[f] = input.value;
      c.dirty = true;
      if (f === 'to' || f === 'cc') suggest(input);
    };
    if (f === 'to' || f === 'cc') {
      input.onkeydown = (e) => suggestKeys(e, input);
      input.onblur = () => setTimeout(() => ($('#suggest').hidden = true), 150);
    }
  }
  const from = document.getElementById('c-from') as HTMLSelectElement | null;
  if (from) from.onchange = () => {
    // A saved draft lives in the old account's Drafts; the next save starts a new one.
    if (c.draftId) http(`/api/draft?${new URLSearchParams({ account: c.account, id: c.draftId, message: c.draftMessageId ?? '' })}`, { method: 'DELETE' }).catch(() => {});
    c.draftId = undefined;
    c.draftMessageId = undefined;
    c.account = from.value;
    c.dirty = true;
  };
  $('#c-close').onclick = () => closeCompose();
  $('#c-send').onclick = () => send();
  $('#c-save').onclick = () => saveDraft(true);
  $('#c-discard').onclick = () => discard();
  const focus = c.to ? (c.threadId ? '#c-body' : '#c-subject') : '#c-to';
  const target = $<HTMLInputElement | HTMLTextAreaElement>(c.subject && c.to ? '#c-body' : focus);
  target.focus();
  if (target instanceof HTMLTextAreaElement) target.setSelectionRange(0, 0);
  if (!contacts) {
    http<string[]>('/api/contacts')
      .then((list) => {
        contacts = list;
        // Whatever was typed while the list loaded gets its suggestions now.
        const focused = document.activeElement;
        if (focused instanceof HTMLInputElement && (focused.id === 'c-to' || focused.id === 'c-cc')) suggest(focused);
      })
      .catch(() => {});
  }
}

let suggestAt = 0;
function suggestions(input: HTMLInputElement) {
  const parts = input.value.split(',');
  const typed = parts[parts.length - 1].trim().toLowerCase();
  if (typed.length < 1 || !contacts) return [];
  const words = (entry: string) => entry.toLowerCase().split(/[\s<>@.]+/);
  return contacts.filter((e) => e.toLowerCase().startsWith(typed) || words(e).some((w) => w.startsWith(typed))).slice(0, 6);
}

function suggest(input: HTMLInputElement) {
  const box = $('#suggest');
  const found = suggestions(input);
  if (!found.length) {
    box.hidden = true;
    return;
  }
  suggestAt = Math.min(suggestAt, found.length - 1);
  const r = input.getBoundingClientRect();
  const c = $('#compose').getBoundingClientRect();
  box.style.left = `${r.left - c.left}px`;
  box.style.top = `${r.bottom - c.top}px`;
  box.style.width = `${r.width}px`;
  box.innerHTML = found.map((e, i) => `<button class="${i === suggestAt ? 'sel' : ''}" data-i="${i}">${esc(e)}</button>`).join('');
  box.hidden = false;
  for (const b of box.querySelectorAll<HTMLElement>('button')) {
    b.onmousedown = (e) => {
      e.preventDefault();
      fill(input, found[Number(b.dataset.i)]);
    };
  }
}

function fill(input: HTMLInputElement, entry: string) {
  const parts = input.value.split(',');
  parts[parts.length - 1] = ` ${entry}`;
  input.value = parts.join(',').replace(/^\s+/, '') + ', ';
  input.dispatchEvent(new Event('input'));
  $('#suggest').hidden = true;
  suggestAt = 0;
}

function suggestKeys(e: KeyboardEvent, input: HTMLInputElement) {
  const box = $('#suggest');
  if (box.hidden) return;
  const found = suggestions(input);
  if (e.key === 'ArrowDown') suggestAt = Math.min(suggestAt + 1, found.length - 1);
  else if (e.key === 'ArrowUp') suggestAt = Math.max(suggestAt - 1, 0);
  else if ((e.key === 'Enter' || e.key === 'Tab') && found[suggestAt]) {
    e.preventDefault();
    fill(input, found[suggestAt]);
    return;
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    box.hidden = true;
    return;
  } else return;
  e.preventDefault();
  suggest(input);
}

async function saveDraft(say: boolean): Promise<boolean> {
  const c = compose;
  if (!c || c.saving) return false;
  c.saving = true;
  try {
    const { draftId, draftMessageId } = await http<{ draftId: string; draftMessageId: string }>('/api/draft', {
      method: 'POST',
      json: { account: c.account, draftId: c.draftId, draftMessageId: c.draftMessageId, to: c.to, cc: c.cc, subject: c.subject, body: c.body, threadId: c.threadId, inReplyTo: c.inReplyTo, references: c.references } satisfies DraftInput,
    });
    c.draftId = draftId;
    c.draftMessageId = draftMessageId;
    c.dirty = false;
    if (say) toast('Saved to Drafts');
    return true;
  } catch (e) {
    fail(e);
    return false;
  } finally {
    c.saving = false;
  }
}

async function send() {
  const c = compose;
  if (!c) return;
  const people = [c.to, c.cc].map((s) => s.trim().replace(/,$/, '')).filter(Boolean).join(', ');
  if (!people) return toast('Add someone to send it to.', undefined, 'error');
  if (!c.subject.trim() && !(await confirmDialog('Send without a subject?', '', 'Send anyway'))) return;
  if (!(await confirmDialog('Send this message?', `To ${people}, from ${c.account}.`, 'Send'))) return;
  if (!(await saveDraft(false)) || !c.draftId) return;
  try {
    await http('/api/send', { method: 'POST', json: { account: c.account, draftId: c.draftId, draftMessageId: c.draftMessageId } });
    compose = undefined;
    renderCompose();
    toast('Sent');
    loadThreads().catch(() => {});
    if (open) refreshOpen();
  } catch (e) {
    fail(e);
  }
}

async function closeCompose() {
  const c = compose;
  if (!c) return;
  if (c.dirty && (c.to || c.subject || c.body.trim())) {
    if (!(await saveDraft(false))) return;
    toast('Saved to Drafts');
  }
  compose = undefined;
  renderCompose();
}

async function discard() {
  const c = compose;
  if (!c) return;
  compose = undefined;
  renderCompose();
  if (c.draftId) {
    try {
      await http(`/api/draft?${new URLSearchParams({ account: c.account, id: c.draftId, message: c.draftMessageId ?? '' })}`, { method: 'DELETE' });
      loadThreads().catch(() => {});
    } catch (e) {
      fail(e);
    }
  }
  toast('Discarded');
}

// ---- Command palette and help --------------------------------------------------

interface Command {
  name: string;
  keys?: string;
  run: () => void;
}

function commands(): Command[] {
  const list: Command[] = [
    { name: 'Archive', keys: 'e', run: archive },
    { name: 'Move to Trash', keys: '⌘⌫', run: trash },
    { name: 'Mark read or unread', keys: 'u', run: toggleUnread },
    { name: 'Star or unstar', keys: 's', run: toggleStar },
    { name: 'Label', keys: 'l', run: labelPicker },
    { name: 'Undo', keys: 'z', run: runUndo },
    { name: 'Reply', keys: 'r', run: () => reply(false) },
    { name: 'Reply all', keys: 'a', run: () => reply(true) },
    { name: 'Forward', keys: 'f', run: forward },
    { name: 'New message', keys: 'c', run: () => startCompose() },
    { name: 'Search', keys: '⌘K', run: focusSearch },
    { name: 'Sync now', run: () => sync(false) },
    { name: 'Switch between original and text', keys: 'v', run: () => flip() },
    { name: 'Keyboard shortcuts', keys: '?', run: shortcutsHelp },
    { name: settings.loadImages ? 'Stop loading remote images' : 'Load remote images', run: () => toggleSetting('loadImages') },
    { name: settings.textFirst ? 'Show mail as designed' : 'Show mail as text', run: () => toggleSetting('textFirst') },
  ];
  for (const v of VIEWS) list.push({ name: `Go to ${v.name}`, keys: v.key ? `g ${v.key}` : undefined, run: () => go(v.id) });
  for (const email of scopeAccounts()) {
    for (const l of (state.labels[email] ?? []).filter((x) => x.type === 'user')) {
      list.push({ name: `Go to ${l.name}${scope === 'all' && state.accounts.length > 1 ? ` (${email})` : ''}`, run: () => {
        if (scope === 'all' && state.accounts.length > 1) setScope(email, false);
        go(l.id);
      } });
    }
  }
  if (state.accounts.length > 1) {
    list.push({ name: 'Show all accounts', run: () => setScope('all') });
    for (const a of state.accounts) list.push({ name: `Show ${a.email}`, run: () => setScope(a.email) });
  }
  return list;
}

function palette() {
  const all = commands();
  showOverlay(`<div class="dialog picker palette"><input id="pick" placeholder="Find a command…" autocomplete="off"><div id="pick-list"></div></div>`);
  const input = $<HTMLInputElement>('#pick');
  let at = 0;
  const shown = () =>
    all
      .map((c) => ({ c, score: matches(c.name, input.value) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.c);
  const draw = () => {
    const list = shown();
    at = Math.min(at, Math.max(0, list.length - 1));
    $('#pick-list').innerHTML = list.map((c, i) => `<button class="${i === at ? 'sel' : ''}" data-i="${i}">${esc(c.name)}${c.keys ? `<kbd>${esc(c.keys)}</kbd>` : ''}</button>`).join('');
    for (const b of $('#pick-list').querySelectorAll<HTMLElement>('button')) b.onclick = () => run(list[Number(b.dataset.i)]);
    $('#pick-list').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const run = (c: Command) => {
    hideOverlay();
    c.run();
  };
  input.oninput = () => {
    at = 0;
    draw();
  };
  input.onkeydown = (e) => {
    const list = shown();
    if (e.key === 'ArrowDown') at = Math.min(at + 1, list.length - 1);
    else if (e.key === 'ArrowUp') at = Math.max(at - 1, 0);
    else if (e.key === 'Enter' && list[at]) return run(list[at]);
    else if (e.key === 'Escape') return hideOverlay();
    else return;
    e.preventDefault();
    draw();
  };
  draw();
  input.focus();
}

function shortcutsHelp() {
  const rows: [string, string][] = [
    ['j  k  ↓  ↑', 'Next and previous conversation'],
    ['Enter  o', 'Open'],
    ['Esc', 'Close'],
    ['e  ⌃⌘A', 'Archive'],
    ['#  ⌘⌫  Delete', 'Move to Trash'],
    ['u  ⇧⌘U', 'Mark read or unread'],
    ['s  ⇧⌘L', 'Star or unstar'],
    ['l', 'Add or remove a label'],
    ['z  ⌘Z', 'Undo'],
    ['r  a  f  c  ⌘R  ⇧⌘R', 'Reply, reply all, forward, new message'],
    ['⌘K  /', 'Search'],
    ['Space', 'Scroll the conversation'],
    ['v', 'Switch a message between its original look and text'],
    ['g then i s t d a', 'Inbox, Starred, Sent, Drafts, All mail'],
    ['⌘↩', 'Send, after a confirmation'],
    ['⌘S  ⇧⌘D', 'Save the draft, discard it'],
    ['⇧⌘P', 'Find a command by name'],
    ['?', 'This list'],
  ];
  showOverlay(`<div class="dialog help"><h2>Keyboard shortcuts</h2><table>${rows.map(([k, d]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(d)}</td></tr>`).join('')}</table></div>`);
}

function focusSearch() {
  if (window.innerWidth <= 800) closeThread();
  search.focus();
  search.select();
}

// ---- Keyboard ------------------------------------------------------------------

let prefix: { key: string; at: number } | undefined;

function onKey(e: KeyboardEvent) {
  const cmd = e.metaKey || e.ctrlKey;
  const k = e.key;
  // Writing.
  if (compose) {
    if (cmd && k === 'Enter') {
      e.preventDefault();
      send();
    } else if (cmd && !e.shiftKey && k.toLowerCase() === 's') {
      e.preventDefault();
      saveDraft(true);
    } else if (cmd && e.shiftKey && k.toLowerCase() === 'd') {
      e.preventDefault();
      discard();
    } else if (k === 'Escape' && overlay.hidden) {
      e.preventDefault();
      closeCompose();
    }
    return;
  }
  if (cmd && k.toLowerCase() === 'k') {
    e.preventDefault();
    focusSearch();
    return;
  }
  if (cmd && e.shiftKey && k.toLowerCase() === 'p') {
    e.preventDefault();
    palette();
    return;
  }
  if (!overlay.hidden) {
    if (k === 'Escape') hideOverlay();
    return;
  }
  const target = e.target as HTMLElement;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
    if (k === 'Escape' && target === search) {
      search.blur();
      if (query) {
        search.value = '';
        runSearch();
      }
    } else if ((k === 'ArrowDown' || k === 'Enter') && target === search) {
      e.preventDefault();
      search.blur();
      if (k === 'Enter') runSearch(true);
    }
    return;
  }
  // The Mac app's chords, where the browser lets a page have them.
  if (cmd && !e.altKey) {
    const key = k.toLowerCase();
    const chords: [boolean, () => void][] = [
      [k === 'Backspace' || k === 'Delete', trash],
      [e.ctrlKey && e.metaKey && key === 'a', archive],
      [e.shiftKey && key === 'u', toggleUnread],
      [e.shiftKey && key === 'l', toggleStar],
      [!e.shiftKey && key === 'z', runUndo],
      // Only with a conversation open, so ⌘R still reloads the page otherwise.
      [!!open && !e.shiftKey && key === 'r', () => reply(false)],
      [!!open && e.shiftKey && key === 'r', () => reply(true)],
    ];
    const chord = chords.find(([match]) => match);
    if (chord) {
      e.preventDefault();
      chord[1]();
    }
    return;
  }
  if (e.altKey) return;

  if (prefix && Date.now() - prefix.at < 1000 && prefix.key === 'g') {
    prefix = undefined;
    const view = VIEWS.find((v) => v.key === k);
    if (view) {
      e.preventDefault();
      go(view.id);
    }
    return;
  }
  prefix = undefined;

  const actions: Record<string, () => void> = {
    j: () => move(1),
    ArrowDown: () => move(1),
    k: () => move(-1),
    ArrowUp: () => move(-1),
    Enter: () => openSelected(),
    o: () => openSelected(),
    Escape: () => closeThread(),
    e: archive,
    '#': trash,
    Delete: trash,
    Backspace: trash,
    u: toggleUnread,
    s: toggleStar,
    l: labelPicker,
    z: runUndo,
    r: () => reply(false),
    a: () => reply(true),
    f: forward,
    c: () => startCompose(),
    v: () => flip(),
    '/': focusSearch,
    '?': shortcutsHelp,
    ' ': () => scrollReader(e.shiftKey ? -1 : 1),
    g: () => (prefix = { key: 'g', at: Date.now() }),
  };
  const action = actions[k];
  if (action) {
    e.preventDefault();
    action();
  }
}

function scrollReader(direction: number) {
  if (!open) return openSelected();
  reader.scrollBy({ top: direction * reader.clientHeight * 0.85, behavior: 'smooth' });
}

document.addEventListener('keydown', onKey);

// ---- Search --------------------------------------------------------------------

let searchTimer: number | undefined;
function runSearch(now = false) {
  clearTimeout(searchTimer);
  const go = () => {
    const value = search.value.trim();
    if (value === query) return;
    query = value;
    selected = 0;
    renderSidebar();
    loadThreads().catch(fail);
  };
  if (now) go();
  else searchTimer = window.setTimeout(go, 120);
}
search.oninput = () => runSearch();

$('#new').onclick = () => startCompose();
$('#menu').onclick = () => document.body.classList.toggle('drawer');

// ---- Start ---------------------------------------------------------------------

async function start() {
  try {
    await loadState();
    await loadThreads();
    if (threads.length && window.innerWidth > 800) renderList();
  } catch (e) {
    list.innerHTML = `<div class="empty">${esc(e instanceof Error ? e.message : String(e))}</div>`;
    return;
  }
  sync();
  setInterval(() => {
    if (document.visibilityState === 'visible') sync();
    else renderStatus();
  }, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync();
  });
}

start();

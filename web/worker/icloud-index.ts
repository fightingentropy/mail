// iCloud's folders as Gmail labels, and what filing a thread takes. A port
// of mail-core's icloud/folders.rs and icloud/index.rs; no I/O here.
//
// Folders stand for labels: Inbox is INBOX, Sent SENT, Drafts DRAFT,
// Deleted Messages TRASH, Junk SPAM, a folder you made `Folder_<name>`, and
// Archive is having none of those, as archived Gmail has no INBOX. A message
// is known by its Message-ID, so copies in two folders are one message with
// both labels, and its thread by the first Message-ID in References.

export type Role = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'other';

export interface Folder {
  /** The name IMAP knows it by, in modified UTF-7. */
  name: string;
  role: Role;
}

/** One copy of a message. A UID of 0 means "moved, not known yet"; the next sync finds it. */
export interface Location {
  folder: string;
  uidValidity: number;
  uid: number;
  seen: boolean;
  flagged: boolean;
}

export interface Entry {
  id: string;
  threadId: string;
  locations: Location[];
  date: number;
  /** Sent from the account itself, so it goes back to Sent from Trash. */
  fromSelf: boolean;
}

export const FOLDER_LABEL = 'Folder_';

export function label(folder: Folder): string | undefined {
  switch (folder.role) {
    case 'inbox':
      return 'INBOX';
    case 'sent':
      return 'SENT';
    case 'drafts':
      return 'DRAFT';
    case 'trash':
      return 'TRASH';
    case 'junk':
      return 'SPAM';
    case 'archive':
      return undefined;
    default:
      return `${FOLDER_LABEL}${folder.name}`;
  }
}

/** Mail you can file in and out of; Sent, Drafts, Trash and Junk keep theirs. */
const isFiling = (folder: Folder) => folder.role === 'inbox' || folder.role === 'archive' || folder.role === 'other';

const SPECIAL: Record<string, Role> = { '\\sent': 'sent', '\\drafts': 'drafts', '\\archive': 'archive', '\\trash': 'trash', '\\junk': 'junk' };
const BY_NAME: Record<string, Role> = {
  inbox: 'inbox',
  'sent messages': 'sent',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  'deleted messages': 'trash',
  trash: 'trash',
  junk: 'junk',
  spam: 'junk',
};

/** Folders from LIST, skipping those that hold no mail and iCloud's Notes. Each role goes to one folder. */
export function fromList(listed: { name: string; attributes: string[] }[]): Folder[] {
  const usable = listed.filter((f) => !f.attributes.some((a) => a.toLowerCase() === '\\noselect') && f.name.toLowerCase() !== 'notes');
  const folders: Folder[] = usable.map((f) => ({ name: f.name, role: 'other' }));
  for (const byAttribute of [true, false]) {
    usable.forEach((f, i) => {
      if (folders[i].role !== 'other') return;
      const guess = byAttribute ? f.attributes.map((a) => SPECIAL[a.toLowerCase()]).find(Boolean) : BY_NAME[f.name.toLowerCase()];
      if (guess && !folders.some((x) => x.role === guess)) folders[i].role = guess;
    });
  }
  return folders;
}

/** Modified UTF-7 (RFC 3501 5.1.3): `&` starts base64 UTF-16 with `,` for `/`, `-` ends it, `&-` is `&`. */
export function decodeUtf7(name: string): string {
  return name.replace(/&([^-]*)-/g, (whole, encoded: string) => {
    if (!encoded) return '&';
    try {
      const b64 = encoded.replace(/,/g, '/');
      const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      let out = '';
      for (let i = 0; i + 1 < bin.length; i += 2) out += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
      return out;
    } catch {
      return whole;
    }
  });
}

/** A short stable ID for a Message-ID, like Gmail's 16 hex digits (same as mail-core's). */
export async function key(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text.trim())));
  return [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The Message-ID a conversation started with: the first in References, else the one replied to. */
export function threadRoot(references: string, inReplyTo: string): string | undefined {
  for (const text of [references, inReplyTo]) {
    const m = /<[^>]+>/.exec(text);
    if (m) return m[0];
  }
  return undefined;
}

const folderOf = (folders: Folder[], name: string) => folders.find((f) => f.name === name);

/** A message's labels: its folders', and UNREAD and STARRED from its flags. */
export function labelsOf(folders: Folder[], entry: Pick<Entry, 'locations'>): string[] {
  const labels: string[] = [];
  for (const l of entry.locations) {
    const f = folderOf(folders, l.folder);
    const id = f && label(f);
    if (id && !labels.includes(id)) labels.push(id);
  }
  // Your own copy in Sent is read; the one that arrived may not be.
  const unread = entry.locations.some((l) => {
    const role = folderOf(folders, l.folder)?.role;
    return !l.seen && role !== 'sent' && role !== 'drafts';
  });
  if (unread) labels.push('UNREAD');
  if (entry.locations.some((l) => l.flagged)) labels.push('STARRED');
  return labels;
}

/** The copy to read: one outside Trash and Junk if there is one, with a known UID. */
export function bestLocation(folders: Folder[], entry: Pick<Entry, 'locations'>): Location | undefined {
  const known = entry.locations.filter((l) => l.uid > 0);
  const role = (l: Location) => folderOf(folders, l.folder)?.role;
  return known.find((l) => role(l) !== 'trash' && role(l) !== 'junk') ?? known[0];
}

export type Step =
  | { kind: 'flag'; location: Location; flag: '\\Seen' | '\\Flagged'; on: boolean }
  | { kind: 'copy'; location: Location; to: string }
  | { kind: 'move'; location: Location; to: string }
  | { kind: 'remove'; location: Location };

export class Refusal extends Error {}

/** The steps that give `entry` the labels Gmail would after adding `add` and removing `remove`. */
export function file(folders: Folder[], entry: Entry, add: string[], remove: string[]): Step[] {
  const steps: Step[] = [];
  for (const [id, flag, onWhenAdded] of [['UNREAD', '\\Seen', false], ['STARRED', '\\Flagged', true]] as const) {
    let on: boolean;
    if (add.includes(id)) on = onWhenAdded;
    else if (remove.includes(id)) on = !onWhenAdded;
    else continue;
    for (const location of entry.locations) steps.push({ kind: 'flag', location, flag, on });
  }
  const folderFor = (id: string): string | undefined => {
    const found = folders.find((f) => isFiling(f) && label(f) === id);
    if (found) return found.name;
    if (id.startsWith(FOLDER_LABEL)) throw new Refusal(`iCloud has no folder ${decodeUtf7(id.slice(FOLDER_LABEL.length))}`);
    // UNREAD, STARRED, SENT and the like aren't folders to file in.
    return undefined;
  };
  const adding = add.map(folderFor).filter((f): f is string => !!f);
  const removing = remove.map(folderFor).filter((f): f is string => !!f);
  if (!adding.length && !removing.length) return steps;

  // Only copies in folders you file in move. Mail only in Sent or Drafts stays there.
  const filed = entry.locations.filter((l) => {
    const f = folderOf(folders, l.folder);
    return f && isFiling(f);
  });
  const source = filed[0];
  if (!source) return steps;
  const archive = folders.find((f) => f.role === 'archive')?.name;
  const wanted: string[] = [];
  for (const l of filed) {
    if (l.folder !== archive && !removing.includes(l.folder) && !wanted.includes(l.folder)) wanted.push(l.folder);
  }
  for (const f of adding) if (!wanted.includes(f)) wanted.push(f);
  if (!wanted.length) {
    if (!archive) throw new Refusal('iCloud has no Archive folder to archive to');
    wanted.push(archive);
  }
  const leaving = filed.filter((l) => !wanted.includes(l.folder));
  const arriving = wanted.filter((f) => !filed.some((l) => l.folder === f));
  const moves: Step[] = [];
  for (const to of arriving) {
    const location = leaving.pop();
    // Copied before anything moves, from a copy that is still there.
    if (location) moves.push({ kind: 'move', location, to });
    else steps.push({ kind: 'copy', location: source, to });
  }
  steps.push(...moves);
  for (const location of leaving) steps.push({ kind: 'remove', location });
  return steps;
}

/** Moves every copy outside Trash into it. */
export function trash(folders: Folder[], entry: Entry): Step[] {
  const to = folders.find((f) => f.role === 'trash')?.name;
  if (!to) throw new Refusal('iCloud has no Deleted Messages folder');
  return entry.locations.filter((l) => l.folder !== to).map((location) => ({ kind: 'move', location, to }));
}

/** Moves copies in Trash back: your own mail to Sent, the rest to Inbox. IMAP doesn't remember where they were. */
export function untrash(folders: Folder[], entry: Entry): Step[] {
  const from = folders.find((f) => f.role === 'trash')?.name;
  if (!from) return [];
  const sent = folders.find((f) => f.role === 'sent')?.name;
  const inbox = folders.find((f) => f.role === 'inbox')?.name;
  const to = entry.fromSelf && sent ? sent : inbox;
  if (!to) throw new Refusal('iCloud has no Inbox');
  return entry.locations.filter((l) => l.folder === from).map((location) => ({ kind: 'move', location, to }));
}

/** "10-Sep-2026", for SEARCH SINCE. */
export function imapDate(daysAgo: number, now = Date.now()): string {
  const d = new Date(now - daysAgo * 86_400_000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getUTCDate()}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/** INTERNALDATE ("17-Jul-2026 02:44:25 -0700") in Unix ms. */
export function internalDate(text: string): number {
  const t = Date.parse(text.replace(/^(\d+)-(\w+)-(\d+)/, '$1 $2 $3'));
  return Number.isFinite(t) ? t : 0;
}

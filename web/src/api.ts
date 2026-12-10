// Shapes the Worker sends and the page reads. Shared by both sides.

export interface Account {
  email: string;
  /** First name from Google's profile, when known. */
  name?: string;
  photo?: string;
}

export interface Label {
  id: string;
  name: string;
  /** "system" for Gmail's own (INBOX, SENT…), "user" for yours. */
  type: 'system' | 'user';
  unread?: number;
}

export interface ThreadSummary {
  account: string;
  id: string;
  subject: string;
  /** Who wrote in the thread, oldest first, names only. */
  senders: string[];
  snippet: string;
  /** Unix ms of the newest message. */
  date: number;
  count: number;
  unread: boolean;
  starred: boolean;
  attachment: boolean;
  labels: string[];
}

export interface ThreadPage {
  threads: ThreadSummary[];
  /** Opaque; pass back for the next page. Absent on the last page. */
  cursor?: string;
}

export interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface Unsubscribe {
  /** One-step HTTPS request (RFC 8058) the Worker can send. */
  oneClick?: string;
  mailto?: string;
  url?: string;
}

export interface Message {
  id: string;
  from: string;
  to: string;
  cc: string;
  date: number;
  subject: string;
  labels: string[];
  text: string;
  /** Where the quoted earlier message starts in `text`, when it can be folded. */
  quoteAt?: number;
  /** The HTML version with tracking pixels taken out, `cid:` pictures pointed at the Worker. */
  html?: string;
  trackers: number;
  remoteImages: boolean;
  attachments: Attachment[];
  messageId: string;
  references: string;
  unsubscribe?: Unsubscribe;
}

export interface Thread {
  account: string;
  id: string;
  subject: string;
  labels: string[];
  messages: Message[];
}

export interface DraftInput {
  account: string;
  draftId?: string;
  /** The message Gmail keeps the draft as, so the store can swap it on the next save. */
  draftMessageId?: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
}

// The Gmail REST API, as the sync and the API routes use it. The same calls
// as mail-core's GmailApi, so a fake (demo.ts) can stand in for Gmail.

import { missingBodies, type GmailMessage } from './mime';

export interface GmailLabel {
  id: string;
  name: string;
  type: 'system' | 'user';
}

export interface HistoryRecord {
  messagesAdded?: { message: { id: string; threadId: string; labelIds?: string[] } }[];
  messagesDeleted?: { message: { id: string } }[];
  labelsAdded?: { message: { id: string; labelIds?: string[] } }[];
  labelsRemoved?: { message: { id: string; labelIds?: string[] } }[];
}

export interface Draft {
  id: string;
  messageId: string;
}

export interface GmailApi {
  profile(): Promise<{ historyId: string }>;
  userinfo(): Promise<{ given_name?: string; name?: string; picture?: string }>;
  labels(): Promise<GmailLabel[]>;
  listMessages(q: string, pageToken?: string): Promise<{ ids: string[]; next?: string }>;
  message(id: string): Promise<GmailMessage>;
  history(start: string, pageToken?: string): Promise<{ history: HistoryRecord[]; historyId: string; next?: string }>;
  modifyThread(id: string, add: string[], remove: string[]): Promise<void>;
  trashThread(id: string): Promise<void>;
  untrashThread(id: string): Promise<void>;
  /** The draft's ID and its message's: Gmail gives a draft a new message each save. */
  createDraft(raw: string, threadId?: string): Promise<Draft>;
  updateDraft(id: string, raw: string, threadId?: string): Promise<Draft>;
  deleteDraft(id: string): Promise<void>;
  sendDraft(id: string): Promise<{ id: string; threadId: string }>;
  drafts(): Promise<{ id: string; messageId: string }[]>;
  attachment(messageId: string, attachmentId: string): Promise<string>;
}

/** What each call costs in quota units (mail-core's client.rs, from Gmail's usage limits page). */
export const UNITS = {
  profile: 1,
  labels: 1,
  list: 5,
  message: 60,
  history: 2,
  modify: 10,
  trash: 20,
  untrash: 10,
  createDraft: 10,
  updateDraft: 15,
  deleteDraft: 10,
  sendDraft: 100,
  attachment: 20,
};

export class GmailError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason = '',
  ) {
    super(message);
  }
  /** Gmail asked us to slow down. */
  get quota(): boolean {
    return this.status === 429 || (this.status === 403 && /rate|quota/i.test(this.reason + this.message));
  }
}

export interface Client {
  client_id: string;
  client_secret: string;
}

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const tokens = new Map<string, { token: string; expires: number }>();

export class Gmail implements GmailApi {
  constructor(
    private readonly email: string,
    private readonly refreshToken: string,
    private readonly client: Client,
    /** Hears the quota each call spends. */
    private readonly spend: (units: number) => void = () => {},
  ) {}

  private async token(force = false): Promise<string> {
    const cached = tokens.get(this.email);
    if (!force && cached && cached.expires > Date.now() + 60_000) return cached.token;
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.client.client_id,
        client_secret: this.client.client_secret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !body.access_token) {
      throw new GmailError(401, body.error === 'invalid_grant' ? 'Google signed this account out. Sign in again on the Mac, then run the import script.' : `Google refused the token: ${body.error ?? res.status}`);
    }
    tokens.set(this.email, { token: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  private async call<T>(units: number, path: string, init: RequestInit = {}, url = `${API}${path}`): Promise<T> {
    this.spend(units);
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        ...init,
        headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${await this.token(attempt > 0)}` },
      });
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      if (!res.ok) {
        let message = text.slice(0, 300);
        let reason = '';
        try {
          const err = JSON.parse(text).error;
          message = err.message ?? message;
          reason = err.errors?.[0]?.reason ?? err.status ?? '';
        } catch {}
        throw new GmailError(res.status, message, reason);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  profile() {
    return this.call<{ historyId: string }>(UNITS.profile, '/profile');
  }

  userinfo() {
    return this.call<{ given_name?: string; name?: string; picture?: string }>(0, '', {}, 'https://www.googleapis.com/oauth2/v2/userinfo');
  }

  async labels() {
    const res = await this.call<{ labels?: GmailLabel[] }>(UNITS.labels, '/labels');
    return res.labels ?? [];
  }

  async listMessages(q: string, pageToken?: string) {
    const params = new URLSearchParams({ q, maxResults: '500' });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await this.call<{ messages?: { id: string }[]; nextPageToken?: string }>(UNITS.list, `/messages?${params}`);
    return { ids: (res.messages ?? []).map((m) => m.id), next: res.nextPageToken };
  }

  async message(id: string) {
    const message = await this.call<GmailMessage>(UNITS.message, `/messages/${id}?format=full`);
    // A long text part comes without its body; fetch it like an attachment.
    for (const part of missingBodies(message)) {
      part.body!.data = await this.attachment(id, part.body!.attachmentId!);
    }
    return message;
  }

  async history(start: string, pageToken?: string) {
    const params = new URLSearchParams({ startHistoryId: start, maxResults: '500' });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await this.call<{ history?: HistoryRecord[]; historyId: string; nextPageToken?: string }>(UNITS.history, `/history?${params}`);
    return { history: res.history ?? [], historyId: res.historyId, next: res.nextPageToken };
  }

  async modifyThread(id: string, add: string[], remove: string[]) {
    await this.call(UNITS.modify, `/threads/${id}/modify`, { method: 'POST', body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) });
  }

  async trashThread(id: string) {
    await this.call(UNITS.trash, `/threads/${id}/trash`, { method: 'POST' });
  }

  async untrashThread(id: string) {
    await this.call(UNITS.untrash, `/threads/${id}/untrash`, { method: 'POST' });
  }

  async createDraft(raw: string, threadId?: string) {
    const res = await this.call<{ id: string; message: { id: string } }>(UNITS.createDraft, '/drafts', { method: 'POST', body: JSON.stringify({ message: { raw, threadId } }) });
    return { id: res.id, messageId: res.message.id };
  }

  async updateDraft(id: string, raw: string, threadId?: string) {
    const res = await this.call<{ id: string; message: { id: string } }>(UNITS.updateDraft, `/drafts/${id}`, { method: 'PUT', body: JSON.stringify({ id, message: { raw, threadId } }) });
    return { id: res.id, messageId: res.message.id };
  }

  async deleteDraft(id: string) {
    await this.call(UNITS.deleteDraft, `/drafts/${id}`, { method: 'DELETE' });
  }

  async sendDraft(id: string) {
    return this.call<{ id: string; threadId: string }>(UNITS.sendDraft, '/drafts/send', { method: 'POST', body: JSON.stringify({ id }) });
  }

  async drafts() {
    const out: { id: string; messageId: string }[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ maxResults: '500' });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await this.call<{ drafts?: { id: string; message: { id: string } }[]; nextPageToken?: string }>(UNITS.list, `/drafts?${params}`);
      for (const d of res.drafts ?? []) out.push({ id: d.id, messageId: d.message.id });
      pageToken = res.nextPageToken;
    } while (pageToken);
    return out;
  }

  async attachment(messageId: string, attachmentId: string) {
    const res = await this.call<{ data: string }>(UNITS.attachment, `/messages/${messageId}/attachments/${attachmentId}`);
    return res.data;
  }
}

-- The web version's copy of the mailbox, kept by the Worker's sync the way
-- mail-core keeps the Mac's: every table keyed by account.

CREATE TABLE accounts (
  email TEXT PRIMARY KEY,
  -- Where the next incremental sync starts. NULL until the first listing is done.
  history_id TEXT,
  -- The first listing's page token, so a listing cut short resumes.
  list_token TEXT,
  listing INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER,
  -- A sync holds the account until this time (Unix ms), so two never overlap.
  lock_until INTEGER,
  -- After Gmail refuses for quota, no sync before this time.
  backoff_until INTEGER,
  name TEXT,
  photo TEXT,
  error TEXT
);

CREATE TABLE labels (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  PRIMARY KEY (account, id)
);

CREATE TABLE messages (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  date INTEGER NOT NULL,
  from_addr TEXT NOT NULL DEFAULT '',
  to_addr TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  -- Space-separated with a space at each end (' INBOX UNREAD '), so LIKE '% INBOX %' finds one.
  labels TEXT NOT NULL DEFAULT ' ',
  body_text TEXT NOT NULL DEFAULT '',
  html TEXT,
  -- JSON: files and pictures, with the IDs Gmail serves them by.
  parts TEXT NOT NULL DEFAULT '[]',
  has_attachment INTEGER NOT NULL DEFAULT 0,
  message_id TEXT NOT NULL DEFAULT '',
  refs TEXT NOT NULL DEFAULT '',
  unsubscribe TEXT,
  PRIMARY KEY (account, id)
);
CREATE INDEX messages_thread ON messages (account, thread_id);
CREATE INDEX messages_date ON messages (date DESC);

-- Messages Gmail has and the store doesn't yet; drained newest first.
CREATE TABLE pending (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  -- 0 for news from history, 1 for the first listing.
  priority INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account, id)
);

-- Quota units spent per account per minute, so syncs stay under Gmail's 6,000.
CREATE TABLE quota (
  account TEXT NOT NULL,
  minute INTEGER NOT NULL,
  units INTEGER NOT NULL,
  PRIMARY KEY (account, minute)
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  subject, from_addr, to_addr, body_text,
  content = 'messages', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, subject, from_addr, to_addr, body_text)
  VALUES (new.rowid, new.subject, new.from_addr, new.to_addr, new.body_text);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, subject, from_addr, to_addr, body_text)
  VALUES ('delete', old.rowid, old.subject, old.from_addr, old.to_addr, old.body_text);
END;
CREATE TRIGGER messages_au AFTER UPDATE OF subject, from_addr, to_addr, body_text ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, subject, from_addr, to_addr, body_text)
  VALUES ('delete', old.rowid, old.subject, old.from_addr, old.to_addr, old.body_text);
  INSERT INTO messages_fts (rowid, subject, from_addr, to_addr, body_text)
  VALUES (new.rowid, new.subject, new.from_addr, new.to_addr, new.body_text);
END;

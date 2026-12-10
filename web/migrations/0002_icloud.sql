-- iCloud accounts: where each message's copies are (JSON list of folder,
-- UIDVALIDITY, UID and flags), and the account's folders with their roles.
ALTER TABLE messages ADD COLUMN locations TEXT;
ALTER TABLE accounts ADD COLUMN folders TEXT;

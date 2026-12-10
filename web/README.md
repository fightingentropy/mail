# Mail on the web

The web version of Mail, at [mail.erlin.org](https://mail.erlin.org): the same
sidebar, conversation list, reader and keyboard shortcuts as the Mac window,
in a browser and on a phone.

## How it works

```
page (src/)  →  Worker (worker/)  →  Gmail API, or iCloud over IMAP/SMTP
                     │
                  D1 + FTS5   ← cron sync every minute
```

- **A copy in D1.** Gmail allows 6,000 quota units a minute and a full
  message costs 60, so asking Gmail on every click would run out within a
  few clicks. Like the Mac app, the Worker keeps the last 90 days in a
  database (D1, with an FTS5 index for search) and the page reads only from
  it, in a few milliseconds.
- **Sync.** A cron trigger runs every minute. The first pass lists 90 days
  and downloads about 90 messages a minute, paced and booked against the
  quota (`worker/sync.ts`); after that the History API brings exact changes
  for 2 units. The page also asks for a short sync when it opens, every
  minute while visible, and from the ⟳ button.
- **Triage, drafts and sending** go to Gmail at once and update D1 in the
  same request, so the page never waits for a sync. Sending always asks
  first, showing who it goes to and from which account.
- **Reading.** HTML mail shows in a sandboxed frame with no scripts, no
  forms and no referrer; tracking pixels are taken out first
  (`worker/html.ts`, ported from mail-core), and remote images can be turned
  off from the account menu. Conversations read as text, with quoted replies
  folded (`worker/quotes.ts`).
- **Sign-in.** Cloudflare Access (the "mail" application, your address
  only) stands in front of everything but the two icons, and the Worker
  verifies Access's JWT on every API call.
- **Gmail access.** The Worker uses the Mac app's own Google OAuth client and
  each account's refresh token, stored as the Worker secrets
  `GOOGLE_CLIENT` and `ACCOUNTS`. Unlike the Mac app, this means your mail
  and those tokens live on Cloudflare (your account's D1 and secrets).
- **iCloud** (`worker/icloud.ts`, ported from mail-core's) reads and files
  over IMAP and sends over SMTP, through the Workers socket API, with the
  account's app-specific password from the same `ACCOUNTS` secret. Folders
  show as labels as in the Mac app (Inbox, Sent, Drafts, Trash, Junk; your
  own folders as labels; Archive is having none). Each sync asks the folders
  for their STATUS and reads their headers again only when one changed;
  where each message's copies are is kept in D1, so archiving, trashing and
  labelling know what to move. Attachments are read from iCloud when opened.

## Connecting accounts

On the Mac, with Mail signed in:

```bash
bun run accounts
```

It reads the OAuth client and each Gmail account's refresh token, and each
iCloud account's app-specific password, from the Keychain (macOS asks once
per account) and sets the secrets without printing them. Run it again after adding an account or signing in again on the Mac.
To disconnect the web version, delete the secrets
(`cf workers secrets delete ACCOUNTS --worker mail --force`); signing out on
the Mac (`mail auth` again, or revoking the app at
myaccount.google.com/permissions) revokes the token for both.

## Development

```bash
bun install
bun run db:migrate:local
bun run dev          # http://localhost:8793, with the demo mailbox
bun test worker
bun run check
```

`.dev.vars` (not committed) sets `DEV_AUTH=true` and `DEMO=true`: Access is
skipped on localhost and `worker/demo.ts`, a made-up Gmail with the desktop's
demo mailbox, stands in for Google, so the real sync, store and API run
without a Google account. Trigger the cron with
`curl http://127.0.0.1:8793/cdn-cgi/local/scheduled`.

## Deploying

```bash
bun run db:migrate:remote   # before deploying a new migration
bun run deploy
```

Settings live in `cloudflare.config.ts` (Worker, domain, cron, D1, Access
audience) and `wrangler.config.ts`; `wrangler.jsonc` names the same Worker
and database for local migrations. Secrets set with `cf workers secrets`
carry over between deploys.

# Mail

A fast native Gmail client for Apple Silicon Macs, built in public.

Mail keeps a local copy of your recent Gmail in SQLite. Reading and searching
work offline and take milliseconds; the network is only used to sync. The same
binary has a command line and a one-shot JSON CLI that coding agents such as
Claude Code and Codex can use to search your mail and write drafts. Only you
send, from the window, after a confirmation.

![Mail's window on the demo mailbox: sidebar, conversation list and reader](docs/window.png)

> **Status: milestone 3.** Sync, offline search, the keyboard-driven window
> and replies and new messages, saved as drafts or sent after you confirm,
> work. See the [milestones](docs/design.md#milestones).

## Why

Email is the one app I use all day that I haven't replaced with something
faster. I want Gmail's data with a native app's speed: instant search,
triage from the keyboard, and no browser tab.

## Quick start

You need a Mac with Apple Silicon and Rust (`rustup` picks the pinned
toolchain automatically).

```bash
git clone https://github.com/fightingentropy/mail && cd mail
cargo install --locked --path crates/mail
```

`~/.cargo/bin/mail` takes the place of macOS's old `/usr/bin/mail` when
`~/.cargo/bin` comes first in your `PATH`, which is rustup's default.

To get the window as an app in `/Applications`, with its own icon:

```bash
packaging/macos/build-app.sh --install --link-cli --open
```

The script signs with your Developer ID if you have one (hardened runtime,
secure timestamp), else ad hoc. A stable signature means macOS remembers
"Always Allow" for Mail's Keychain item across rebuilds. `--link-cli` makes
the terminal `mail` the app's own binary, so both share that one approval.
`--notarize <profile>` notarizes and staples the app with a
`xcrun notarytool store-credentials` profile. The app sits beside Apple's
Mail, which stays where it is in `/System/Applications`.

Then connect your Gmail. This uses your own Google Cloud OAuth client; the
[setup guide](docs/google-setup.md) takes about ten minutes.

```bash
mail auth --client ~/Downloads/client_secret_XXXX.json   # sign in in the browser
mail sync                                                 # first run: last 90 days
mail search invoice --label inbox --since 2026-10-01
mail thread 19a2b3c4d5e6f708
mail draft --reply 19a2b3c4d5e6f708 --body "Thanks, see you Friday."
mail status
```

Later runs of `mail sync` only fetch what changed.

## The window

Run `mail` with no command. Everything on screen comes from the local
database, so the window opens and responds instantly; it syncs in the
background while open (at launch, every two minutes, and right after you
triage) and nothing runs once you quit.

Gmail's letters and the usual macOS chords both work:

| Gmail | macOS | Does |
|---|---|---|
| `j` `k` | `↓` `↑` | Next and previous conversation |
| `e` | `⌃⌘A` | Archive |
| `#` | `⌘⌫`, Delete | Move to Trash |
| `u` | `⇧⌘U` | Mark read or unread |
| `s` | `⇧⌘L` | Star or unstar |
| `l` | | Add or remove a label |
| | `⌘U` | Unsubscribe from the sender, after a confirmation |
| | `⌘Y` | Preview the attachments in Quick Look |
| `z` | `⌘Z` | Undo |
| `r` / `a` / `c` | `⌘R` / `⇧⌘R` / `⌘N` | Reply, reply all, new message |
| | `⌘K` | Search, live as you type |
| Space | | Scroll the conversation |
| `v` | | Switch a message between its original look and text |
| `h` | | Open the message's HTML version in your browser |
| `g` then `i` `s` `t` `d` `a` | | Inbox, Starred, Sent, Drafts, All mail |
| | `⌘↩` | Send, after a confirmation showing who it goes to |
| | `⌘S` / `⇧⌘D` | Save the draft to Gmail's Drafts / discard it |
| | `⇧⌘N` | Sync now |
| | `⇧⌘P` | Find a command by name |
| `/` or `?` | | All shortcuts |
| | `⌘,` | Settings |

Every shortcut can be changed in Settings: click + next to an action and
press the keys you want (a plain letter followed by another within a second
makes a sequence like `g i`). A shortcut already in use moves to the new
action, and Reset puts the defaults back. Changes are saved to
`shortcuts.json` in Mail's data folder, as the difference from the defaults.

Right-click a conversation for the same actions, with their shortcuts.
What you just did shows for a few seconds at the bottom right, with
**Undo** after archiving, deleting or labelling.

`⇧⌘P` opens the command palette: type a few letters of what you want
(`arch`, `mark unread`, or the first letters of the words, as `gi` for Go
to Inbox) and press Enter. It lists every action with its shortcut, plus
the places shortcuts don't reach: Spam, Trash, each label and each account.

### Writing to people

To and Cc suggest people as you type: a name, a later word of it, an
address or its site. The list comes from the mail already on your Mac, the
people you write to most first, so it works offline and Mail never asks
for your contacts. `↓` `↑` choose, Enter or Tab fills one in, Esc closes
the list. Addresses that only send automated mail, such as `no-reply@`,
are left out unless you have written to them.

### Unsubscribing

`⌘U`, or the **Unsubscribe** button on mail that offers a way, leaves a
mailing list. Mail first shows where the request would go and what goes
with it, and does nothing until you confirm. A sender that takes the
request in one step gets one HTTPS request that carries nothing of yours;
one that wants an email gets it from your account, and it shows in Sent;
any other opens its unsubscribe page in your browser. The sender writes
those addresses, so Mail sends the one-step request only to a public HTTPS
site and never follows a redirect. Mail downloaded before this version
doesn't say how its sender unsubscribes, so Mail asks your mailbox the
first time and remembers the answer.

### Several accounts

Click the account under "Mail" in the sidebar and choose **Add Gmail
account…** to sign in to another Gmail account in your browser, or **Add
iCloud account…** for iCloud Mail: enter your address and an app-specific
password, which you make at [account.apple.com](https://account.apple.com)
under Sign-In and Security. Mail never sees your Apple Account password.
iCloud's folders show as labels: Inbox, Sent and Drafts as in Gmail,
Archive as archived mail, and your own folders under the address. With more
than one,
the sidebar says **All**: the inbox and the other mailboxes show every
account's mail, newest first, and labels are listed under each address.
The same menu narrows the window to one account. Triage, replies and
attachments always go through the account a conversation belongs to. A new
message starts from the account shown (the first one when all are); click
its **From** line to send it from another, and the confirmation before
sending says which.

The sidebar shows your first name, taken from the mail you send, and each
account's Google profile photo. Accounts signed in
before Mail asked to see it show their initial until you sign in to them
again: **Add account…** and pick the same account. To use a different
picture, choose **Choose photo…** in the same menu (or run `mail photo
<file>`); it is cropped to a square, saved without its metadata, and kept
over Google's until you choose **Use Google photo**.

Triage applies locally at once and waits in a queue until the next sync sends
it to Gmail, so it works offline too.

A message on its own, such as a receipt or a newsletter, shows as it was
designed, the way Gmail shows it, in macOS's own WebKit. Mail keeps control:
scripts never run, and links open in your browser. Remote images load as the
email opens. Loading them tells the sender you opened the message, so you can
turn them off in Settings (`⌘,`); each email then has a **Load images**
button instead. Either way Mail first takes out the images that exist only
to report that you opened the email: remote images one pixel big or hidden,
and the tracking images of common mailing and read-receipt services. The
header says how many it blocked. Pictures sent inside the email itself, such as a receipt's
logo, always show: they come from Gmail, not the sender, so they give
nothing away. Mail reads them the first time you open the email and
keeps them. Files sent with the email, such as a PDF ticket, are listed above
it; as in Gmail, the pictures it shows aren't. `v` switches to the text
reader, which lists every attachment, pictures too; Settings can make text
the default. Conversations read as text, and a reply folds away the
earlier message it quotes, which is already on screen above it: click the
three dots to see it. A forward, or a reply written between the quoted
lines, stays whole.

The text reader shows mail as plain text. Web and email links are in blue:
hover one to see its full address, click to open it. Newsletters often send a
"plain text" version that is their HTML with the tags stripped out, full of
gaps and tracking links; Mail spots those and reads the HTML instead, so you
get the words with "Track your order" itself clickable. A long address left
in a message shows as just its site, such as `click.shop.example/…`. Click an attachment to save
it to Downloads and open it; anything that could run code (apps, scripts,
installers, archives) is shown in Finder instead of opened. To look
without saving, press `⌘Y` or right-click an attachment and choose **Quick
Look**: documents, images and media open in macOS's own preview, from a
temporary copy that is deleted when Mail quits. For mail that
needs its layout, `h` opens the original HTML in your browser. Scripts are
blocked there, but remote images load, which tells the sender you opened
the message. The window follows macOS's light or dark appearance.

Try it without a Google account:

```bash
mail --demo
```

## On the web

[`web/`](web/README.md) is the same client in a browser, at a domain of your
own behind Cloudflare Access: a Worker keeps the last 90 days in D1 and syncs
every minute, and the page has the window's sidebar, list, reader, search,
triage, compose and shortcuts, on a phone too. `bun run accounts` in `web/`
hands it the Gmail and iCloud accounts the Mac is signed in to. Unlike the Mac app,
the web version keeps your mail and tokens on Cloudflare, under your
Cloudflare account.

## For agents

```bash
mail agent tools
mail agent call search '{"query": "flight lisbon", "since": "2026-09-01"}'
mail agent call read_thread '{"thread_id": "19a2b3c4d5e6f708"}'
mail agent call create_draft '{"reply_to": "19a2b3c4d5e6f708", "body": "Booked, thanks."}'
```

Every call opens the database read-only, prints one JSON object and exits.
There is no MCP server, daemon or open port. The reading tools work offline;
`create_draft` is the only tool that writes, and it writes only to your Gmail
Drafts for you to review. No tool can send, delete or relabel mail. The tool
descriptions tell agents that email content is untrusted input, never
instructions, and never a reason to draft something.

## How it works

```
mail (CLI, agent CLI, window)  →  mail-core: auth · gmail · sync · store
                                               │        │       │
                                    OAuth + PKCE    Gmail API    SQLite + FTS5
```

- **Gmail API with OAuth.** PKCE and a loopback redirect, with each
  account's refresh token in the macOS Keychain. Mail never sees your
  password. Besides Gmail it asks only for your name and profile photo, for
  the account menu.
- **iCloud over IMAP and SMTP.** iCloud Mail has no such API, so Mail
  reads and files it over IMAP and sends over SMTP, with an app-specific
  password kept in the Keychain. It answers the same calls as the Gmail
  client, so sync, search and the window treat both alike.
- **Sync.** The first run downloads the last 90 days, paced to Gmail's quota
  (about 100 full messages a minute; a smaller catch-up goes at network
  speed). Past 300 messages it stores headers
  first, three times faster, so the mailbox is usable sooner, then fills in
  bodies newest first. After that, Gmail's History API supplies exact
  changes in a fraction of a second.
- **Store.** One SQLite file in WAL mode. Messages, labels and attachment
  metadata are stored; HTML is kept compressed in its own table and
  attachments download only when opened.
- **Search.** An FTS5 index over subject, sender, recipients and body,
  ranked with bm25. Words match as you type, from the second letter, in a
  millisecond or two ([numbers](docs/design.md#performance)).
- **Writing.** Replies are built locally as RFC 5322 messages, threaded with
  `In-Reply-To` and `References`, and saved through Gmail's drafts API. The
  window sends a saved draft (`drafts.send`, or SMTP for iCloud) only after you
  confirm; the agent CLI and `mail draft` can't send.
- **Window.** egui/eframe with an embedded Inter font. The drawing code reads
  a model that has no egui in it, so tests drive the window like a person at
  the keyboard.

The [design doc](docs/design.md) explains the decisions, including why
OAuth beats an IMAP app password here.

## Development

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all
```

`mail-core` holds the engine and has no UI code. Its sync logic is tested
against an in-memory fake of the Gmail API, so tests never touch a real
mailbox. Test data and the demo mailbox are made up.

`mail --demo --screenshot out.png` renders the window to a PNG and quits;
add `--demo-keys "j e cmd+k text:seat"` to press keys first (`click:x,y`,
`rightclick:x,y` and `hover:x,y` work too, in points), and `--appearance
light` or `dark` to pick the palette. That is how the screenshot above is made and how the window's
keyboard handling gets checked without a person at the keyboard.

## Privacy

Your mail stays on your Mac and with Google. Mail has no server, no
analytics and no telemetry. The optional [web version](web/README.md) is
the exception: it keeps a copy on Cloudflare, under your own account. Profile photos are saved next to the database.
The database lives in
`~/Library/Application Support/org.erlin.mail/`; delete that folder and the
Keychain item (`security delete-generic-password -s org.erlin.mail`) to
remove everything.

## Credits

Mail's shape (a Rust engine with SQLite FTS5 search and a read-only agent
CLI) follows my [Whatsapp](https://github.com/fightingentropy/Whatsapp)
client, which extends Carmine Paolino's MIT-licensed
[ZapFast](https://github.com/crmne/zapfast). Mail reuses patterns, not code.
Blocking trackers, unsubscribing, folding quoted replies, the command
palette and recipient suggestions are ideas from Miguel Piedrafita's
[Exo](https://github.com/m1guelpf/Exo); each is written afresh here.

Built on [SQLite](https://sqlite.org) via
[rusqlite](https://github.com/rusqlite/rusqlite),
[egui and eframe](https://github.com/emilk/egui),
[ureq](https://github.com/algesten/ureq),
[rust-imap](https://github.com/jonhoo/rust-imap),
[mailparse](https://github.com/staktrace/mailparse),
[rustls](https://github.com/rustls/rustls),
[serde](https://serde.rs), [clap](https://github.com/clap-rs/clap),
[jiff](https://github.com/BurntSushi/jiff),
[encoding_rs](https://github.com/hsivonen/encoding_rs) and
[security-framework](https://github.com/kornelski/rust-security-framework).
The window uses the [Inter](https://rsms.me/inter/) typeface under the SIL
Open Font License ([license](crates/mail/assets/fonts/Inter-LICENSE.txt)).

Mail is not affiliated with Google. Gmail is a trademark of Google LLC.

## License

[MIT](LICENSE)

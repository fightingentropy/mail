# Mail

I built Mail because I wanted to search my inbox without opening a
browser or waiting for Gmail. It stores my Gmail and iCloud messages in
SQLite on my Mac, so I can find a receipt, read a thread or archive a
message offline. Changes sync when I’m back online.

![Mail on a Mac showing the demo inbox and an open conversation](docs/window.png)

## Try it without an account

You’ll need an Apple Silicon Mac and [Rust](https://rustup.rs/).
The demo opens a sample inbox in a temporary folder.

```sh
git clone https://github.com/fightingentropy/mail
cd mail
cargo run --locked -p mail -- --demo
```

Press `⌘K` to search. Use `j` and `k` to move between conversations,
`e` to archive one and `z` to undo. Press `?` for all the shortcuts.

## Use your own inbox

Install the app in `/Applications` and link its command line to
`~/.cargo/bin/mail`. Apple’s Mail stays in `/System/Applications`.

```sh
packaging/macos/build-app.sh --install --link-cli
```

**Start with Gmail.** Follow the [Google setup guide](docs/google-setup.md)
to create your own OAuth client and sign in. Then run `mail` to open the
window. The first sync fetches the last 90 days and can take a few minutes.

**Add iCloud or another Gmail account** from the account menu in the sidebar.
For iCloud you’ll need an [app-specific password](https://account.apple.com/).
Choose **All** to see the accounts together.

## Privacy

The Mac app stores messages and profile photos in
`~/Library/Application Support/org.erlin.mail/`. The macOS Keychain holds
Gmail refresh tokens and iCloud app-specific passwords. There’s no telemetry.
Remote images can tell a sender you opened their email. You can turn them
off in Settings.

The optional [web app](web/README.md) runs in your own Cloudflare account.
It stores a separate copy of your mail in D1 and keeps your credentials
in Worker secrets.

## Guides

- [Mac guide](docs/mac.md) covers shortcuts, attachments, account settings and the command line.
- [JSON tools](docs/design.md#agent-cli) can search mail and save drafts. Only the app can send, after you confirm.
- [Design notes](docs/design.md) explain how sync and search work, with [measurements](docs/design.md#performance).
- [Development](docs/mac.md#development) covers tests, screenshots and packaging.

## Credits

I borrowed the idea of pairing Rust and SQLite search from my
[WhatsApp client](https://github.com/fightingentropy/Whatsapp), which
builds on Carmine Paolino’s [ZapFast](https://github.com/crmne/zapfast).
Miguel Piedrafita’s [Exo](https://github.com/m1guelpf/Exo) gave me the idea
for the command palette, recipient suggestions, tracker blocking, unsubscribe
button and folded quotes. I wrote the implementations here from scratch.

[MIT licence](LICENSE) · [Libraries and fonts](docs/mac.md#libraries-and-fonts)

Mail is independent of Google. Gmail is a trademark of Google LLC.

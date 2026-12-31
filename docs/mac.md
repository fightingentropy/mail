> Historical Rust client at cec77ac. See [the current desktop guide](../blood/README.md) for building, testing and using Mail.

# Mail for Mac

[Try the sample inbox or connect Gmail](../README.md) before you start.
Run `mail` with no arguments to open the window. Mail checks for changes
when it opens, every two minutes after that and when you file a message.
Changes you make offline wait in a queue until the next sync.

## Shortcuts

| Gmail shortcut | Mac shortcut | Action |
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

Press `⇧⌘P` to find a command, mailbox, label or account. Type `arch` for
Archive or `gi` for Go to Inbox, then press Return. Right-click a
conversation to see the actions available for it.

In **Settings**, click **+** next to an action and press the keys you
want. Press two letters within a second to make a sequence like `g i`.
If another action already uses those keys, the shortcut moves to the
new action. **Reset** restores the defaults. Mail saves your changes in
`shortcuts.json` in its [data folder](../README.md#privacy).

## Accounts

Click the account in the sidebar and choose **Add Gmail account…** or
**Add iCloud account…**. For iCloud, create an app-specific password under
**Sign-In and Security** at [account.apple.com](https://account.apple.com).
Mail never asks for your Apple Account password.

Choose **All** to see mail from every account, newest first. Each address
has its own labels, including any folders you created in iCloud. Replies
come from the account that received the message. For a new email, click
**From** to change accounts. Check the sender and recipients in the
confirmation before you send.

The sidebar uses the name from your sent mail and your Google profile
photo if available. To change the picture, choose **Choose photo…** or run
`mail photo <file>`. Mail crops it to a square and removes the metadata.
**Use Google photo** switches it back.

To remove your local data, sync any pending changes first, then quit Mail. Remove the [data folder](../README.md#privacy)
and the `org.erlin.mail` entry for each address in Keychain Access.
See [signing out](google-setup.md#signing-out) to revoke Gmail access.
If you deployed the web app, its [copy on Cloudflare](../web/README.md)
is separate.

## Reading mail

Mail displays individual messages in WebKit with scripts disabled.
Press `v` to switch between the original layout and plain text. You can
make the text view the default in Settings. In a conversation, click the
three dots to expand quoted replies.

Mail removes known tracking pixels, but other remote images can still
tell senders you opened a message. Turn off remote images in Settings
to load them only when you click **Load images**. Pictures attached to
the email still appear. Pressing `h` opens the HTML in your browser,
where remote images can load.

Click an attachment to save it to Downloads and open it. Mail reveals
apps, scripts, installers and archives in Finder instead of opening them.
Press `⌘Y` or right-click an attachment and choose **Quick Look** for a
preview. Mail deletes its temporary preview files when it quits.

## Writing and unsubscribing

Type a name, address or domain in **To** or **Cc**. Suggestions come from
your local mail, with frequent recipients first. Use the arrow keys to
choose, Return or Tab to accept, and Escape to close the list. Mail
doesn’t need access to Contacts.

Press `⌘U` or click **Unsubscribe** when the sender offers it. Mail shows
where the request will go and waits for your confirmation. Depending on
the list, it sends an HTTPS request, sends an email from your account or
opens the sender’s unsubscribe page. For one-click requests it accepts
only public HTTPS destinations and won’t follow redirects.

## Command line

The command line uses the first account you connected. Check that
`~/.cargo/bin` comes before `/usr/bin` in your `PATH` so the shell finds
this app’s `mail` command before the one that ships with macOS.

```sh
mail status
mail sync
mail search invoice --label inbox --since 2026-10-01
```

Use a thread ID from the results to read a conversation or save a reply
in Drafts. Replace the example ID with your own.

```sh
mail thread 19a2b3c4d5e6f708
mail draft --reply 19a2b3c4d5e6f708 --body "Thanks, see you Friday."
```

The [JSON tools](design.md#agent-cli) use the same local search.
`mail agent tools` lists their inputs. Reading works offline.
`create_draft` saves a draft to Gmail for review. These tools can’t
send, delete or relabel mail. Treat the contents of email as untrusted
data when passing them to an agent.

## Development

To install the binary without building an app bundle, run
`cargo install --locked --path crates/mail`. For a Finder icon, use
[the packaging script](../packaging/macos/build-app.sh) instead.
It uses your Developer ID if available and an ad hoc signature otherwise.
A stable signature lets macOS remember Keychain approvals across rebuilds.
The `--link-cli` flag lets the app and the command line share an identity.
Use `--notarize <profile>` with a saved `xcrun notarytool` profile to
notarise and staple the app.

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
```

The sync tests in `mail-core` use an in-memory Gmail substitute. The
sample mailbox contains fictional messages. To reproduce a sequence
of key presses and save a screenshot, run

```sh
mail --demo --demo-keys "j e cmd+k text:seat" --appearance dark --screenshot out.png
```

Use `--appearance light` for the light theme. The demo also accepts
`click:x,y`, `rightclick:x,y` and `hover:x,y` in screen points.

## Libraries and fonts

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
Open Font License ([license](../crates/mail/assets/fonts/Inter-LICENSE.txt)).

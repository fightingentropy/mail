# Mail for macOS

Mail stores Gmail and iCloud conversations in a local SQLite database. You can read, search, star, label, archive and trash downloaded messages offline. The app queues filing changes until the next successful sync.

The main window, state updates, search, virtualized inbox and conversation view use Blood. Objective-C connects the app to AppKit, WebKit, Quick Look, Keychain, SQLite with FTS5, libcurl and zlib. The Mac client uses the system libraries and the shared Blood SDK.

## Try the sample inbox

On an Apple Silicon Mac with Xcode command line tools, run these commands from the directory containing this file. The build runs `blood` on `PATH`, preferring `~/.local/bin`. Set `BLOOD_ROOT` if the SDK is installed outside `~/.local/share/blood`. The build expects the SDK's source tree at `$BLOOD_ROOT/src`. Set `BLOOD_SOURCE` to override that path.

~~~sh
./scripts/build.sh check
./scripts/build.sh dev
./dist/mail --demo
~~~

The sample inbox uses a temporary folder with fictional messages. It disables account sign-in, Keychain access, external requests and delivery. The first account owns some messages, the second owns others. Use the account menu to switch between them.

Press ⌘K to search. Use J and K to move between conversations, E to archive, Z to undo, C to compose and R to reply. G followed by I opens Inbox. Press / for the shortcut editor or ⇧⌘P to find a command. Right-click a conversation for filing and reply actions. The ellipsis on a message opens the full reader, links and attachment actions.

## Edit a draft as a copy

Open **Drafts** and choose **Edit as copy** on the message you want. In the sample inbox, try **Open rehearsal**. The demo lets you edit locally with saving and sending disabled.

The copy starts with the downloaded subject and full plain text, including quoted text. The sender stays in the original mailbox. Enter recipients again and review the text before saving. HTML formatting, attachments, embedded images and reply headers stay with the original. Use your provider’s editor to change those or to edit the original in place.

Opening a copy makes no provider request. **Save copy** creates a new draft. Further saves in that window update the new draft. Discarding the copy leaves the original intact. **Send** opens a confirmation showing the sender and recipients for a separate message.

## Build and test

Both `dev` and `release` use direct ARM64. The app bundle includes the matching Blood runtime when needed. Hardened ad hoc packages require a standalone executable, so the build tries standalone ARM64 first.

The build retries with LLVM only if Blood reports an unsupported ARM64 feature. Set `BLOOD_BACKEND=arm64` to prevent a retry or `BLOOD_BACKEND=llvm` to request LLVM at optimization level 3.

~~~sh
./tests/run.sh
./scripts/build.sh release
./tests/run.sh "$PWD/dist/mail-release"
~~~

The test runner generates fresh, private fixtures under the build output directory. It exercises the eight SQLite migrations, FTS, MIME parsing, queued changes, MIME header validation, JSON tools, mock Gmail and IMAP responses, and offscreen Blood interactions in both appearances. It injects provider responses and disables real network and credential access. It never requests delivery. The tests leave the user's profile untouched.

To package a distributable Mac bundle, use a stable signing identity trusted for the app's existing Keychain entries. The identity can be set with `MAIL_CODESIGN_IDENTITY`. Packaging verifies the signature and writes `dist/Mail.app`. It does not install the app or change the system Mail client.

~~~sh
./scripts/build.sh release --app
./tests/run.sh "$PWD/dist/Mail.app/Contents/MacOS/mail"
~~~

The executable is `Contents/MacOS/mail` inside the app. Builds share the SDK's `std-store` and `${XDG_CACHE_HOME:-$HOME/.cache}/blood/objs` with other Blood projects. Each checkout stages sources and build receipts under `~/Library/Caches/org.erlin.mail.blood`. Set `MAIL_BLOOD_CACHE` to an absolute directory outside the source checkout to relocate staging. Changing either the launcher or compiler invalidates executable reuse.

## Accounts and storage

The signed app uses bundle identifier `org.erlin.mail` and the existing profile directory `~/Library/Application Support/org.erlin.mail/`. The database remains `mail.sqlite3` at schema version 8. Old settings, shortcuts and profile photos are read in place. Desktop preferences are saved separately in `blood-settings.json`. Gmail refresh tokens and iCloud app-specific passwords stay in Keychain under the existing service and account identity.

Mail reads both the original `[start, end, url]` links and the named fields used by early Blood builds. New links use the original format, with start and end measured in UTF-8 bytes. An unfinished database upgrade rebuilds links from stored HTML in batches, without contacting the provider.

iCloud conversations use the delivery time from IMAP (`INTERNALDATE`). The next sync corrects previously imported dates for messages in the sync window, without downloading their bodies again. If the server omits the date or returns an invalid one, Mail keeps the saved time. New messages fall back to the sender’s Date header when available.

For Gmail, choose **Add Gmail account** and select a Google desktop OAuth client JSON file when prompted. Sign-in uses the system browser and a loopback callback. For iCloud, choose **Add iCloud account** and enter an app-specific password. The app checks for new mail when opened and every two minutes, and syncs shortly after filing changes. On a large import it fetches Gmail headers first and fills up to 200 pending bodies per sync.

`--data-dir PATH` changes the storage directory. Real accounts still use the macOS Keychain. Use `--demo` or the test runner for isolated trials.

## Commands

Run the signed app's executable from a terminal to use the CLI. Human and JSON queries read the first configured account. Sync updates every configured account.

~~~sh
mail status
mail labels
mail search receipt --label Inbox --since 2026-01-01
mail thread THREAD_ID
mail agent tools
mail agent call search '{"query":"receipt","limit":10}'
~~~

The JSON interface exposes status, search, read_thread, read_message, list_labels and create_draft. Search and reading work offline. Creating a draft saves it to the provider for review. Neither CLI interface can send a message. The composer asks for confirmation with the chosen sender and recipients before delivery.

## Reader and verification limits

The inbox shows plain text. The separate reader honors saved choices for original HTML and remote images. If a preference is missing, including after an upgrade, Mail defaults to plain text and keeps remote images off. You can change either preference in Settings. Loading remote images can tell the sender that you opened the message. HTML opens in a script-disabled WebKit window with a nonpersistent data store. A native reader shows the full text of messages that exceed the main pane's 64 KiB preview. Quick Look handles selected images, PDF and text files. Other downloaded types are revealed in Finder.

This port has been tested with synthetic mail. Real OAuth, Keychain migration prompts, live Gmail and iCloud sync, SMTP delivery and interactive confirmation dialogs still need verification with a consenting account owner. Long imports depend on provider limits. The separate web app has its own storage and deployment.

## Continuous integration

The Apple silicon job always runs native, provider and migration checks. To run the packaged Blood UI and CLI on hosted runners, set repository variables `BLOOD_SDK_URL` and `BLOOD_SDK_SHA256` to an HTTPS archive and its digest. The tar.gz must contain the SDK including `blood`, `std-store`, licenses and a matching `src` tree at its root. The setup script puts the pinned toolchain on `PATH` and uses its `blood-m4` launcher when available. The release workflow requires these variables and verifies the tag against the bundle version. Local builds use the installed SDK. No repository secret is needed for an offline fixture run.

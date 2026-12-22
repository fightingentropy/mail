use std::collections::HashMap;

use imap_proto::NameAttribute;

use super::{
    attachment_id,
    folders::{self, Folder, Role, decode_utf7},
    index::{self, Index, Known, Location, Step},
    mime, parse_attachment_id,
    server::{Mail, Server},
};
use crate::{
    gmail::{GmailApi, parse_message},
    store::Store,
    sync::{SyncOptions, sync},
};

const ME: &str = "ana@icloud.com";

fn folder(name: &str, role: Role) -> Folder {
    Folder {
        name: name.to_owned(),
        role,
    }
}

/// iCloud's usual folders and one of your own.
fn mailbox() -> Index {
    Index {
        folders: vec![
            folder("INBOX", Role::Inbox),
            folder("Sent Messages", Role::Sent),
            folder("Drafts", Role::Drafts),
            folder("Archive", Role::Archive),
            folder("Deleted Messages", Role::Trash),
            folder("Junk", Role::Junk),
            folder("Receipts", Role::Other),
        ],
        entries: HashMap::new(),
    }
}

const INBOX: usize = 0;
const SENT: usize = 1;
const ARCHIVE: usize = 3;
const TRASH: usize = 4;
const RECEIPTS: usize = 6;

fn at(folder: usize, uid: u32) -> Location {
    Location {
        folder,
        uid_validity: 7,
        uid,
        seen: true,
        flagged: false,
    }
}

/// Adds a copy given its headers, as a first listing does.
fn add(index: &mut Index, at: Location, headers: &[u8], date: i64) {
    let folder = index.folders[at.folder].name.clone();
    let copy = (folder.as_str(), at.uid_validity, at.uid);
    index.add(at, &Known::read(copy, Some(headers), date, ME));
}

fn headers(message_id: &str, extra: &str) -> Vec<u8> {
    format!("Message-ID: {message_id}\r\nFrom: Bo <bo@example.org>\r\n{extra}\r\n").into_bytes()
}

#[test]
fn folders_take_roles_from_special_use_before_names() {
    let names = [
        ("INBOX", vec![]),
        ("Sent", vec![]),
        ("Sent Messages", vec![NameAttribute::Sent]),
        ("Deleted Messages", vec![]),
        ("Notes", vec![]),
        ("Projects", vec![NameAttribute::NoSelect]),
        ("Projects/R&AOk-sum&AOk-", vec![]),
    ];
    let found = folders::from_list(
        names
            .iter()
            .map(|(name, attributes)| (*name, attributes.as_slice())),
    );
    assert_eq!(
        found,
        vec![
            folder("INBOX", Role::Inbox),
            folder("Sent", Role::Other),
            folder("Sent Messages", Role::Sent),
            folder("Deleted Messages", Role::Trash),
            folder("Projects/R&AOk-sum&AOk-", Role::Other),
        ]
    );
    assert_eq!(found[4].display_name(), "Projects/Résumé");
    assert_eq!(found[4].label().unwrap(), "Folder_Projects/R&AOk-sum&AOk-");
    assert_eq!(found[1].label().unwrap(), "Folder_Sent");
}

#[test]
fn folder_names_decode_from_modified_utf7() {
    assert_eq!(decode_utf7("Fish &- Chips"), "Fish & Chips");
    assert_eq!(decode_utf7("&ZeVnLIqe-"), "日本語");
    assert_eq!(decode_utf7("Plain"), "Plain");
}

#[test]
fn copies_with_one_message_id_are_one_message_with_both_labels() {
    let mut index = mailbox();
    let unread = Location {
        seen: false,
        ..at(INBOX, 11)
    };
    add(&mut index, unread, &headers("<a@x>", ""), 1_000);
    add(&mut index, at(SENT, 3), &headers("<a@x>", ""), 900);
    add(&mut index, at(ARCHIVE, 5), &headers("<b@x>", ""), 2_000);

    assert_eq!(index.entries.len(), 2);
    let both = &index.entries[&index::key("<a@x>")];
    assert_eq!(both.date, 1_000);
    assert_eq!(index.labels(both), ["INBOX", "SENT", "UNREAD"]);
    let archived = &index.entries[&index::key("<b@x>")];
    assert!(index.labels(archived).is_empty());
}

#[test]
fn a_reply_joins_the_thread_of_the_message_it_answers() {
    let mut index = mailbox();
    add(&mut index, at(INBOX, 1), &headers("<first@x>", ""), 1);
    add(
        &mut index,
        at(SENT, 2),
        &headers(
            "<second@x>",
            "In-Reply-To: <first@x>\r\nReferences: <first@x>",
        ),
        2,
    );
    add(
        &mut index,
        at(INBOX, 3),
        &headers(
            "<third@x>",
            "In-Reply-To: <second@x>\r\nReferences: <first@x>\r\n <second@x>",
        ),
        3,
    );
    let thread = index::key("<first@x>");
    assert_eq!(index.entries[&thread].thread_id, thread);
    assert_eq!(index.thread(&thread).len(), 3);
}

#[test]
fn only_mail_outside_trash_and_junk_is_listed() {
    let mut index = mailbox();
    add(&mut index, at(TRASH, 1), &headers("<gone@x>", ""), 1);
    add(&mut index, at(INBOX, 2), &headers("<here@x>", ""), 2);
    let listed: Vec<&str> = index.listed().map(|entry| entry.id.as_str()).collect();
    assert_eq!(listed, [index::key("<here@x>")]);
}

fn entry_in(locations: &[Location]) -> (Index, String) {
    let mut index = mailbox();
    for location in locations {
        add(&mut index, location.clone(), &headers("<m@x>", ""), 1);
    }
    (index, index::key("<m@x>"))
}

fn plan(locations: &[Location], add: &[&str], remove: &[&str]) -> Result<Vec<Step>, String> {
    let (index, id) = entry_in(locations);
    let strings = |labels: &[&str]| {
        labels
            .iter()
            .map(|label| label.to_string())
            .collect::<Vec<_>>()
    };
    index::file(&index, &index.entries[&id], &strings(add), &strings(remove))
}

#[test]
fn archiving_moves_mail_out_of_the_inbox_into_archive() {
    assert_eq!(
        plan(&[at(INBOX, 4)], &[], &["INBOX"]),
        Ok(vec![Step::Move {
            location: at(INBOX, 4),
            to: ARCHIVE
        }])
    );
    // Undo: back from Archive.
    assert_eq!(
        plan(&[at(ARCHIVE, 9)], &["INBOX"], &[]),
        Ok(vec![Step::Move {
            location: at(ARCHIVE, 9),
            to: INBOX
        }])
    );
}

#[test]
fn a_label_is_a_copy_in_that_folder() {
    assert_eq!(
        plan(&[at(INBOX, 4)], &["Folder_Receipts"], &[]),
        Ok(vec![Step::Copy {
            location: at(INBOX, 4),
            to: RECEIPTS
        }])
    );
    // Archiving mail that is in a folder too just leaves the inbox.
    assert_eq!(
        plan(&[at(INBOX, 4), at(RECEIPTS, 8)], &[], &["INBOX"]),
        Ok(vec![Step::Remove {
            location: at(INBOX, 4)
        }])
    );
    assert_eq!(
        plan(&[at(INBOX, 4)], &["Folder_Taxes"], &[]),
        Err("iCloud has no folder Taxes".to_owned())
    );
}

#[test]
fn read_and_starred_are_flags_on_every_copy() {
    assert_eq!(
        plan(&[at(INBOX, 4), at(SENT, 2)], &["STARRED"], &["UNREAD"]),
        Ok(vec![
            Step::Flag {
                location: at(INBOX, 4),
                flag: "\\Seen",
                on: true
            },
            Step::Flag {
                location: at(SENT, 2),
                flag: "\\Seen",
                on: true
            },
            Step::Flag {
                location: at(INBOX, 4),
                flag: "\\Flagged",
                on: true
            },
            Step::Flag {
                location: at(SENT, 2),
                flag: "\\Flagged",
                on: true
            },
        ])
    );
}

#[test]
fn mail_only_in_sent_stays_out_of_the_inbox() {
    assert_eq!(plan(&[at(SENT, 2)], &["INBOX"], &[]), Ok(vec![]));
    assert_eq!(plan(&[at(SENT, 2)], &[], &["INBOX"]), Ok(vec![]));
}

#[test]
fn trash_and_back() {
    let (index, id) = entry_in(&[at(INBOX, 4)]);
    assert_eq!(
        index::trash(&index, &index.entries[&id]),
        Ok(vec![Step::Move {
            location: at(INBOX, 4),
            to: TRASH
        }])
    );
    let (index, id) = entry_in(&[at(TRASH, 12)]);
    assert_eq!(
        index::untrash(&index, &index.entries[&id]),
        Ok(vec![Step::Move {
            location: at(TRASH, 12),
            to: INBOX
        }])
    );
    // Your own mail goes back to Sent.
    let mut index = mailbox();
    add(
        &mut index,
        at(TRASH, 13),
        b"Message-ID: <mine@x>\r\nFrom: Ana <ANA@icloud.com>\r\n\r\n",
        1,
    );
    let mine = &index.entries[&index::key("<mine@x>")];
    assert_eq!(
        index::untrash(&index, mine),
        Ok(vec![Step::Move {
            location: at(TRASH, 13),
            to: SENT
        }])
    );
}

const RECEIPT: &str = "From: Shop <orders@shop.example>\r\n\
To: ana@icloud.com\r\n\
Subject: =?UTF-8?Q?Your_receipt_=E2=80=94_order_42?=\r\n\
Message-ID: <r42@shop.example>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"outer\"\r\n\
\r\n\
--outer\r\n\
Content-Type: multipart/related; boundary=\"inner\"\r\n\
\r\n\
--inner\r\n\
Content-Type: text/html; charset=ISO-8859-1\r\n\
Content-Transfer-Encoding: quoted-printable\r\n\
\r\n\
<p>Thanks! Total =A342.00</p><img src=3D\"cid:logo@shop\">\r\n\
--inner\r\n\
Content-Type: image/png\r\n\
Content-ID: <logo@shop>\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0K\r\n\
--inner--\r\n\
--outer\r\n\
Content-Type: application/pdf; name=\"receipt.pdf\"\r\n\
Content-Disposition: attachment; filename=\"receipt.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
JVBERi0xLjQK\r\n\
--outer--\r\n";

fn meta() -> mime::Meta {
    mime::Meta {
        id: "abc".into(),
        thread_id: "abc".into(),
        label_ids: vec!["INBOX".into()],
        internal_date: 1_793_610_307_000,
        size: RECEIPT.len() as i64,
    }
}

#[test]
fn a_message_from_imap_reads_like_one_from_gmail() {
    let location = at(INBOX, 31);
    let api = mime::full(RECEIPT.as_bytes(), meta(), &|path| {
        attachment_id("INBOX", &location, path)
    });
    let message = parse_message(api);
    assert_eq!(message.subject, "Your receipt — order 42");
    assert_eq!(message.from_addr, "orders@shop.example");
    assert_eq!(message.internal_date, 1_793_610_307_000);
    assert_eq!(
        message.message_id_header.as_deref(),
        Some("<r42@shop.example>")
    );
    assert!(message.body_html.as_deref().unwrap().contains("£42.00"));
    assert_eq!(message.snippet, "Thanks! Total £42.00");

    let files: Vec<(&str, &str, bool)> = message
        .attachments
        .iter()
        .map(|file| {
            (
                file.part_id.as_str(),
                file.gmail_attachment_id.as_deref().unwrap(),
                file.shown_in_html,
            )
        })
        .collect();
    assert_eq!(files, [("2", "7:31:2@INBOX", false)]);
    assert_eq!(message.attachments[0].filename, "receipt.pdf");
    assert_eq!(message.attachments[0].size, 9);

    // The logo isn't a file sent with it, but it can be read as one.
    assert_eq!(
        mime::part_data(RECEIPT.as_bytes(), "1.2").unwrap(),
        b"\x89PNG\r\n"
    );
    assert_eq!(
        mime::part_data(RECEIPT.as_bytes(), "2").unwrap(),
        b"%PDF-1.4\n"
    );
    assert_eq!(mime::part_data(RECEIPT.as_bytes(), "3"), None);
}

#[test]
fn a_plain_message_is_its_own_part_one() {
    let raw = b"Subject: Hi\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSee you at 6.\r\n";
    let message = parse_message(mime::full(raw, meta(), &|path| path.to_owned()));
    assert_eq!(message.body_text.trim(), "See you at 6.");
    assert_eq!(mime::part_data(raw, "1").unwrap(), b"See you at 6.\r\n");
}

#[test]
fn headers_alone_make_a_message_waiting_for_its_body() {
    let raw = RECEIPT.split("\r\n\r\n").next().unwrap();
    let message = parse_message(mime::headers_only(raw.as_bytes(), meta()));
    assert_eq!(message.subject, "Your receipt — order 42");
    assert!(message.body_text.is_empty());
}

#[test]
fn attachment_ids_round_trip() {
    let id = attachment_id("Sent Messages", &at(SENT, 77), "1.2");
    assert_eq!(id, "7:77:1.2@Sent Messages");
    let (folder, location, path) = parse_attachment_id(&id).unwrap();
    assert_eq!(
        (
            folder.as_str(),
            location.uid_validity,
            location.uid,
            path.as_str()
        ),
        ("Sent Messages", 7, 77, "1.2")
    );
    assert!(parse_attachment_id("not an id").is_none());
}

#[test]
fn a_saved_draft_gets_its_own_date_and_message_id() {
    let raw = b"From: ana@icloud.com\r\nTo: bo@example.org\r\nBcc: cy@example.net\r\nMessage-ID: <old@x>\r\nDate: Mon, 1 Jan 2024 00:00:00 +0000\r\nSubject: Hi\r\n\r\nBody\r\n";
    let stamped = String::from_utf8(mime::stamped(raw, "<new@icloud.com>", false)).unwrap();
    assert!(stamped.starts_with("Date: "));
    assert!(stamped.contains("\r\nMessage-ID: <new@icloud.com>\r\n"));
    assert!(!stamped.contains("<old@x>") && !stamped.contains("2024"));
    assert!(stamped.contains("Bcc: cy@example.net\r\n"));
    assert!(stamped.ends_with("Subject: Hi\r\n\r\nBody\r\n"));

    let outgoing = String::from_utf8(mime::stamped(raw, "<new@icloud.com>", true)).unwrap();
    assert!(!outgoing.contains("Bcc"));
    assert_eq!(mime::recipients(raw), ["bo@example.org", "cy@example.net"]);
}

#[test]
fn recipients_include_names_and_groups() {
    let raw = b"To: \"Lima, Ana\" <ana@example.org>, bo@example.org\r\nCc: Team: cy@example.net, di@example.net;\r\n\r\n";
    assert_eq!(
        mime::recipients(raw),
        [
            "ana@example.org",
            "bo@example.org",
            "cy@example.net",
            "di@example.net"
        ]
    );
}

#[test]
fn new_message_ids_are_at_the_senders_domain() {
    let id = mime::new_message_id(ME);
    assert!(id.starts_with('<') && id.ends_with("@icloud.com>"), "{id}");
    assert_ne!(id, mime::new_message_id(ME));
}

#[test]
fn dates_are_written_as_mail_and_imap_want_them() {
    assert_eq!(mime::rfc2822(0), "Thu, 1 Jan 1970 00:00:00 +0000");
    assert_eq!(
        mime::rfc2822(1_793_610_307),
        "Mon, 2 Nov 2026 09:05:07 +0000"
    );
}

#[test]
fn changing_one_thread_keeps_the_index_for_the_others() {
    let client = super::IcloudClient::new(
        ME,
        super::Login {
            user: "ana".into(),
            password: "fake".into(),
        },
    );
    let mut index = mailbox();
    add(&mut index, at(INBOX, 1), &headers("<a@x>", ""), 1);
    add(&mut index, at(INBOX, 2), &headers("<b@x>", ""), 2);
    let index = std::sync::Arc::new(index);
    client.cache.lock().unwrap().index = Some(index.clone());

    client.mark_changed(&index::key("<a@x>"));

    // Reading the other thread needs no rescan (and so no connection).
    let other = index::key("<b@x>");
    let again = client.index_for(|_| Some(other.clone())).unwrap();
    assert!(std::sync::Arc::ptr_eq(&index, &again));
    assert!(client.cache.lock().unwrap().index.is_some());
}

fn mail(uid: u32, message_id: &str) -> Mail {
    Mail {
        uid,
        flags: "\\Seen".into(),
        headers: format!("Message-ID: {message_id}\r\nFrom: Bo <bo@example.org>\r\n"),
        day: 1,
    }
}

/// The IDs, threads and labels a listing gives, in order of ID.
fn listing(client: &super::IcloudClient) -> Vec<(String, String, Vec<String>)> {
    let page = client.message_ids("newer_than:90d", None).unwrap();
    let mut listed: Vec<_> = page
        .messages
        .into_iter()
        .map(|message| (message.id, message.thread_id, message.label_ids))
        .collect();
    listed.sort();
    listed
}

#[test]
fn a_later_listing_asks_only_for_the_flags_of_mail_it_knows() {
    let server = Server::new(vec![
        ("INBOX", 7, vec![mail(1, "<a@x>"), mail(2, "<b@x>")]),
        ("Archive", 7, vec![mail(5, "<c@x>")]),
        ("Deleted Messages", 7, Vec::new()),
    ]);
    let client = server.client(ME);
    assert_eq!(listing(&client).len(), 3);
    assert!(
        server
            .take_log()
            .iter()
            .all(|asked| !asked.ends_with("(UID FLAGS)"))
    );

    // One message is unread again, one was archived elsewhere, one is new.
    {
        let mut mailbox = server.0.lock().unwrap();
        mailbox.folder("INBOX")[0].flags = "\\Flagged".into();
        mailbox.folder("INBOX").remove(1);
        mailbox.folder("Archive").push(mail(6, "<b@x>"));
        mailbox.folder("INBOX").push(Mail {
            headers: "Message-ID: <d@x>\r\nReferences: <a@x>\r\n".into(),
            ..mail(9, "")
        });
    }
    let again = listing(&client);
    let asked: Vec<String> = server
        .take_log()
        .into_iter()
        .filter(|asked| asked.starts_with("UID FETCH"))
        .map(|asked| asked.split(" INTERNALDATE").next().unwrap().to_owned())
        .collect();
    assert_eq!(
        asked,
        [
            "UID FETCH 1 (UID FLAGS)",
            "UID FETCH 9 (UID FLAGS",
            "UID FETCH 5 (UID FLAGS)",
            "UID FETCH 6 (UID FLAGS",
        ]
    );
    assert_eq!(
        again,
        listing(&server.client(ME)),
        "as a new client lists it"
    );
    let labels = |id: &str| {
        let id = index::key(id);
        again
            .iter()
            .find(|listed| listed.0 == id)
            .unwrap()
            .2
            .clone()
    };
    assert_eq!(labels("<a@x>"), ["INBOX", "UNREAD", "STARRED"]);
    assert!(labels("<b@x>").is_empty(), "archived");
}

#[test]
fn headers_are_read_again_once_a_folders_uids_are_reset() {
    // The second time the server gives no UIDVALIDITY at all.
    for (before, after) in [(7, 8), (0, 0)] {
        let server = Server::new(vec![("INBOX", before, vec![mail(1, "<a@x>")])]);
        let client = server.client(ME);
        assert_eq!(listing(&client)[0].0, index::key("<a@x>"));

        server.0.lock().unwrap().folders[0].uid_validity = after;
        *server.0.lock().unwrap().folder("INBOX") = vec![mail(1, "<b@x>")];
        assert_eq!(listing(&client)[0].0, index::key("<b@x>"));
    }
}

#[test]
fn a_folder_that_did_not_change_is_not_read_again() {
    let server = Server::new(vec![
        ("INBOX", 7, vec![mail(1, "<a@x>")]),
        ("Archive", 7, vec![mail(5, "<c@x>")]),
    ]);
    let reads = || {
        let log = server.take_log();
        log.iter().filter(|asked| asked.starts_with("UID")).count()
    };
    let client = server.client(ME);
    let first = listing(&client);
    assert_eq!(reads(), 4, "a search and a fetch in each folder");
    assert_eq!(listing(&client), first);
    assert_eq!(reads(), 0);

    // Only a flag changed, so the folder has as many messages as before.
    server.0.lock().unwrap().folder("INBOX")[0].flags = String::new();
    let again = listing(&client);
    assert_eq!(reads(), 2);
    assert_ne!(again, first);
    assert_eq!(again, listing(&server.client(ME)), "as a new client does");

    // A server that doesn't count changes may have some it doesn't mention.
    server.0.lock().unwrap().condstore = false;
    listing(&client);
    server.0.lock().unwrap().folder("INBOX")[0].flags = "\\Seen".into();
    assert_eq!(listing(&client), first);
}

#[test]
fn a_removed_message_or_another_day_makes_a_folder_read_again() {
    let server = Server::new(vec![("INBOX", 7, vec![mail(1, "<a@x>"), mail(2, "<b@x>")])]);
    let client = server.client(ME);
    assert_eq!(listing(&client).len(), 2);

    // The change counter need not go up when mail is removed.
    server.0.lock().unwrap().folders[0].mail.remove(0);
    assert_eq!(listing(&client).len(), 1);

    // Another first day to ask for, as after midnight.
    server.take_log();
    client.message_ids("newer_than:30d", None).unwrap();
    assert!(
        server
            .take_log()
            .iter()
            .any(|asked| asked.starts_with("UID SEARCH"))
    );
}

#[test]
fn headers_left_out_of_a_listing_are_asked_for_again() {
    let server = Server::new(vec![("INBOX", 7, vec![mail(1, "<a@x>")])]);
    server.0.lock().unwrap().mute = vec![1];
    let client = server.client(ME);
    assert_ne!(listing(&client)[0].0, index::key("<a@x>"));

    // Nothing in the folder has changed since.
    server.0.lock().unwrap().mute.clear();
    assert_eq!(listing(&client)[0].0, index::key("<a@x>"));
}

/// What the sync every two minutes costs when nothing has changed, on 1,500
/// messages in four folders, for checking performance changes:
/// `cargo test -p mail-core --release -- --ignored quiet_icloud_sync --nocapture`
#[test]
#[ignore]
fn quiet_icloud_sync() {
    const SYNCS: usize = 20;
    let id = |n: u32| format!("<CAF+{n:08}kQ7vXw2mZr9tLb4nYc6hJd8sPf3gRa1eUi5o@mail.example.com>");
    let folder = |first: u32, count: u32| -> Vec<Mail> {
        (first..first + count)
            .map(|n| {
                let mut mail = mail(n, &id(n));
                if n.is_multiple_of(9) {
                    mail.flags = String::new();
                }
                // Every other message answers an earlier one.
                if n.is_multiple_of(2) {
                    let (root, last) = (id(n / 8 * 8 + 1), id(n - 1));
                    mail.headers +=
                        &format!("In-Reply-To: {last}\r\nReferences: {root}\r\n {last}\r\n");
                }
                mail
            })
            .collect()
    };
    let server = Server::new(vec![
        ("INBOX", 7, folder(1, 300)),
        ("Archive", 7, folder(1_001, 900)),
        ("Sent Messages", 7, folder(2_001, 200)),
        ("Receipts", 7, folder(3_001, 100)),
    ]);
    let client = server.client(ME);
    let data = tempfile::tempdir().unwrap();
    let path = data.path().join("mail.sqlite3");
    let mut store = Store::open(&path).unwrap();
    store.add_account(ME).unwrap();
    // One worker, as the test has one connection.
    let options = SyncOptions {
        workers: 1,
        ..SyncOptions::default()
    };
    let mut run = || {
        let account = store.account().unwrap().unwrap();
        sync(&mut store, &client, &account, &options, &mut |_| {}).unwrap()
    };
    assert_eq!(run().downloaded, 1_500);
    run();

    let wal = path.with_extension("sqlite3-wal");
    let checkpoint = || {
        let other = rusqlite::Connection::open(&path).unwrap();
        other
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .unwrap();
    };
    checkpoint();
    server.take_bytes();
    let report = run();
    assert_eq!((report.downloaded, report.deleted), (0, 0));
    let (received, asked) = server.take_bytes();
    let written = std::fs::metadata(&wal).unwrap().len();

    let started = std::time::Instant::now();
    for _ in 0..SYNCS {
        run();
    }
    let each = started.elapsed().as_secs_f64() * 1000.0 / SYNCS as f64;
    println!("quiet iCloud sync, 1,500 messages    {each:>7.2} ms");
    println!(
        "  read from iCloud                   {:>7.1} KB",
        received as f64 / 1024.0
    );
    println!(
        "  sent to iCloud                     {:>7.1} KB",
        asked as f64 / 1024.0
    );
    println!(
        "  written to the database's log      {:>7.1} KB",
        written as f64 / 1024.0
    );
}

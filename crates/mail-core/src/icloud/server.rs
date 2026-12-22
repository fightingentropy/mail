//! A small IMAP server for tests: enough of the protocol to list folders,
//! read mail and set flags, on a thread of its own at the other end of a
//! socket pair. It remembers what it was asked and how much it sent.

use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    sync::{Arc, Mutex},
    thread,
};

use super::{Connection, IcloudClient, Login};

#[derive(Clone)]
pub(super) struct Mail {
    pub uid: u32,
    /// Such as `\Seen \Flagged`.
    pub flags: String,
    /// The header lines, each ending in CRLF.
    pub headers: String,
    /// The day of the current month's INTERNALDATE.
    pub day: u32,
}

pub(super) struct Folder {
    name: &'static str,
    pub uid_validity: u32,
    pub mail: Vec<Mail>,
    /// Goes up whenever a test may have changed the folder.
    modseq: u64,
}

pub(super) struct Mailbox {
    pub folders: Vec<Folder>,
    /// Whether to give each folder's HIGHESTMODSEQ, as iCloud should.
    pub condstore: bool,
    /// UIDs whose headers are left out of answers.
    pub mute: Vec<u32>,
    /// Every command but the sign-in, without its tag.
    pub log: Vec<String>,
    pub sent: usize,
    pub received: usize,
}

impl Mailbox {
    /// A folder's mail, to change.
    pub fn folder(&mut self, name: &str) -> &mut Vec<Mail> {
        let found = self.folders.iter_mut().find(|folder| folder.name == name);
        let folder = found.expect("a folder of the test's");
        folder.modseq += 1;
        &mut folder.mail
    }
}

#[derive(Clone)]
pub(super) struct Server(pub Arc<Mutex<Mailbox>>);

impl Server {
    pub fn new(folders: Vec<(&'static str, u32, Vec<Mail>)>) -> Self {
        let folder = |(name, uid_validity, mail)| Folder {
            name,
            uid_validity,
            mail,
            modseq: 1,
        };
        Self(Arc::new(Mutex::new(Mailbox {
            folders: folders.into_iter().map(folder).collect(),
            condstore: true,
            mute: Vec::new(),
            log: Vec::new(),
            sent: 0,
            received: 0,
        })))
    }

    /// A client already signed in to this server. It has one connection, so
    /// the test must use it from one thread at a time.
    pub fn client(&self, address: &str) -> IcloudClient {
        let (ours, theirs) = UnixStream::pair().unwrap();
        let mailbox = self.0.clone();
        thread::spawn(move || serve(theirs, &mailbox));
        let login = Login {
            user: "ana".into(),
            password: "fake".into(),
        };
        let connection = Connection::over(Box::new(ours), &login).unwrap();
        let client = IcloudClient::new(address, login);
        client.idle.lock().unwrap().push(connection);
        client
    }

    /// What was asked since this was last called.
    pub fn take_log(&self) -> Vec<String> {
        std::mem::take(&mut self.0.lock().unwrap().log)
    }

    /// The bytes sent and received since this was last called.
    pub fn take_bytes(&self) -> (usize, usize) {
        let mut mailbox = self.0.lock().unwrap();
        (
            std::mem::take(&mut mailbox.sent),
            std::mem::take(&mut mailbox.received),
        )
    }
}

fn serve(stream: UnixStream, mailbox: &Mutex<Mailbox>) {
    let mut out = stream.try_clone().unwrap();
    let mut open = String::new();
    let _ = out.write_all(b"* OK ready\r\n");
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else { return };
        let (tag, command) = line.split_once(' ').unwrap_or((&line, ""));
        let mut mailbox = mailbox.lock().unwrap();
        mailbox.received += line.len() + 2;
        let mut answer = answer(&mut mailbox, &mut open, command);
        answer.push_str(&format!("{tag} OK done\r\n"));
        mailbox.sent += answer.len();
        if out.write_all(answer.as_bytes()).is_err() {
            return;
        }
    }
}

fn answer(mailbox: &mut Mailbox, open: &mut String, command: &str) -> String {
    if command.starts_with("LOGIN") {
        return String::new();
    }
    mailbox.log.push(command.to_owned());
    let mut words = command.split(' ');
    match words.next().unwrap_or_default() {
        "CAPABILITY" => "* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n".into(),
        "LIST" => mailbox
            .folders
            .iter()
            .map(|folder| format!("* LIST (\\HasNoChildren) \"/\" \"{}\"\r\n", folder.name))
            .collect(),
        "EXAMINE" | "SELECT" => {
            let (_, name) = command.split_once(' ').unwrap_or_default();
            *open = name.trim_matches('"').to_owned();
            let found = mailbox.folders.iter().find(|folder| folder.name == open);
            let folder = found.expect("a folder of the test's");
            let next = folder.mail.iter().map(|mail| mail.uid).max().unwrap_or(0) + 1;
            let mut answer = format!("* {} EXISTS\r\n", folder.mail.len());
            answer += &format!("* OK [UIDNEXT {next}] Next\r\n");
            if folder.uid_validity != 0 {
                answer += &format!("* OK [UIDVALIDITY {}] Valid\r\n", folder.uid_validity);
            }
            if mailbox.condstore {
                answer += &format!("* OK [HIGHESTMODSEQ {}] Highest\r\n", folder.modseq);
            }
            answer
        }
        "UID" => {
            let found = mailbox.folders.iter().find(|folder| folder.name == open);
            let mail = &found.expect("a folder of the test's").mail;
            let what = words.next().unwrap_or_default();
            if what == "SEARCH" {
                let uids: String = mail.iter().map(|mail| format!(" {}", mail.uid)).collect();
                return format!("* SEARCH{uids}\r\n");
            }
            let set: Vec<u32> = words
                .next()
                .unwrap_or_default()
                .split(',')
                .filter_map(|uid| uid.parse().ok())
                .collect();
            mail.iter()
                .enumerate()
                .filter(|(_, mail)| set.binary_search(&mail.uid).is_ok())
                .map(|(number, mail)| {
                    let mute = mailbox.mute.contains(&mail.uid);
                    fetched(number + 1, mail, command, mute)
                })
                .collect()
        }
        _ => String::new(),
    }
}

fn fetched(number: usize, mail: &Mail, command: &str, mute: bool) -> String {
    let mut items = format!("UID {} FLAGS ({})", mail.uid, mail.flags);
    if command.contains("INTERNALDATE") {
        items += &format!(" INTERNALDATE \"{:02}-Dec-2026 09:00:00 +0000\"", mail.day);
    }
    if command.contains("HEADER.FIELDS") && !mute {
        items += &format!(
            " BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM)] {{{}}}\r\n{}\r\n",
            mail.headers.len() + 2,
            mail.headers
        );
    } else if command.contains("BODY.PEEK[]") {
        let raw = format!(
            "{}Subject: Mail {}\r\n\r\nHello.\r\n",
            mail.headers, mail.uid
        );
        items += &format!(" BODY[] {{{}}}\r\n{raw}", raw.len());
    }
    format!("* {number} FETCH ({items})\r\n")
}

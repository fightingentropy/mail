import { describe, expect, test } from 'bun:test';
import { decodeUtf7, file, fromList, imapDate, internalDate, key, labelsOf, threadRoot, trash, untrash, type Entry, type Folder } from './icloud-index';
import { bodyOf, fetchData, fromBinary, Imap, LineReader, readResponse, responseCode, toBinary, uidSet, type Stream } from './imap';
import { decodeHeader, parseParams, parseRaw, partBytes, recipients, withoutBcc } from './rawmime';
import { send } from './smtp';

/** A server that answers each command line with scripted replies. */
function scripted(answer: (line: string) => string, greeting = ''): Stream & { sent: string[] } {
  const queue: string[] = greeting ? [greeting] : [];
  let wake: (() => void) | undefined;
  const sent: string[] = [];
  return {
    sent,
    async read() {
      while (!queue.length) await new Promise<void>((r) => (wake = r));
      return fromBinary(queue.shift()!);
    },
    async write(bytes) {
      const text = toBinary(bytes);
      sent.push(text);
      const reply = answer(text);
      if (reply) {
        queue.push(reply);
        wake?.();
      }
    },
    close() {},
  };
}

const stream = (text: string): Stream => {
  let done = false;
  return {
    async read() {
      if (done) return undefined;
      done = true;
      return fromBinary(text);
    },
    async write() {},
    close() {},
  };
};

describe('IMAP responses', () => {
  test('reads a FETCH with a literal and a bracketed section name', async () => {
    const headers = 'Message-ID: <a@b>\r\nFrom: Ana <ana@x.org>\r\n\r\n';
    const reader = new LineReader(stream(`* 3 FETCH (UID 17 FLAGS (\\Seen \\Flagged) INTERNALDATE "17-Jul-2026 02:44:25 -0700" BODY[HEADER.FIELDS (MESSAGE-ID FROM)] {${headers.length}}\r\n${headers})\r\n`));
    const data = fetchData(await readResponse(reader))!;
    expect(data.get('UID')).toBe('17');
    expect(data.get('FLAGS')).toEqual(['\\Seen', '\\Flagged']);
    expect(bodyOf(data)).toBe(headers);
    expect(internalDate(String(data.get('INTERNALDATE')))).toBe(Date.parse('2026-07-17T09:44:25Z'));
  });
  test('reads LIST with quoted names and response codes', async () => {
    const r = await readResponse(new LineReader(stream('* LIST (\\HasNoChildren \\Sent) "/" "Sent Messages"\r\n')));
    expect(r.values).toEqual(['LIST', ['\\HasNoChildren', '\\Sent'], '/', 'Sent Messages']);
    expect(responseCode('OK [COPYUID 7 3:4 10:11] Done', 'COPYUID')).toEqual(['7', '3:4', '10:11']);
    expect(uidSet('3:4,9')).toEqual([3, 4, 9]);
  });
  test('logs in, sends APPEND literals when asked, and reads APPENDUID', async () => {
    const server = scripted((line) => {
      const tag = line.split(' ')[0];
      if (line.includes('LOGIN')) return `${tag} OK Logged in\r\n`;
      if (line.includes('CAPABILITY')) return `* CAPABILITY IMAP4rev1 UIDPLUS MOVE CONDSTORE\r\n${tag} OK\r\n`;
      if (line.includes('APPEND')) return '+ go ahead\r\n';
      if (line.startsWith('Subject')) return 'A3 OK [APPENDUID 5 42] Saved\r\n';
      return '';
    }, '* OK ready\r\n');
    const imap = new Imap(server);
    await imap.greeting();
    await imap.login('me', 'pass"word');
    expect(server.sent[0]).toBe('A1 LOGIN "me" "pass\\"word"\r\n');
    expect(imap.capabilities.has('MOVE')).toBe(true);
    const done = await imap.command('APPEND "Drafts" (\\Seen \\Draft)', 'Subject: x\r\n\r\nhi');
    expect(server.sent[2]).toBe('A3 APPEND "Drafts" (\\Seen \\Draft) {16}\r\n');
    expect(responseCode(done.text, 'APPENDUID')).toEqual(['5', '42']);
  });
  test('a refusal is an error that says so', async () => {
    const imap = new Imap(scripted((line) => `${line.split(' ')[0]} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`, '* OK\r\n'));
    await imap.greeting();
    await expect(imap.login('me', 'x')).rejects.toMatchObject({ refused: true });
  });
});

describe('SMTP', () => {
  test('upgrades to TLS, signs in, doubles leading dots and quits', async () => {
    const replies: Record<string, string> = { EHLO: '250-hi\r\n250 OK\r\n', STARTTLS: '220 go\r\n', AUTH: '235 ok\r\n', MAIL: '250 ok\r\n', RCPT: '250 ok\r\n', DATA: '354 go\r\n', QUIT: '221 bye\r\n' };
    const server = scripted((line) => (line.endsWith('\r\n.\r\n') ? '250 queued\r\n' : (replies[line.split(/[ :\r]/)[0]] ?? '')), '220 smtp\r\n');
    let upgraded = false;
    await send({ stream: server, upgrade: () => ((upgraded = true), server) }, 'me@icloud.com', 'pw', ['a@x.org'], 'Subject: x\r\n\r\n.hidden\r\nend');
    expect(upgraded).toBe(true);
    expect(server.sent).toContain('RCPT TO:<a@x.org>\r\n');
    expect(server.sent.find((s) => s.endsWith('\r\n.\r\n'))).toBe('Subject: x\r\n\r\n..hidden\r\nend\r\n.\r\n');
  });
  test('an address cannot carry a command', async () => {
    await expect(send({ stream: scripted(() => ''), upgrade: () => scripted(() => '') }, 'me@icloud.com', 'pw', ['a@x.org>\r\nRSET'], 'x')).rejects.toThrow('Not an email address');
  });
});

describe('raw MIME', () => {
  const raw = [
    'From: =?UTF-8?B?QW7DoQ==?= <ana@x.org>',
    'To: Bo <bo@y.org>, c@z.org',
    'Bcc: secret@w.org',
    'Subject: =?ISO-8859-1?Q?Caf=E9?= time',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: multipart/alternative; boundary=b2',
    '',
    '--b2',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Ol=C3=A1 =',
    'there',
    '--b2',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Hi</p>',
    '--b2--',
    '--b1',
    'Content-Type: application/pdf',
    "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0=',
    '--b1--',
    '',
  ].join('\r\n');

  test('decodes headers, nests parts and decodes bodies', () => {
    const root = parseRaw(raw);
    expect(root.headers!.find((h) => h.name === 'From')!.value).toBe('Aná <ana@x.org>');
    expect(root.headers!.find((h) => h.name === 'Subject')!.value).toBe('Café time');
    expect(root.parts!.map((p) => p.partId)).toEqual(['1', '2']);
    expect(root.parts![0].parts!.map((p) => p.mimeType)).toEqual(['text/plain', 'text/html']);
    expect(root.parts![1].filename).toBe('résumé.pdf');
    expect(new TextDecoder().decode(partBytes(raw, '1.1'))).toBe('Olá there');
    expect(toBinary(partBytes(raw, '2')!)).toBe('%PDF-');
  });
  test('finds recipients and drops Bcc before sending', () => {
    expect(recipients(raw)).toEqual(['bo@y.org', 'c@z.org', 'secret@w.org']);
    expect(withoutBcc(raw)).not.toContain('secret@w.org');
    expect(withoutBcc(raw)).toContain('To: Bo <bo@y.org>, c@z.org');
  });
  test('parameters and encoded words', () => {
    expect(parseParams('text/plain; charset="utf-8"; format=flowed')).toEqual({ value: 'text/plain', params: { charset: 'utf-8', format: 'flowed' } });
    expect(decodeHeader('=?utf-8?q?a_b?= =?utf-8?q?c?=')).toBe('a bc');
  });
});

describe('iCloud folders and filing', () => {
  const folders: Folder[] = fromList([
    { name: 'INBOX', attributes: [] },
    { name: 'Sent Messages', attributes: ['\\Sent'] },
    { name: 'Drafts', attributes: ['\\Drafts'] },
    { name: 'Deleted Messages', attributes: ['\\Trash'] },
    { name: 'Junk', attributes: ['\\Junk'] },
    { name: 'Archive', attributes: ['\\Archive'] },
    { name: 'Notes', attributes: [] },
    { name: 'R&AOk-sum&AOk-s', attributes: [] },
  ]);
  const at = (folder: string, uid: number, seen = true) => ({ folder, uidValidity: 1, uid, seen, flagged: false });
  const entry = (locations: Entry['locations'], fromSelf = false): Entry => ({ id: 'm', threadId: 't', locations, date: 0, fromSelf });

  test('roles, names and labels', () => {
    expect(folders.map((f) => f.role)).toEqual(['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive', 'other']);
    expect(decodeUtf7('R&AOk-sum&AOk-s')).toBe('Résumés');
    expect(labelsOf(folders, entry([at('INBOX', 1, false), at('R&AOk-sum&AOk-s', 2)]))).toEqual(['INBOX', 'Folder_R&AOk-sum&AOk-s', 'UNREAD']);
    expect(labelsOf(folders, entry([at('Sent Messages', 1, false)]))).toEqual(['SENT']);
  });
  test('archiving moves the inbox copy to Archive; labelling copies; reading sets flags', () => {
    expect(file(folders, entry([at('INBOX', 5)]), [], ['INBOX'])).toEqual([{ kind: 'move', location: at('INBOX', 5), to: 'Archive' }]);
    expect(file(folders, entry([at('INBOX', 5)]), ['Folder_R&AOk-sum&AOk-s'], [])).toEqual([{ kind: 'copy', location: at('INBOX', 5), to: 'R&AOk-sum&AOk-s' }]);
    expect(file(folders, entry([at('INBOX', 5, false)]), [], ['UNREAD'])).toEqual([{ kind: 'flag', location: at('INBOX', 5, false), flag: '\\Seen', on: true }]);
    expect(file(folders, entry([at('Sent Messages', 5)]), [], ['INBOX'])).toEqual([]);
    expect(() => file(folders, entry([at('INBOX', 5)]), ['Folder_Nope'], [])).toThrow('iCloud has no folder Nope');
  });
  test('trash and back: your own mail returns to Sent', () => {
    expect(trash(folders, entry([at('INBOX', 5)]))).toEqual([{ kind: 'move', location: at('INBOX', 5), to: 'Deleted Messages' }]);
    expect(untrash(folders, entry([at('Deleted Messages', 9)], true))).toEqual([{ kind: 'move', location: at('Deleted Messages', 9), to: 'Sent Messages' }]);
    expect(untrash(folders, entry([at('Deleted Messages', 9)]))).toEqual([{ kind: 'move', location: at('Deleted Messages', 9), to: 'INBOX' }]);
  });
  test('IDs match the Mac app; threads start at the first reference', async () => {
    expect(await key('<a@b.example>')).toBe('2b90fbf0f007bd87');
    expect(threadRoot('<1@x> <2@x>', '<2@x>')).toBe('<1@x>');
    expect(threadRoot('', '<2@x>')).toBe('<2@x>');
    expect(imapDate(0, Date.UTC(2026, 8, 10))).toBe('10-Sep-2026');
  });
});

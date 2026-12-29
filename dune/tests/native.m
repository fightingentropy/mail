#import "Mail.h"
#import "Schema.h"

#define EXPECT(...) do { if(!(__VA_ARGS__)){fprintf(stderr, "FAIL %s:%d %s\n", __FILE__, __LINE__, #__VA_ARGS__); exit(1);} } while (0)
static MailStore *Open(NSString *dir){
    MailStore *store=[[MailStore alloc]initAt:dir readOnly:NO fixture:YES];
    EXPECT(store.db&&!store.error.length&&store.fixture);return store;
}
static Record Draft(void){
    return @{@"to":@"\"Smith, Ellen\" <friend@example.test>",@"cc":@"lead@example.test",@"bcc":@"blind@example.test",
        @"subject":@"Café and tea",@"body":@"Hello synthetic inbox.",@"thread_id":@"thread-a"};
}
static void Schema(NSString *dir){
    EXPECT(Folder(dir));sqlite3 *db=NULL;
    EXPECT(sqlite3_open(Join(dir,@"mail.sqlite3").fileSystemRepresentation,&db)==SQLITE_OK);
    EXPECT(sqlite3_exec(db,migrations[0],NULL,NULL,NULL)==SQLITE_OK);
    EXPECT(sqlite3_exec(db,"PRAGMA user_version=1; INSERT INTO accounts (email) VALUES ('old@example.test');"
        "INSERT INTO messages(account_id,gmail_id,thread_id,internal_date,body_html) VALUES (1,'a','b',1,'<b>Visible text</b>');",NULL,NULL,NULL)==SQLITE_OK);
    sqlite3_close(db);MailStore *store=Open(dir);
    EXPECT(Num([store one:@"PRAGMA user_version" args:@[]][@"user_version"])==8);
    EXPECT([[store html:@1] isEqual:@"<b>Visible text</b>"]);
    EXPECT([store search:@{@"query":@"visib"} account:@1].count==1);
    EXPECT(![store transaction:^BOOL{
        EXPECT([store account:@"rolled-back@example.test" create:YES]);return NO;
    }]);
    EXPECT(store.accounts.count==1);
    EXPECT(![store search:@{@"since":@"2024-02-31"} account:@1]);
    NSString *file=Join(dir,@"fixture.txt");EXPECT(SaveFile(file,Bytes(@"original"),NO));
    EXPECT(!SaveFile(file,Bytes(@"second"),NO));EXPECT([String(ReadFile(file,512)) isEqual:@"original"]);
    EXPECT(!ReadFile(file,1));EXPECT(!symlink(file.fileSystemRepresentation,Join(dir,@"link").fileSystemRepresentation));
    EXPECT(!ReadFile(Join(dir,@"link"),512));
}
static void Seed(NSString *dir){
    MailStore *store=Open(dir);
    id key=[store account:@"me@example.test" create:YES][@"id"];EXPECT(key);
    EXPECT([store execute:@"INSERT INTO labels VALUES(?,'Label_1','Travel','user')" args:@[key]]);
    Row m=[@{@"gmail_id":@"m1",@"thread_id":@"t1",@"subject":@"Flight to Lisbon",@"from_name":@"Rail and Air",
        @"from_addr":@"rail@example.test",@"to_addrs":@"me@example.test",@"internal_date":@1780000000000LL,
        @"labels":@[@"INBOX",@"Label_1"],@"body_text":@"Boarding pass QX7. Seat 14A.",
        @"attachments":@[@{@"filename":@"ticket.pdf",@"mime_type":@"application/pdf",@"size":@72,@"part_id":@"2"}]} mutableCopy];
    EXPECT([store save:m account:key]);
    m[@"gmail_id"]=@"m2";m[@"subject"]=@"Re: Flight to Lisbon";m[@"internal_date"]=@1780010000000LL;
    m[@"labels"]=@[@"SENT"];m[@"from_addr"]=@"me@example.test";m[@"to_addrs"]=@"rail@example.test";m[@"attachments"]=@[];
    m[@"body_text"]=[@"Danke " stringByPaddingToLength:20010 withString:@"z" startingAtIndex:0];
    EXPECT([store save:m account:key]);
    EXPECT([store messages:key thread:@"t1" message:nil].count==2);
}
static NSString *Header(void){
    return @"Message-ID: <mock@fixture.test>\r\nFrom: =?utf-8?Q?Zo=C3=AB_Test?= <zoe@example.test>\r\n"
        "Subject: =?utf-8?B?Q2Fmw6k=?=\r\nTo: me@example.test, \"Doe, May\" <may@example.test>\r\n"
        "Cc: may@example.test, Team <team@example.test>\r\nDate: Sat, 12 Dec 2026 10:30:04 +0000\r\n";
}
static NSData *Wire(void){
    return Bytes([Header() stringByAppendingString:@"Content-Type: multipart/mixed; boundary=\"pkg-demo\"\r\n\r\n"
        "--pkg-demo\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nA=20synthetic=20note=2E\r\n"
        "--pkg-demo\r\nContent-Type: text/plain; name=\"note.txt\"\r\nContent-Disposition: attachment; filename=\"note.txt\"\r\n"
        "Content-Transfer-Encoding: base64\r\n\r\nYXR0YWNobWVudA==\r\n--pkg-demo--\r\n"]);
}
static void MIME(void){
    Record parsed=ParseMIME(Wire());EXPECT([parsed[@"from_name"] isEqual:@"Zoë Test"]);
    EXPECT([parsed[@"subject"] isEqual:@"Café"]);EXPECT([parsed[@"body_text"] isEqual:@"A synthetic note."]);
    EXPECT([parsed[@"gmail_id"] isEqual:[SHA256(Bytes(@"<mock@fixture.test>")) substringToIndex:16]]);
    EXPECT([parsed[@"gmail_id"] isEqual:parsed[@"thread_id"]]);
    EXPECT([String(At(parsed[@"attachments"],0)[@"data"]) isEqual:@"attachment"]);
    Record reply=DraftFor(@[parsed],@"me@example.test",YES);
    EXPECT([reply[@"to"] isEqual:@"zoe@example.test"]);EXPECT([reply[@"cc"] isEqual:@"may@example.test, team@example.test"]);
    EXPECT([reply[@"subject"] isEqual:@"Re: Café"]&&[reply[@"body"] containsString:@"> A synthetic note."]);
    NSString *error=nil;
    NSData *encoded=Compose(Draft(),@"me@example.test",NO,&error);
    EXPECT(![String(encoded) containsString:@"blind@example.test"]);
    EXPECT([String(encoded) containsString:@"To: friend@example.test"]);
    EXPECT([ParseMIME(encoded)[@"subject"] isEqual:@"Café and tea"]);
    EXPECT([String(Compose(Draft(),@"me@example.test",YES,&error)) containsString:@"Bcc: blind@example.test"]);
    for(NSString *field in @[@"to",@"cc",@"bcc",@"subject",@"parent",@"references"]){
        Row bad=[Draft() mutableCopy];bad[field]=@"target@example.test\r\nBcc: leak@example.test";
        EXPECT(!Compose(bad,@"me@example.test",YES,&error));
    }
    Record html=ParseMIME(Bytes(@"Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <a href=\"https://example.test/leave\">Unsubscribe</a></p>"));
    EXPECT([UnsubscribeLink(html) isEqual:@"https://example.test/leave"]);
    EXPECT([MessageLinks(@{@"body_text":@"View https://example.test/a."}) count]==1);
    EXPECT(![MessageLinks(@{@"body_text":@"file:///etc/mail"}) count]);
    NSString *safe=SafeHTML(@"<script>window.location='https://invalid.test'</script><img width='1' src='x'><b>Body</b>",NO);
    EXPECT(![safe containsString:@"<script"]&&![safe containsString:@"<img"]&&[safe containsString:@"img-src data:"]);
    EXPECT([safe containsString:@"script-src 'none'"]&&[safe containsString:@"<b>Body</b>"]);
}
static Record Change(Record account,NSString *thread,NSString *add,NSString *remove){
    return @{@"account_id":account[@"id"],@"thread_id":thread,@"kind":@"labels",@"add_labels":add,@"remove_labels":remove};
}
static void Gmail(NSString *dir){
    MailStore *store=Open(dir);Record account=[store account:@"mock@example.test" create:YES];id key=account[@"id"];
    MailRemote *remote=[[MailRemote alloc]initWithStore:store account:account];
    EXPECT(![remote connect]&&![remote authorize:nil]&&![remote linkCloud:@"mock@example.test" password:@"fixture"]);
    remote.token=@"mock";
    __block int phase=0,changed=0,attempts=0,full=0,saved=0;
    __block BOOL mismatched=NO;
    remote.transport=^NSData *(NSString *method,NSString *url,Record headers,NSData *body,NSInteger *status){
        EXPECT([url hasPrefix:@"https://gmail.googleapis.com/gmail/v1/users/me/"]);
        EXPECT([headers[@"Authorization"] isEqual:@"Bearer mock"]);
        EXPECT(![url containsString:@"/send"]);*status=200;
        if([url hasSuffix:@"/profile"])return Json(@{@"emailAddress":mismatched?@"other@example.test":account[@"email"],@"historyId":Text(@(123+phase))});
        if([url hasSuffix:@"/labels"])return Json(@{@"labels":@[@{@"id":@"INBOX",@"name":@"Inbox",@"type":@"system"}]});
        if([url containsString:@"/messages?"]){
            full++;
            if([url containsString:@"pageToken=next"])return Json(@{@"messages":@[]});
            return Json(@{@"messages":@[@{@"id":@"m"}],@"nextPageToken":@"next"});
        }
        if([url containsString:@"/messages/m?format=full"]){
            if(!attempts++){*status=429;return Json(@{});}
            return Json(@{@"id":@"m",@"threadId":@"t",@"internalDate":@"1780000000000",@"labelIds":@[@"INBOX",@"UNREAD"],
                @"payload":@{@"headers":@[@{@"name":@"Subject",@"value":@"Sample inbox"}],
                    @"parts":@[@{@"mimeType":@"text/html",@"body":@{@"data":Base64URL(Bytes(@"<p>Offline text</p>"))}},
                        @{@"partId":@"2",@"filename":@"note.txt",@"mimeType":@"text/plain",@"body":@{@"size":@4,@"attachmentId":@"a"}}]}});}
        if([url hasSuffix:@"/attachments/stale"]){*status=404;return Json(@{});}
        if([url hasSuffix:@"/attachments/a"])return Json(@{@"data":Base64URL(Bytes(@"note"))});
        if([url containsString:@"/history?"]){
            if(phase==2){*status=404;return Json(@{});}
            if(phase==3){*status=503;return Json(@{});}
            return Json(@{@"historyId":Text(@(123+phase)),@"history":@[@{phase>=4?@"messagesDeleted":@"labelsRemoved":@[@{@"message":@{@"id":@"m"}}]}]});
        }
        if([url containsString:@"/messages/m?format=minimal"])return Json(@{@"id":@"m",@"labelIds":@[@"INBOX"]});
        if([url hasSuffix:@"/threads/t/modify"]){
            EXPECT([method isEqual:@"POST"]&&[Map(Parsed(body))[@"removeLabelIds"] isEqual:@[@"UNREAD"]]);changed++;
            return Json(@{});
        }
        if([url hasSuffix:@"/drafts"]||[url hasSuffix:@"/drafts/d"]){
            Record payload=Map(Parsed(body));
            EXPECT([method isEqual:saved?@"PUT":@"POST"]&&[payload[@"message"][@"threadId"] isEqual:@"thread-a"]);
            EXPECT([String(Decode64(payload[@"message"][@"raw"])) containsString:@"Bcc: blind@example.test"]);saved++;
            return Json(@{@"id":@"d"});
        }
        EXPECT(NO);return nil;
    };
    EXPECT([remote sync:90]);EXPECT(full==2&&attempts==2);
    Record m=[store messages:key thread:@"t" message:nil].firstObject;
    EXPECT([m[@"body_text"] isEqual:@"Offline text"]);
    EXPECT([[store html:m[@"id"]] isEqual:@"<p>Offline text</p>"]);
    EXPECT([String([remote attachment:At(m[@"attachments"],0) message:m]) isEqual:@"note"]);
    EXPECT([String([remote attachment:@{@"gmail_attachment_id":@"stale",@"part_id":@"2"} message:m]) isEqual:@"note"]);
    EXPECT([store change:Change(account,@"t",@"",@"UNREAD") queue:YES]);
    phase=1;mismatched=YES;EXPECT(![remote sync:90]&&!changed);
    mismatched=NO;EXPECT([remote sync:90]&&changed==1);
    EXPECT(![store rows:@"SELECT * FROM pending_changes" args:@[]].count);
    EXPECT([[store messages:key thread:@"t" message:nil].firstObject[@"labels"] isEqual:@[@"INBOX"]]);
    phase=2;EXPECT([remote sync:90]&&full==4);
    phase=3;EXPECT(![remote sync:90]);EXPECT([[store account:account[@"email"] create:NO][@"history_id"] isEqual:@"125"]);
    phase=4;EXPECT([remote sync:90]);EXPECT(![store messages:key thread:@"t" message:nil].count);
    EXPECT([[remote draft:Draft() replace:nil] isEqual:@"d"]);EXPECT([[remote draft:Draft() replace:@"d"] isEqual:@"d"]);EXPECT(saved==2);
    remote.stopped=YES;EXPECT(![remote sync:90]);
}
static void HeaderImport(NSString *dir){
    MailStore *store=Open(dir);Record account=[store account:@"sample@example.test" create:YES];
    MailRemote *remote=[[MailRemote alloc]initWithStore:store account:account];remote.token=@"mock";
    NSMutableArray *messages=[NSMutableArray new];
    for(int i=0;i<301;i++)[messages addObject:@{@"id":Text(@(i+1))}];
    __block int metadata=0,filled=0;
    remote.transport=^NSData *(NSString *method,NSString *url,Record headers,NSData *body,NSInteger *status){
        EXPECT([method isEqual:@"GET"]);*status=200;
        if([url hasSuffix:@"/profile"])return Json(@{@"emailAddress":account[@"email"],@"historyId":@"1000"});
        if([url hasSuffix:@"/labels"])return Json(@{@"labels":@[]});
        if([url containsString:@"/messages?"])return Json(@{@"messages":messages});
        if([url containsString:@"/history?"])return Json(@{@"historyId":@"1001"});
        BOOL header=[url hasSuffix:@"?format=metadata"];if(header)metadata++;else filled++;
        NSString *identifier=[NSURL URLWithString:url].lastPathComponent;
        return Json(@{@"id":identifier,@"threadId":identifier,@"internalDate":identifier,
            @"payload":header?@{}:@{@"body":@{@"data":Base64URL(Bytes(@"Synthetic mail"))}}});
    };
    EXPECT([remote sync:90]);EXPECT(metadata==301&&filled==200);
    EXPECT(Num([store one:@"SELECT count(*) AS pending FROM messages WHERE body_pending=1" args:@[]][@"pending"])==101);
    EXPECT([remote sync:90]&&metadata==301&&filled==301);
    EXPECT([store search:@{@"query":@"synthetic",@"limit":@500} account:account[@"id"]].count==301);
}
static void Cloud(NSString *dir){
    MailStore *store=Open(dir);Record account=[store account:@"me@example.test" create:YES];id key=account[@"id"];
    MailRemote *remote=[[MailRemote alloc]initWithStore:store account:account];
    remote.login=@{@"user":@"fixture",@"password":@"unused"};
    __block BOOL seen=NO,changedFolder=NO;
    __block int attempts=0,searches=0;
    remote.transport=^NSData *(NSString *method,NSString *folder,Record headers,NSData *literal,NSInteger *status){
        EXPECT([method isEqual:@"IMAP"]);NSString *cmd=headers[@"command"];*status=200;
        if([cmd hasPrefix:@"LIST"])return Json(@[@{@"line":@"* LIST (\\Inbox) \"/\" \"INBOX\""},@{@"line":@"* LIST () \"/\" \"Family Notes\""}]);
        if([cmd hasPrefix:@"SELECT"])return Json(@[@{@"line":changedFolder?@"* OK [UIDVALIDITY 99]":@"* OK [UIDVALIDITY 77]"},
            @{@"line":@"* 1 EXISTS"},@{@"line":@"* OK [UIDNEXT 43]"},@{@"line":seen?@"* OK [HIGHESTMODSEQ 1235]":@"* OK [HIGHESTMODSEQ 1234]"}]);
        if([cmd hasPrefix:@"UID SEARCH SINCE"])searches++;
        if([cmd hasPrefix:@"UID SEARCH SINCE"])return Json(@[@{@"line":[folder isEqual:@"INBOX"]?@"* SEARCH 42":@"* SEARCH"}]);
        if([cmd hasPrefix:@"UID FETCH 42"]){
            EXPECT([folder isEqual:@"INBOX"]);BOOL raw=[cmd containsString:@"BODY.PEEK[]"];
            if(raw)attempts++;
            NSString *line=seen?@"* 1 FETCH (UID 42 FLAGS (\\Seen))":@"* 1 FETCH (UID 42 FLAGS ())";
            return Json(@[@{@"line":line,@"literal":Base64URL(raw?Wire():Bytes([Header() stringByAppendingString:@"\r\n"]))}]);
        }
        if([cmd isEqual:@"UID STORE 42 +FLAGS.SILENT (\\Seen)"]){seen=YES;return Json(@[]);}
        EXPECT(NO);return nil;
    };
    EXPECT([remote sync:90]&&attempts==1&&searches==2);
    EXPECT([remote sync:90]&&attempts==1&&searches==2);
    NSString *thread=ParseMIME(Wire())[@"thread_id"];
    Record m=[store messages:key thread:thread message:nil].firstObject;
    EXPECT([m[@"labels"] containsObject:@"UNREAD"]);
    EXPECT([String([remote attachment:At(m[@"attachments"],0) message:m]) isEqual:@"attachment"]);
    changedFolder=YES;EXPECT(![remote attachment:At(m[@"attachments"],0) message:m]);changedFolder=NO;
    EXPECT([store change:Change(account,thread,@"",@"UNREAD") queue:YES]);
    EXPECT([remote sync:90]&&seen&&attempts==2&&searches==4);
    EXPECT([[store messages:key thread:thread message:nil].firstObject[@"labels"] isEqual:@[@"INBOX"]]);
    EXPECT([store change:Change(account,thread,@"Folder_Family Notes",@"") queue:NO]);
    EXPECT([[store messages:key thread:thread message:nil].firstObject[@"labels"] containsObject:@"Folder_Family Notes"]);
    EXPECT([store threads:key label:@"Folder_Family Notes" query:@"" limit:10].count==1);
}
static void Shortcuts(NSString *dir){
    MailStore *store=Open(dir);EXPECT([store demo]);
    EXPECT(SaveFile(Join(dir,@"shortcuts.json"),Json(@{@"next":@[@"x"]}),NO));
    EXPECT(SaveFile(Join(dir,@"settings.json"),Json(@{@"show_original":@YES,@"remote_images":@NO}),NO));
    MailHost *host=[[MailHost alloc]initWithStore:store options:@{@"demo":@YES}];
    EXPECT(Flag(host.settings[@"show_original"])&&!Flag(host.settings[@"remote_images"]));
    [host run:41 item:'j' value:@""];EXPECT(host.index==0);
    [host run:41 item:'x' value:@""];EXPECT(host.index==1);
    [host run:41 item:'g' value:@""];[host run:41 item:'s' value:@""];EXPECT([host.label isEqual:@"STARRED"]);
    [host run:41 item:'g' value:@""];[host run:41 item:'i' value:@""];EXPECT([host.label isEqual:@"INBOX"]);
    [host run:41 item:'k'|65536 value:@""];EXPECT(host.focusSearch);
    [host close];
}
int main(int argc,const char **argv){
    @autoreleasepool{
        EXPECT(argc==2&&Flag(NSProcessInfo.processInfo.environment[@"MAIL_DUNE_FIXTURE"]));
        NSString *root=@(argv[1]);EXPECT([root.lastPathComponent hasPrefix:@"tests."]);
        Schema(Join(root,@"schema"));Seed(Join(root,@"cli"));MIME();
        Gmail(Join(root,@"gmail"));HeaderImport(Join(root,@"large"));Cloud(Join(root,@"icloud"));Shortcuts(Join(root,@"keyboard"));
        puts("PASS SQLite v1→v8, FTS, MIME, draft headers, mock Gmail + iCloud, change queues and shortcuts");
    }
    return 0;
}

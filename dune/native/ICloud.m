#import "Mail.h"
#import <curl/curl.h>
#import <poll.h>

// IMAP requires exact literal lengths (message bodies may contain any bytes).
// libcurl establishes and validates TLS. No credentials enter argv or logs.
static NSString *QuotedName(NSString *name){
    if(!name.length||[name rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound)return nil;
    return [NSString stringWithFormat:@"\"%@\"",[[name stringByReplacingOccurrencesOfString:@"\\" withString:@"\\\\"] stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""]];
}
static NSString *Capture(NSString *source,NSString *pattern){
    NSRegularExpression *re=[NSRegularExpression regularExpressionWithPattern:pattern options:NSRegularExpressionCaseInsensitive error:NULL];
    NSTextCheckingResult *m=[re firstMatchInString:source options:0 range:NSMakeRange(0,source.length)];
    return m?[source substringWithRange:[m rangeAtIndex:1]]:@"";
}
static NSString *Role(NSString *name,NSString *flags){
    Record special=@{@"\\sent":@"SENT",@"\\drafts":@"DRAFT",@"\\archive":@"ARCHIVE",@"\\trash":@"TRASH",@"\\junk":@"SPAM"};
    for(NSString *key in special)if([flags.lowercaseString containsString:key])return special[key];
    return @{@"inbox":@"INBOX",@"sent messages":@"SENT",@"sent":@"SENT",@"drafts":@"DRAFT",@"archive":@"ARCHIVE",
        @"deleted messages":@"TRASH",@"trash":@"TRASH",@"junk":@"SPAM",@"spam":@"SPAM"}[name.lowercaseString]?:[@"Folder_" stringByAppendingString:name];
}
static NSString *FolderTitle(NSString *encoded){
    NSMutableString *title=[NSMutableString new];NSScanner *scan=[NSScanner scannerWithString:encoded];scan.charactersToBeSkipped=nil;
    while(!scan.atEnd){
        NSString *token=nil;
        if([scan scanUpToString:@"&" intoString:&token])[title appendString:token];
        if(![scan scanString:@"&" intoString:NULL])break;
        if([scan scanString:@"-" intoString:NULL]){[title appendString:@"&"];continue;}
        if(![scan scanUpToString:@"-" intoString:&token]||![scan scanString:@"-" intoString:NULL])return encoded;
        NSData *data=Decode64([token stringByReplacingOccurrencesOfString:@"," withString:@"/"]);
        NSString *decoded=data?[[NSString alloc]initWithData:data encoding:NSUTF16BigEndianStringEncoding]:nil;
        if(!decoded)return encoded;[title appendString:decoded];
    }
    return title;
}
@interface IMAPConnection : NSObject
@property MailRemote *remote;
@property CURL *tls;
@property curl_socket_t socket;
@property NSMutableData *pending;
@property NSUInteger serial;
@property NSString *folder,*validity,*state;
- (BOOL)open;
- (NSArray *)command:(NSString *)command literal:(NSData *)literal;
- (BOOL)select:(NSString *)folder;
- (Record)folders;
@end
@implementation IMAPConnection
- (void)dealloc{if(_tls)curl_easy_cleanup(_tls);}
- (BOOL)waitFor:(short)events since:(double)start{
    if(_remote.stopped||NSProcessInfo.processInfo.systemUptime-start>45)return NO;
    struct pollfd poller={.fd=_socket,.events=events};int status=poll(&poller,1,100);
    return status>=0||errno==EINTR;
}
- (BOOL)write:(NSData *)data{
    double start=NSProcessInfo.processInfo.systemUptime;size_t at=0;
    while(at<data.length&&!_remote.stopped){
        size_t n=0;CURLcode code=curl_easy_send(_tls,(const char *)data.bytes+at,data.length-at,&n);
        if(code==CURLE_AGAIN&&[self waitFor:POLLOUT since:start])continue;
        if(code!=CURLE_OK||!n)return NO;at+=n;
    }
    return at==data.length;
}
- (NSData *)read:(NSUInteger)length{
    if(length>48*1024*1024)return nil;
    double start=NSProcessInfo.processInfo.systemUptime;
    while(!_remote.stopped){
        NSUInteger count=length;
        if(!length&&_pending.length){
            const char *p=memchr(_pending.bytes,'\n',_pending.length);
            if(p)count=p-(const char *)_pending.bytes+1;
            else if(_pending.length>1024*1024)return nil;
        }
        if(count&&_pending.length>=count){
            NSData *out=[_pending subdataWithRange:NSMakeRange(0,count)];
            [_pending replaceBytesInRange:NSMakeRange(0,count) withBytes:NULL length:0];return out;
        }
        char buffer[32768];size_t n=0;
        CURLcode code=curl_easy_recv(_tls,buffer,sizeof buffer,&n);
        if(code==CURLE_AGAIN&&[self waitFor:POLLIN since:start])continue;
        if(code!=CURLE_OK||!n)return nil;
        [_pending appendBytes:buffer length:n];
    }
    return nil;
}
- (BOOL)open{
    if(_remote.transport)return YES;
    if(_remote.store.fixture||!QuotedName(_remote.login[@"user"])||!QuotedName(_remote.login[@"password"]))return NO;
    _pending=[NSMutableData new];_tls=curl_easy_init();if(!_tls)return NO;
    curl_easy_setopt(_tls,CURLOPT_URL,"https://imap.mail.me.com:993/");
    curl_easy_setopt(_tls,CURLOPT_CONNECT_ONLY,1L);curl_easy_setopt(_tls,CURLOPT_SSL_ENABLE_ALPN,0L);
    curl_easy_setopt(_tls,CURLOPT_CONNECTTIMEOUT,12L);curl_easy_setopt(_tls,CURLOPT_TIMEOUT,20L);
    curl_easy_setopt(_tls,CURLOPT_NOSIGNAL,1L);
    if(curl_easy_perform(_tls)!=CURLE_OK||curl_easy_getinfo(_tls,CURLINFO_ACTIVESOCKET,&_socket)!=CURLE_OK||
       ![String([self read:0]) hasPrefix:@"* OK"]){
        _remote.error=@"Unable to establish a secure iCloud Mail connection.";return NO;
    }
    NSString *cmd=[NSString stringWithFormat:@"LOGIN %@ %@",QuotedName(_remote.login[@"user"]),QuotedName(_remote.login[@"password"])];
    if(![self command:cmd literal:nil])return NO;
    // CONDSTORE support is optional. A basic IMAP server remains usable
    // without a modification sequence, in which case each sync scans it.
    [self command:@"ENABLE CONDSTORE" literal:nil];
    _remote.error=@"";return YES;
}
- (NSArray *)command:(NSString *)command literal:(NSData *)literal{
    if(_remote.stopped||[command rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound)return nil;
    if(_remote.transport){
        NSInteger code=0;
        NSData *reply=_remote.transport(@"IMAP",_folder?:@"",@{@"command":command},literal,&code);
        id data=Parsed(reply);
        if(code!=200||![data isKindOfClass:NSArray.class]){_remote.error=@"IMAP request failed.";return nil;}
        NSMutableArray *rows=[NSMutableArray new];
        for(id obj in data){
            Row item=[Map(obj) mutableCopy];
            if(item[@"literal"])item[@"data"]=Decode64(item[@"literal"]);
            [rows addObject:item];
        }
        return rows;
    }
    if(!_tls||_remote.store.fixture)return nil;
    NSString *tag=[NSString stringWithFormat:@"M%lu",(unsigned long)++_serial];
    if(![self write:Bytes([NSString stringWithFormat:@"%@ %@\r\n",tag,command])])return nil;
    NSMutableArray *rows=[NSMutableArray new];
    for(NSUInteger i=0;i<50000&&!_remote.stopped;i++){
        NSString *line=Trim(String([self read:0]));if(!line.length)break;
        if([line hasPrefix:[tag stringByAppendingString:@" "]]){
            if([line hasPrefix:[tag stringByAppendingString:@" OK"]])return rows;
            _remote.error=@"iCloud Mail declined an operation. Check the app-specific password and folder access.";return nil;
        }
        if([line hasPrefix:@"+"]&&literal){
            if(![self write:literal]||![self write:Bytes(@"\r\n")])break;
            literal=nil;continue;
        }
        NSString *size=Capture(line,@"\\{([0-9]+)\\}$");
        Row item=[@{@"line":line} mutableCopy];
        if(size.length){
            NSData *data=Num(size)?[self read:(NSUInteger)Num(size)]:NSData.data;
            if(!data)break;item[@"data"]=data;
            item[@"line"]=[line stringByAppendingFormat:@" %@",Trim(String([self read:0]))];
        }
        [rows addObject:item];
    }
    _remote.error=@"The iCloud connection ended before the operation completed.";return nil;
}
- (BOOL)select:(NSString *)folder{
    if(!QuotedName(folder))return NO;
    if([_folder isEqual:folder])return YES;
    NSArray *rows=[self command:[@"SELECT " stringByAppendingString:QuotedName(folder)] literal:nil];if(!rows)return NO;
    _validity=nil;_state=nil;
    NSString *next=nil,*seq=nil,*messages=nil;
    for(Record reply in rows){
        NSString *line=Text(reply[@"line"]);
        NSString *n=Capture(line,@"UIDNEXT ([0-9]+)"),*s=Capture(line,@"HIGHESTMODSEQ ([0-9]+)"),*m=Capture(line,@" ([0-9]+) EXISTS");
        if(n.length)next=n;if(s.length)seq=s;if(m.length)messages=m;
        NSString *valid=Capture(Text(reply[@"line"]),@"UIDVALIDITY ([0-9]+)");
        if(valid.length)_validity=valid;
    }
    if(!_validity){_remote.error=@"iCloud did not confirm the folder identity.";return NO;}
    if(next&&seq&&Num(seq)>0&&messages)_state=[NSString stringWithFormat:@"%@:%@:%@:%@",_validity,next,seq,messages];
    _folder=folder;return YES;
}
- (Record)folders{
    NSArray *rows=[self command:@"LIST \"\" \"*\"" literal:nil];if(!rows)return nil;
    Row result=[NSMutableDictionary new];
    for(Record row in rows){
        NSString *line=Text(row[@"line"]),*flags=Capture(line,@"^\\* LIST \\(([^)]*)\\)");
        if(![line.uppercaseString hasPrefix:@"* LIST "]||[flags.lowercaseString containsString:@"\\noselect"])continue;
        NSString *name=Capture(line,@"^\\* LIST \\([^)]*\\) (?:\"[^\"]*\"|NIL) (.*)$");
        if([name hasPrefix:@"\""]&&[name hasSuffix:@"\""]&&name.length>1)name=[name substringWithRange:NSMakeRange(1,name.length-2)];
        name=[[name stringByReplacingOccurrencesOfString:@"\\\"" withString:@"\""] stringByReplacingOccurrencesOfString:@"\\\\" withString:@"\\"];
        if(!QuotedName(name)||[name.lowercaseString isEqual:@"notes"])continue;
        NSString *role=Role(name,flags);if(result[role])role=[@"Folder_" stringByAppendingString:name];
        result[role]=name;
    }
    return result;
}
@end

static NSArray *UIDs(NSArray *rows){
    if(!rows)return nil;
    NSMutableArray *uids=[NSMutableArray new];
    for(Record row in rows){
        NSString *line=Text(row[@"line"]);if(![line hasPrefix:@"* SEARCH"])continue;
        for(NSString *s in Words(line))if(Match(s,@"\\A[0-9]+\\z"))[uids addObject:s];
    }
    return uids;
}
static NSData *Raw(IMAPConnection *c,Record copy){
    if(![c select:copy[@"folder"]]||![c.validity isEqual:copy[@"validity"]])return nil;
    for(Record item in [c command:[NSString stringWithFormat:@"UID FETCH %@ (UID BODY.PEEK[])",copy[@"uid"]] literal:nil])
        if([Capture(Text(item[@"line"]),@"UID ([0-9]+)") isEqual:copy[@"uid"]])return item[@"data"];
    return nil;
}
static BOOL Issue(IMAPConnection *c,NSString *cmd){return [c command:cmd literal:nil]!=nil;}
static BOOL RemoveCopy(IMAPConnection *c,NSString *uid){
    return Issue(c,[NSString stringWithFormat:@"UID STORE %@ +FLAGS.SILENT (\\Deleted)",uid])&&
        Issue(c,[@"UID EXPUNGE " stringByAppendingString:uid]);
}
static BOOL Apply(IMAPConnection *c,Record folders,Record entry,Record change){
    NSArray *add=LabelIDs(change[@"add_labels"]),*remove=LabelIDs(change[@"remove_labels"]);
    for(Record copy in entry[@"copies"]){
        if(![c select:copy[@"folder"]]||![c.validity isEqual:copy[@"validity"]])return NO;
        NSString *uid=copy[@"uid"],*role=copy[@"role"];NSString *move=nil;
        if([change[@"kind"] isEqual:@"trash"])move=@"TRASH";
        else if([change[@"kind"] isEqual:@"untrash"]&&[role isEqual:@"TRASH"])move=Flag(entry[@"own"])?@"SENT":@"INBOX";
        else{
            for(NSString *name in @[@"UNREAD",@"STARRED"]){
                BOOL plus=[add containsObject:name],minus=[remove containsObject:name];if(!plus&&!minus)continue;
                BOOL isRead=[name isEqual:@"UNREAD"];
                if(!Issue(c,[NSString stringWithFormat:@"UID STORE %@ %@FLAGS.SILENT (%@)",uid,(isRead?minus:plus)?@"+":@"-",isRead?@"\\Seen":@"\\Flagged"]))return NO;
            }
            if([remove containsObject:role]&&([role isEqual:@"INBOX"]||[role hasPrefix:@"Folder_"])){
                if([entry[@"copies"] count]>1){if(!RemoveCopy(c,uid))return NO;}
                else move=@"ARCHIVE";
            }
            for(NSString *name in add)if(([name hasPrefix:@"Folder_"]||[name isEqual:@"INBOX"])&&![entry[@"labels"] containsObject:name]){
                NSString *target=QuotedName(folders[name]);if(!target)return NO;
                if([role isEqual:@"ARCHIVE"])move=name;
                else if(copy==[entry[@"copies"] firstObject]&&!Issue(c,[NSString stringWithFormat:@"UID COPY %@ %@",uid,target]))return NO;
            }
        }
        if(move&&![role isEqual:move]){
            NSString *target=QuotedName(folders[move]);if(!target||!Issue(c,[NSString stringWithFormat:@"UID MOVE %@ %@",uid,target]))return NO;
        }
    }
    return YES;
}
static NSString *DateSince(NSUInteger days){
    NSDateFormatter *f=[NSDateFormatter new];f.locale=[NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];f.dateFormat=@"dd-MMM-yyyy";
    return [f stringFromDate:[NSDate dateWithTimeIntervalSinceNow:-86400.0*days]];
}
#import "CloudIndex.h"
static BOOL Append(IMAPConnection *c,NSString *folder,NSString *flags,NSData *bytes){
    if(!QuotedName(folder)||!bytes.length)return NO;
    NSString *cmd=[NSString stringWithFormat:@"APPEND %@ (%@) {%lu}",QuotedName(folder),flags,(unsigned long)bytes.length];
    return [c command:cmd literal:bytes]!=nil;
}
static size_t ReadMIME(char *out,size_t size,size_t count,void *context){
    NSInputStream *input=(__bridge NSInputStream *)context;
    NSInteger n=[input read:(uint8_t *)out maxLength:size*count];return n<0?CURL_READFUNC_ABORT:(size_t)n;
}
@implementation MailRemote (ICloud)
- (IMAPConnection *)imap{
    IMAPConnection *connection=[IMAPConnection new];connection.remote=self;
    return [connection open]?connection:nil;
}
- (BOOL)cloudLogin:(NSString *)email password:(NSString *)password{
    for(NSString *name in @[[email componentsSeparatedByString:@"@"].firstObject,email]){
        self.login=@{@"user":name,@"password":password};
        if([self imap]){self.error=@"";return YES;}
    }
    self.login=nil;return NO;
}
- (BOOL)cloudSync:(NSUInteger)days{
    IMAPConnection *connection=[self imap];Record folders=[connection folders];if(!folders.count)return NO;
    id account=self.account[@"id"];NSString *email=self.account[@"email"];
    MailStore *store=self.store;
    if(self.progress)self.progress(@"Reading iCloud folders");
    Record entries=Listing(connection,folders,days,email,NO);if(!entries)return NO;
    NSArray *pending=[store rows:@"SELECT * FROM pending_changes WHERE account_id=? ORDER BY id" args:@[account]];
    for(Record change in pending){
        BOOL found=NO;
        for(Record entry in entries.allValues)if([entry[@"thread_id"] isEqual:change[@"thread_id"]]){
            if(!Apply(connection,folders,entry,change))return NO;
            found=YES;
        }
        if(!found)continue;
        if(![store execute:@"DELETE FROM pending_changes WHERE id=?" args:@[change[@"id"]]])return NO;
        entries=Listing(connection,folders,days,email,YES);if(!entries)return NO;
    }
    for(NSString *role in folders){
        if([role isEqual:@"ARCHIVE"])continue;
        BOOL custom=[role hasPrefix:@"Folder_"];
        if(![store execute:@"INSERT OR REPLACE INTO labels VALUES(?,?,?,?)" args:@[account,role,custom?FolderTitle(folders[role]):role,custom?@"user":@"system"]])return NO;
    }
    NSUInteger n=0;
    for(NSString *identifier in entries)@autoreleasepool{
        if(self.stopped)return NO;
        if(self.progress)self.progress([NSString stringWithFormat:@"Updating iCloud %lu of %lu",(unsigned long)++n,(unsigned long)entries.count]);
        Record entry=entries[identifier];NSArray *labels=[entry[@"labels"] array];
        Record copy=[entry[@"copies"] firstObject];
        Record saved=[store one:@"SELECT id,body_pending,internal_date FROM messages WHERE account_id=? AND gmail_id=?" args:@[account,identifier]];
        NSNumber *date=entry[@"internal_date"];
        if(saved&&!Flag(saved[@"body_pending"])){
            if(![store relabel:account message:identifier labels:labels])return NO;
            // Repair earlier imports without downloading their MIME again.
            if(date&&![date isEqual:saved[@"internal_date"]]&&
               ![store execute:@"UPDATE messages SET internal_date=? WHERE id=?" args:@[date,saved[@"id"]]])return NO;
            NSString *prefix=[NSString stringWithFormat:@"%@:%@:",copy[@"validity"],copy[@"uid"]];
            if(![store execute:@"UPDATE attachments SET gmail_attachment_id=?1||part_id||'@'||?2 "
                "WHERE message_id=?3 AND gmail_attachment_id IS NOT (?1||part_id||'@'||?2)"
                args:@[prefix,copy[@"folder"],saved[@"id"]]])return NO;
            continue;
        }
        Row message=[ParseMIME(Raw(connection,copy)) mutableCopy];if(!message)return NO;
        message[@"gmail_id"]=identifier;message[@"thread_id"]=entry[@"thread_id"];message[@"labels"]=labels;
        message[@"internal_date"]=date?:saved[@"internal_date"]?:message[@"internal_date"];
        for(Row item in message[@"attachments"])item[@"gmail_attachment_id"]=[NSString stringWithFormat:@"%@:%@:%@@%@",copy[@"validity"],copy[@"uid"],item[@"part_id"],copy[@"folder"]];
        if(![store save:message account:account])return NO;
    }
    return [store transaction:^BOOL{
        for(Record change in [store rows:@"SELECT * FROM pending_changes WHERE account_id=? ORDER BY id" args:@[account]])
            if(![store change:change queue:NO])return NO;
        return [store execute:@"UPDATE accounts SET history_id='icloud',synced_at=? WHERE id=?" args:@[Now(),account]];
    }];
}
- (NSString *)cloudDraft:(Record)draft replace:(NSString *)prior{
    IMAPConnection *c=[self imap];Record folders=[c folders];if(!folders[@"DRAFT"])return nil;
    Row copy=[draft mutableCopy];NSString *key=[NSString stringWithFormat:@"<%@@mail.local>",NSUUID.UUID.UUIDString];
    copy[@"messageID"]=key;NSString *error=nil;NSData *bytes=Compose(copy,self.account[@"email"],YES,&error);
    if(!bytes){self.error=error;return nil;}
    if(!Append(c,folders[@"DRAFT"],@"\\Draft \\Seen",bytes))return nil;
    if(prior.length)[self cloudDiscard:prior];
    return key;
}
- (BOOL)cloudDiscard:(NSString *)key{
    if(!QuotedName(key))return NO;
    IMAPConnection *c=[self imap];NSString *drafts=[c folders][@"DRAFT"];if(![c select:drafts])return NO;
    NSArray *ids=UIDs([c command:[@"UID SEARCH HEADER Message-ID " stringByAppendingString:QuotedName(key)] literal:nil]);
    for(NSString *uid in ids)if(!RemoveCopy(c,uid))return NO;
    return ids!=nil;
}
- (NSData *)cloudAttachment:(Record)item{
    NSString *ref=Text(item[@"gmail_attachment_id"]);NSRange sep=[ref rangeOfString:@"@"];
    if(sep.location==NSNotFound)return nil;
    NSArray *fields=[[ref substringToIndex:sep.location] componentsSeparatedByString:@":"];
    if(fields.count!=3||!Match(fields[0],@"^[0-9]+$")||!Match(fields[1],@"^[0-9]+$"))return nil;
    NSData *raw=Raw([self imap],@{@"validity":fields[0],@"uid":fields[1],@"folder":[ref substringFromIndex:sep.location+1]});
    for(Record attachment in ParseMIME(raw)[@"attachments"])if([attachment[@"part_id"] isEqual:fields[2]])return attachment[@"data"];
    return nil;
}
- (BOOL)cloudSend:(Record)draft draftID:(NSString *)identifier{
    if(self.store.fixture||self.stopped)return NO;
    NSString *email=self.account[@"email"];Row copy=[draft mutableCopy];copy[@"messageID"]=identifier;
    NSString *error=nil;NSData *data=Compose(copy,email,NO,&error);if(!data){self.error=error;return NO;}
    CURL *smtp=curl_easy_init();if(!smtp)return NO;
    NSInputStream *stream=[NSInputStream inputStreamWithData:data];[stream open];
    struct curl_slist *recipients=NULL;
    for(NSString *key in @[@"to",@"cc",@"bcc"])for(NSString *raw in Addresses(copy[key]))
        if(Trim(raw).length)recipients=curl_slist_append(recipients,Address(raw).UTF8String);
    curl_easy_setopt(smtp,CURLOPT_URL,"smtp://smtp.mail.me.com:587");curl_easy_setopt(smtp,CURLOPT_USE_SSL,(long)CURLUSESSL_ALL);
    curl_easy_setopt(smtp,CURLOPT_USERNAME,email.UTF8String);curl_easy_setopt(smtp,CURLOPT_PASSWORD,Text(self.login[@"password"]).UTF8String);
    curl_easy_setopt(smtp,CURLOPT_MAIL_FROM,email.UTF8String);curl_easy_setopt(smtp,CURLOPT_MAIL_RCPT,recipients);
    curl_easy_setopt(smtp,CURLOPT_READFUNCTION,ReadMIME);curl_easy_setopt(smtp,CURLOPT_READDATA,(__bridge void *)stream);
    curl_easy_setopt(smtp,CURLOPT_UPLOAD,1L);curl_easy_setopt(smtp,CURLOPT_TIMEOUT,90L);curl_easy_setopt(smtp,CURLOPT_NOSIGNAL,1L);
    CURLcode code=curl_easy_perform(smtp);curl_easy_cleanup(smtp);curl_slist_free_all(recipients);[stream close];
    if(code!=CURLE_OK){self.error=@"Could not confirm SMTP delivery. Check Sent before trying again.";return NO;}
    // Delivery has happened. A filing failure must never trigger a resend.
    IMAPConnection *c=[self imap];Append(c,[c folders][@"SENT"],@"\\Seen",data);[self cloudDiscard:identifier];
    return YES;
}
@end

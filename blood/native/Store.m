#import "Mail.h"
#import "Schema.h"
#import <ImageIO/ImageIO.h>
#import <zlib.h>

NSData *ReadFile(NSString *path,NSUInteger limit){
    if(!path.length||[path containsString:@"\0"])return nil;
    int fd=open(path.fileSystemRepresentation,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
    if(fd<0)return nil;
    struct stat st;
    if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_size<=0||(uint64_t)st.st_size>limit){close(fd);return nil;}
    NSMutableData *bytes=[NSMutableData dataWithLength:st.st_size];size_t at=0;
    while(at<bytes.length){
        ssize_t n=read(fd,(char *)bytes.mutableBytes+at,bytes.length-at);
        if(n<0&&errno==EINTR)continue;
        if(n<=0)break;
        at+=n;
    }
    close(fd);return at==bytes.length?bytes:nil;
}
BOOL SaveFile(NSString *path,NSData *data,BOOL replace){
    if(!path.length||!data||[path containsString:@"\0"])return NO;
    NSString *temp=Join(path.stringByDeletingLastPathComponent,[@".mail-" stringByAppendingString:NSUUID.UUID.UUIDString]);
    int fd=open(temp.fileSystemRepresentation,O_CREAT|O_EXCL|O_WRONLY|O_CLOEXEC,0600);
    if(fd<0)return NO;
    size_t at=0;
    while(at<data.length){
        ssize_t n=write(fd,(const char *)data.bytes+at,data.length-at);
        if(n<0&&errno==EINTR)continue;
        if(n<=0)break;
        at+=n;
    }
    BOOL ok=at==data.length&&!fsync(fd);close(fd);
    if(ok)ok=!renamex_np(temp.fileSystemRepresentation,path.fileSystemRepresentation,replace?0:RENAME_EXCL);
    if(!ok)unlink(temp.fileSystemRepresentation);
    return ok;
}
BOOL Folder(NSString *path){
    struct stat st;
    if(!path.length||[path containsString:@"\0"]||
       ![NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions:@0700} error:NULL])return NO;
    return !lstat(path.fileSystemRepresentation,&st)&&S_ISDIR(st.st_mode);
}
NSString *Photo(NSString *root,NSString *email,BOOL custom){
    NSString *name=[email.lowercaseString stringByReplacingOccurrencesOfString:@"[^a-z0-9@._+\\-]" withString:@"_" options:NSRegularExpressionSearch range:NSMakeRange(0,email.length)];
    return Join(Join(root,@"photos"),[name stringByAppendingString:custom?@".chosen.png":@""]);
}
BOOL SetPhoto(NSString *root,NSString *email,NSData *data,BOOL custom){
    if(!data.length||data.length>24*1024*1024||!Folder(Join(root,@"photos")))return NO;
    CGImageSourceRef input=CGImageSourceCreateWithData((__bridge CFDataRef)data,NULL);
    if(!input)return NO;
    NSDictionary *options=@{(__bridge id)kCGImageSourceCreateThumbnailFromImageAlways:@YES,
        (__bridge id)kCGImageSourceCreateThumbnailWithTransform:@YES,(__bridge id)kCGImageSourceThumbnailMaxPixelSize:@1024};
    CGImageRef thumb=CGImageSourceCreateThumbnailAtIndex(input,0,(__bridge CFDictionaryRef)options);CFRelease(input);
    if(!thumb)return NO;
    CGFloat w=CGImageGetWidth(thumb),h=CGImageGetHeight(thumb),side=MIN(w,h);
    CGImageRef cropped=CGImageCreateWithImageInRect(thumb,CGRectMake((w-side)/2,(h-side)/2,side,side));CGImageRelease(thumb);
    if(!cropped)return NO;
    NSMutableData *png=[NSMutableData new];
    CGImageDestinationRef dst=CGImageDestinationCreateWithData((__bridge CFMutableDataRef)png,CFSTR("public.png"),1,NULL);
    BOOL ok=NO;
    if(dst){CGImageDestinationAddImage(dst,cropped,NULL);ok=CGImageDestinationFinalize(dst);CFRelease(dst);}
    CGImageRelease(cropped);
    return ok&&SaveFile(Photo(root,email,custom),png,YES);
}
NSString *ISO(id millis){
    if(!Num(millis))return nil;
    NSISO8601DateFormatter *f=[NSISO8601DateFormatter new];f.timeZone=NSTimeZone.localTimeZone;
    return [f stringFromDate:[NSDate dateWithTimeIntervalSince1970:Num(millis)/1000.0]];
}
NSString *DateLabel(id millis,BOOL full){
    static NSDateFormatter *small,*today,*large;static dispatch_once_t once;
    dispatch_once(&once,^{
        small=[NSDateFormatter new];small.dateFormat=@"MMM d";
        today=[NSDateFormatter new];today.dateFormat=@"HH:mm";
        large=[NSDateFormatter new];large.dateFormat=@"MMM d, yyyy  HH:mm";
    });
    NSDate *date=[NSDate dateWithTimeIntervalSince1970:Num(millis)/1000.0];
    return [(full?large:[NSCalendar.currentCalendar isDateInToday:date]?today:small) stringFromDate:date];
}
static NSData *Deflate(NSData *input,BOOL pack){
    if(!input.length||input.length>64*1024*1024)return nil;
    z_stream z={0};
    int code=pack?deflateInit2(&z,Z_DEFAULT_COMPRESSION,Z_DEFLATED,-MAX_WBITS,8,Z_DEFAULT_STRATEGY):inflateInit2(&z,-MAX_WBITS);
    if(code!=Z_OK)return nil;
    z.next_in=(Bytef *)input.bytes;z.avail_in=(uInt)input.length;
    NSMutableData *output=[NSMutableData new];Bytef buf[32768];
    while(code==Z_OK&&output.length<64*1024*1024){
        z.next_out=buf;z.avail_out=sizeof buf;code=pack?deflate(&z,Z_FINISH):inflate(&z,Z_NO_FLUSH);
        [output appendBytes:buf length:sizeof(buf)-z.avail_out];
    }
    if(pack)deflateEnd(&z);else inflateEnd(&z);
    return code==Z_STREAM_END?output:nil;
}
static NSString *FTS(NSString *text){
    NSMutableArray *parts=[NSMutableArray new];
    for(NSString *term in Words(text)){
        if([term rangeOfCharacterFromSet:NSCharacterSet.alphanumericCharacterSet].location==NSNotFound)continue;
        [parts addObject:[NSString stringWithFormat:@"\"%@\"%@",[term stringByReplacingOccurrencesOfString:@"\"" withString:@"\"\""],term.length>1?@"*":@""]];
    }
    return [parts componentsJoinedByString:@" "];
}
static NSNumber *Day(NSString *s){
    if(!Match(s,@"\\A[0-9]{4}-[0-9]{2}-[0-9]{2}\\z"))return nil;
    NSDateFormatter *f=[NSDateFormatter new];f.locale=[NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];f.dateFormat=@"yyyy-MM-dd";f.lenient=NO;
    NSDate *d=[f dateFromString:s];return d?@((int64_t)(d.timeIntervalSince1970*1000)):nil;
}

@implementation MailStore
- (instancetype)initAt:(NSString *)folder readOnly:(BOOL)readOnly fixture:(BOOL)fixture{
    if(!(self=[super init]))return nil;
    _root=folder;_fixture=fixture;_readOnly=readOnly;_error=@"";
    if(!readOnly&&!Folder(folder)){_error=@"Unable to create the mail folder.";return self;}
    NSString *file=Join(folder,@"mail.sqlite3");
    int flags=(readOnly?SQLITE_OPEN_READONLY:SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE)|SQLITE_OPEN_NOFOLLOW|SQLITE_OPEN_FULLMUTEX;
    if(sqlite3_open_v2(file.fileSystemRepresentation,&_db,flags,NULL)!=SQLITE_OK){
        _error=@"Could not open mail.sqlite3. Set up the mailbox first.";sqlite3_close(_db);_db=NULL;return self;
    }
    sqlite3_busy_timeout(_db,3000);
    sqlite3_exec(_db,"PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;",NULL,NULL,NULL);
    int64_t current=Num([self one:@"PRAGMA user_version" args:@[]][@"user_version"]);
    int64_t latest=sizeof migrations/sizeof migrations[0];
    if(current>latest||current<0||(readOnly&&current!=latest)){_error=@"This mail database requires a compatible version of Mail.";return self;}
    if(!readOnly){
        chmod(file.fileSystemRepresentation,0600);
        sqlite3_exec(_db,"PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;",NULL,NULL,NULL);
        for(int64_t i=current;i<latest;i++){
            if(![self transaction:^BOOL{
                if(sqlite3_exec(self.db,migrations[i],NULL,NULL,NULL)!=SQLITE_OK)return NO;
                return [self execute:[NSString stringWithFormat:@"PRAGMA user_version=%lld",i+1] args:@[]];
            }]){_error=@"Could not upgrade the mail database. The current migration was rolled back.";return self;}
        }
        if([self one:@"SELECT name FROM sqlite_master WHERE name='body_refresh'" args:@[]]){
            // A schema-5 refresh may have been interrupted after the SQL
            // migrations reached version 8. Commit text, links and dequeue
            // together so a failed batch remains available on the next open.
            __block BOOL done=NO;
            while(!done)@autoreleasepool{
                if(![self transaction:^BOOL{
                    NSArray *rows=[self rows:@"SELECT r.message_id, m.body_text, b.html FROM body_refresh r LEFT JOIN messages m ON m.id=r.message_id LEFT JOIN message_bodies b ON b.message_id=r.message_id LIMIT 50" args:@[]];
                    if(!rows)return NO;
                    if(!rows.count){
                        done=YES;
                        return [self execute:@"DROP TABLE body_refresh" args:@[]];
                    }
                    for(Record row in rows)@autoreleasepool{
                        id key=row[@"message_id"],value=row[@"html"];
                        NSString *html=[value isKindOfClass:NSData.class]?String(Deflate(value,NO)):Text(value);
                        if([value isKindOfClass:NSString.class]&&html.length){
                            NSData *compressed=Deflate(Bytes(html),YES);
                            if(compressed&&![self execute:@"UPDATE message_bodies SET html=? WHERE message_id=?" args:@[compressed,key]])return NO;
                        }
                        if(html.length&&row[@"body_text"]){
                            NSString *old=row[@"body_text"],*text=Trim(old).length?old:BodyText(html);
                            NSString *links=EncodedBodyLinks(text,html);
                            if((links.length||![text isEqual:old])&&![self execute:@"UPDATE messages SET body_text=?, body_links=? WHERE id=?"
                                args:@[text,links?:NSNull.null,key]])return NO;
                        }
                        if(![self execute:@"DELETE FROM body_refresh WHERE message_id=?" args:@[key]])return NO;
                    }
                    return YES;
                }])return self;
            }
        }
    }
    return self;
}
- (void)dealloc{if(_db)sqlite3_close_v2(_db);}
- (NSArray *)rows:(NSString *)sql args:(NSArray *)args{
    sqlite3_stmt *stmt=NULL;NSMutableArray *result=[NSMutableArray new];
    if(!_db)return nil;
    int status=sqlite3_prepare_v2(_db,sql.UTF8String,-1,&stmt,NULL);
    int pos=1;
    for(id value in args){
        if(status!=SQLITE_OK)break;
        if(value==NSNull.null)status=sqlite3_bind_null(stmt,pos++);
        else if([value isKindOfClass:NSNumber.class])status=sqlite3_bind_int64(stmt,pos++,[value longLongValue]);
        else if([value isKindOfClass:NSData.class])status=sqlite3_bind_blob(stmt,pos++,[value bytes],(int)[value length],SQLITE_TRANSIENT);
        else status=sqlite3_bind_text(stmt,pos++,Text(value).UTF8String,-1,SQLITE_TRANSIENT);
    }
    if(status==SQLITE_OK)while((status=sqlite3_step(stmt))==SQLITE_ROW){
        Row row=[NSMutableDictionary new];
        for(int col=0;col<sqlite3_column_count(stmt);col++){
            id value=nil;
            switch(sqlite3_column_type(stmt,col)){
                case SQLITE_INTEGER:value=@(sqlite3_column_int64(stmt,col));break;
                case SQLITE_BLOB:value=[NSData dataWithBytes:sqlite3_column_blob(stmt,col) length:sqlite3_column_bytes(stmt,col)];break;
                case SQLITE_TEXT:value=[NSString stringWithUTF8String:(const char *)sqlite3_column_text(stmt,col)]?:@"";break;
            }
            if(value)row[@(sqlite3_column_name(stmt,col))]=value;
        }
        [result addObject:row];
    }
    sqlite3_finalize(stmt);
    if(status!=SQLITE_DONE){_error=[NSString stringWithFormat:@"Mail database error (%d).",status];return nil;}
    return result;
}
- (Record)one:(NSString *)sql args:(NSArray *)args{return [self rows:sql args:args].firstObject;}
- (BOOL)execute:(NSString *)sql args:(NSArray *)args{return [self rows:sql args:args]!=nil;}
- (BOOL)transaction:(BOOL (^)(void))block{
    if(!_db||_readOnly)return NO;
    if(!sqlite3_get_autocommit(_db))return block();
    if(![self execute:@"BEGIN IMMEDIATE" args:@[]])return NO;
    if(block()&&[self execute:@"COMMIT" args:@[]])return YES;
    [self execute:@"ROLLBACK" args:@[]];return NO;
}
- (NSArray *)accounts{return [self rows:@"SELECT * FROM accounts ORDER BY id" args:@[]];}
- (Record)account:(NSString *)email create:(BOOL)create{
    if(create&&ValidAddress(email)&&![self execute:@"INSERT OR IGNORE INTO accounts(email) VALUES(?)" args:@[email]])return nil;
    return [self one:@"SELECT * FROM accounts WHERE email=? COLLATE NOCASE" args:@[email]];
}
- (NSArray *)labels:(id)account{
    return [self rows:@"SELECT id,name,kind AS type FROM labels WHERE account_id=? ORDER BY kind,name COLLATE NOCASE" args:@[account]];
}
- (NSArray *)search:(Record)p account:(id)account{
    NSString *query=Trim(p[@"query"]),*expr=FTS(query),*label=Trim(p[@"label"]),*from=Trim(p[@"from"]);
    NSNumber *since=Day(Text(p[@"since"])),*before=Day(Text(p[@"before"]));
    if((query.length&&!expr.length)||(p[@"since"]&&!since)||(p[@"before"]&&!before)){
        _error=@"Use words or numbers and dates in YYYY-MM-DD format.";return nil;
    }
    int64_t limit=p[@"limit"]?Num(p[@"limit"]):20,offset=Num(p[@"offset"]);
    if(limit<1||limit>500||offset<0||offset>UINT32_MAX){_error=@"Invalid limit or offset.";return nil;}
    if(label.length){
        Record found=[self one:@"SELECT id FROM labels WHERE account_id=?1 AND (id=?2 COLLATE NOCASE OR name=?2 COLLATE NOCASE) LIMIT 1" args:@[account,label]];
        label=Or(found[@"id"],label.uppercaseString);
        if(!found&&![@[@"INBOX",@"SENT",@"DRAFT",@"STARRED",@"UNREAD",@"TRASH",@"SPAM",@"IMPORTANT"] containsObject:label]){
            _error=@"Unknown label.";return nil;
        }
    }
    NSString *fields=@"m.gmail_id,m.thread_id,m.internal_date,m.from_name,m.from_addr,m.subject,"
        "(SELECT group_concat(label_id,char(31)) FROM message_labels l WHERE l.message_id=m.id) AS labels,";
    NSString *source=expr.length?@"snippet(message_search,5,'«','»','…',16) AS excerpt FROM message_search JOIN messages m ON m.id=message_search.rowid WHERE message_search MATCH ?1":
        @"m.snippet AS excerpt FROM messages m WHERE ?1 IS NULL";
    NSString *sort=expr.length&&![p[@"order"] isEqual:@"newest"]?@"bm25(message_search,8,4,4,2,1,1),":@"";
    NSString *sql=[NSString stringWithFormat:@"SELECT %@%@ AND m.account_id=?2 "
        "AND (?3='' OR instr(lower(m.from_name),lower(?3)) OR instr(lower(m.from_addr),lower(?3))) "
        "AND (?4='' OR EXISTS(SELECT 1 FROM message_labels l WHERE l.message_id=m.id AND l.label_id=?4)) "
        "AND (?5 IS NULL OR m.internal_date>=?5) AND (?6 IS NULL OR m.internal_date<?6) "
        "AND (?4 IN ('TRASH','SPAM') OR NOT EXISTS(SELECT 1 FROM message_labels h WHERE h.message_id=m.id AND h.label_id IN ('TRASH','SPAM'))) "
        "ORDER BY %@m.internal_date DESC,m.id DESC LIMIT ?7 OFFSET ?8",fields,source,sort];
    return [self rows:sql args:@[expr.length?expr:NSNull.null,account,from,label,since?:NSNull.null,before?:NSNull.null,@(limit),@(offset)]];
}
- (NSArray *)threads:(id)account label:(NSString *)label query:(NSString *)query limit:(NSUInteger)limit{
    NSString *expr=FTS(Trim(query));if(Trim(query).length&&!expr.length)return @[];
    NSString *source=expr.length?@"message_search JOIN messages t ON t.id=message_search.rowid WHERE message_search MATCH ?1":@"messages t WHERE ?1 IS NULL";
    NSString *sql=[NSString stringWithFormat:@"WITH matched AS (SELECT t.account_id,t.thread_id,max(t.internal_date) AS latest FROM %@ "
        "AND (?2 IS NULL OR t.account_id=?2) AND (?3='' OR EXISTS(SELECT 1 FROM message_labels l WHERE l.message_id=t.id AND l.label_id=?3)) "
        "AND (?3 IN ('TRASH','SPAM') OR NOT EXISTS(SELECT 1 FROM message_labels h WHERE h.message_id=t.id AND h.label_id IN ('TRASH','SPAM'))) "
        "GROUP BY t.account_id,t.thread_id ORDER BY latest DESC LIMIT ?4) "
        "SELECT m.account_id,m.thread_id,m.subject,m.from_name,m.from_addr,m.internal_date,m.snippet,a.email,"
        "(SELECT group_concat(label_id,char(31)) FROM message_labels l WHERE l.message_id=m.id) AS labels "
        "FROM matched x JOIN messages m ON m.account_id=x.account_id AND m.thread_id=x.thread_id "
        "JOIN accounts a ON a.id=m.account_id ORDER BY x.latest DESC,x.account_id,x.thread_id,m.internal_date,m.id",source];
    NSArray *rows=[self rows:sql args:@[expr.length?expr:NSNull.null,account?:NSNull.null,label?:@"",@(limit)]];
    NSMutableArray *threads=[NSMutableArray new];Row current=nil;NSMutableOrderedSet *labels=nil,*authors=nil;
    for(Record row in rows){
        if(![current[@"thread_id"] isEqual:row[@"thread_id"]]||![current[@"account_id"] isEqual:row[@"account_id"]]){
            current=[row mutableCopy];[threads addObject:current];current[@"count"]=@0;
            labels=[NSMutableOrderedSet new];authors=[NSMutableOrderedSet new];
        }
        NSString *name=Or(row[@"from_name"],[Text(row[@"from_addr"]) componentsSeparatedByString:@"@"].firstObject);
        [authors addObject:[Text(row[@"from_addr"]).lowercaseString isEqual:Text(row[@"email"]).lowercaseString]?@"me":name];
        [labels addObjectsFromArray:[Text(row[@"labels"]) length]?[Text(row[@"labels"]) componentsSeparatedByString:@"\x1f"]:@[]];
        current[@"labels"]=labels.array;current[@"sender"]=[authors.array componentsJoinedByString:@", "];
        current[@"count"]=@(Num(current[@"count"])+1);current[@"internal_date"]=row[@"internal_date"];current[@"snippet"]=row[@"snippet"];
    }
    return threads;
}
- (NSArray *)messages:(id)account thread:(NSString *)thread message:(NSString *)message{
    if(!account||(!thread.length&&!message.length))return @[];
    NSString *column=thread.length?@"thread_id":@"gmail_id";
    NSString *sql=[NSString stringWithFormat:@"SELECT m.*,EXISTS(SELECT 1 FROM message_bodies b WHERE b.message_id=m.id) AS html,"
        "(SELECT group_concat(label_id,char(31)) FROM message_labels l WHERE l.message_id=m.id) AS labels "
        "FROM messages m WHERE account_id=? AND %@=? ORDER BY internal_date,id",column];
    NSArray *rows=[self rows:sql args:@[account,thread.length?thread:message]];
    for(Row row in rows){
        row[@"labels"]=[Text(row[@"labels"]) length]?[Text(row[@"labels"]) componentsSeparatedByString:@"\x1f"]:@[];
        row[@"attachments"]=[self rows:@"SELECT * FROM attachments WHERE message_id=? ORDER BY part_id" args:@[row[@"id"]]];
    }
    return rows;
}
- (NSString *)html:(id)rowID{
    id data=[self one:@"SELECT html FROM message_bodies WHERE message_id=?" args:@[rowID]][@"html"];
    return [data isKindOfClass:NSData.class]?String(Deflate(data,NO)):Text(data);
}
- (BOOL)relabel:(id)account message:(NSString *)gmailID labels:(NSArray *)labels{
    return [self transaction:^BOOL{
        id row=[self one:@"SELECT id FROM messages WHERE account_id=? AND gmail_id=?" args:@[account,gmailID]][@"id"];
        if(!row)return YES;
        if(![self execute:@"DELETE FROM message_labels WHERE message_id=?" args:@[row]])return NO;
        for(id key in labels)if(Text(key).length&&![self execute:@"INSERT OR IGNORE INTO message_labels VALUES(?,?)" args:@[row,key]])return NO;
        return YES;
    }];
}
- (BOOL)save:(Record)m account:(id)account{
    if(!Text(m[@"gmail_id"]).length||!Text(m[@"thread_id"]).length||!account)return NO;
    return [self transaction:^BOOL{
        NSString *sql=@"INSERT INTO messages(account_id,gmail_id,thread_id,internal_date,subject,from_name,from_addr,to_addrs,cc_addrs,"
            "snippet,body_text,message_id_header,in_reply_to,references_header,size_estimate,body_pending,body_links,list_unsubscribe,unsubscribe_one_click)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,gmail_id) DO UPDATE SET "
            "thread_id=excluded.thread_id,internal_date=excluded.internal_date,subject=excluded.subject,from_name=excluded.from_name,"
            "from_addr=excluded.from_addr,to_addrs=excluded.to_addrs,cc_addrs=excluded.cc_addrs,snippet=excluded.snippet,body_text=excluded.body_text,"
            "message_id_header=excluded.message_id_header,in_reply_to=excluded.in_reply_to,references_header=excluded.references_header,"
            "size_estimate=excluded.size_estimate,body_pending=excluded.body_pending,body_links=excluded.body_links,"
            "list_unsubscribe=excluded.list_unsubscribe,unsubscribe_one_click=excluded.unsubscribe_one_click RETURNING id";
        NSArray *args=@[account,m[@"gmail_id"],m[@"thread_id"],m[@"internal_date"]?:Now(),Text(m[@"subject"]),Text(m[@"from_name"]),
            Text(m[@"from_addr"]),Text(m[@"to_addrs"]),Text(m[@"cc_addrs"]),Text(m[@"snippet"]),Text(m[@"body_text"]),
            m[@"message_id_header"]?:NSNull.null,m[@"in_reply_to"]?:NSNull.null,m[@"references_header"]?:NSNull.null,
            @(Num(m[@"size_estimate"])),@(Flag(m[@"body_pending"])),m[@"body_links"]?:NSNull.null,
            m[@"list_unsubscribe"]?:NSNull.null,@(Flag(m[@"unsubscribe_one_click"]))];
        id row=[self one:sql args:args][@"id"];if(!row)return NO;
        for(NSString *table in @[@"attachments",@"inline_images",@"message_bodies"])
            if(![self execute:[NSString stringWithFormat:@"DELETE FROM %@ WHERE message_id=?",table] args:@[row]])return NO;
        if(Text(m[@"body_html"]).length){
            NSData *html=Deflate(Bytes(m[@"body_html"]),YES);
            if(!html||![self execute:@"INSERT INTO message_bodies VALUES(?,?)" args:@[row,html]])return NO;
        }
        for(Record a in List(m[@"attachments"])){
            if(![self execute:@"INSERT OR REPLACE INTO attachments(message_id,part_id,filename,mime_type,size,gmail_attachment_id,shown_in_html) VALUES(?,?,?,?,?,?,?)"
                args:@[row,Text(a[@"part_id"]),Text(a[@"filename"]),Text(a[@"mime_type"]),@(Num(a[@"size"])),a[@"gmail_attachment_id"]?:NSNull.null,@(Flag(a[@"shown_in_html"]))]])return NO;
            if(a[@"data"]&&Text(a[@"content_id"]).length&&
               ![self execute:@"INSERT OR REPLACE INTO inline_images VALUES(?,?,?,?)" args:@[row,a[@"content_id"],a[@"mime_type"],a[@"data"]]])return NO;
        }
        return [self relabel:account message:m[@"gmail_id"] labels:List(m[@"labels"])];
    }];
}
- (BOOL)change:(Record)action queue:(BOOL)queue{
    id account=action[@"account_id"];NSString *thread=Text(action[@"thread_id"]),*kind=Or(action[@"kind"],@"labels");
    NSString *add=Text(action[@"add_labels"]),*remove=Text(action[@"remove_labels"]);
    if(!account||!thread.length)return NO;
    if([kind isEqual:@"trash"]){add=@"TRASH";remove=@"INBOX";}
    if([kind isEqual:@"untrash"]){add=@"";remove=@"TRASH";}
    return [self transaction:^BOOL{
        for(NSString *key in LabelIDs(remove))if(![self execute:@"DELETE FROM message_labels WHERE label_id=? AND message_id IN "
            "(SELECT id FROM messages WHERE account_id=? AND thread_id=?)" args:@[key,account,thread]])return NO;
        for(NSString *key in LabelIDs(add))if(![self execute:@"INSERT OR IGNORE INTO message_labels SELECT id,? FROM messages WHERE account_id=? AND thread_id=?"
            args:@[key,account,thread]])return NO;
        return !queue||[self execute:@"INSERT INTO pending_changes(account_id,thread_id,kind,add_labels,remove_labels,created_at) VALUES(?,?,?,?,?,?)"
            args:@[account,thread,kind,add,remove,Now()]];
    }];
}
- (BOOL)demo{
    if(!_fixture||self.accounts.count)return NO;
    return [self transaction:^BOOL{
        NSArray *subjects=@[@"Saturday by the sea",@"Your train to Lisbon",@"June reading list",@"Dinner at seven?",@"The winter exhibition",
            @"New studio floor plan",@"Lunch on Thursday",@"Watering the garden",@"Your weekly digest",@"Coffee notes",@"An idea for the workshop",
            @"Folding map proofs",@"Open rehearsal",@"Sketchbook pickup",@"Garden club",@"The last box"];
        NSArray *names=@[@"Nora Reed",@"Rail and Air",@"Cam Patel",@"Sofia Lee",@"River Gallery",@"Noah Fox",@"Alex Park",@"Lea Brown"];
        for(NSInteger i=0;i<2;i++){
            NSString *email=i?@"home@example.test":@"sam@example.test";
            id account=[self account:email create:YES][@"id"];if(!account)return NO;
            for(NSString *key in @[@"INBOX",@"UNREAD",@"STARRED",@"DRAFT",@"SENT",@"TRASH",@"SPAM",@"Label_7"])
                if(![self execute:@"INSERT INTO labels VALUES(?,?,?,?)" args:@[account,key,[key isEqual:@"Label_7"]?@"Travel":key,[key isEqual:@"Label_7"]?@"user":@"system"]])return NO;
            for(NSUInteger n=i;n<subjects.count;n+=2){
                NSString *thread=[NSString stringWithFormat:@"t%lu",(unsigned long)n];
                NSString *body=n==1?@"Your confirmation is QX7. Seat 14A by the window. Please arrive 15 minutes before departure.":
                    n==0?@"Hi Sam,\n\nThe forecast looks excellent. Let’s meet by the harbor at ten and follow the coastal path to the lighthouse.\n\nI’ll bring lunch and a spare map. Can you bring the camera?\n\nNora":
                    n==12?@"Hi Nora,\n\nWould you like to join me at the open rehearsal on Thursday?\n\nSam":
                    [NSString stringWithFormat:@"Hi Sam,\n\nHere are the details for %@. I saved a seat for you.\n\nSee you soon,\n%@",[subjects[n] lowercaseString],names[n%names.count]];
                NSMutableArray *labels=[NSMutableArray arrayWithObject:n==11?@"TRASH":n==12?@"DRAFT":n==13?@"SENT":@"INBOX"];
                if(n<5)[labels addObject:@"UNREAD"];if(n%3==1)[labels addObject:@"STARRED"];if(n==1)[labels addObject:@"Label_7"];
                Row m=[@{@"gmail_id":thread,@"thread_id":thread,@"subject":subjects[n],@"from_name":names[n%names.count],
                     @"from_addr":[NSString stringWithFormat:@"person%lu@example.test",(unsigned long)n],@"to_addrs":email,
                     @"internal_date":@(Num(Now())-n*3650000),@"labels":labels,@"body_text":body,
                     @"snippet":Clipped([Words(body) componentsJoinedByString:@" "],120),@"message_id_header":[NSString stringWithFormat:@"<%@@example.test>",thread]} mutableCopy];
                if(n==1){m[@"attachments"]=@[@{@"filename":@"ticket.txt",@"part_id":@"1",@"mime_type":@"text/plain",@"size":@30}];
                    m[@"body_html"]=@"<h1>Rail and Air</h1><p>Lisbon • Window seat 14A</p>";}
                if(n==12){m[@"from_name"]=@"Sam";m[@"from_addr"]=email;m[@"to_addrs"]=@"nora@example.test";}
                if(![self save:m account:account])return NO;
                if(n==0){
                    m[@"gmail_id"]=@"reply0";m[@"subject"]=@"Re: Saturday by the sea";m[@"from_name"]=@"Sam";
                    m[@"from_addr"]=email;m[@"to_addrs"]=@"person0@example.test";m[@"labels"]=@[@"SENT"];
                    m[@"internal_date"]=Now();m[@"body_text"]=@"I’ll pack the camera. See you there!\n\nOn Monday, Nora wrote:\n> Can you bring the camera?";
                    m[@"snippet"]=@"I’ll pack the camera. See you there!";if(![self save:m account:account])return NO;
                }
            }
        }
        return YES;
    }];
}
@end

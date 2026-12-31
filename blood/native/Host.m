#import "Mail.h"
#import <ImageIO/ImageIO.h>

static NSArray *BoxIDs(void){return @[@"INBOX",@"STARRED",@"SENT",@"DRAFT",@"",@"TRASH",@"SPAM"];}
static NSArray *BoxTitles(void){return @[@"Inbox",@"Starred",@"Sent",@"Drafts",@"All mail",@"Trash",@"Spam"];}
static NSArray *BoxIcons(void){return @[@"tray",@"star",@"paperplane",@"doc",@"archivebox",@"trash",@"exclamationmark.octagon"];}
static NSUInteger QuoteBoundary(NSString *text){
    NSRange match=[text rangeOfString:@"(?im)^\\s*(?:On [^\\n]{2,350} wrote:|>\\s|[-_]{4,}.*(?:Original Message|Forwarded message))" options:NSRegularExpressionSearch];
    return match.location;
}
static NSString *Initials(NSString *name){
    NSArray *words=Words([name componentsSeparatedByString:@"@"].firstObject);
    if(!words.count)return @"?";
    NSString *first=Text(words.firstObject);NSString *s=[first substringWithRange:[first rangeOfComposedCharacterSequenceAtIndex:0]];
    if(words.count>1){NSString *last=words.lastObject;s=[s stringByAppendingString:[last substringWithRange:[last rangeOfComposedCharacterSequenceAtIndex:0]]];}
    return s.uppercaseString;
}
static BOOL SameThread(Record a,Record b){
    return [a[@"thread_id"] isEqual:b[@"thread_id"]]&&[a[@"account_id"] isEqual:b[@"account_id"]];
}
@interface MailHost ()
@property NSUInteger boxIndex;
@property NSString *heading;
@property double readAt;
@end
@implementation MailHost
- (instancetype)initWithStore:(MailStore *)store options:(Record)options{
    if(!(self=[super init]))return nil;
    _store=store;_args=options;_demo=Flag(options[@"demo"]);_undo=[NSMutableArray new];_query=@"";_label=@"INBOX";_notice=@"";
    _work=dispatch_queue_create("org.erlin.mail.provider",DISPATCH_QUEUE_SERIAL);
    _foreground=dispatch_queue_create("org.erlin.mail.actions",DISPATCH_QUEUE_SERIAL);
    _settings=[Map(Parsed(ReadFile(Join(store.root,@"settings.json"),256*1024))) mutableCopy];
    // Read the previous desktop preferences until the first save under the new name.
    NSString *preferences=Join(store.root,@"blood-settings.json");
    if(![NSFileManager.defaultManager fileExistsAtPath:preferences])preferences=Join(store.root,@"dune-settings.json");
    [_settings addEntriesFromDictionary:Map(Parsed(ReadFile(preferences,256*1024)))];
    _bindings=[Map(Parsed(ReadFile(Join(store.root,@"shortcuts.json"),256*1024))) mutableCopy];
    [self loadBindings];
    _children=[NSMutableSet new];_temporary=[NSMutableArray new];
    _dark=[Or(options[@"appearance"],_settings[@"appearance"]) isEqual:@"dark"];
    _limit=120;_nextSync=NSProcessInfo.processInfo.systemUptime+1;
    _accounts=store.accounts;
    if(_accounts.count==1)_account=_accounts.firstObject;
    [self refresh];
    if(_demo&&Text(options[@"demo-keys"]).length){
        for(NSString *key in Words(Text(options[@"demo-keys"]))){
            if([key hasPrefix:@"text:"])[self run:3 item:0 value:[key substringFromIndex:5]];
            else{
                NSNumber *op=@{@"j":@4,@"k":@5,@"e":@6,@"#":@7,@"u":@8,@"s":@9,@"z":@11,@"down":@4,@"up":@5}[key];
                if(op)[self run:op.unsignedIntegerValue item:0 value:@""];
            }
        }
    }
    return self;
}
- (void)message:(NSString *)notice{_notice=notice?:@"";_revision++;}
- (void)refresh{
    _accounts=_store.accounts?:@[];if(_account)_account=[_store account:_account[@"email"] create:NO];
    NSMutableArray *boxes=[NSMutableArray new];
    Row counts=[NSMutableDictionary new];
    for(Record row in [_store rows:@"SELECT l.label_id,count(distinct m.account_id||':'||m.thread_id) AS n "
        "FROM messages m JOIN message_labels u ON u.message_id=m.id AND u.label_id='UNREAD' "
        "JOIN message_labels l ON l.message_id=m.id WHERE (?1 IS NULL OR m.account_id=?1) GROUP BY l.label_id" args:@[_account[@"id"]?:NSNull.null]])
        counts[row[@"label_id"]]=row[@"n"];
    for(NSUInteger i=0;i<BoxIDs().count;i++){
        NSString *label=BoxIDs()[i];[boxes addObject:@{@"title":BoxTitles()[i],@"id":label,@"icon":BoxIcons()[i],@"n":counts[label]?:@0}];
    }
    for(Record account in _accounts){
        if(_account&&![_account[@"id"] isEqual:account[@"id"]])continue;
        for(Record label in [_store labels:account[@"id"]]){
            if(![label[@"type"] isEqual:@"user"])continue;
            NSString *name=label[@"name"];
            if(!_account&&_accounts.count>1)name=[NSString stringWithFormat:@"%@  ·  %@",name,[Text(account[@"email"]) componentsSeparatedByString:@"@"].firstObject];
            [boxes addObject:@{@"id":label[@"id"],@"title":name,@"icon":@"tag",@"account":account,@"n":_account?counts[label[@"id"]]?:@0:@0}];
        }
    }
    _boxes=boxes;_boxIndex=0;
    for(NSUInteger i=0;i<boxes.count;i++)if([boxes[i][@"id"] isEqual:_label]){_boxIndex=i;break;}
    _heading=_query.length?@"Search results":boxes[_boxIndex][@"title"];
    _threads=[_store threads:_account[@"id"] label:_query.length?@"":_label query:_query limit:_limit]?:@[];
    for(NSUInteger i=0;i<_threads.count;i++)if(SameThread(_thread,_threads[i])){_index=i;break;}
    [self select:MIN(_index,_threads.count?_threads.count-1:0)];
}
- (void)select:(NSUInteger)index{
    Record item=At(_threads,index);BOOL changed=!SameThread(item,_thread);
    _index=index;_thread=item;
    if(changed){_expanded=@"";_readAt=0;}
    _messages=item?[_store messages:item[@"account_id"] thread:item[@"thread_id"] message:nil]:@[];
    if(changed&&[item[@"labels"] containsObject:@"UNREAD"]&&!Flag(_settings[@"manual_read"]))
        _readAt=NSProcessInfo.processInfo.systemUptime+1.5;
    _revision++;
}
- (void)apply:(NSString *)kind add:(NSString *)add remove:(NSString *)remove undo:(BOOL)undo{
    if(!_thread)return;
    Record change=@{@"account_id":_thread[@"account_id"],@"thread_id":_thread[@"thread_id"],@"kind":kind,@"add_labels":add,@"remove_labels":remove};
    if(![_store change:change queue:!_demo]){[self message:_store.error];return;}
    if(undo){
        Row reverse=[change mutableCopy];reverse[@"add_labels"]=remove;reverse[@"remove_labels"]=add;
        if([kind isEqual:@"trash"]){reverse[@"kind"]=@"untrash";reverse[@"was_inbox"]=@([_thread[@"labels"] containsObject:@"INBOX"]);}
        if([kind isEqual:@"untrash"])reverse[@"kind"]=@"trash";
        [_undo addObject:reverse];if(_undo.count>50)[_undo removeObjectAtIndex:0];
    }
    _readAt=0;_nextSync=NSProcessInfo.processInfo.systemUptime+2;
    [self refresh];
}
- (void)sync{
    if(_busy||_closed)return;
    _nextSync=NSProcessInfo.processInfo.systemUptime+120;
    if(_store.fixture){[self message:@"Offline demo mailbox"];return;}
    if(!_accounts.count){[self message:@"Add an account to get started."];return;}
    _busy=YES;[self message:@"Checking for mail…"];
    NSArray *accounts=_accounts;NSString *path=_store.root;
    NSNumber *begin=Now();
    __weak typeof(self) weak=self;
    dispatch_async(_work,^{
        MailStore *store=[[MailStore alloc]initAt:path readOnly:NO fixture:NO];
        NSMutableArray *failures=[NSMutableArray new];
        if(store.error.length)[failures addObject:store.error];
        else for(Record account in accounts){
            if(weak.closed)break;
            MailRemote *remote=[[MailRemote alloc]initWithStore:store account:account];
            weak.remote=remote;
            __block double reported=0,reloaded=0;
            remote.progress=^(NSString *progress){
                double now=NSProcessInfo.processInfo.systemUptime;
                if(now-reported<0.3)return;
                reported=now;BOOL refresh=now-reloaded>2;
                if(refresh)reloaded=now;
                dispatch_async(dispatch_get_main_queue(),^{
                    if(!weak.closed){[weak message:progress];if(refresh)[weak refresh];}
                });
            };
            if(![remote sync:90])[failures addObject:Or(remote.error,@"Sync interrupted.")];
        }
        dispatch_async(dispatch_get_main_queue(),^{
            MailHost *s=weak;if(!s||s.closed)return;
            s.remote=nil;s.busy=NO;
            BOOL pending=!failures.count&&[s.store one:@"SELECT id FROM pending_changes WHERE created_at>=? LIMIT 1" args:@[begin]]!=nil;
            s.nextSync=NSProcessInfo.processInfo.systemUptime+(pending?3:120);
            [s message:failures.count?[failures componentsJoinedByString:@"  ·  "]:@"Up to date"];[s refresh];
        });
    });
}
- (void)run:(NSUInteger)action item:(NSUInteger)item value:(NSString *)value{
    if(_closed)return;
    if(!action){
        if(!_window&&(! _store.fixture||(_demo&&!Flag(NSProcessInfo.processInfo.environment[@"MAIL_BLOOD_TEST"])))){
            _window=NSApp.keyWindow?:NSApp.mainWindow;
            if(!_window)for(NSWindow *w in NSApp.windows)if([w.title isEqual:@"Mail"]){_window=w;break;}
            if(_window)[self keyboard];
        }
        double now=NSProcessInfo.processInfo.systemUptime;
        if(Flag(_settings[@"manual_read"]))_readAt=0;
        if(_readAt&&now>=_readAt){_readAt=0;if([_thread[@"labels"] containsObject:@"UNREAD"])[self apply:@"labels" add:@"" remove:@"UNREAD" undo:NO];}
        if(!_store.fixture&&_accounts.count&&now>=_nextSync)[self sync];return;
    }
    _notice=@"";
    if(action==1||action==2||action==16||action==29)_searching=NO;
    switch(action){
        case 1:{
            Record box=At(_boxes,item);if(!box)return;
            if(box[@"account"])_account=box[@"account"];
            _label=box[@"id"];_query=@"";_index=0;_thread=nil;_limit=120;[self refresh];break;
        }
        case 2:if(item<_threads.count)[self select:item];break;
        case 40:_searching=item!=0;break;
        case 3:_searching=item!=0;_query=Clipped(value,512);_thread=nil;_index=0;_limit=120;[self refresh];break;
        case 4:if(_index+1<_threads.count)[self select:_index+1];else if(_threads.count==_limit){_index++;_thread=nil;_limit+=120;[self refresh];}break;
        case 5:if(_index)[self select:_index-1];break;
        case 6:{
            BOOL inbox=[_thread[@"labels"] containsObject:@"INBOX"];
            [self apply:@"labels" add:inbox?@"":@"INBOX" remove:inbox?@"INBOX":@"" undo:YES];break;
        }
        case 7:[self apply:[_thread[@"labels"] containsObject:@"TRASH"]?@"untrash":@"trash" add:@"" remove:@"" undo:YES];break;
        case 8:case 9:case 32:{
            NSString *key=action==8?@"UNREAD":action==9?@"STARRED":value;if(!key.length)return;
            BOOL active=[_thread[@"labels"] containsObject:key];[self apply:@"labels" add:active?@"":key remove:active?key:@"" undo:YES];break;
        }
        case 11:{
            Record change=_undo.lastObject;if(!change)break;
            BOOL ok=[_store transaction:^BOOL{
                if(![self.store change:change queue:!self.demo])return NO;
                if(!Flag(change[@"was_inbox"]))return YES;
                Row inbox=[change mutableCopy];inbox[@"kind"]=@"labels";inbox[@"add_labels"]=@"INBOX";
                return [self.store change:inbox queue:!self.demo];
            }];
            if(ok){[_undo removeLastObject];_thread=change;[self refresh];_nextSync=NSProcessInfo.processInfo.systemUptime+2;}
            break;
        }
        case 15:[self sync];break;
        case 22:{
            NSString *identifier=Text(At(_messages,item)[@"gmail_id"]);_expanded=[identifier isEqual:_expanded]?@"":identifier;_revision++;break;
        }
        case 28:_limit+=120;[self refresh];break;
        case 29:_account=item?At(_accounts,item-1):nil;_label=@"INBOX";_index=0;_thread=nil;_query=@"";[self refresh];break;
        case 36:_dark=!_dark;_settings[@"appearance"]=_dark?@"dark":@"light";SaveFile(Join(_store.root,@"blood-settings.json"),Json(_settings),YES);_revision++;break;
        default:
            if(action==27&&item<_threads.count)[self select:item];
            if(action==41||action==42||!_store.fixture||(_demo&&!Flag(NSProcessInfo.processInfo.environment[@"MAIL_BLOOD_TEST"])))[self show:action item:item];
            break;
    }
}
- (void)close{
    _closed=YES;_remote.stopped=YES;_interactive.stopped=YES;if(_monitor)[NSEvent removeMonitor:_monitor];_monitor=nil;
    for(NSWindowController *controller in _children.copy)[controller close];
    for(NSString *file in _temporary)unlink(file.fileSystemRepresentation);
    if(Flag(_args[@"temporary"])&&[_store.root.lastPathComponent hasPrefix:@"Mail-demo-"]){
        NSString *folder=_store.root;_store=nil;[NSFileManager.defaultManager removeItemAtPath:folder error:NULL];
    }
}
@end

static MailHost *host;
uint64_t letter_start(void){
    @autoreleasepool{MailHost *app=nil;int code=MailCLI(NSProcessInfo.processInfo.arguments,&app);host=app;return code;}
}
uint64_t letter_value(uint64_t field,uint64_t i){
    @autoreleasepool{
        Record thread=At(host.threads,i),message=At(host.messages,i),box=At(host.boxes,i);
        switch(field){
            case 0:return host.revision;case 1:return host.boxes.count;case 2:return host.threads.count;case 3:return host.messages.count;
            case 4:return host.index;case 5:return host.boxIndex;case 6:return host.busy;case 7:return host.dark;case 8:return host.accounts.count;
            case 9:return host.undo.count;case 10:return Num(box[@"n"]);case 11:return Num(thread[@"count"]);
            case 12:return [thread[@"labels"] containsObject:@"UNREAD"]+2*[thread[@"labels"] containsObject:@"STARRED"]+
                4*[thread[@"labels"] containsObject:@"INBOX"]+8*[thread[@"labels"] containsObject:@"TRASH"];
            case 13:return Flag(message[@"html"])+2*(List(message[@"attachments"]).count>0)+4*(QuoteBoundary(Text(message[@"body_text"]))!=NSNotFound)+
                8*[host.expanded isEqual:message[@"gmail_id"]]+16*!!UnsubscribeLink(message).length+
                32*[List(message[@"labels"]) containsObject:@"DRAFT"];
            case 14:return host.threads.count==host.limit;
            case 15:return host.demo;
            case 18:return host.keys.count;
            case 19:return Num(At(host.keys,i));
            case 17:{BOOL focus=host.focusSearch;host.focusSearch=NO;return focus;}
            case 16:return Text(host.args[@"screenshot"]).length>0;
            default:return 0;
        }
    }
}
uint64_t letter_text(uint64_t field,uint64_t i,uint8_t *out,uintptr_t cap){
    @autoreleasepool{
        Record thread=At(host.threads,i),message=At(host.messages,i),box=At(host.boxes,i);NSString *s=@"";
        switch(field){
            case 0:s=host.notice;break;case 1:s=host.query;break;case 2:s=host.heading;break;
            case 3:s=Or(host.account[@"email"],host.accounts.count?@"All accounts":@"Add account");break;
            case 4:s=Or(host.account[@"email"],@"");s=s.length?Initials(s):@"M";break;
            case 5:s=Text(host.args[@"screenshot"]);break;case 6:s=Text(host.args[@"demo-keys"]);break;
            case 10:s=box[@"title"];break;case 11:s=box[@"icon"];break;
            case 12:s=thread[@"sender"];break;case 13:s=Or(thread[@"subject"],@"(No subject)");break;
            case 14:s=thread[@"snippet"];break;case 15:s=DateLabel(thread[@"internal_date"],NO);break;
            case 16:s=Initials(Text(thread[@"sender"]));break;
            case 17:s=Or(message[@"from_name"],Text(message[@"from_addr"]));break;case 18:s=message[@"from_addr"];break;
            case 19:s=DateLabel(message[@"internal_date"],YES);break;
            case 20:{
                s=Text(message[@"body_text"]);NSUInteger cut=QuoteBoundary(s);
                if(cut!=NSNotFound&&![host.expanded isEqual:message[@"gmail_id"]])s=Trim([s substringToIndex:cut]);
                if(!s.length)s=Flag(message[@"body_pending"])?@"Body pending synchronization.":@"";
                break;
            }
            case 21:s=Or(message[@"to_addrs"],@"me");break;
            case 22:s=Initials(Or(message[@"from_name"],Text(message[@"from_addr"])));break;
            case 23:s=Text(At(message[@"attachments"],0)[@"filename"]);break;
            case 24:s=Text(message[@"gmail_id"]);break;
        }
        NSUInteger size=0;
        [Text(s) getBytes:out maxLength:cap usedLength:&size encoding:NSUTF8StringEncoding options:0 range:NSMakeRange(0,Text(s).length) remainingRange:NULL];
        return size;
    }
}
void letter_action(uint64_t action,uint64_t item,uint64_t revision,const uint8_t *input,uintptr_t size){
    @autoreleasepool{
        if(action==99){[host close];host=nil;return;}
        if(revision&&revision!=host.revision)return;
        NSString *value=size?[[NSString alloc]initWithBytes:input length:size encoding:NSUTF8StringEncoding]:@"";
        [host run:action item:item value:value?:@""];
    }
}
uint64_t letter_pixels(uint64_t i,uint8_t *out,uintptr_t cap){
    @autoreleasepool{
        NSString *email=host.account[@"email"];
        if(cap<64*64*4||!email.length)return 0;
        BOOL useDefault=Flag(host.settings[[@"default-photo:" stringByAppendingString:email]]);
        NSData *png=(useDefault?nil:ReadFile(Photo(host.store.root,email,YES),8*1024*1024))?:ReadFile(Photo(host.store.root,email,NO),8*1024*1024);
        if(!png)return 0;
        CGImageSourceRef src=CGImageSourceCreateWithData((__bridge CFDataRef)png,NULL);if(!src)return 0;
        CGImageRef image=CGImageSourceCreateImageAtIndex(src,0,NULL);CFRelease(src);if(!image)return 0;
        CGColorSpaceRef colors=CGColorSpaceCreateDeviceRGB();
        CGContextRef ctx=CGBitmapContextCreate(out,64,64,8,64*4,colors,kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big);CGColorSpaceRelease(colors);
        if(!ctx){CGImageRelease(image);return 0;}
        CGContextClearRect(ctx,CGRectMake(0,0,64,64));CGContextAddEllipseInRect(ctx,CGRectMake(0,0,64,64));CGContextClip(ctx);
        CGContextDrawImage(ctx,CGRectMake(0,0,64,64),image);CGContextRelease(ctx);CGImageRelease(image);return 64*64*4;
    }
}

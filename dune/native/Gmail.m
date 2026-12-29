#import "Mail.h"
#import <CommonCrypto/CommonDigest.h>
#import <curl/curl.h>
#import <arpa/inet.h>
#import <poll.h>
#import <sys/file.h>
#import <sys/socket.h>

static NSString *const endpoint=@"https://gmail.googleapis.com/gmail/v1/users/me";
static NSString *const tokenEndpoint=@"https://oauth2.googleapis.com/token";
static Record KeychainItem(NSString *email){
    return @{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,(__bridge id)kSecAttrService:@"org.erlin.mail",
        (__bridge id)kSecAttrAccount:email};
}
static NSString *Form(Record values){
    NSMutableArray *pairs=[NSMutableArray new];
    for(NSString *name in [values.allKeys sortedArrayUsingSelector:@selector(compare:)])
        [pairs addObject:[NSString stringWithFormat:@"%@=%@",Esc(name),Esc(values[name])]];
    return [pairs componentsJoinedByString:@"&"];
}
static size_t Receive(char *bytes,size_t size,size_t count,void *opaque){
    NSMutableData *data=(__bridge NSMutableData *)opaque;
    if(data.length+size*count>64*1024*1024)return 0;
    [data appendBytes:bytes length:size*count];return size*count;
}
static int CheckStop(void *opaque,curl_off_t a,curl_off_t b,curl_off_t c,curl_off_t d){
    return ((__bridge MailRemote *)opaque).stopped;
}
static NSString *RandomToken(void){
    unsigned char bytes[32];
    if(SecRandomCopyBytes(kSecRandomDefault,sizeof bytes,bytes)!=errSecSuccess)return nil;
    return Base64URL([NSData dataWithBytes:bytes length:sizeof bytes]);
}
static NSString *Callback(int listener,NSString *state,MailRemote *owner){
    double end=NSProcessInfo.processInfo.systemUptime+180;
    while(!owner.stopped&&NSProcessInfo.processInfo.systemUptime<end){
        struct pollfd pending={.fd=listener,.events=POLLIN};if(poll(&pending,1,300)<1)continue;
        int connection=accept(listener,NULL,NULL);if(connection<0)continue;
        int yes=1;setsockopt(connection,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes);
        struct timeval timeout={.tv_sec=3};setsockopt(connection,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout);
        char buf[8192];ssize_t n=recv(connection,buf,sizeof buf,0);
        NSString *line=n>0?String([NSData dataWithBytes:buf length:n]):@"";
        NSArray *request=[line componentsSeparatedByString:@" "];
        NSString *target=Text(At(request,1)),*code=nil,*received=nil;
        if([At(request,0) isEqual:@"GET"]&&[target hasPrefix:@"/?"]){
            NSURLComponents *parts=[NSURLComponents componentsWithString:[@"http://127.0.0.1" stringByAppendingString:target]];
            for(NSURLQueryItem *item in parts.queryItems){
                if([item.name isEqual:@"code"])code=item.value;
                if([item.name isEqual:@"state"])received=item.value;
            }
        }
        BOOL accepted=code.length&&[state isEqual:received];
        const char *reply=accepted?"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nReturn to Mail to finish signing in.":
            "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nInvalid sign-in response.";
        send(connection,reply,strlen(reply),0);close(connection);
        if(accepted)return code;
    }
    return nil;
}

#import "GoogleBatch.h"

@interface MailRemote ()
@property (weak) MailRemote *owner;
@property (atomic) BOOL localStop;
@property NSInteger status;
@property NSString *refresh;
@property Record client;
@end
@implementation MailRemote

- (instancetype)initWithStore:(MailStore *)store account:(Record)account{
    if(!(self=[super init]))return nil;_store=store;_account=account;_error=@"";
    static dispatch_once_t once;dispatch_once(&once,^{curl_global_init(CURL_GLOBAL_DEFAULT);});
    return self;
}
- (BOOL)stopped{return self.localStop||_owner.stopped;}
- (void)setStopped:(BOOL)value{self.localStop=value;}
- (BOOL)storeSecret:(NSString *)secret email:(NSString *)email{
    if(_store.fixture||!ValidAddress(email)||!secret.length)return NO;
    Record key=KeychainItem(email),attributes=@{(__bridge id)kSecValueData:Bytes(secret)};
    OSStatus status=SecItemUpdate((__bridge CFDictionaryRef)key,(__bridge CFDictionaryRef)attributes);
    if(status==errSecItemNotFound){
        Row row=[key mutableCopy];[row addEntriesFromDictionary:attributes];status=SecItemAdd((__bridge CFDictionaryRef)row,NULL);
    }
    if(status!=errSecSuccess){_error=@"Could not save the account in Keychain.";return NO;}
    return YES;
}
- (NSData *)request:(NSString *)method url:(NSString *)url headers:(Record)headers body:(NSData *)body{
    _status=0;if(self.stopped)return nil;
    if(_transport)return _transport(method,url,headers,body,&_status);
    if(_store.fixture){_error=@"Network access is disabled in this mailbox.";return nil;}
    CURL *curl=curl_easy_init();if(!curl)return nil;
    NSMutableData *out=[NSMutableData new];struct curl_slist *fields=NULL;
    for(NSString *name in headers){
        NSString *line=[NSString stringWithFormat:@"%@: %@",name,headers[name]];
        fields=curl_slist_append(fields,line.UTF8String);
    }
    curl_easy_setopt(curl,CURLOPT_URL,url.UTF8String);
    curl_easy_setopt(curl,CURLOPT_PROTOCOLS_STR,"https");
    curl_easy_setopt(curl,CURLOPT_HTTPHEADER,fields);
    curl_easy_setopt(curl,CURLOPT_CUSTOMREQUEST,method.UTF8String);
    curl_easy_setopt(curl,CURLOPT_WRITEFUNCTION,Receive);curl_easy_setopt(curl,CURLOPT_WRITEDATA,(__bridge void *)out);
    curl_easy_setopt(curl,CURLOPT_NOSIGNAL,1L);curl_easy_setopt(curl,CURLOPT_CONNECTTIMEOUT,12L);
    curl_easy_setopt(curl,CURLOPT_TIMEOUT,90L);curl_easy_setopt(curl,CURLOPT_FOLLOWLOCATION,0L);
    curl_easy_setopt(curl,CURLOPT_NOPROGRESS,0L);curl_easy_setopt(curl,CURLOPT_XFERINFOFUNCTION,CheckStop);
    curl_easy_setopt(curl,CURLOPT_XFERINFODATA,(__bridge void *)self);
    if(body){
        curl_easy_setopt(curl,CURLOPT_POSTFIELDSIZE,(long)body.length);
        curl_easy_setopt(curl,CURLOPT_POSTFIELDS,body.length?body.bytes:"");
    }
    CURLcode result=curl_easy_perform(curl);long status=0;
    curl_easy_getinfo(curl,CURLINFO_RESPONSE_CODE,&status);_status=status;
    curl_easy_cleanup(curl);curl_slist_free_all(fields);
    if(result!=CURLE_OK){_error=@"Could not reach the mail service. Mail stored on this Mac is still available.";return nil;}
    return out;
}
- (Record)exchange:(Record)values{
    NSData *reply=[self request:@"POST" url:tokenEndpoint headers:@{@"Content-Type":@"application/x-www-form-urlencoded"} body:Bytes(Form(values))];
    Record result=Map(Parsed(reply));
    if(_status!=200||!Text(result[@"access_token"]).length){_error=@"Google sign-in failed. Reconnect the account in Mail.";return nil;}
    _token=result[@"access_token"];return result;
}
- (BOOL)connect{
    if(_token.length||_login)return YES;
    NSString *email=Text(_account[@"email"]);
    if(_store.fixture||!ValidAddress(email)){
        _error=[NSString stringWithFormat:@"Mail is not signed in to %@.",email];return NO;
    }
    if(!_refresh){
        Row query=[KeychainItem(email) mutableCopy];query[(__bridge id)kSecReturnData]=@YES;
        CFTypeRef result=NULL;OSStatus status=SecItemCopyMatching((__bridge CFDictionaryRef)query,&result);
        if(status!=errSecSuccess||!result){_error=[NSString stringWithFormat:@"Mail is not signed in to %@.",email];return NO;}
        NSString *secret=String(CFBridgingRelease(result));
        Record login=Map(Parsed(Bytes(secret)));
        if(Text(login[@"user"]).length&&Text(login[@"password"]).length){_login=login;return YES;}
        _refresh=secret;
    }
    _client=Map(Parsed(ReadFile(Join(_store.root,@"oauth-client.json"),256*1024)));
    if(!Text(_client[@"client_id"]).length||!Text(_client[@"client_secret"]).length){_error=@"Choose a Google desktop OAuth client first.";return NO;}
    return [self exchange:@{@"client_id":_client[@"client_id"],@"client_secret":_client[@"client_secret"],
        @"grant_type":@"refresh_token",@"refresh_token":_refresh}]!=nil;
}
- (Record)api:(NSString *)path method:(NSString *)method data:(Record)record{
    BOOL get=[method isEqual:@"GET"];
    for(NSUInteger attempt=0;attempt<4&&!self.stopped;attempt++){
        if(![self connect]||!_token.length||!Reserve(self,Units(path,method)))return nil;
        NSDictionary *headers=@{@"Authorization":[@"Bearer " stringByAppendingString:_token],@"Content-Type":@"application/json"};
        NSData *response=[self request:method url:[endpoint stringByAppendingString:path] headers:headers body:record?Json(record):nil];
        if(_status>=200&&_status<300&&response){
            id parsed=response.length?Parsed(response):@{};
            if([parsed isKindOfClass:NSDictionary.class]){_error=@"";return parsed;}
            _error=@"Unexpected mail response.";return nil;
        }
        if(_status==401&&attempt==0&&_refresh){_token=nil;continue;}
        BOOL quota=_status==429||(_status==403&&Match(String(response).lowercaseString,@"ratelimitexceeded|quota exceeded"));
        if(get&&(quota||_status>=500)&&attempt<3){
            if(!_store.fixture)for(int n=0;n<(quota?610:(20<<attempt))&&!self.stopped;n++)usleep(100000);
            continue;
        }
        if(_status)_error=[NSString stringWithFormat:@"Mail request failed (HTTP %ld).",(long)_status];return nil;
    }
    return nil;
}
- (Record)get:(NSString *)path{return [self api:path method:@"GET" data:nil];}
- (BOOL)authorize:(NSString *)file{
    if(_store.fixture){_error=@"Sign-in is disabled in this mailbox.";return NO;}
    NSString *stored=Join(_store.root,@"oauth-client.json");
    Record source=Map(Parsed(ReadFile(file?:stored,256*1024)));
    Record client=file?Map(source[@"installed"]):source;
    NSString *identifier=Text(client[@"client_id"]),*secret=Text(client[@"client_secret"]);
    if(!identifier.length||!secret.length){_error=@"Select a Google OAuth desktop client JSON file.";return NO;}
    NSString *verifier=RandomToken(),*state=RandomToken();if(!verifier||!state)return NO;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];NSData *data=Bytes(verifier);
    CC_SHA256(data.bytes,(CC_LONG)data.length,digest);
    int listener=socket(AF_INET,SOCK_STREAM,0);if(listener<0)return NO;
    struct sockaddr_in addr={.sin_family=AF_INET,.sin_addr.s_addr=htonl(INADDR_LOOPBACK)};socklen_t len=sizeof addr;
    if(bind(listener,(struct sockaddr *)&addr,len)||getsockname(listener,(struct sockaddr *)&addr,&len)||listen(listener,4)){
        close(listener);_error=@"Could not open a local sign-in callback.";return NO;
    }
    NSString *redirect=[NSString stringWithFormat:@"http://127.0.0.1:%u",ntohs(addr.sin_port)];
    NSString *params=Form(@{@"client_id":identifier,@"redirect_uri":redirect,@"response_type":@"code",@"state":state,
        @"scope":@"https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.profile",
        @"code_challenge":Base64URL([NSData dataWithBytes:digest length:sizeof digest]),@"code_challenge_method":@"S256",
        @"access_type":@"offline",@"prompt":@"consent"});
    NSURL *url=[NSURL URLWithString:[@"https://accounts.google.com/o/oauth2/v2/auth?" stringByAppendingString:params]];
    void (^open)(void)=^{[NSWorkspace.sharedWorkspace openURL:url];};
    if(NSThread.isMainThread)open();else dispatch_async(dispatch_get_main_queue(),open);
    NSString *code=Callback(listener,state,self);close(listener);
    if(!code.length){_error=@"Google sign-in expired or was cancelled.";return NO;}
    Record result=[self exchange:@{@"client_id":identifier,@"client_secret":secret,@"grant_type":@"authorization_code",
        @"code":code,@"redirect_uri":redirect,@"code_verifier":verifier}];
    if(!Text(result[@"refresh_token"]).length){_error=@"Google did not return a refresh token.";return NO;}
    NSString *email=Text([self get:@"/profile"][@"emailAddress"]);
    if(!ValidAddress(email)){_error=@"Could not verify the Google account.";return NO;}
    if(!SaveFile(stored,Json(@{@"client_id":identifier,@"client_secret":secret}),YES)){_error=@"Could not save the Google client configuration.";return NO;}
    if(![self storeSecret:result[@"refresh_token"] email:email])return NO;
    _account=[_store account:email create:YES];if(!_account)return NO;
    Record info=Map(Parsed([self request:@"GET" url:@"https://www.googleapis.com/oauth2/v3/userinfo"
        headers:@{@"Authorization":[@"Bearer " stringByAppendingString:_token]} body:nil]));
    NSURL *photo=[NSURL URLWithString:Text(info[@"picture"])];
    if([photo.scheme isEqual:@"https"]&&[photo.host isEqual:@"lh3.googleusercontent.com"]&&!photo.user&&!photo.password)
        SetPhoto(_store.root,email,[self request:@"GET" url:photo.absoluteString headers:@{} body:nil],NO);
    _error=@"";return YES;
}
- (BOOL)linkCloud:(NSString *)email password:(NSString *)password{
    if(_store.fixture){_error=@"Sign-in is disabled in this mailbox.";return NO;}
    if(!ValidAddress(email)||!password.length||![self cloudLogin:email password:password])return NO;
    if(![self storeSecret:String(Json(_login)) email:email])return NO;
    _account=[_store account:email create:YES];return _account!=nil;
}
- (BOOL)changes{
    NSArray *pending=[_store rows:@"SELECT * FROM pending_changes WHERE account_id=? ORDER BY id" args:@[_account[@"id"]]];
    for(Record change in pending){
        NSString *kind=change[@"kind"];
        BOOL labels=[kind isEqual:@"labels"];
        if(!labels&&![kind isEqual:@"trash"]&&![kind isEqual:@"untrash"])return NO;
        NSString *path=[NSString stringWithFormat:@"/threads/%@/%@",Esc(change[@"thread_id"]),labels?@"modify":kind];
        Record body=labels?@{@"addLabelIds":Words(change[@"add_labels"]),@"removeLabelIds":Words(change[@"remove_labels"])}:@{};
        if(![self api:path method:@"POST" data:body]&&_status!=404)return NO;
        if(![_store execute:@"DELETE FROM pending_changes WHERE id=?" args:@[change[@"id"]]])return NO;
    }
    return pending!=nil;
}
#import "GmailDownloads.h"
- (BOOL)gmailSync:(NSUInteger)days{

    id account=_account[@"id"];Record profile=[self get:@"/profile"];
    if(![Text(profile[@"emailAddress"]).lowercaseString isEqual:Text(_account[@"email"]).lowercaseString]){
        _error=@"The signed-in address did not match the mailbox.";return NO;
    }
    if(![self changes])return NO;
    Record mailbox=[self get:@"/labels"];if(![mailbox[@"labels"] isKindOfClass:NSArray.class])return NO;
    if(![_store transaction:^BOOL{
        if(![self.store execute:@"DELETE FROM labels WHERE account_id=?" args:@[account]])return NO;
        for(id raw in mailbox[@"labels"]){
            Record item=Map(raw);if(!Text(item[@"id"]).length)continue;
            if(![self.store execute:@"INSERT OR REPLACE INTO labels VALUES(?,?,?,?)"
                args:@[account,item[@"id"],Or(item[@"name"],item[@"id"]),[item[@"type"] isEqual:@"user"]?@"user":@"system"]])return NO;
        }
        return YES;
    }])return NO;
    NSMutableOrderedSet *changed=[NSMutableOrderedSet new];NSMutableSet *removed=[NSMutableSet new];
    NSString *start=Text(_account[@"history_id"]),*next=Text(profile[@"historyId"]),*page=@"";
    BOOL full=!start.length;
    NSUInteger pages=0;
    do{
        NSString *path=full?[NSString stringWithFormat:@"/messages?maxResults=500&includeSpamTrash=true&q=newer_than%%3A%lud",(unsigned long)days]:
            [NSString stringWithFormat:@"/history?maxResults=500&startHistoryId=%@",Esc(start)];
        if(page.length)path=[path stringByAppendingFormat:@"&pageToken=%@",Esc(page)];
        Record data=[self get:path];
        if(!data&&!full&&_status==404){full=YES;page=@"";[changed removeAllObjects];[removed removeAllObjects];
            next=Text(profile[@"historyId"]);data=[self get:[NSString stringWithFormat:@"/messages?maxResults=500&includeSpamTrash=true&q=newer_than%%3A%lud",(unsigned long)days]];}
        if(!data||++pages>2000)return NO;
        if(full){
            for(id m in List(data[@"messages"]))if(Text(Map(m)[@"id"]).length)[changed addObject:Map(m)[@"id"]];
        }else{
            next=Or(data[@"historyId"],next);
            for(id event in List(data[@"history"])){
                for(NSString *key in @[@"messages",@"messagesAdded",@"labelsAdded",@"labelsRemoved",@"messagesDeleted"]){
                    for(id obj in List(Map(event)[key])){
                        Record item=Map(obj),m=item[@"message"]?Map(item[@"message"]):item;
                        if(!Text(m[@"id"]).length)continue;
                        if([key isEqual:@"messagesDeleted"])[removed addObject:m[@"id"]];else [changed addObject:m[@"id"]];
                    }
                }
            }
        }
        page=Text(data[@"nextPageToken"]);
    }while(page.length&&!self.stopped);
    BOOL metadata=full&&changed.count>300;
    if(![self download:changed.array metadata:metadata removed:removed])return NO;
    NSArray *pending=[_store rows:@"SELECT gmail_id FROM messages WHERE account_id=? AND body_pending=1 ORDER BY internal_date DESC LIMIT 200" args:@[account]];
    if(pending.count&&![self download:[pending valueForKey:@"gmail_id"] metadata:NO removed:removed])return NO;
    if(self.stopped||!next.length)return NO;
    return [_store transaction:^BOOL{
        for(NSString *identifier in removed)
            if(![self.store execute:@"DELETE FROM messages WHERE account_id=? AND gmail_id=?" args:@[account,identifier]])return NO;
        for(Record change in [self.store rows:@"SELECT * FROM pending_changes WHERE account_id=? ORDER BY id" args:@[account]])
            if(![self.store change:change queue:NO])return NO;
        return [self.store execute:@"UPDATE accounts SET history_id=?,synced_at=? WHERE id=?" args:@[next,Now(),account]];
    }];
}
- (BOOL)sync:(NSUInteger)days{
    int fd=open(Join(_store.root,@"sync.lock").fileSystemRepresentation,O_CREAT|O_RDWR|O_CLOEXEC|O_NOFOLLOW,0600);
    if(fd<0||flock(fd,LOCK_EX|LOCK_NB)){if(fd>=0)close(fd);_error=@"Another Mail synchronization is active.";return NO;}
    BOOL ok=NO;
    @try{
        _account=[_store account:_account[@"email"] create:NO];
        if(_account&&[self connect])ok=_login?[self cloudSync:days]:[self gmailSync:days];
    }@finally{flock(fd,LOCK_UN);close(fd);}
    if(!ok&&!_error.length)_error=Or(_store.error,@"Sync was interrupted. The next sync will retry.");
    return ok;
}
- (NSString *)draft:(Record)draft replace:(NSString *)prior{
    NSString *error=nil;NSData *raw=Compose(draft,_account[@"email"],YES,&error);
    if(!raw){_error=error;return nil;}
    if(![self connect])return nil;
    if(_login)return [self cloudDraft:draft replace:prior];
    Row message=[@{@"raw":Base64URL(raw)} mutableCopy];if(Text(draft[@"thread_id"]).length)message[@"threadId"]=draft[@"thread_id"];
    NSString *path=prior.length?[@"/drafts/" stringByAppendingString:Esc(prior)]:@"/drafts";
    return [self api:path method:prior.length?@"PUT":@"POST" data:@{@"message":message}][@"id"];
}
- (BOOL)discard:(NSString *)draftID{
    if(!draftID.length||![self connect])return NO;
    if(_login)return [self cloudDiscard:draftID];
    return [self api:[@"/drafts/" stringByAppendingString:Esc(draftID)] method:@"DELETE" data:nil]!=nil||_status==404;
}
- (BOOL)sendConfirmed:(Record)draft draftID:(NSString *)identifier{
    if(_store.fixture||![self connect]||!identifier.length)return NO;
    if(_login)return [self cloudSend:draft draftID:identifier];
    return [self api:@"/drafts/send" method:@"POST" data:@{@"id":identifier}]!=nil;
}
- (NSData *)attachment:(Record)item message:(Record)message{
    if(![self connect])return nil;
    if(_login)return [self cloudAttachment:item];
    NSString *mid=Esc(message[@"gmail_id"]),*aid=Text(item[@"gmail_attachment_id"]);
    if(aid.length){
        NSString *path=[NSString stringWithFormat:@"/messages/%@/attachments/%@",mid,Esc(aid)];
        id data=[self get:path][@"data"];
        if([data isKindOfClass:NSString.class])return Decode64(data);
        if(_status!=404&&_status!=400)return nil;
    }
    Record source=[self get:[NSString stringWithFormat:@"/messages/%@?format=full",mid]];
    if(![source[@"id"] isEqual:message[@"gmail_id"]])return nil;
    for(Record fresh in ParseGmail(source)[@"attachments"])if([fresh[@"part_id"] isEqual:item[@"part_id"]]){
        if(fresh[@"data"])return fresh[@"data"];
        NSString *ref=Text(fresh[@"gmail_attachment_id"]);if(!ref.length)break;
        NSString *path=[NSString stringWithFormat:@"/messages/%@/attachments/%@",mid,Esc(ref)];
        id data=[self get:path][@"data"];
        return [data isKindOfClass:NSString.class]?Decode64(data):nil;
    }
    _error=@"The attachment is no longer available.";return nil;
}
@end

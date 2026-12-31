#import <curl/curl.h>
#import <arpa/inet.h>
#import <sys/xattr.h>

// Keep previews under the account store, remove only files we created.
static NSString *PreviewFolder(MailHost *host){
    NSString *dir=Join(host.store.root,@"previews");
    return Folder(dir)?dir:nil;
}
static NSString *Markup(MailHost *host,Record message,BOOL images){
    NSString *html=[host.store html:message[@"id"]];if(!html.length)return nil;
    NSString *out=SafeHTML(html,images&&!host.store.fixture);
    for(Record image in [host.store rows:@"SELECT content_id,mime_type,data FROM inline_images WHERE message_id=?" args:@[message[@"id"]]]){
        NSString *cid=Text(image[@"content_id"]),*mime=Text(image[@"mime_type"]);NSData *data=image[@"data"];
        if(!cid.length||!Match(mime,@"\\Aimage/(png|gif|jpeg|webp|bmp)\\z")||!data.length||data.length>8*1024*1024)continue;
        NSString *url=[NSString stringWithFormat:@"data:%@;base64,%@",mime,[data base64EncodedStringWithOptions:0]];
        if(out.length+url.length>48*1024*1024)break;
        NSString *token=[@"cid:" stringByAppendingString:cid];
        NSRange range=[out rangeOfString:token options:NSCaseInsensitiveSearch];
        // A repeated content-id must not expand the document without bound.
        for(int i=0;i<8&&range.location!=NSNotFound&&out.length+url.length<48*1024*1024;i++){
            out=[out stringByReplacingCharactersInRange:range withString:url];
            range=[out rangeOfString:token options:NSCaseInsensitiveSearch];
        }
    }
    return out;
}

@interface MailReader : MailChild <WKNavigationDelegate>
@property WKWebView *web;
@property Record message;
@property NSButton *toggle,*load;
@property NSTextView *text;
@property BOOL html,images;
@end
@implementation MailReader
- (instancetype)initFor:(MailHost *)host message:(Record)message original:(BOOL)original{
    if(!(self=[super initFor:host title:Or(message[@"subject"],@"Message") size:NSMakeSize(747,667)]))return nil;
    _message=message;_html=original&&Flag(message[@"html"]);_images=Flag(host.settings[@"remote_images"])&&!host.store.fixture;
    NSView *view=self.window.contentView;
    _toggle=Button(view,@"Plain text",self,@selector(toggle:),NSMakeRect(594,617,138,34));
    _toggle.autoresizingMask=NSViewMinXMargin|NSViewMinYMargin;_toggle.hidden=!Flag(message[@"html"]);
    _load=Button(view,@"Load images",self,@selector(load:),NSMakeRect(459,617,137,34));
    _load.autoresizingMask=NSViewMinXMargin|NSViewMinYMargin;
    Caption(view,Or(message[@"from_name"],Text(message[@"from_addr"])),NSMakeRect(22,634,425,18)).autoresizingMask=NSViewWidthSizable|NSViewMinYMargin;
    Caption(view,[NSString stringWithFormat:@"To   %@     Cc   %@",Text(message[@"to_addrs"]),Text(message[@"cc_addrs"])],NSMakeRect(22,615,425,18)).autoresizingMask=NSViewWidthSizable|NSViewMinYMargin;
    NSRect frame=NSMakeRect(0,0,747,605);_text=Editor(view,Text(message[@"body_text"]),frame,NO);
    if(Flag(message[@"html"])){
        WKWebViewConfiguration *cfg=[WKWebViewConfiguration new];cfg.websiteDataStore=WKWebsiteDataStore.nonPersistentDataStore;
        cfg.defaultWebpagePreferences.allowsContentJavaScript=NO;cfg.preferences.javaScriptCanOpenWindowsAutomatically=NO;
        _web=[[WKWebView alloc]initWithFrame:frame configuration:cfg];_web.autoresizingMask=NSViewWidthSizable|NSViewHeightSizable;
        _web.navigationDelegate=self;[view addSubview:_web];
    }
    [self render];return self;
}
- (BOOL)key:(NSString *)key{
    if([key isEqual:@"toggle_original"]){[self toggle:nil];return YES;}
    return NO;
}
- (void)toggle:(id)sender{if(_web){_html=!_html;[self render];}}
- (void)load:(id)sender{if(!self.host.store.fixture){_images=YES;[self render];}}
- (void)render{
    _toggle.title=_html?@"Plain text":@"Original";
    _load.hidden=!_html||_images||self.host.store.fixture;
    _text.enclosingScrollView.hidden=_html;_web.hidden=!_html;
    if(_html)[_web loadHTMLString:Markup(self.host,_message,_images)?:@"Original unavailable" baseURL:nil];
    else [_web stopLoading];
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide{
    NSURL *url=action.request.URL;
    if(action.targetFrame.mainFrame&&action.navigationType==WKNavigationTypeOther&&[url.absoluteString isEqual:@"about:blank"]){
        decide(WKNavigationActionPolicyAllow);return;
    }
    if(!self.host.store.fixture&&action.navigationType==WKNavigationTypeLinkActivated&&url.host.length&&!url.user&&!url.password&&
       [@[@"https",@"http"] containsObject:url.scheme.lowercaseString])
        [NSWorkspace.sharedWorkspace openURL:url];
    decide(WKNavigationActionPolicyCancel);
}
@end

static NSString *AttachmentName(NSString *raw){
    NSString *leaf=Trim(raw.lastPathComponent);
    if(!leaf.length||[leaf hasPrefix:@"."]||[leaf isEqual:@"/"]||[leaf containsString:@":"]||[leaf containsString:@"\\"]||
       Bytes(leaf).length>220||Match(leaf,@"[\\p{Cc}\\p{Cf}]"))return @"attachment";
    return leaf;
}
static void Download(MailHost *host,Record message,Record attachment,BOOL quick){
    NSString *leaf=AttachmentName(Text(attachment[@"filename"]));
    BOOL safe=[@[@"jpg",@"jpeg",@"png",@"webp",@"gif",@"tiff",@"heic",@"txt",@"pdf",@"bmp"] containsObject:leaf.pathExtension.lowercaseString];
    if(quick&&!safe){[host message:@"Save this attachment to inspect it in Finder."];return;}
    if(Num(attachment[@"size"])>48*1024*1024){[host message:@"This attachment exceeds 48 MB."];return;}
    void (^done)(NSData *,NSString *)=^(NSData *data,NSString *error){
        if(!data){[host message:Or(error,@"Could not download this attachment.")];return;}
        NSString *folder=quick||host.store.fixture?PreviewFolder(host):NSSearchPathForDirectoriesInDomains(NSDownloadsDirectory,NSUserDomainMask,YES).firstObject;
        if(!folder){[host message:@"Cannot open the Downloads folder."];return;}
        NSString *path=nil;
        for(int i=0;i<512;i++){
            NSString *candidate=quick?[NSUUID.UUID.UUIDString stringByAppendingPathExtension:leaf.pathExtension]:leaf;
            if(i){
                candidate=[leaf.stringByDeletingPathExtension stringByAppendingFormat:@" (%d)",i];
                if(leaf.pathExtension.length)candidate=[candidate stringByAppendingPathExtension:leaf.pathExtension];
            }
            path=Join(folder,candidate);
            if(SaveFile(path,data,NO))break;
            path=nil;if(errno!=EEXIST)break;
        }
        if(!path){[host message:@"Could not save this attachment."];return;}
        NSString *quarantine=[NSString stringWithFormat:@"0083;%llx;Mail;%@",(long long)NSDate.date.timeIntervalSince1970,NSUUID.UUID.UUIDString];
        setxattr(path.fileSystemRepresentation,"com.apple.quarantine",quarantine.UTF8String,strlen(quarantine.UTF8String),0,XATTR_NOFOLLOW);
        NSURL *url=[NSURL fileURLWithPath:path];
        if(quick){
            [host.temporary addObject:path];
            NSAlert *alert=Prompt(leaf,@"",@[@"Close"]);
            QLPreviewView *view=[[QLPreviewView alloc]initWithFrame:NSMakeRect(0,0,540,400) style:QLPreviewViewStyleNormal];
            view.previewItem=url;alert.accessoryView=view;[alert runModal];view.previewItem=nil;[view close];
            unlink(path.fileSystemRepresentation);[host.temporary removeObject:path];
        }else if(!host.store.fixture){
            [host message:[@"Saved to Downloads   " stringByAppendingString:path.lastPathComponent]];
            if(!safe||![NSWorkspace.sharedWorkspace openURL:url])[NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[url]];
        }else [host message:@"Saved in the isolated demo folder."];
    };
    if(host.store.fixture){done(Bytes(@"Demo ticket\nLisbon • Seat 14A\n"),nil);return;}
    [host message:@"Downloading attachment…"];
    [host deliver:[host.store one:@"SELECT * FROM accounts WHERE id=?" args:@[message[@"account_id"]]]
        job:^id(MailRemote *remote){return [remote attachment:attachment message:message];} completion:done];
}

// Validate the resolved address at socket creation. No DNS preflight, redirect,
// environment proxy or bearer token can redirect the request to local services.
static curl_socket_t PublicSocket(void *ctx,curlsocktype purpose,struct curl_sockaddr *addr){
    if(purpose!=CURLSOCKTYPE_IPCXN||addr->socktype!=SOCK_STREAM)return CURL_SOCKET_BAD;
    if(addr->family==AF_INET){
        const struct sockaddr_in *v4=(const struct sockaddr_in *)&addr->addr;
        uint32_t ip=ntohl(v4->sin_addr.s_addr);
        const uint32_t blocks[][2]={{0,8},{0x0a000000,8},{0x64400000,10},{0x7f000000,8},{0xa9fe0000,16},{0xac100000,12},
            {0xc0000000,24},{0xc0000200,24},{0xc0586300,24},{0xc0a80000,16},{0xc6120000,15},{0xc6336400,24},{0xcb007100,24},{0xe0000000,3}};
        for(size_t i=0;i<sizeof blocks/sizeof blocks[0];i++)if((ip>>(32-blocks[i][1]))==(blocks[i][0]>>(32-blocks[i][1])))return CURL_SOCKET_BAD;
        if(ntohs(v4->sin_port)!=443)return CURL_SOCKET_BAD;
    }else if(addr->family==AF_INET6){
        const struct sockaddr_in6 *v6=(const struct sockaddr_in6 *)&addr->addr;
        const uint8_t *ip=v6->sin6_addr.s6_addr;
        if(ntohs(v6->sin6_port)!=443||(ip[0]&0xe0)!=0x20||(ip[0]==0x20&&(ip[1]==1||ip[1]==2)))return CURL_SOCKET_BAD;
    }else return CURL_SOCKET_BAD;
    return socket(addr->family,addr->socktype,addr->protocol);
}
static size_t IgnoreReply(char *data,size_t size,size_t n,void *user){
    size_t *total=user;*total+=size*n;return *total>512*1024?0:size*n;
}
static BOOL OneClick(MailRemote *remote,NSURL *url){
    if(remote.store.fixture||![url.scheme.lowercaseString isEqual:@"https"]||!url.host.length||url.user||url.password||
       (url.port&&url.port.intValue!=443))return NO;
    CURL *curl=curl_easy_init();if(!curl)return NO;
    size_t bytes=0;long code=0;
    curl_easy_setopt(curl,CURLOPT_URL,url.absoluteString.UTF8String);curl_easy_setopt(curl,CURLOPT_PROXY,"");
    curl_easy_setopt(curl,CURLOPT_FOLLOWLOCATION,0L);curl_easy_setopt(curl,CURLOPT_NOSIGNAL,1L);
    curl_easy_setopt(curl,CURLOPT_TIMEOUT,15L);curl_easy_setopt(curl,CURLOPT_OPENSOCKETFUNCTION,PublicSocket);
    curl_easy_setopt(curl,CURLOPT_POSTFIELDS,"List-Unsubscribe=One-Click");
    curl_easy_setopt(curl,CURLOPT_WRITEFUNCTION,IgnoreReply);curl_easy_setopt(curl,CURLOPT_WRITEDATA,&bytes);
    CURLcode result=curl_easy_perform(curl);curl_easy_getinfo(curl,CURLINFO_RESPONSE_CODE,&code);curl_easy_cleanup(curl);
    return result==CURLE_OK&&code>=200&&code<300;
}
static void Unsubscribe(MailHost *host,Record message){
    if(host.store.fixture){[host message:@"Unsubscribe is unavailable in demo mode."];return;}
    NSURL *web=nil,*mail=nil;
    for(NSString *part in [UnsubscribeLink(message) componentsSeparatedByString:@","]){
        NSURL *url=[NSURL URLWithString:[Trim(part) stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"<>"]]];
        if([@[@"http",@"https"] containsObject:url.scheme.lowercaseString?:@""]&&url.host.length&&!url.user&&!url.password&&!web)web=url;
        if([url.scheme.lowercaseString isEqual:@"mailto"]&&ValidAddress(url.path)&&!mail)mail=url;
    }
    if(web){
        BOOL post=Flag(message[@"unsubscribe_one_click"])&&Text(message[@"list_unsubscribe"]).length&&[web.scheme.lowercaseString isEqual:@"https"];
        NSString *text=[NSString stringWithFormat:@"%@\n\n%@",Text(message[@"from_addr"]),Clipped(web.absoluteString,400)];
        if(!Confirm(post?@"Request unsubscribe?":@"Open the unsubscribe page?",text,post?@"Unsubscribe":@"Open website"))return;
        if(post){
            [host message:@"Requesting unsubscribe…"];
            [host deliver:nil job:^id(MailRemote *remote){return OneClick(remote,web)?@YES:nil;}
                completion:^(id ok,NSString *error){[host message:ok?@"Unsubscribe requested":@"Could not confirm the unsubscribe request."];}];
        }else [NSWorkspace.sharedWorkspace openURL:web];
    }else if(mail){
        Row draft=[@{@"to":mail.path,@"subject":@"Unsubscribe",@"body":@"Unsubscribe"} mutableCopy];
        for(NSURLQueryItem *item in [NSURLComponents componentsWithURL:mail resolvingAgainstBaseURL:NO].queryItems)
            if([@[@"subject",@"body"] containsObject:item.name.lowercaseString]&&item.value.length)draft[item.name.lowercaseString]=Clipped(item.value,1000);
        [host compose:draft from:SendingAccount(host)];
    }else [host message:@"This message has no usable unsubscribe link."];
}

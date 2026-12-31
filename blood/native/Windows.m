#import "Mail.h"
#import <WebKit/WebKit.h>
#import <Quartz/Quartz.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

static NSAlert *Prompt(NSString *title,NSString *detail,NSArray *buttons){
    NSAlert *a=[NSAlert new];a.messageText=title;a.informativeText=detail?:@"";
    for(NSString *label in buttons)[a addButtonWithTitle:label];
    return a;
}
static BOOL Confirm(NSString *title,NSString *detail,NSString *button){
    return [Prompt(title,detail,@[@"Cancel",button]) runModal]==NSAlertSecondButtonReturn;
}
static NSTextField *Caption(NSView *parent,NSString *text,NSRect frame){
    NSTextField *label=[NSTextField labelWithString:text];label.frame=frame;
    label.textColor=NSColor.secondaryLabelColor;label.lineBreakMode=NSLineBreakByTruncatingTail;
    [parent addSubview:label];return label;
}
static NSButton *Button(NSView *parent,NSString *text,id receiver,SEL action,NSRect frame){
    NSButton *b=[NSButton buttonWithTitle:text target:receiver action:action];b.frame=frame;
    [parent addSubview:b];return b;
}
static NSTextView *Editor(NSView *parent,NSString *text,NSRect frame,BOOL editable){
    NSScrollView *scroll=[NSTextView scrollableTextView];scroll.frame=frame;
    scroll.autoresizingMask=NSViewWidthSizable|NSViewHeightSizable;scroll.hasVerticalScroller=YES;scroll.borderType=NSBezelBorder;
    NSTextView *body=(NSTextView *)scroll.documentView;
    body.editable=editable;body.richText=NO;body.allowsUndo=YES;body.importsGraphics=NO;
    body.font=[NSFont systemFontOfSize:14];body.textContainerInset=NSMakeSize(12,12);body.string=text;
    [parent addSubview:scroll];return body;
}
static Record SendingAccount(MailHost *host){
    for(Record account in host.accounts)if([account[@"id"] isEqual:host.thread[@"account_id"]])return account;
    return host.account?:host.accounts.firstObject;
}

@interface MailChild : NSWindowController <NSWindowDelegate>
@property (weak) MailHost *host;
- (instancetype)initFor:(MailHost *)host title:(NSString *)title size:(NSSize)size;
- (void)present;
- (BOOL)key:(NSString *)key;
@end
@implementation MailChild
- (instancetype)initFor:(MailHost *)host title:(NSString *)title size:(NSSize)size{
    NSUInteger mask=NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskResizable|NSWindowStyleMaskMiniaturizable;
    NSWindow *w=[[NSWindow alloc]initWithContentRect:NSMakeRect(0,0,size.width,size.height) styleMask:mask backing:NSBackingStoreBuffered defer:NO];
    if(!(self=[super initWithWindow:w]))return nil;
    _host=host;w.title=title;w.releasedWhenClosed=NO;w.delegate=self;w.contentMinSize=NSMakeSize(560,400);
    w.appearance=[NSAppearance appearanceNamed:host.dark?NSAppearanceNameDarkAqua:NSAppearanceNameAqua];
    return self;
}
- (void)present{
    [self.host.children addObject:self];[self.window center];[self showWindow:nil];
}
- (BOOL)key:(NSString *)key{return NO;}
- (void)windowWillClose:(NSNotification *)note{[self.host.children removeObject:self];}
@end

#import "Shortcuts.h"
#import "Composer.h"
#import "Reader.h"
static NSMenuItem *Menu(NSMenu *menu,MailHost *host,NSString *title,NSUInteger op,NSUInteger item,NSString *value){
    NSMenuItem *entry=[menu addItemWithTitle:title action:@selector(performMailAction:) keyEquivalent:@""];
    entry.target=host;entry.representedObject=@[@(op),@(item),value?:@""];return entry;
}
static void Popup(NSMenu *menu){
    if(menu.numberOfItems)[menu popUpMenuPositioningItem:nil atLocation:NSEvent.mouseLocation inView:nil];
}
static void Settings(MailHost *host){
    NSView *panel=[[NSView alloc]initWithFrame:NSMakeRect(0,0,370,139)];
    NSArray *names=@[@"Open messages in their original layout",@"Allow remote images when reading originals",@"Wait for me to mark conversations read",@"Use dark appearance"];
    NSArray *keys=@[@"show_original",@"remote_images",@"manual_read",@"appearance"];
    NSMutableArray *fields=[NSMutableArray new];
    for(NSUInteger i=0;i<keys.count;i++){
        NSButton *b=[NSButton checkboxWithTitle:names[i] target:nil action:NULL];b.frame=NSMakeRect(0,105-32*i,370,24);
        b.state=(i==3?host.dark:Flag(host.settings[keys[i]]))?NSControlStateValueOn:NSControlStateValueOff;[panel addSubview:b];[fields addObject:b];
    }
    NSAlert *alert=Prompt(@"Mail settings",@"Remote images can tell a sender when you read their message.",@[@"Save",@"Cancel",@"Shortcuts…"]);
    alert.accessoryView=panel;NSInteger result=[alert runModal];
    if(result==NSAlertThirdButtonReturn){EditBindings(host);return;}
    if(result!=NSAlertFirstButtonReturn)return;
    Row settings=[host.settings mutableCopy];
    for(NSUInteger i=0;i<3;i++)settings[keys[i]]=@([fields[i] state]==NSControlStateValueOn);
    settings[@"appearance"]=[fields[3] state]==NSControlStateValueOn?@"dark":@"light";
    if(SaveFile(Join(host.store.root,@"blood-settings.json"),Json(settings),YES)){
        host.settings=settings;host.dark=[settings[@"appearance"] isEqual:@"dark"];[host message:@"Settings saved"];
    }else [host message:@"Could not save settings."];
}

@implementation MailHost (Windows)
- (void)loadBindings{self.keys=KeyRoutes(self);}
- (void)keyboard{
    __weak typeof(self) weak=self;
    self.monitor=[NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event){
        MailHost *host=weak;
        if(!host||host.closed||NSApp.modalWindow||event.window==host.window)return event;
        for(MailChild *child in host.children.copy)if(child.window==event.window){
            NSArray *action=Resolve(host,EventCode(event),[child isKindOfClass:MailComposer.class]);
            if(action&&[child key:action[0]])return nil;
            if(host.prefix.length)return nil;
            break;
        }
        return event;
    }];
}
- (void)deliver:(Record)account job:(id (^)(MailRemote *))job completion:(void (^)(id,NSString *))completion{
    if(self.closed)return;
    if(self.store.fixture){completion(nil,@"Offline demo mailbox");return;}
    NSString *root=self.store.root;__weak typeof(self) weak=self;
    dispatch_async(self.foreground,^{@autoreleasepool{
        if(!weak||weak.closed)return;
        MailStore *db=[[MailStore alloc]initAt:root readOnly:NO fixture:NO];
        MailRemote *remote=[[MailRemote alloc]initWithStore:db account:account];weak.interactive=remote;
        id result=db.error.length?nil:job(remote);NSString *error=Or(remote.error,db.error);
        dispatch_async(dispatch_get_main_queue(),^{
            if(!weak||weak.closed)return;
            if(weak.interactive==remote)weak.interactive=nil;
            completion(result,error);
        });
    }});
}
- (void)compose:(Record)draft from:(Record)account{
    if(!account){[self message:@"Choose an account first."];return;}
    [[[MailComposer alloc]initFor:self draft:draft from:account] present];
}
- (void)editDraftCopy:(Record)message{
    // A thread can mix drafts and delivered messages. Use the exact message
    // and its mailbox, even in All accounts. Never fall back to another sender.
    id owner=message[@"account_id"];
    if(!owner||!message[@"id"]||!Text(message[@"gmail_id"]).length||![List(message[@"labels"]) containsObject:@"DRAFT"]||
       ![owner isEqual:self.thread[@"account_id"]]||![message[@"thread_id"] isEqual:self.thread[@"thread_id"]]||
       (self.account&&![owner isEqual:self.account[@"id"]]))return;
    Record account=nil;
    for(Record candidate in self.accounts)if([candidate[@"id"] isEqual:owner]){account=candidate;break;}
    if(!account){[self message:@"The draft’s mailbox is unavailable."];return;}
    // Sync may have replaced or removed this draft since the reader opened.
    Record fresh=[self.store one:@"SELECT m.body_text,m.subject,m.body_pending FROM messages m "
        "JOIN message_labels l ON l.message_id=m.id AND l.label_id='DRAFT' JOIN accounts a ON a.id=m.account_id "
        "WHERE m.account_id=? AND a.email=? AND m.id=? AND m.gmail_id=? AND m.thread_id=?"
        args:@[owner,account[@"email"],message[@"id"],message[@"gmail_id"],message[@"thread_id"]]];
    if(!fresh||![fresh[@"subject"] isEqual:message[@"subject"]]||![fresh[@"body_text"] isEqual:message[@"body_text"]]){
        [self refresh];[self message:@"Draft changed. Review it before making a copy."];return;
    }
    if(Flag(fresh[@"body_pending"])){[self message:@"Wait for the draft to finish syncing."];return;}
    if(!Trim(fresh[@"subject"]).length&&!Trim(fresh[@"body_text"]).length){[self message:@"No subject or text to copy."];return;}
    // Start a new message. No recipient, reply headers or provider identifiers
    // from the source may reach the composer or its save/discard operations.
    [self compose:@{@"draft_copy":@YES,@"subject":fresh[@"subject"],@"body":fresh[@"body_text"]} from:account];
}
- (void)addAccount:(BOOL)cloud{
    if(self.store.fixture){[self message:@"Accounts are disabled in the sample mailbox."];return;}
    if(self.busy){[self message:@"Wait until the current sync finishes."];return;}
    NSString *file=nil,*email=nil,*password=nil;
    if(cloud){
        NSAlert *a=Prompt(@"Add iCloud Mail",@"Use your iCloud Mail address and an app-specific password from your Apple Account. Your password is stored in Keychain.",@[@"Connect",@"Cancel"]);
        NSView *view=[[NSView alloc]initWithFrame:NSMakeRect(0,0,340,75)];
        NSTextField *address=[[NSTextField alloc]initWithFrame:NSMakeRect(0,43,340,26)];address.placeholderString=@"name@icloud.com";
        NSSecureTextField *secret=[[NSSecureTextField alloc]initWithFrame:NSMakeRect(0,7,340,26)];secret.placeholderString=@"App-specific password";
        [view addSubview:address];[view addSubview:secret];a.accessoryView=view;a.window.initialFirstResponder=address;address.nextKeyView=secret;
        if([a runModal]!=NSAlertFirstButtonReturn)return;
        email=Trim(address.stringValue).lowercaseString;password=Trim(secret.stringValue);secret.stringValue=@"";
        if(!ValidAddress(email)||!password.length){[self message:@"Enter a valid address and an app-specific password."];return;}
    }else{
        BOOL pick=!ReadFile(Join(self.store.root,@"oauth-client.json"),256*1024);
        if(!pick){
            NSInteger result=[Prompt(@"Connect Gmail",@"Mail will open Google sign-in in your browser.",@[@"Continue",@"Cancel",@"Change client…"]) runModal];
            if(result==NSAlertSecondButtonReturn)return;
            pick=result==NSAlertThirdButtonReturn;
        }
        if(pick){
            NSOpenPanel *open=[NSOpenPanel openPanel];open.allowedContentTypes=@[UTTypeJSON];open.message=@"Choose a Google desktop OAuth client configuration.";
            if([open runModal]!=NSModalResponseOK)return;
            file=open.URL.path;
        }
    }
    self.busy=YES;[self message:cloud?@"Connecting to iCloud…":@"Complete sign-in in your browser…"];
    [self deliver:nil job:^id(MailRemote *remote){
        BOOL ok=cloud?[remote linkCloud:email password:password]:[remote authorize:file];
        return ok?remote.account:nil;
    } completion:^(Record account,NSString *error){
        self.busy=NO;
        if(!account){[self message:Or(error,@"Could not add this account.")];return;}
        self.account=account;self.thread=nil;self.query=@"";self.index=0;self.label=@"INBOX";[self refresh];[self sync];
    }];
}
- (void)photo:(BOOL)custom{
    if(!self.account||self.store.fixture)return;
    NSString *email=self.account[@"email"];
    if(custom){
        NSOpenPanel *open=[NSOpenPanel openPanel];open.allowedContentTypes=@[UTTypeImage];open.message=@"Choose a photo for this account.";
        if([open runModal]!=NSModalResponseOK)return;
        if(!SetPhoto(self.store.root,email,ReadFile(open.URL.path,24*1024*1024),YES)){[self message:@"Choose a supported image under 24 MB."];return;}
    }
    self.settings[[@"default-photo:" stringByAppendingString:email]]=@(!custom);
    if(SaveFile(Join(self.store.root,@"blood-settings.json"),Json(self.settings),YES))[self message:@"Account photo updated"];
}
- (void)performMailAction:(NSMenuItem *)entry{
    NSArray *payload=entry.representedObject;
    [self run:(NSUInteger)Num(payload[0]) item:(NSUInteger)Num(payload[1]) value:payload[2]];
}
- (void)show:(NSUInteger)action item:(NSUInteger)item{
    Record m=At(self.messages,item);Record account=SendingAccount(self);NSMenu *menu=[NSMenu new];
    switch(action){
        case 10:
            if(!self.thread)return;
            for(Record label in [self.store labels:account[@"id"]])if([label[@"type"] isEqual:@"user"]){
                NSMenuItem *entry=Menu(menu,self,label[@"name"],32,0,label[@"id"]);
                if([self.thread[@"labels"] containsObject:label[@"id"]])entry.state=NSControlStateValueOn;
            }
            if(!menu.numberOfItems)[self message:@"No custom labels for this account."];
            Popup(menu);break;
        case 12:[self compose:@{} from:self.account?:self.accounts.firstObject];break;
        case 13:case 14:
            if(self.messages.count)[self compose:DraftFor(self.messages,account[@"email"],action==14) from:account];break;
        case 16:{
            if(self.accounts.count){
                if(self.accounts.count>1)Menu(menu,self,@"All accounts",29,0,nil).state=self.account?0:1;
                NSUInteger i=0;for(Record a in self.accounts)
                    Menu(menu,self,a[@"email"],29,++i,nil).state=[a[@"id"] isEqual:self.account[@"id"]]?1:0;
                [menu addItem:NSMenuItem.separatorItem];
            }
            Menu(menu,self,@"Add Gmail account…",26,0,nil);Menu(menu,self,@"Add iCloud account…",33,0,nil);
            if(self.account&&!self.store.fixture){
                [menu addItem:NSMenuItem.separatorItem];Menu(menu,self,@"Choose photo…",34,0,nil);Menu(menu,self,@"Use account photo",35,0,nil);
            }
            Popup(menu);break;
        }
        case 17:Settings(self);break;
        case 18:Palette(self);break;
        case 19:EditBindings(self);break;
        case 20:case 37:case 38:case 43:case 44:{
            if(!m)return;
            BOOL original=action==20||(action==38&&Flag(self.settings[@"show_original"]));
            MailReader *reader=[[MailReader alloc]initFor:self message:m original:original];[reader present];
            if(action==43)[reader.text pageDown:nil];else if(action==44)[reader.text pageUp:nil];
            break;
        }
        case 21:{
            if(!m||self.store.fixture)return;
            NSString *folder=PreviewFolder(self),*markup=Markup(self,m,Flag(self.settings[@"remote_images"]));
            if(!folder||!markup.length){[self message:@"No HTML is available."];return;}
            NSString *file=Join(folder,[NSUUID.UUID.UUIDString stringByAppendingPathExtension:@"html"]);
            if(SaveFile(file,Bytes(markup),NO)){[self.temporary addObject:file];[NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:file]];}
            else [self message:@"Could not prepare this message."];
            break;
        }
        case 23:case 24:{
            NSArray *attachments=List(m[@"attachments"]);
            if(attachments.count<2){if(attachments.count)Download(self,m,attachments.firstObject,action==24);return;}
            NSAlert *alert=Prompt(action==24?@"Quick Look":@"Save attachment",@"Choose a file.",@[@"Continue",@"Cancel"]);
            NSPopUpButton *list=[[NSPopUpButton alloc]initWithFrame:NSMakeRect(0,0,360,28) pullsDown:NO];
            NSUInteger i=0;
            for(Record file in attachments)[list addItemWithTitle:[NSString stringWithFormat:@"%lu   %@   (%lld bytes)",(unsigned long)++i,
                AttachmentName(Text(file[@"filename"])),Num(file[@"size"])]];
            alert.accessoryView=list;
            if([alert runModal]==NSAlertFirstButtonReturn)Download(self,m,attachments[list.indexOfSelectedItem],action==24);
            break;
        }
        case 25:if(m)Unsubscribe(self,m);break;
        case 26:case 33:[self addAccount:action==33];break;
        case 27:
            for(NSArray *action in Actions())if([@[@6,@7,@8,@9,@10,@13,@14] containsObject:action[2]])Menu(menu,self,action[1],(NSUInteger)Num(action[2]),0,nil);
            Popup(menu);break;
        case 30:
            if(!m)return;
            if(MessageLinks(m).count)Menu(menu,self,@"Links in this message…",45,item,nil);
            Menu(menu,self,@"Read in separate window",38,item,nil);Menu(menu,self,@"Full text",37,item,nil);Menu(menu,self,@"Copy message",31,item,nil);
            if(Flag(m[@"html"])){Menu(menu,self,@"Original layout",20,item,nil);Menu(menu,self,@"Open in browser",21,item,nil);}
            if(List(m[@"attachments"]).count){Menu(menu,self,@"Quick Look",24,item,nil);Menu(menu,self,@"Save attachment",23,item,nil);}
            Popup(menu);break;
        case 31:{
            NSString *body=Text(m[@"body_text"]);if(!body.length)return;
            [NSPasteboard.generalPasteboard clearContents];[NSPasteboard.generalPasteboard setString:body forType:NSPasteboardTypeString];
            [self message:@"Message copied"];break;
        }
        case 34:case 35:[self photo:action==34];break;
        case 46:[self editDraftCopy:m];break;
        case 41:{
            NSArray *op=Resolve(self,item,NO);if(op)Invoke(self,op);break;
        }
        case 42:self.searching=YES;self.focusSearch=YES;self.revision++;break;
        case 45:{
            if(self.store.fixture||!m)return;
            NSArray *links=MessageLinks(m);if(!links.count)return;
            NSPopUpButton *list=[[NSPopUpButton alloc]initWithFrame:NSMakeRect(0,0,430,28) pullsDown:NO];
            NSUInteger i=0;for(Record link in links){
                [list addItemWithTitle:[NSString stringWithFormat:@"%lu   %@   ·   %@",(unsigned long)++i,
                    [NSURL URLWithString:link[@"url"]].host,Clipped([Words(link[@"name"]) componentsJoinedByString:@" "],90)]];
            }
            NSAlert *choose=Prompt(@"Links in this message",@"Choose a destination to review.",@[@"Review",@"Cancel"]);
            choose.accessoryView=list;if([choose runModal]!=NSAlertFirstButtonReturn)return;
            NSString *url=links[list.indexOfSelectedItem][@"url"];
            if(Confirm(@"Open this link?",Clipped(url,500),@"Open in browser"))[NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]];
            break;
        }
    }
}
@end

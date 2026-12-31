// The composer never submits a draft without a second, explicit review step.
@interface MailComposer : MailChild <NSComboBoxDelegate,NSComboBoxDataSource>
@property NSPopUpButton *sender;
@property NSComboBox *to,*cc,*bcc;
@property NSTextField *subject,*status;
@property NSTextView *body;
@property NSButton *save,*send,*discard;
@property Record draft,snapshot;
@property NSString *identifier;
@property BOOL pending,draftCopy;
@property NSArray *contacts;
@end
@implementation MailComposer
- (NSArray *)contactsFor:(NSComboBox *)field{
    NSString *s=field.stringValue;NSRange comma=[s rangeOfString:@"," options:NSBackwardsSearch];
    NSString *prefix=comma.location==NSNotFound?@"":[[s substringToIndex:comma.location+1] stringByAppendingString:@" "];
    NSString *needle=Trim([s substringFromIndex:comma.location==NSNotFound?0:comma.location+1]);
    NSMutableArray *names=[NSMutableArray new];
    for(Record contact in _contacts){
        if(needle.length&&![Text(contact[@"text"]) localizedCaseInsensitiveContainsString:needle])continue;
        [names addObject:[prefix stringByAppendingString:contact[@"address"]]];
        if(names.count==50)break;
    }
    return names;
}
- (NSInteger)numberOfItemsInComboBox:(NSComboBox *)field{return [self contactsFor:field].count;}
- (id)comboBox:(NSComboBox *)field objectValueForItemAtIndex:(NSInteger)index{return At([self contactsFor:field],index)?:@"";}
- (NSString *)comboBox:(NSComboBox *)field completedString:(NSString *)s{
    for(NSString *value in [self contactsFor:field])if([value.lowercaseString hasPrefix:s.lowercaseString])return value;
    return nil;
}
- (void)controlTextDidChange:(NSNotification *)note{
    if([note.object isKindOfClass:NSComboBox.class])[(NSComboBox *)note.object noteNumberOfItemsChanged];
}
- (NSTextField *)field:(NSString *)title value:(NSString *)value y:(CGFloat)y list:(BOOL)list{
    NSView *view=self.window.contentView;
    Caption(view,title,NSMakeRect(22,y,67,23)).autoresizingMask=NSViewMinYMargin;
    NSTextField *field=list?[NSComboBox new]:[NSTextField new];
    field.frame=NSMakeRect(91,y,606,26);field.autoresizingMask=NSViewWidthSizable|NSViewMinYMargin;
    field.usesSingleLineMode=YES;field.stringValue=Text(value);field.accessibilityLabel=title;
    if(list){
        NSComboBox *combo=(NSComboBox *)field;
        combo.usesDataSource=YES;combo.dataSource=self;combo.delegate=self;combo.completes=YES;
    }
    [view addSubview:field];return field;
}
- (Record)contents{
    Row result=[_draft mutableCopy];result[@"from"]=_sender.titleOfSelectedItem;
    result[@"to"]=Trim(_to.stringValue);result[@"cc"]=Trim(_cc.stringValue);result[@"bcc"]=Trim(_bcc.stringValue);
    result[@"subject"]=_subject.stringValue;result[@"body"]=_body.string;return result;
}
- (instancetype)initFor:(MailHost *)host draft:(Record)draft from:(Record)account{
    BOOL copy=Flag(draft[@"draft_copy"]);
    NSString *title=copy?@"Edit a copy":Text(draft[@"thread_id"]).length?@"Reply":@"New message";
    if(!(self=[super initFor:host title:title size:NSMakeSize(720,copy?616:562)]))return nil;
    _draftCopy=copy;
    if(copy){
        self.window.contentMinSize=NSMakeSize(560,454);
        NSTextField *notice=[NSTextField wrappingLabelWithString:
            @"The original draft stays unchanged. Only the subject and plain text are copied. Enter recipients again. Formatting and attachments stay with the original."];
        notice.frame=NSMakeRect(22,552,676,54);notice.autoresizingMask=NSViewWidthSizable|NSViewMinYMargin;
        [self.window.contentView addSubview:notice];
        draft=@{@"body":Text(draft[@"body"]),@"subject":Text(draft[@"subject"])};
    }
    _draft=draft;
    NSArray *rows=[host.store rows:@"SELECT from_name,from_addr,to_addrs,cc_addrs FROM messages "
        "WHERE (?1 IS NULL OR account_id=?1) ORDER BY internal_date DESC LIMIT 2500" args:@[copy?account[@"id"]:NSNull.null]];
    Row people=[NSMutableDictionary new];
    for(Record row in rows)for(NSString *key in @[@"to_addrs",@"cc_addrs",@"from_addr"])for(NSString *part in Addresses(row[key])){
        NSString *address=Address(part).lowercaseString;if(!ValidAddress(address))continue;
        Row entry=people[address];if(!entry)people[address]=entry=[@{@"address":address,@"text":address,@"rank":@0} mutableCopy];
        if([key isEqual:@"from_addr"]&&Text(row[@"from_name"]).length)
            entry[@"text"]=[NSString stringWithFormat:@"%@ %@",address,row[@"from_name"]];
        entry[@"rank"]=@(Num(entry[@"rank"])+([key isEqual:@"from_addr"]?1:3));
    }
    for(Record a in host.accounts)[people removeObjectForKey:Text(a[@"email"]).lowercaseString];
    _contacts=[people.allValues sortedArrayUsingDescriptors:@[[NSSortDescriptor sortDescriptorWithKey:@"rank" ascending:NO],
        [NSSortDescriptor sortDescriptorWithKey:@"address" ascending:YES]]];
    NSView *view=self.window.contentView;Caption(view,@"From",NSMakeRect(22,515,64,23)).autoresizingMask=NSViewMinYMargin;
    _sender=[[NSPopUpButton alloc]initWithFrame:NSMakeRect(87,514,615,28) pullsDown:NO];[view addSubview:_sender];
    _sender.autoresizingMask=NSViewMinYMargin|NSViewWidthSizable;
    for(Record a in copy?@[account]:host.accounts){[_sender addItemWithTitle:a[@"email"]];_sender.lastItem.representedObject=a;}
    [_sender selectItemWithTitle:account[@"email"]];_sender.enabled=!Text(draft[@"thread_id"]).length&&_sender.numberOfItems>1;
    _to=(NSComboBox *)[self field:@"To" value:draft[@"to"] y:480 list:YES];
    _cc=(NSComboBox *)[self field:@"Cc" value:draft[@"cc"] y:446 list:YES];
    _bcc=(NSComboBox *)[self field:@"Bcc" value:draft[@"bcc"] y:412 list:YES];
    _subject=[self field:@"Subject" value:draft[@"subject"] y:378 list:NO];
    _body=Editor(view,Text(draft[@"body"]),NSMakeRect(22,68,675,298),YES);
    _status=Caption(view,host.store.fixture?@"Isolated demo. Sending is disabled.":@"",NSMakeRect(24,26,353,21));
    _status.autoresizingMask=NSViewWidthSizable;
    _save=Button(view,copy?@"Save copy":@"Save draft",self,@selector(saveDraft:),NSMakeRect(478,17,115,34));
    _send=Button(view,@"Send…",self,@selector(sendDraft:),NSMakeRect(595,17,107,34));
    _discard=Button(view,@"Discard",self,@selector(discardDraft:),NSMakeRect(377,17,97,34));
    for(NSButton *button in @[_save,_send,_discard])button.autoresizingMask=NSViewMinXMargin;
    _save.enabled=_send.enabled=!host.store.fixture;
    self.window.initialFirstResponder=_to.stringValue.length?(NSView *)_body:_to;_body.selectedRange=NSMakeRange(0,0);
    _snapshot=[self contents];return self;
}
- (BOOL)windowShouldClose:(id)sender{
    if(_pending)return NO;
    return [_snapshot isEqual:[self contents]]||Confirm(@"Close this message?",_identifier.length?@"The last saved draft will remain in Drafts.":@"Your unsaved changes will be lost.",@"Discard changes");
}
- (void)lock:(BOOL)busy{
    _pending=busy;
    for(NSControl *control in @[_to,_cc,_bcc,_subject,_save,_send,_discard])control.enabled=!busy;
    _sender.enabled=!busy&&!_identifier.length&&!Text(_draft[@"thread_id"]).length&&_sender.numberOfItems>1;
    _body.editable=!busy;
}
- (void)discardDraft:(id)sender{
    NSString *detail=_draftCopy?@"The original draft will stay in Drafts.":_identifier.length?@"This also removes the saved draft on the server.":@"This message will be lost.";
    if(_pending||!Confirm(_draftCopy?@"Discard this copy?":@"Discard this draft?",detail,@"Discard"))return;
    if(!_identifier.length){[self close];return;}
    [self lock:YES];_status.stringValue=@"Discarding…";NSString *identifier=_identifier;
    [self.host deliver:_sender.selectedItem.representedObject job:^id(MailRemote *remote){
        return [remote discard:identifier]?@YES:nil;
    } completion:^(id result,NSString *error){
        [self lock:NO];
        if(result){[self.host sync];[self close];}
        else [Prompt(@"Could not discard the draft",error,@[@"OK"]) runModal];
    }];
}
- (void)saveDraft:(id)sender{[self submit:NO];}
- (void)sendDraft:(id)sender{[self submit:YES];}
- (BOOL)key:(NSString *)key{
    if([key isEqual:@"save_draft"])[self saveDraft:nil];
    else if([key isEqual:@"send"])[self sendDraft:nil];
    else if([key isEqual:@"discard_draft"])[self discardDraft:nil];
    else return NO;
    return YES;
}
- (void)submit:(BOOL)send{
    if(_pending||self.host.store.fixture)return;
    Record draft=[self contents],account=_sender.selectedItem.representedObject;NSString *error=nil;
    if(!Compose(draft,account[@"email"],YES,&error)){[Prompt(@"Check this message",error,@[@"OK"]) runModal];return;}
    if(send){
        NSMutableString *details=[NSMutableString stringWithFormat:@"From   %@\n",account[@"email"]];
        for(NSString *key in @[@"to",@"cc",@"bcc"])if(Text(draft[key]).length){
            NSMutableArray *addresses=[NSMutableArray new];
            for(NSString *raw in Addresses(draft[key]))[addresses addObject:Address(raw)];
            [details appendFormat:@"%@   %@\n",key.capitalizedString,[addresses componentsJoinedByString:@", "]];
        }
        [details appendFormat:@"Subject   %@",Or(draft[@"subject"],@"(No subject)")];
        if(!Confirm(_draftCopy?@"Send this copy as a new message?":@"Send this message?",details,@"Send"))return;
    }
    [self lock:YES];_status.stringValue=send?@"Sending…":@"Saving…";
    NSString *prior=_identifier;
    [self.host deliver:account job:^id(MailRemote *remote){
        NSString *identifier=[remote draft:draft replace:prior];
        if(!identifier.length)return nil;
        BOOL sent=send&&[remote sendConfirmed:draft draftID:identifier];
        return @{@"id":identifier,@"sent":@(sent)};
    } completion:^(Record result,NSString *reason){
        if(result){self.identifier=result[@"id"];self.snapshot=draft;self.save.title=@"Save draft";}
        [self lock:NO];self.status.stringValue=result?@"Saved to Drafts":@"Draft not saved";
        if(result)[self.host sync];
        if(Flag(result[@"sent"])){[self.host message:@"Message sent"];[self close];}
        else if(!result)[Prompt(@"Could not save the draft",reason,@[@"OK"]) runModal];
        else if(send)[Prompt(@"Delivery is unconfirmed",@"Check Sent and Drafts before trying again.",@[@"OK"]) runModal];
    }];
}
@end

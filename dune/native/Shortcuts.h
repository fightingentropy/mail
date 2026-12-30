// The last column is the original portable shortcut syntax. Blood consumes
// main-window keystrokes itself, AppKit dispatches those for child windows.
static NSArray *Actions(void){
    static NSArray *actions;static dispatch_once_t once;dispatch_once(&once,^{
        actions=@[
            @[@"next",@"Next conversation",@4,@0,@[@"j",@"down"]],
            @[@"previous",@"Previous conversation",@5,@0,@[@"k",@"up"]],
            @[@"archive",@"Archive or move to Inbox",@6,@0,@[@"e",@"ctrl+cmd+a"]],
            @[@"trash",@"Trash or restore",@7,@0,@[@"#",@"cmd+backspace",@"backspace",@"delete"]],
            @[@"toggle_unread",@"Mark read or unread",@8,@0,@[@"u",@"shift+cmd+u"]],
            @[@"toggle_star",@"Star or unstar",@9,@0,@[@"s",@"shift+cmd+l"]],
            @[@"label",@"Label",@10,@0,@[@"l"]],
            @[@"undo",@"Undo",@11,@0,@[@"z",@"cmd+z"]],
            @[@"new_message",@"New message",@12,@0,@[@"c",@"cmd+n"]],
            @[@"reply",@"Reply",@13,@0,@[@"r",@"cmd+r"]],
            @[@"reply_all",@"Reply all",@14,@0,@[@"a",@"shift+cmd+r"]],
            @[@"sync",@"Sync mail",@15,@0,@[@"shift+cmd+n"]],
            @[@"commands",@"Find a command",@18,@0,@[@"shift+cmd+p"]],
            @[@"settings",@"Settings",@17,@0,@[@"cmd+,"]],
            @[@"shortcuts",@"Keyboard shortcuts",@19,@0,@[@"/",@"?"]],
            @[@"toggle_original",@"Original or plain text",@20,@0,@[@"v"]],
            @[@"open_html",@"Open HTML in browser",@21,@0,@[@"h"]],
            @[@"quick_look",@"Quick Look",@24,@0,@[@"cmd+y"]],
            @[@"unsubscribe",@"Unsubscribe",@25,@0,@[@"cmd+u"]],
            @[@"go_inbox",@"Go to Inbox",@1,@0,@[@"g i"]],
            @[@"go_starred",@"Go to Starred",@1,@1,@[@"g s"]],
            @[@"go_sent",@"Go to Sent",@1,@2,@[@"g t"]],
            @[@"go_drafts",@"Go to Drafts",@1,@3,@[@"g d"]],
            @[@"go_all_mail",@"Go to All mail",@1,@4,@[@"g a"]],
            @[@"search",@"Search",@42,@0,@[@"cmd+k",@"cmd+f"]],
            @[@"scroll_down",@"Page down in text reader",@43,@0,@[@"space"]],
            @[@"scroll_up",@"Page up in text reader",@44,@0,@[@"shift+space"]],
            @[@"save_draft",@"Save draft",@0,@0,@[@"cmd+s"]],
            @[@"discard_draft",@"Discard draft",@0,@0,@[@"shift+cmd+d"]],
            @[@"send",@"Review and send",@0,@0,@[@"cmd+enter"]]
        ];
    });return actions;
}
static NSArray *Bound(MailHost *host,NSArray *action){
    id keys=host.bindings[action[0]];
    if(![keys isKindOfClass:NSArray.class])return action[4];
    NSMutableArray *list=[NSMutableArray new];
    for(id item in keys)if([item isKindOfClass:NSString.class]&&[item length]<=64)[list addObject:item];
    return list;
}
static NSUInteger KeyCode(NSString *chord){
    NSArray *parts=[chord.lowercaseString componentsSeparatedByString:@"+"];
    NSUInteger mods=0;
    for(NSUInteger i=0;i+1<parts.count;i++){
        NSNumber *bit=@{@"cmd":@1,@"shift":@2,@"ctrl":@4,@"alt":@8,@"opt":@8}[parts[i]];
        if(!bit)return 0;
        mods|=bit.unsignedIntegerValue;
    }
    NSString *key=parts.lastObject;
    NSInteger code=Num(@{@"enter":@1,@"backspace":@2,@"delete":@3,@"space":@4,@"tab":@5,
        @"up":@6,@"down":@7,@"left":@8,@"right":@9,@"plus":@43}[key]);
    if(!code&&key.length==1)code=[key characterAtIndex:0];
    if(!code||code>65535)return 0;
    return code|(mods<<16);
}
static NSUInteger EventCode(NSEvent *event){
    NSString *name=@{@36:@"enter",@76:@"enter",@51:@"backspace",@117:@"delete",@49:@"space",@48:@"tab",
        @126:@"up",@125:@"down",@123:@"left",@124:@"right"}[@(event.keyCode)];
    NSEventModifierFlags f=event.modifierFlags;
    NSUInteger mods=!!(f&NSEventModifierFlagCommand)+2*!!(f&NSEventModifierFlagShift)+4*!!(f&NSEventModifierFlagControl)+8*!!(f&NSEventModifierFlagOption);
    return KeyCode(name?:event.charactersIgnoringModifiers.lowercaseString)|(mods<<16);
}
static NSArray *KeyRoutes(MailHost *host){
    NSMutableOrderedSet *routes=[NSMutableOrderedSet new];
    for(NSArray *action in Actions())if(Num(action[2]))for(NSString *binding in Bound(host,action)){
        for(NSString *chord in Words(binding)){
            NSUInteger code=KeyCode(chord);if(!code)continue;
            [routes addObject:@(code)];
            if(code>=33&&code<127&&!isalnum((int)code))[routes addObject:@(code|0x20000)];
        }
    }
    return routes.array;
}
static NSArray *Resolve(MailHost *host,NSUInteger code,BOOL composer){
    double now=NSProcessInfo.processInfo.systemUptime;
    NSUInteger first=now-host.prefixTime<1.3?(NSUInteger)Num(host.prefix):0;
    host.prefix=nil;
    if((code>>16)==2&&(code&65535)>=33&&(code&65535)<127&&!isalnum((int)(code&65535)))code&=65535;
    for(int pass=first?0:1;pass<2;pass++){
        BOOL prefix=NO;
        for(NSArray *action in Actions()){
            if(composer!=(Num(action[2])==0))continue;
            for(NSString *binding in Bound(host,action)){
                NSArray *steps=Words(binding);if(!steps.count||steps.count>2)continue;
                NSUInteger head=KeyCode(steps.firstObject);
                if(pass==0){
                    if(steps.count==2&&head==first&&KeyCode(steps[1])==code)return action;
                }else if(head==code){
                    if(steps.count==1)return action;
                    prefix=YES;
                }
            }
        }
        if(prefix){host.prefix=Text(@(code));host.prefixTime=now;}
    }
    return nil;
}
static void Invoke(MailHost *host,NSArray *action){
    NSUInteger op=(NSUInteger)Num(action[2]),item=(NSUInteger)Num(action[3]);
    if(!op)return;
    if(op==20||op==21||op==24||op==25){
        NSString *key=op==24?@"attachments":op==25?@"list_unsubscribe":@"html";
        for(NSUInteger n=host.messages.count;n>0;n--){
            id value=host.messages[n-1][key];
            if(List(value).count||([value isKindOfClass:NSString.class]?Text(value).length:Flag(value))){item=n-1;break;}
        }
    }
    [host run:op item:item value:@""];
}
static void EditBindings(MailHost *host){
    NSMutableString *text=[NSMutableString new];NSPopUpButton *selector=[[NSPopUpButton alloc]initWithFrame:NSMakeRect(0,44,414,30) pullsDown:NO];
    for(NSArray *action in Actions()){
        NSString *line=[NSString stringWithFormat:@"%@   ·   %@",action[1],[Bound(host,action) componentsJoinedByString:@"   /   "]];
        [selector addItemWithTitle:line];[text appendFormat:@"%@\n",line];
    }
    NSView *view=[[NSView alloc]initWithFrame:NSMakeRect(0,0,414,350)];[view addSubview:selector];
    Editor(view,text,NSMakeRect(0,84,414,266),NO);
    NSTextField *field=[[NSTextField alloc]initWithFrame:NSMakeRect(0,7,414,26)];
    field.placeholderString=@"Separate shortcuts with ;   e.g.  e ; ctrl+cmd+a";[view addSubview:field];
    NSAlert *alert=Prompt(@"Keyboard shortcuts",@"Select a command, then enter one or more keys. Use a space between steps such as g i. Leave the field blank to unbind a command.",@[@"Done",@"Set keys",@"Restore default"]);
    alert.accessoryView=view;NSInteger result=[alert runModal];
    if(result!=NSAlertSecondButtonReturn&&result!=NSAlertThirdButtonReturn)return;
    NSArray *chosen=Actions()[selector.indexOfSelectedItem];NSString *key=chosen[0];
    NSMutableArray *values=[NSMutableArray new];Row updated=[host.bindings mutableCopy];
    if(result==NSAlertThirdButtonReturn)[updated removeObjectForKey:key];
    else{
        for(NSString *segment in [field.stringValue.lowercaseString componentsSeparatedByString:@";"]){
            NSArray *steps=Words(segment);if(!steps.count)continue;
            if(steps.count>2||!KeyCode(steps.firstObject)||!KeyCode(steps.lastObject)){
                [Prompt(@"Unknown shortcut",segment,@[@"OK"]) runModal];return;
            }
            [values addObject:[steps componentsJoinedByString:@" "]];
        }
        updated[key]=values;
    }
    for(NSArray *action in Actions()){
        if(action==chosen||!!Num(action[2])!=!!Num(chosen[2]))continue;
        NSMutableArray *leaves=[Bound(host,action) mutableCopy];
        for(NSString *binding in updated[key]?:chosen[4])for(NSString *existing in Bound(host,action)){
            NSArray *a=Words(binding),*b=Words(existing);
            if(KeyCode(a.firstObject)==KeyCode(b.firstObject)&&(a.count==1||b.count==1||KeyCode(a.lastObject)==KeyCode(b.lastObject)))[leaves removeObject:existing];
        }
        if(leaves.count!=Bound(host,action).count)updated[action[0]]=leaves;
    }
    if(SaveFile(Join(host.store.root,@"shortcuts.json"),Json(updated),YES)){
        host.bindings=updated;host.keys=KeyRoutes(host);[host message:@"Shortcuts saved"];
    }else [host message:@"Could not save shortcuts."];
}
static void Palette(MailHost *host){
    NSMutableArray *commands=[NSMutableArray new];
    for(NSArray *action in Actions())if(Num(action[2])&&Num(action[2])!=18)[commands addObject:action];
    NSUInteger i=0;
    for(Record box in host.boxes){if(i>=7)[commands addObject:@[@"",box[@"title"],@1,@(i),@[]]];i++;}
    [commands addObject:@[@"",@"All accounts",@29,@0,@[]]];
    i=0;for(Record account in host.accounts)[commands addObject:@[@"",account[@"email"],@29,@(++i),@[]]];
    NSComboBox *list=[[NSComboBox alloc]initWithFrame:NSMakeRect(0,0,355,27)];list.completes=YES;
    for(NSArray *command in commands)[list addItemWithObjectValue:command[1]];
    NSAlert *alert=Prompt(@"Find a command",@"Type a command, mailbox or account.",@[@"Run",@"Cancel"]);
    alert.accessoryView=list;alert.window.initialFirstResponder=list;
    if([alert runModal]!=NSAlertFirstButtonReturn)return;
    NSString *query=Trim(list.stringValue).lowercaseString;if(!query.length)return;
    for(NSArray *command in commands)if([command[1] isEqual:list.stringValue]){Invoke(host,command);return;}
    for(NSArray *command in commands){
        if([[command[1] lowercaseString] containsString:query]){Invoke(host,command);return;}
        for(NSString *binding in Bound(host,command))if([[Words(binding) componentsJoinedByString:@""] isEqual:query]){Invoke(host,command);return;}
    }
    [host message:@"No matching command."];
}

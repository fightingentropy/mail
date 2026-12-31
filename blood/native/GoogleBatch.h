// Match the original client's sliding request budget. A single account can
// have simultaneous foreground and background requests in this process.
static NSUInteger Units(NSString *path,NSString *method){
    if([path hasPrefix:@"/profile"]||[path hasPrefix:@"/labels"])return 1;
    if([path hasPrefix:@"/history"])return 2;
    if([path hasPrefix:@"/messages?"])return 5;
    if([path hasPrefix:@"/messages/"])return [path containsString:@"format=full"]?60:20;
    if([path hasSuffix:@"/trash"])return 20;
    if([path isEqual:@"/drafts/send"])return 100;
    return [method isEqual:@"PUT"]?15:10;
}
static BOOL Reserve(MailRemote *remote,NSUInteger cost){
    if(remote.store.fixture)return YES;
    static NSMutableDictionary *budget;static dispatch_once_t once;dispatch_once(&once,^{budget=[NSMutableDictionary new];});
    NSString *key=Text(remote.account[@"email"]).lowercaseString;
    while(!remote.stopped){
        @synchronized(budget){
            NSMutableArray *events=budget[key];if(!events)budget[key]=events=[NSMutableArray new];
            double now=NSProcessInfo.processInfo.systemUptime;
            while(events.count&&now-[events.firstObject[0] doubleValue]>=61)[events removeObjectAtIndex:0];
            NSUInteger spent=0;
            for(NSArray *event in events)spent+=[event[1] unsignedIntegerValue];
            if(spent+cost<=5700){[events addObject:@[@(now),@(cost)]];return YES;}
        }
        usleep(100000);
    }
    return NO;
}

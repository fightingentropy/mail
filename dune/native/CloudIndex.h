// Keep only parsed identifiers and flags in memory. Never cache passwords or
// raw mail. A folder without a complete change stamp must always be fetched.
static NSCache *FolderCache(void){
    static NSCache *cache;static dispatch_once_t once;
    dispatch_once(&once,^{cache=[NSCache new];cache.totalCostLimit=120000;cache.countLimit=512;});
    return cache;
}
static NSArray *FolderEntries(IMAPConnection *c,NSString *folder,NSString *email,NSString *since,BOOL force){
    c.folder=nil;
    if(![c select:folder])return nil;
    NSArray *key=@[c.remote.store.root,email,folder,since];NSCache *cache=FolderCache();
    Record old=[cache objectForKey:key];
    if(!force&&c.state&&[c.state isEqual:old[@"state"]])return old[@"messages"];
    [cache removeObjectForKey:key];
    NSArray *uids=UIDs([c command:[@"UID SEARCH SINCE " stringByAppendingString:since] literal:nil]);if(!uids)return nil;
    NSMutableArray *messages=[NSMutableArray new];BOOL complete=YES;
    for(NSUInteger i=0;i<uids.count;i+=100)@autoreleasepool{
        NSArray *slice=[uids subarrayWithRange:NSMakeRange(i,MIN(100,uids.count-i))];
        NSString *set=[slice componentsJoinedByString:@","];
        NSArray *rows=[c command:[NSString stringWithFormat:@"UID FETCH %@ (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM DATE)])",set] literal:nil];
        if(!rows)return nil;
        NSMutableSet *missing=[NSMutableSet setWithArray:slice];
        for(Record row in rows){
            NSString *line=Text(row[@"line"]),*uid=Capture(line,@"UID ([0-9]+)");
            if(![missing containsObject:uid]||!row[@"data"])continue;
            NSString *flags=Capture(line,@"FLAGS \\(([^)]*)\\)").lowercaseString;
            if([flags containsString:@"\\deleted"]){[missing removeObject:uid];continue;}
            Record header=ParseMIME(row[@"data"]);if(!header)continue;
            [missing removeObject:uid];NSString *identifier=header[@"gmail_id"];
            if(!Text(header[@"message_id_header"]).length){
                NSMutableData *bytes=[Bytes(folder) mutableCopy];[bytes appendBytes:"\0" length:1];[bytes appendData:Bytes(c.validity)];
                [bytes appendBytes:"\0" length:1];[bytes appendData:Bytes(uid)];identifier=[SHA256(bytes) substringToIndex:16];
            }
            [messages addObject:@{@"id":identifier,@"flags":flags,@"uid":uid,@"validity":c.validity,
                @"thread_id":[header[@"gmail_id"] isEqual:header[@"thread_id"]]?identifier:header[@"thread_id"],
                @"own":@([Text(header[@"from_addr"]).lowercaseString isEqual:email.lowercaseString])}];
        }
        if(missing.count)complete=NO;
    }
    if(complete&&c.state)[cache setObject:@{@"state":c.state,@"messages":messages} forKey:key cost:messages.count+1];
    return messages;
}
static Record Listing(IMAPConnection *c,Record folders,NSUInteger days,NSString *email,BOOL force){
    Row all=[NSMutableDictionary new];NSString *since=DateSince(days);
    for(NSString *role in folders){
        NSString *folder=folders[role];NSArray *messages=FolderEntries(c,folder,email,since,force);
        if(!messages)return nil;
        for(Record m in messages){
            NSString *identifier=m[@"id"],*flags=m[@"flags"];
            if(!all[identifier])all[identifier]=[@{@"copies":[NSMutableArray new],@"labels":[NSMutableOrderedSet new],
                @"thread_id":m[@"thread_id"],@"own":m[@"own"]} mutableCopy];
            Row entry=all[identifier];
            [entry[@"copies"] addObject:@{@"folder":folder,@"role":role,@"uid":m[@"uid"],@"validity":m[@"validity"]}];
            if(![role isEqual:@"ARCHIVE"])[entry[@"labels"] addObject:role];
            if(![flags containsString:@"\\seen"])[entry[@"labels"] addObject:@"UNREAD"];
            if([flags containsString:@"\\flagged"])[entry[@"labels"] addObject:@"STARRED"];
        }
    }
    return all;
}

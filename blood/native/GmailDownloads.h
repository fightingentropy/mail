// Each worker owns its HTTP state. Only the calling queue touches SQLite and
// advances the history cursor, even when requests complete out of order.
- (BOOL)download:(NSArray *)identifiers metadata:(BOOL)metadata removed:(NSMutableSet *)removed{
    const NSUInteger width=_store.fixture?1:3;
    id account=_account[@"id"];NSMutableArray *workers=[NSMutableArray new];
    for(NSUInteger j=0;j<width;j++){
        MailRemote *worker=[[MailRemote alloc]initWithStore:_store account:_account];
        worker.owner=self;worker.transport=_transport;worker.token=_token;worker.refresh=_refresh;[workers addObject:worker];
    }
    for(NSUInteger i=0;i<identifiers.count;i+=width)@autoreleasepool{
        if(self.stopped)return NO;
        NSMutableArray *jobs=[NSMutableArray new];
        for(NSUInteger j=i;j<MIN(i+width,identifiers.count);j++){
            NSString *key=identifiers[j];if([removed containsObject:key])continue;
            Record known=[_store one:@"SELECT body_pending FROM messages WHERE account_id=? AND gmail_id=?" args:@[account,key]];
            NSString *format=known&&!Flag(known[@"body_pending"])?@"minimal":metadata?@"metadata":@"full";
            if(known&&[format isEqual:@"metadata"])continue; // Filled by the bounded body pass.
            [jobs addObject:[@{@"key":key,@"format":format} mutableCopy]];
        }
        if(!jobs.count)continue;
        if(_progress)_progress([NSString stringWithFormat:@"%@ %lu of %lu",metadata?@"Getting headers":@"Updating",
            (unsigned long)MIN(i+width,identifiers.count),(unsigned long)identifiers.count]);
        dispatch_apply(jobs.count,dispatch_get_global_queue(QOS_CLASS_UTILITY,0),^(size_t j){@autoreleasepool{
            Row job=jobs[j];MailRemote *worker=workers[j];
            NSString *path=[NSString stringWithFormat:@"/messages/%@?format=%@",Esc(job[@"key"]),job[@"format"]];
            Record raw=[worker get:path];if(!raw)return;
            if(![raw[@"id"] isEqual:job[@"key"]]){worker.error=@"Mail returned a different message than requested.";return;}
            if([job[@"format"] isEqual:@"minimal"]){job[@"labels"]=List(raw[@"labelIds"]);return;}
            Row parsed=[ParseGmail(raw) mutableCopy];parsed[@"body_pending"]=@([job[@"format"] isEqual:@"metadata"]);
            if(!Flag(parsed[@"body_pending"]))for(Row attachment in parsed[@"attachments"]){
                if(Flag(attachment[@"shown_in_html"])&&!attachment[@"data"]&&Text(attachment[@"gmail_attachment_id"]).length&&Num(attachment[@"size"])<5*1024*1024)
                    attachment[@"data"]=[worker attachment:attachment message:parsed];
            }
            job[@"message"]=parsed;
        }});
        if(self.stopped)return NO;
        if(![_store transaction:^BOOL{
            for(NSUInteger j=0;j<jobs.count;j++){
                Record job=jobs[j];MailRemote *worker=workers[j];
                if(job[@"message"]){if(![self.store save:job[@"message"] account:account])return NO;}
                else if(job[@"labels"]){if(![self.store relabel:account message:job[@"key"] labels:job[@"labels"]])return NO;}
                else if(worker.status==404)[removed addObject:job[@"key"]];
                else{self.error=worker.error;return NO;}
            }
            return YES;
        }])return NO;
    }
    return YES;
}

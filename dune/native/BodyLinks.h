// The store's link offsets count UTF-8 bytes. Translate only after checking
// the range against the current body, which can change during migration.
static BOOL WebURL(NSString *text){
    NSURL *url=[NSURL URLWithString:text];
    return [@[@"https",@"http"] containsObject:url.scheme.lowercaseString?:@""]&&url.host.length&&!url.user&&!url.password;
}
NSString *EncodedBodyLinks(NSString *text,NSString *html){
    if(!html.length||!text.length||html.length>4*1024*1024)return nil;
    NSRegularExpression *regex=[NSRegularExpression regularExpressionWithPattern:
        @"(?is)<a\\b[^>]{0,4096}?\\bhref\\s*=\\s*[\"'](https?://[^\"'<>\\s]{1,4096})[\"'][^>]{0,4096}>(.{1,4096}?)</a\\s*>"
        options:0 error:NULL];
    NSMutableArray *links=[NSMutableArray new];__block NSUInteger index=0,offset=0;
    [regex enumerateMatchesInString:html options:0 range:NSMakeRange(0,html.length) usingBlock:^(NSTextCheckingResult *hit,NSMatchingFlags flags,BOOL *stop){
        if(links.count>=128){*stop=YES;return;}
        NSString *name=BodyText([html substringWithRange:[hit rangeAtIndex:2]]);
        NSString *url=[[html substringWithRange:[hit rangeAtIndex:1]] stringByReplacingOccurrencesOfString:@"&amp;" withString:@"&"];
        if(!name.length||!WebURL(url))return;
        NSRange range=[text rangeOfString:name options:0 range:NSMakeRange(index,text.length-index)];
        if(range.location==NSNotFound)return;
        NSUInteger start=offset+Bytes([text substringWithRange:NSMakeRange(index,range.location-index)]).length;
        index=NSMaxRange(range);offset=start+Bytes([text substringWithRange:range]).length;
        // Schema 8 stores triples of UTF-8 byte offsets and the destination.
        [links addObject:@[@(start),@(offset),url]];
    }];
    return links.count?String(Json(links)):nil;
}
static BOOL ValidOffset(id value,NSUInteger length){
    return [value isKindOfClass:NSNumber.class]&&CFGetTypeID((__bridge CFTypeRef)value)!=CFBooleanGetTypeID()&&
        [value doubleValue]==[value unsignedIntegerValue]&&[value unsignedIntegerValue]<=length;
}
NSArray *MessageLinks(Record message){
    NSString *body=Text(message[@"body_text"]);NSData *data=Bytes(body);NSMutableArray *result=[NSMutableArray new];
    NSMutableSet *seen=[NSMutableSet new];
    for(id item in List(Parsed(Bytes(Text(message[@"body_links"]))))){
        if(result.count>=128)break;
        // Early Blood builds used named fields. Accept those rows in place too.
        NSArray *triple=List(item);Record fields=Map(item);
        id first=triple.count==3?triple[0]:fields[@"start"];
        id last=triple.count==3?triple[1]:fields[@"end"];
        if(!ValidOffset(first,data.length)||!ValidOffset(last,data.length))continue;
        NSUInteger start=[first unsignedIntegerValue],end=[last unsignedIntegerValue];
        if(end<=start||end-start>8192)continue;
        NSString *url=Text(triple.count==3?triple[2]:fields[@"url"]);
        NSString *label=String([data subdataWithRange:NSMakeRange(start,end-start)]);
        if(!label.length||!WebURL(url)||[seen containsObject:url])continue;
        [result addObject:@{@"name":label,@"url":url}];[seen addObject:url];
    }
    NSRegularExpression *regex=[NSRegularExpression regularExpressionWithPattern:@"(?i)https?://[^\\s<>\"']{1,4096}" options:0 error:NULL];
    [regex enumerateMatchesInString:body options:0 range:NSMakeRange(0,MIN(body.length,1024*1024)) usingBlock:^(NSTextCheckingResult *hit,NSMatchingFlags flags,BOOL *stop){
        if(result.count>=128){*stop=YES;return;}
        NSString *url=[[body substringWithRange:hit.range] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@".,);]"]];
        if(!WebURL(url)||[seen containsObject:url])return;
        [result addObject:@{@"name":Clipped([body substringWithRange:[body lineRangeForRange:hit.range]],512),@"url":url}];[seen addObject:url];
    }];
    return result;
}
NSString *UnsubscribeLink(Record message){
    if(Text(message[@"list_unsubscribe"]).length)return message[@"list_unsubscribe"];
    for(Record link in MessageLinks(message))if(Match(Text(link[@"name"]),@"(?i)unsubscribe|opt[ -]out"))return link[@"url"];
    return @"";
}

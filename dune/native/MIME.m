#import "Mail.h"
#import <CommonCrypto/CommonDigest.h>

NSString *SHA256(NSData *bytes){
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];CC_SHA256(bytes.bytes,(CC_LONG)bytes.length,digest);
    NSMutableString *text=[NSMutableString new];for(NSUInteger i=0;i<sizeof digest;i++)[text appendFormat:@"%02x",digest[i]];return text;
}
NSString *Base64URL(NSData *data){
    return [[[[data base64EncodedStringWithOptions:0] stringByReplacingOccurrencesOfString:@"+" withString:@"-"]
        stringByReplacingOccurrencesOfString:@"/" withString:@"_"] stringByReplacingOccurrencesOfString:@"=" withString:@""];
}
NSData *Decode64(NSString *text){
    NSString *s=[[Text(text) stringByReplacingOccurrencesOfString:@"-" withString:@"+"] stringByReplacingOccurrencesOfString:@"_" withString:@"/"];
    s=[Words(s) componentsJoinedByString:@""];
    while(s.length%4)s=[s stringByAppendingString:@"="];
    return [[NSData alloc]initWithBase64EncodedString:s options:0];
}
static NSString *Replace(NSString *s,NSString *pattern,NSString *value){
    return [s stringByReplacingOccurrencesOfString:pattern withString:value options:NSRegularExpressionSearch range:NSMakeRange(0,s.length)];
}
NSString *BodyText(NSString *html){
    NSString *s=Replace(html,@"(?is)<(script|style|title|head)\\b[^>]*>.*?</\\1\\s*>",@"");
    s=Replace(s,@"(?i)<(?:br|/?p|/div|/tr|/h[1-6]|li)\\b[^>]*>",@"\n");
    s=Replace(s,@"<[^>]*>",@" ");
    Record entities=@{@"nbsp":@" ",@"lt":@"<",@"gt":@">",@"quot":@"\"",@"amp":@"&",@"#39":@"'",@"apos":@"'",@"rsquo":@"’",@"mdash":@"—"};
    for(NSString *entity in entities)s=[s stringByReplacingOccurrencesOfString:[NSString stringWithFormat:@"&%@;",entity] withString:entities[entity]];
    return Trim(Replace(Replace(s,@"[\\t \\r]+",@" "),@"\\n\\s*\\n+",@"\n\n"));
}
#import "BodyLinks.h"
NSString *SafeHTML(NSString *html,BOOL images){
    // Defense in depth for the script-disabled, non-persistent WKWebView.
    // The first CSP also governs CSS imports, forms, subframes and redirects.
    NSString *policy=[NSString stringWithFormat:@"<!doctype html><meta charset=utf-8><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; img-src data:%@\"><style>body{margin:18px;overflow-wrap:anywhere}img{max-width:100%%;height:auto;}</style>",images?@" https:":@""];
    NSString *s=Replace(html,@"(?is)<(script|iframe|object|video|audio|form)\\b[^>]*>.*?</\\1\\s*>",@"");
    s=Replace(s,@"(?is)<(?:meta|link|base|embed|source|script|iframe|object|frame|form)\\b[^>]*>",@"");
    s=Replace(s,@"(?is)<img\\b[^>]*(?:\\b(?:width|height)\\s*=\\s*[\"']?[01](?:px)?(?:\\s|[\"'>])|/open[.?/]|/pixel[.?/]|/track(?:ing)?[.?/]|/beacon[.?/])[^>]*>",@"");
    return [policy stringByAppendingString:s];
}
NSString *Address(NSString *header){
    NSString *s=Trim(header);NSRange a=[s rangeOfString:@"<" options:NSBackwardsSearch],b=[s rangeOfString:@">" options:NSBackwardsSearch];
    return a.location!=NSNotFound&&b.location!=NSNotFound&&a.location<b.location?Trim([s substringWithRange:NSMakeRange(a.location+1,b.location-a.location-1)]):s;
}
// Commas in a quoted display name are not recipient separators.
NSArray *Addresses(NSString *header){
    NSString *s=Text(header);NSMutableArray *fields=[NSMutableArray new];BOOL quoted=NO;NSUInteger start=0;
    for(NSUInteger i=0;i<s.length;i++){
        unichar c=[s characterAtIndex:i];
        if(quoted&&c=='\\'&&i+1<s.length){i++;continue;}
        if(c=='"')quoted=!quoted;
        else if(c==','&&!quoted){[fields addObject:[s substringWithRange:NSMakeRange(start,i-start)]];start=i+1;}
    }
    if(quoted)return @[@""];
    [fields addObject:[s substringFromIndex:start]];return fields;
}
BOOL ValidAddress(NSString *to){
    return to.length<=254&&Match(to,@"\\A[a-zA-Z0-9!#$%&'*+/=?^_{}~.\\-]+@[a-zA-Z0-9\\-]+(?:\\.[a-zA-Z0-9\\-]+)+\\z");
}
NSString *CleanSubject(NSString *s){return Trim(Replace(Text(s),@"(?i)^(?:\\s*re\\s*:\\s*)+",@""));}
static NSData *Quoted(NSData *bytes){
    const uint8_t *p=bytes.bytes;NSMutableData *out=[NSMutableData dataWithCapacity:bytes.length];
    for(NSUInteger i=0;i<bytes.length;i++){
        uint8_t c=p[i];
        if(c=='='&&i+1<bytes.length){
            if(p[i+1]=='\n'){i++;continue;}
            if(i+2<bytes.length&&p[i+1]=='\r'&&p[i+2]=='\n'){i+=2;continue;}
            if(i+2<bytes.length&&isxdigit(p[i+1])&&isxdigit(p[i+2])){
                char hex[]={(char)p[i+1],(char)p[i+2],0};c=(uint8_t)strtoul(hex,NULL,16);i+=2;
            }
        }
        [out appendBytes:&c length:1];
    }
    return out;
}
static NSString *DecodeText(NSData *bytes,NSString *charset){
    if(!bytes.length)return @"";
    CFStringEncoding encoding=CFStringConvertIANACharSetNameToEncoding((__bridge CFStringRef)Text(charset));
    if(encoding!=kCFStringEncodingInvalidId){
        NSString *value=[[NSString alloc]initWithData:bytes encoding:CFStringConvertEncodingToNSStringEncoding(encoding)];
        if(value)return value;
    }
    return [[NSString alloc]initWithData:bytes encoding:NSUTF8StringEncoding]?:[[NSString alloc]initWithData:bytes encoding:NSWindowsCP1252StringEncoding]?:@"";
}
static NSString *DecodedHeader(NSString *text){
    NSString *s=Replace(Text(text),@"\\?=\\s+=\\?",@"?==?");
    NSRegularExpression *re=[NSRegularExpression regularExpressionWithPattern:@"=\\?([^?]+)\\?([BbQq])\\?([^?]*)\\?=" options:0 error:NULL];
    NSMutableString *out=[s mutableCopy];
    for(NSTextCheckingResult *m in [re matchesInString:s options:0 range:NSMakeRange(0,s.length)].reverseObjectEnumerator){
        NSString *payload=[s substringWithRange:[m rangeAtIndex:3]];
        BOOL b=[[[s substringWithRange:[m rangeAtIndex:2]] lowercaseString] isEqual:@"b"];
        NSData *bytes=b?Decode64(payload):Quoted(Bytes([payload stringByReplacingOccurrencesOfString:@"_" withString:@" "]));
        [out replaceCharactersInRange:m.range withString:DecodeText(bytes,[s substringWithRange:[m rangeAtIndex:1]])];
    }
    return Trim(out);
}
static NSString *Param(NSString *header,NSString *key){
    for(NSString *field in [Text(header) componentsSeparatedByString:@";"]){
        NSRange equals=[field rangeOfString:@"="];if(equals.location==NSNotFound)continue;
        NSString *name=Trim([field substringToIndex:equals.location]).lowercaseString;
        NSString *value=[Trim([field substringFromIndex:equals.location+1]) stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"\""]];
        if([name isEqual:key])return DecodedHeader(value);
        if([name isEqual:[key stringByAppendingString:@"*"]])return [value componentsSeparatedByString:@"''"].lastObject.stringByRemovingPercentEncoding?:@"";
    }
    return @"";
}
static Row Headers(Record part){
    Row headers=[NSMutableDictionary new];
    for(id pair in List(part[@"headers"])){
        NSString *name=Text(Map(pair)[@"name"]).lowercaseString;
        if(name.length&&!headers[name])headers[name]=DecodedHeader(Text(Map(pair)[@"value"]));
    }
    return headers;
}
static void Extract(Record part,Row message,NSMutableArray *attachments,int depth){
    if(depth>24||attachments.count>=1000)return;
    if(List(part[@"parts"]).count){
        for(id child in part[@"parts"])Extract(Map(child),message,attachments,depth+1);
        return;
    }
    Record headers=Headers(part),body=Map(part[@"body"]);
    NSData *data=[body[@"bytes"] isKindOfClass:NSData.class]?body[@"bytes"]:Decode64(body[@"data"]);
    NSString *mime=Or(part[@"mimeType"],@"text/plain").lowercaseString;
    NSString *name=Or(part[@"filename"],Or(Param(headers[@"content-disposition"],@"filename"),Param(headers[@"content-type"],@"name")));
    if(!name.length&&![Text(headers[@"content-disposition"]).lowercaseString hasPrefix:@"attachment"]&&
       ([@[@"text/plain",@"text/html"] containsObject:mime])){
        NSString *text=DecodeText(data,Param(headers[@"content-type"],@"charset"));
        NSString *key=[mime isEqual:@"text/html"]?@"body_html":@"body_text";
        if(!Text(message[key]).length)message[key]=text;
    }else{
        NSString *cid=[Text(headers[@"content-id"]) stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"<>"]];
        Row item=[@{@"filename":Or(name,@"attachment"),@"mime_type":mime,@"part_id":Or(part[@"partId"],@"1"),
            @"size":body[@"size"]?:@(data.length),@"content_id":cid,@"shown_in_html":@(cid.length&&[mime hasPrefix:@"image/"])} mutableCopy];
        item[@"gmail_attachment_id"]=body[@"attachmentId"];
        if(data.length)item[@"data"]=data;
        [attachments addObject:item];
    }
}
Record ParseGmail(Record raw){
    Record part=Map(raw[@"payload"]),headers=Headers(part);NSString *from=Text(headers[@"from"]);
    NSString *name=[from containsString:@"<"]?Trim([from componentsSeparatedByString:@"<"].firstObject):@"";
    Row message=[@{@"gmail_id":Text(raw[@"id"]),@"thread_id":Text(raw[@"threadId"]),@"internal_date":@(Num(raw[@"internalDate"])),
        @"subject":Text(headers[@"subject"]),@"from_name":[name stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"\""]],
        @"from_addr":Address(from),@"to_addrs":Text(headers[@"to"]),@"cc_addrs":Text(headers[@"cc"]),
        @"size_estimate":@(Num(raw[@"sizeEstimate"])),@"labels":List(raw[@"labelIds"]),
        @"list_unsubscribe":Text(headers[@"list-unsubscribe"]),@"unsubscribe_one_click":@([Text(headers[@"list-unsubscribe-post"]).lowercaseString containsString:@"one-click"])} mutableCopy];
    message[@"message_id_header"]=headers[@"message-id"];message[@"in_reply_to"]=headers[@"in-reply-to"];message[@"references_header"]=headers[@"references"];
    NSMutableArray *files=[NSMutableArray new];Extract(part,message,files,0);message[@"attachments"]=files;
    if(!Trim(message[@"body_text"]).length)message[@"body_text"]=BodyText(Text(message[@"body_html"]));
    NSArray *links=Anchors(Text(message[@"body_text"]),Text(message[@"body_html"]));
    if(links.count)message[@"body_links"]=String(Json(links));
    message[@"snippet"]=Or(raw[@"snippet"],Clipped([Words(Text(message[@"body_text"])) componentsJoinedByString:@" "],180));
    return message;
}
static Record ParsePart(NSString *wire,NSString *partID,int depth){
    if(depth>24)return @{};
    NSRange split=[wire rangeOfString:@"\r\n\r\n"];
    if(split.location==NSNotFound)split=[wire rangeOfString:@"\n\n"];
    NSString *head=split.location==NSNotFound?wire:[wire substringToIndex:split.location];
    NSString *body=split.location==NSNotFound?@"":[wire substringFromIndex:NSMaxRange(split)];
    head=Replace(head,@"\\r?\\n[ \\t]+",@" ");
    NSMutableArray *headers=[NSMutableArray new];
    for(NSString *line in [head componentsSeparatedByString:@"\n"]){
        NSRange colon=[line rangeOfString:@":"];if(!colon.location||colon.location==NSNotFound)continue;
        NSString *value=Trim([line substringFromIndex:colon.location+1]);
        [headers addObject:@{@"name":Trim([line substringToIndex:colon.location]),@"value":Or(String([value dataUsingEncoding:NSISOLatin1StringEncoding]),value)}];
    }
    Row part=[@{@"headers":headers,@"partId":partID} mutableCopy];
    Record h=Headers(part);NSString *type=Or(h[@"content-type"],@"text/plain");
    NSString *mime=Trim([type componentsSeparatedByString:@";"].firstObject).lowercaseString;
    part[@"mimeType"]=mime;
    NSString *boundary=Param(type,@"boundary");
    if([mime hasPrefix:@"multipart/"]&&boundary.length&&boundary.length<=128){
        NSMutableArray *children=[NSMutableArray new];
        NSString *marker=[@"--" stringByAppendingString:boundary];
        NSArray *sections=[body componentsSeparatedByString:marker];
        for(NSUInteger i=1;i<sections.count&&i<=1000;i++){
            NSString *section=sections[i];if([section hasPrefix:@"--"])break;
            if([section hasPrefix:@"\r\n"])section=[section substringFromIndex:2];
            else if([section hasPrefix:@"\n"])section=[section substringFromIndex:1];
            if([section hasSuffix:@"\r\n"])section=[section substringToIndex:section.length-2];
            NSString *path=[NSString stringWithFormat:@"%@%@%lu",partID,partID.length?@".":@"",(unsigned long)i];
            [children addObject:ParsePart(section,path,depth+1)];
        }
        part[@"parts"]=children;
    }else{
        NSData *data=[body dataUsingEncoding:NSISOLatin1StringEncoding];
        NSString *encoding=Text(h[@"content-transfer-encoding"]).lowercaseString;
        if([encoding isEqual:@"base64"])data=Decode64(body);
        if([encoding isEqual:@"quoted-printable"])data=Quoted(data);
        part[@"body"]=@{@"bytes":data?:NSData.data,@"size":@(data.length)};
    }
    return part;
}
Record ParseMIME(NSData *data){
    if(!data.length||data.length>48*1024*1024)return nil;
    NSString *wire=[[NSString alloc]initWithData:data encoding:NSISOLatin1StringEncoding];
    Record part=ParsePart(wire,@"",0),headers=Headers(part);
    NSString *mid=Trim(headers[@"message-id"]),*ref=[NSString stringWithFormat:@"%@ %@",Text(headers[@"references"]),Text(headers[@"in-reply-to"])];
    NSRange first=[ref rangeOfString:@"<[^>]+>" options:NSRegularExpressionSearch];
    NSString *key=[SHA256(mid.length?Bytes(mid):data) substringToIndex:16];
    NSString *thread=first.location==NSNotFound?key:[SHA256(Bytes([ref substringWithRange:first])) substringToIndex:16];
    NSDateFormatter *f=[NSDateFormatter new];f.locale=[NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.dateFormat=@"EEE, d MMM yyyy HH:mm:ss Z";NSDate *d=[f dateFromString:Text(headers[@"date"])];
    return ParseGmail(@{@"id":key,@"threadId":thread,@"internalDate":d?@((int64_t)(d.timeIntervalSince1970*1000)):Now(),
        @"sizeEstimate":@(data.length),@"payload":part});
}
Record DraftFor(NSArray *thread,NSString *email,BOOL all){
    if(!thread.count)return @{};
    Record m=thread.lastObject;
    for(Record current in thread.reverseObjectEnumerator)if(![Text(current[@"from_addr"]).lowercaseString isEqual:email.lowercaseString]){m=current;break;}
    NSString *to=Text(m[@"from_addr"]);if([to.lowercaseString isEqual:email.lowercaseString])to=Text(m[@"to_addrs"]);
    NSMutableOrderedSet *cc=[NSMutableOrderedSet new];NSMutableSet *seen=[NSMutableSet setWithObject:email.lowercaseString];
    for(NSString *raw in Addresses(to))[seen addObject:Address(raw).lowercaseString];
    if(all)for(NSString *list in @[Text(m[@"to_addrs"]),Text(m[@"cc_addrs"])])for(NSString *part in Addresses(list)){
        NSString *address=Address(part);
        if(ValidAddress(address)&&![seen containsObject:address.lowercaseString]){[cc addObject:address];[seen addObject:address.lowercaseString];}
    }
    NSString *quote=[Text(m[@"body_text"]) stringByReplacingOccurrencesOfString:@"\n" withString:@"\n> "];
    NSString *body=[NSString stringWithFormat:@"\n\nOn %@, %@ wrote:\n> %@",DateLabel(m[@"internal_date"],YES),Text(m[@"from_addr"]),quote];
    return @{@"to":to,@"cc":[cc.array componentsJoinedByString:@", "],@"subject":[@"Re: " stringByAppendingString:CleanSubject(m[@"subject"])],
        @"thread_id":Text(m[@"thread_id"]),@"parent":Text(m[@"message_id_header"]),@"references":Text(m[@"references_header"]),@"body":body};
}
NSData *Compose(Record draft,NSString *from,BOOL includeBCC,NSString **error){
    NSString *body=Text(draft[@"body"]);
    if(!ValidAddress(from)||!Trim(draft[@"to"]).length){*error=@"Choose who the message is to.";return nil;}
    if(Bytes(body).length>200*1024){*error=@"The draft is over 200 KB.";return nil;}
    NSMutableString *header=[NSMutableString stringWithFormat:@"From: %@\r\n",from];
    for(NSString *field in @[@"To",@"Cc",@"Bcc"]){
        NSString *list=Text(draft[field.lowercaseString]);if(!list.length)continue;
        NSMutableArray *addresses=[NSMutableArray new];
        for(NSString *raw in Addresses(list)){
            NSString *address=Address(raw);
            if(!ValidAddress(address)||([raw containsString:@"<"]&&!Match(raw,@"\\A(?:\\s*\"(?:[^\"\\\\]|\\\\.)*\"|[^<>@\"]*)\\s*<[^<>]+>\\s*\\z"))||[raw rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound){*error=@"Invalid recipient address.";return nil;}
            [addresses addObject:address];
        }
        if(includeBCC||![field isEqual:@"Bcc"])[header appendFormat:@"%@: %@\r\n",field,[addresses componentsJoinedByString:@", "]];
    }
    NSString *subject=Text(draft[@"subject"]),*parent=Text(draft[@"parent"]),*refs=Text(draft[@"references"]);
    for(NSString *value in @[subject,parent,refs,Text(draft[@"messageID"])])if([value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound){
        *error=@"Unexpected line break in a mail header.";return nil;
    }
    [header appendFormat:@"Subject: =?UTF-8?B?%@?=\r\n",[Bytes(subject) base64EncodedStringWithOptions:0]];
    if(parent.length)[header appendFormat:@"In-Reply-To: %@\r\nReferences: %@ %@\r\n",parent,refs,parent];
    if(Text(draft[@"messageID"]).length)[header appendFormat:@"Message-ID: %@\r\n",draft[@"messageID"]];
    NSDateFormatter *date=[NSDateFormatter new];date.locale=[NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];date.dateFormat=@"EEE, dd MMM yyyy HH:mm:ss Z";
    [header appendFormat:@"Date: %@\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n%@\r\n",
        [date stringFromDate:NSDate.date],[Bytes(body) base64EncodedStringWithOptions:NSDataBase64Encoding76CharacterLineLength|NSDataBase64EncodingEndLineWithCarriageReturn|NSDataBase64EncodingEndLineWithLineFeed]];
    return Bytes(header);
}

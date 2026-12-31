#pragma once
#import <AppKit/AppKit.h>
#import <Security/Security.h>
#import <sqlite3.h>
#import <sys/stat.h>
#import <unistd.h>
#import <fcntl.h>

typedef NSDictionary *Record;
typedef NSMutableDictionary *Row;
static inline NSString *Text(id v){return [v isKindOfClass:NSString.class]?v:[v isKindOfClass:NSNumber.class]?[v stringValue]:@"";}
static inline NSString *Trim(id v){return [Text(v) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];}
static inline NSString *Or(id v,NSString *other){return Text(v).length?Text(v):other;}
static inline NSString *Join(NSString *path,NSString *leaf){return [path stringByAppendingPathComponent:leaf];}
static inline NSArray *List(id v){return [v isKindOfClass:NSArray.class]?v:@[];}
static inline id At(id a,NSUInteger i){return i<List(a).count?a[i]:nil;}
static inline Record Map(id v){return [v isKindOfClass:NSDictionary.class]?v:@{};}
static inline BOOL Flag(id v){return Text(v).boolValue;}
static inline int64_t Num(id v){return Text(v).longLongValue;}
static inline NSNumber *Now(void){return @((int64_t)(NSDate.date.timeIntervalSince1970*1000));}
static inline NSArray *Words(NSString *s){
    NSMutableArray *r=[NSMutableArray new];
    for(NSString *w in [s componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet])if(w.length)[r addObject:w];
    return r;
}
static inline NSArray *LabelIDs(id value){
    NSString *s=Text(value);
    return [s hasPrefix:@"Folder_"]?@[s]:Words(s);
}
static inline NSData *Bytes(NSString *s){return [s dataUsingEncoding:NSUTF8StringEncoding];}
static inline NSString *String(NSData *b){return b?[[NSString alloc]initWithData:b encoding:NSUTF8StringEncoding]?:@"":@"";}
static inline NSData *Json(id v){return [NSJSONSerialization isValidJSONObject:v]?[NSJSONSerialization dataWithJSONObject:v options:0 error:NULL]:nil;}
static inline id Parsed(NSData *b){return b.length?[NSJSONSerialization JSONObjectWithData:b options:0 error:NULL]:nil;}
static inline NSString *Esc(NSString *s){
    return [Text(s) stringByAddingPercentEncodingWithAllowedCharacters:[NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"]];
}
static inline NSString *Clipped(NSString *s,NSUInteger n){
    if(s.length<=n)return s;
    NSRange cluster=[s rangeOfComposedCharacterSequenceAtIndex:n];
    return [s substringToIndex:cluster.location];
}
static inline BOOL Match(NSString *s,NSString *pattern){
    return s.length&&[s rangeOfString:pattern options:NSRegularExpressionSearch].location!=NSNotFound;
}
NSData *ReadFile(NSString *path,NSUInteger limit);
BOOL SaveFile(NSString *path,NSData *data,BOOL replace);
BOOL Folder(NSString *path);
NSString *Photo(NSString *root,NSString *email,BOOL custom);
BOOL SetPhoto(NSString *root,NSString *email,NSData *data,BOOL custom);
NSString *ISO(id millis);
NSString *DateLabel(id millis,BOOL full);
NSString *SHA256(NSData *bytes);
NSString *Base64URL(NSData *data);
NSData *Decode64(NSString *text);
NSString *BodyText(NSString *html);
NSString *EncodedBodyLinks(NSString *text,NSString *html);
NSArray *MessageLinks(Record message);
NSString *UnsubscribeLink(Record message);
NSString *SafeHTML(NSString *markup,BOOL images);
NSString *Address(NSString *header);
NSArray *Addresses(NSString *header);
BOOL ValidAddress(NSString *to);
Record ParseGmail(Record raw);
Record ParseMIME(NSData *data);
NSData *Compose(Record draft,NSString *from,BOOL includeBCC,NSString **error);
Record DraftFor(NSArray *thread,NSString *email,BOOL all);
NSString *CleanSubject(NSString *s);

@interface MailStore : NSObject
@property sqlite3 *db;
@property NSString *root,*error;
@property BOOL fixture,readOnly;
- (instancetype)initAt:(NSString *)folder readOnly:(BOOL)readOnly fixture:(BOOL)fixture;
- (NSArray *)rows:(NSString *)sql args:(NSArray *)args;
- (Record)one:(NSString *)sql args:(NSArray *)args;
- (BOOL)execute:(NSString *)sql args:(NSArray *)args;
- (BOOL)transaction:(BOOL (^)(void))block;
- (NSArray *)accounts;
- (Record)account:(NSString *)email create:(BOOL)create;
- (NSArray *)labels:(id)account;
- (NSArray *)search:(Record)parameters account:(id)account;
- (NSArray *)threads:(id)account label:(NSString *)label query:(NSString *)query limit:(NSUInteger)limit;
- (NSArray *)messages:(id)account thread:(NSString *)thread message:(NSString *)message;
- (NSString *)html:(id)rowID;
- (BOOL)save:(Record)message account:(id)account;
- (BOOL)relabel:(id)account message:(NSString *)gmailID labels:(NSArray *)labels;
- (BOOL)change:(Record)action queue:(BOOL)queue;
- (BOOL)demo;
@end

// Native provider boundary. Fixtures never read the Keychain or contact a
// network. The same synchronization logic accepts a local mock transport.
typedef NSData *(^Transport)(NSString *method,NSString *url,Record headers,NSData *data,NSInteger *status);
@interface MailRemote : NSObject
@property MailStore *store;
@property Record account,login;
@property NSString *token,*error;
@property (copy) Transport transport;
@property (atomic) BOOL stopped;
@property (copy) void (^progress)(NSString *);
- (instancetype)initWithStore:(MailStore *)store account:(Record)account;
- (BOOL)authorize:(NSString *)clientFile;
- (BOOL)connect;
- (BOOL)sync:(NSUInteger)days;
- (NSString *)draft:(Record)draft replace:(NSString *)prior;
- (BOOL)discard:(NSString *)draftID;
- (BOOL)sendConfirmed:(Record)draft draftID:(NSString *)identifier;
- (NSData *)attachment:(Record)item message:(Record)message;
- (BOOL)linkCloud:(NSString *)email password:(NSString *)password;
- (BOOL)storeSecret:(NSString *)secret email:(NSString *)email;
@end
@interface MailRemote (ICloud)
- (BOOL)cloudLogin:(NSString *)email password:(NSString *)password;
- (BOOL)cloudSync:(NSUInteger)days;
- (NSString *)cloudDraft:(Record)draft replace:(NSString *)prior;
- (BOOL)cloudDiscard:(NSString *)draftID;
- (BOOL)cloudSend:(Record)draft draftID:(NSString *)identifier;
- (NSData *)cloudAttachment:(Record)item;
@end

@interface MailHost : NSObject
@property MailStore *store;
@property Record args,account,thread;
@property NSArray *accounts,*boxes,*threads,*messages;
@property NSMutableArray *undo;
@property NSString *query,*label,*notice,*expanded;
@property Row settings,bindings;
@property NSArray *keys;
@property NSMutableSet *children;
@property NSMutableArray *temporary;
@property BOOL searching,focusSearch;
@property NSString *prefix;
@property double prefixTime;
@property NSUInteger revision,index,limit;
@property BOOL busy,demo,dark,closed;
@property NSWindow *window;
@property id monitor;
@property dispatch_queue_t work,foreground;
@property MailRemote *remote,*interactive;
@property double nextSync;
- (instancetype)initWithStore:(MailStore *)store options:(Record)options;
- (void)refresh;
- (void)select:(NSUInteger)index;
- (void)run:(NSUInteger)action item:(NSUInteger)item value:(NSString *)value;
- (void)sync;
- (void)message:(NSString *)notice;
- (void)close;
@end

@interface MailHost (Windows)
- (void)show:(NSUInteger)action item:(NSUInteger)item;
- (void)keyboard;
- (void)loadBindings;
- (void)compose:(Record)draft from:(Record)account;
- (void)deliver:(Record)account job:(id (^)(MailRemote *))job completion:(void (^)(id,NSString *))completion;
@end

int MailCLI(NSArray *argv,MailHost **host);
uint64_t letter_start(void);
uint64_t letter_value(uint64_t field,uint64_t i);
uint64_t letter_text(uint64_t field,uint64_t i,uint8_t *out,uintptr_t cap);
void letter_action(uint64_t action,uint64_t item,uint64_t revision,const uint8_t *input,uintptr_t size);
uint64_t letter_pixels(uint64_t i,uint8_t *out,uintptr_t cap);

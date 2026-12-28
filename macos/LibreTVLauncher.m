#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <signal.h>
#import <unistd.h>
#import <sys/socket.h>
#import <netinet/in.h>
#import <ifaddrs.h>
#import <net/if.h>
#import <arpa/inet.h>
#import <dispatch/dispatch.h>
#import <CommonCrypto/CommonDigest.h>
#import <CommonCrypto/CommonHMAC.h>

/**
 * LibreTV 桌面壳（自包含版）。
 *
 * 与旧版启动器不同，这里不再依赖本机安装的 Node、也不依赖源码目录：
 *   Contents/Resources/node/   —— 内置的官方 Node 运行时（bin/node + lib/libnode*.dylib）
 *   Contents/Resources/app/    —— Next.js standalone 产物（server.js + .next/static + public）
 *
 * 启动流程：挑一个空闲端口 → 起内置 node 跑 server.js → 轮询 /api/status 就绪
 *           → 在 WKWebView 窗口里加载首页。退出时按进程组终止服务端。
 */

static NSString *const kAppTitle = @"LibreTV";
static const NSInteger kPreferredPort = 8080;
static const NSInteger kPortSearchCount = 20;
static const NSTimeInterval kStartupTimeout = 90.0;

@interface LibreTVAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, strong) NSTask *serverTask;
@property(nonatomic, strong) NSFileHandle *logHandle;
@property(nonatomic, strong) NSTimer *readinessTimer;
@property(nonatomic, strong) NSDate *startupDate;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, assign) NSInteger port;
@property(nonatomic, assign) BOOL readinessRequestInFlight;
@property(nonatomic, assign) BOOL shuttingDown;
@property(nonatomic, copy) NSString *generatedPassword;
@property(nonatomic, copy) NSString *effectivePassword;
@property(nonatomic, copy) NSString *sessionToken;
/** 信号监听源必须被强持有，否则出了作用域就被释放，退出信号会变成 SIG_IGN 而杀不掉进程 */
@property(nonatomic, strong) NSMutableArray *signalSources;

@end

@implementation LibreTVAppDelegate

#pragma mark - 资源定位

- (NSURL *)resourcesDirectory {
  return NSBundle.mainBundle.resourceURL;
}

- (NSURL *)bundledNodeURL {
  return [[self resourcesDirectory] URLByAppendingPathComponent:@"node/bin/node"];
}

- (NSURL *)bundledAppDirectory {
  return [[self resourcesDirectory] URLByAppendingPathComponent:@"app"];
}

- (NSURL *)serverURL {
  return [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)self.port]];
}

/** 用户运行时配置：~/Library/Application Support/LibreTV/config.env（KEY=VALUE，每行一条） */
- (NSURL *)configURL {
  NSURL *directory = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                           inDomains:NSUserDomainMask].firstObject;
  directory = [directory URLByAppendingPathComponent:@"LibreTV" isDirectory:YES];
  [NSFileManager.defaultManager createDirectoryAtURL:directory withIntermediateDirectories:YES attributes:nil error:nil];
  return [directory URLByAppendingPathComponent:@"config.env"];
}

- (NSDictionary<NSString *, NSString *> *)runtimeConfig {
  NSMutableDictionary<NSString *, NSString *> *config = [NSMutableDictionary dictionary];
  NSString *contents = [NSString stringWithContentsOfURL:[self configURL] encoding:NSUTF8StringEncoding error:nil];
  if (contents == nil) return config;
  NSArray<NSString *> *lines = [contents componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet];
  for (NSString *rawLine in lines) {
    NSString *line = [rawLine stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if (line.length == 0 || [line hasPrefix:@"#"]) continue;
    NSRange separator = [line rangeOfString:@"="];
    if (separator.location == NSNotFound) continue;
    NSString *key = [[line substringToIndex:separator.location] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    NSString *value = [[line substringFromIndex:separator.location + 1] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if (key.length > 0) config[key] = value;
  }
  return config;
}

/** 生成本机访问密码：16 位易读随机串（避开容易看错的 l / I / O / 0 / 1） */
- (NSString *)generatePassword {
  return [NSString stringWithFormat:@"%04u", arc4random_uniform(9000) + 1000];
}

/**
 * 首次启动时保证配置文件里有 PASSWORD。
 * 没有配置文件的机器（例如把 .app 拷到另一台 Mac）会自动生成一个密码并写进配置，
 * 同时复制到剪贴板 —— 未配置 PASSWORD 时登录接口恒失败、接口全部 503，应用等于打不开。
 * 已有密码时返回 nil，不做任何改动。
 */
- (NSString *)ensurePasswordConfig {
  NSURL *url = [self configURL];
  NSString *existing = [NSString stringWithContentsOfURL:url encoding:NSUTF8StringEncoding error:nil] ?: @"";
  NSArray<NSString *> *lines = [existing componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet];
  for (NSString *line in lines) {
    NSString *trimmed = [line stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if ([trimmed hasPrefix:@"PASSWORD="] && trimmed.length > 9) return nil;
  }

  NSString *password = [self generatePassword];
  NSString *newline = [NSString stringWithFormat:@"%c", 10];
  NSMutableString *contents = [NSMutableString string];
  if (existing.length > 0) {
    [contents appendString:existing];
    if (![existing hasSuffix:newline]) {
      [contents appendString:newline];
    }
  } else {
    [contents appendString:@"# LibreTV 桌面应用运行时配置"];
    [contents appendString:newline];
  }
  [contents appendString:@"# 自动生成的访问密码（可自行修改）"];
  [contents appendString:newline];
  [contents appendFormat:@"PASSWORD=%@", password];
  [contents appendString:newline];
  [contents writeToURL:url atomically:YES encoding:NSUTF8StringEncoding error:nil];

  NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
  [pasteboard clearContents];
  [pasteboard setString:password forType:NSPasteboardTypeString];
  return password;
}

/**
 * 补齐运行时配置里的默认项（当前只有首页推荐数据源）。
 * 已有配置不覆盖，只在缺项时补一行，用户随时可以在 config.env 里改回去。
 */
- (void)ensureDefaultSettings {
  NSURL *url = [self configURL];
  NSString *existing = [NSString stringWithContentsOfURL:url encoding:NSUTF8StringEncoding error:nil] ?: @"";
  NSArray<NSString *> *lines = [existing componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet];
  for (NSString *line in lines) {
    NSString *trimmed = [line stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if ([trimmed hasPrefix:@"DEFAULT_RECOMMEND_SOURCE="]) return;
  }
  NSString *newline = [NSString stringWithFormat:@"%c", 10];
  NSMutableString *contents = [NSMutableString string];
  if (existing.length > 0) {
    [contents appendString:existing];
    if (![existing hasSuffix:newline]) {
      [contents appendString:newline];
    }
  }
  [contents appendString:@"# 首页推荐数据源：douban（豆瓣热门）/ bangumi / hot-list"];
  [contents appendString:newline];
  [contents appendString:@"DEFAULT_RECOMMEND_SOURCE=douban"];
  [contents appendString:newline];
  [contents writeToURL:url atomically:YES encoding:NSUTF8StringEncoding error:nil];
}

/**
 * 与服务端 src/lib/auth.ts 保持一致：由密码派生会话密钥，再用 HMAC-SHA256 签出会话 token。
 * 服务端 verifySession 会独立校验签名，所以本地算出来的会话 Cookie 能直接通过登录校验。
 */
- (NSString *)sessionTokenForPassword:(NSString *)password proxySecret:(NSString *)proxySecret {
  NSString *secret = proxySecret;
  if (secret.length == 0) {
    NSString *material = [password stringByAppendingString:@":libretv::session-salt"];
    NSData *materialData = [material dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(materialData.bytes, (CC_LONG)materialData.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
      [hex appendFormat:@"%02x", digest[i]];
    }
    secret = hex;
  }

  long long ttl = 90LL * 24 * 60 * 60 * 1000;
  long long expiresAt = (long long)(NSDate.date.timeIntervalSince1970 * 1000.0) + ttl;
  NSString *payload = [NSString stringWithFormat:@"%lld", expiresAt];
  NSData *keyData = [secret dataUsingEncoding:NSUTF8StringEncoding];
  NSData *payloadData = [payload dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char mac[CC_SHA256_DIGEST_LENGTH];
  CCHmac(kCCHmacAlgSHA256, keyData.bytes, keyData.length, payloadData.bytes, payloadData.length, mac);
  NSMutableString *signature = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    [signature appendFormat:@"%02x", mac[i]];
  }
  return [NSString stringWithFormat:@"%@.%@", payload, signature];
}

/** 把本机密码算出的会话 Cookie 注入 WebView：打开即用，不需要在应用里再手输密码 */
- (void)injectSessionCookie {
  NSString *password = self.effectivePassword;
  if (password.length == 0) return;
  NSString *proxySecret = self.runtimeConfig[@"PROXY_SECRET"];
  NSString *token = [self sessionTokenForPassword:password proxySecret:proxySecret];
  self.sessionToken = token;
  NSMutableDictionary *properties = [@{
    NSHTTPCookieName: @"ltv_session",
    NSHTTPCookieValue: token,
    NSHTTPCookiePath: @"/",
    NSHTTPCookieDomain: @"127.0.0.1",
  } mutableCopy];
  [properties setObject:[NSDate.date dateByAddingTimeInterval:90 * 24 * 60 * 60] forKey:NSHTTPCookieExpires];
  NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:properties];
  [[WKWebsiteDataStore defaultDataStore].httpCookieStore setCookie:cookie completionHandler:^{
    [self logMessage:@"会话 Cookie 已注入 WebView"];
  }];
}

/**
 * 首次启动的欢迎页：展示这台电脑的访问密码与局域网地址。
 * 密码已写进 config.env 并复制到剪贴板，这里只是告诉用户它是什么。
 */
- (void)showWelcomePage {
  NSString *password = self.effectivePassword;
  NSString *lan = [self lanAddress];
  NSString *html = [NSString stringWithFormat:
      @"<!DOCTYPE html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><style>"
      @"html,body{height:100vh;margin:0;background:#0b101a;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,Helvetica Neue,sans-serif;display:flex;align-items:center;justify-content:center}"
      @".card{width:540px;max-width:86vw;box-sizing:border-box;background:#141b28;border:1px solid #22304a;border-radius:14px;padding:30px 32px}"
      @"h1{font-size:19px;margin:0 0 6px}"
      @".sub{font-size:13px;color:#8fa0b8;margin:0 0 22px;line-height:1.6}"
      @".label{font-size:11px;color:#8fa0b8;letter-spacing:.12em;margin:0 0 8px}"
      @".pw{font-family:Menlo,monospace;font-size:24px;letter-spacing:2px;background:#0b101a;border:1px solid #2a3344;border-radius:8px;padding:12px 14px;color:#6ee7a8;word-break:break-all}"
      @".hint{font-size:12px;color:#6b7c95;margin:8px 0 24px}"
      @".block{border-top:1px solid #1d2739;padding-top:18px;margin:0 0 22px}"
      @".addr{font-family:Menlo,monospace;font-size:13px;color:#7fb2ff;word-break:break-all}"
      @".btn{display:block;text-align:center;text-decoration:none;background:#3b7ef5;color:#fff;font-size:14px;font-weight:600;border-radius:8px;padding:12px 20px;cursor:pointer}"
      @".note{font-size:11.5px;color:#5f7089;margin:16px 0 0;line-height:1.7}"
      @"</style></head><body><div class=card>"
      @"<h1>LibreTV 已就绪</h1>"
      @"<p class=sub>首次启动已为这台电脑生成一个专属访问密码。密码不打包在应用里，拷到别的电脑会各自生成一个。</p>"
      @"<p class=label>访问密码</p><div class=pw>%@</div>"
      @"<p class=hint id=tip>密码已复制到剪贴板，正在自动登录…</p>"
      @"<div class=block><p class=label>局域网访问地址（手机 / 平板需要输入上面的密码）</p><div class=addr>%@</div></div>"
      @"<button class=btn id=go disabled>进入 LibreTV</button>"
      @"<p class=note>想换密码：菜单「打开配置文件夹」，改 config.env 里的 PASSWORD，保存后重启应用。<br>密码保存在 ~/Library/Application Support/LibreTV/config.env，不会跟着应用拷走。</p>"
      @"</div><script>var pw='%@';var btn=document.getElementById('go');var tip=document.getElementById('tip');"
      @"fetch('/api/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})})"
      @".then(function(r){return r.json()}).then(function(d){btn.disabled=false;if(!(d&&d.success)){tip.textContent='自动登录未成功，进入后请手动输入上面的密码。';}})"
      @".catch(function(){btn.disabled=false;tip.textContent='自动登录未成功，进入后请手动输入上面的密码。';});"
      @"btn.addEventListener('click',function(){location.href='/';});</script></body></html>",
      password, lan, password];
  NSString *base = [[self serverURL].absoluteString stringByAppendingString:@"/__launch"];
  [self.webView loadHTMLString:html baseURL:[NSURL URLWithString:base]];
}

/** 已有密码时的启动页：自动完成登录后直接进入应用 */
- (void)showAutoLoginPage {
  NSString *password = self.effectivePassword;
  NSString *html = [NSString stringWithFormat:
      @"<!DOCTYPE html><html><head><meta charset=utf-8><style>"
      @"html,body{height:100vh;margin:0;background:#0b101a;color:#8fa0b8;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;font-size:14px}"
      @"</style></head><body><p>正在进入 LibreTV…</p>"
      @"<script>fetch('/api/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'%@'})})"
      @".then(function(){location.href='/'}).catch(function(){location.href='/'});</script></body></html>",
      password];
  NSString *base = [[self serverURL].absoluteString stringByAppendingString:@"/__launch"];
  [self.webView loadHTMLString:html baseURL:[NSURL URLWithString:base]];
}

/** 往 ~/Library/Logs/LibreTV/server.log 追加一行，便于在无图形界面时排查 */
- (void)logMessage:(NSString *)message {
  NSURL *url = [self logURL];
  if (![NSFileManager.defaultManager fileExistsAtPath:url.path]) return;
  NSString *newline = [NSString stringWithFormat:@"%c", 10];
  NSString *stamp = [NSDate.date.description substringToIndex:19];
  NSString *line = [NSString stringWithFormat:@"[app %@] %@%@", stamp, message, newline];
  NSFileHandle *handle = [NSFileHandle fileHandleForWritingAtPath:url.path];
  [handle seekToEndOfFile];
  [handle writeData:[line dataUsingEncoding:NSUTF8StringEncoding]];
  [handle closeFile];
}

- (NSURL *)logURL {
  NSURL *directory = [NSFileManager.defaultManager URLsForDirectory:NSLibraryDirectory inDomains:NSUserDomainMask].firstObject;
  directory = [directory URLByAppendingPathComponent:@"Logs/LibreTV" isDirectory:YES];
  [NSFileManager.defaultManager createDirectoryAtURL:directory withIntermediateDirectories:YES attributes:nil error:nil];
  return [directory URLByAppendingPathComponent:@"server.log"];
}

#pragma mark - 生命周期

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  [self configureMenu];
  [self installSignalHandlers];
  [self createWindow];
  [self startServer];
}

/**
 * 退出信号处理：被 kill / Ctrl-C 时也要把内置的服务进程收掉，
 * 否则 node 会变成孤儿进程继续占着端口，下一次启动就撞端口。
 */
- (void)installSignalHandlers {
  __weak typeof(self) weakSelf = self;
  if (self.signalSources != nil) return;
  self.signalSources = [NSMutableArray array];
  NSArray<NSNumber *> *signals = @[@(SIGTERM), @(SIGINT)];
  for (NSNumber *number in signals) {
    int signalNumber = number.intValue;
    dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, signalNumber, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(source, ^{
      LibreTVAppDelegate *strongSelf = weakSelf;
      if (strongSelf != nil) [strongSelf stopServer];
      exit(0);
    });
    signal(signalNumber, SIG_IGN);
    dispatch_resume(source);
    [self.signalSources addObject:source];
  }
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  self.shuttingDown = YES;
  [self stopServer];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
  return YES;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  [self.window makeKeyAndOrderFront:nil];
  return NO;
}

#pragma mark - 窗口

- (void)createWindow {
  WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
  configuration.websiteDataStore = [WKWebsiteDataStore defaultDataStore];

  WKWebView *webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1280, 820) configuration:configuration];
  webView.navigationDelegate = self;
  // macOS 的 WKWebView 没有内置文件选择面板：不设置 UIDelegate 并实现
  // runOpenPanelWithParameters，<input type="file"> 在应用里点击会毫无反应。
  webView.UIDelegate = self;
  webView.allowsBackForwardNavigationGestures = YES;
  self.webView = webView;

  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1280, 820)
                                                   styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                              NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
                                                     backing:NSBackingStoreBuffered
                                                       defer:NO];
  window.title = kAppTitle;
  window.minSize = NSMakeSize(880, 560);
  window.contentView = webView;
  window.delegate = self;
  window.tabbingMode = NSWindowTabbingModeDisallowed;
  [window center];
  [window setFrameAutosaveName:@"LibreTVMainWindow"];
  [window makeKeyAndOrderFront:nil];
  self.window = window;

  [NSApp activateIgnoringOtherApps:YES];
  [self showPlaceholder:@"正在启动 LibreTV 服务…"];
}

- (void)windowWillClose:(NSNotification *)notification {
  [NSApp terminate:nil];
}

- (void)showPlaceholder:(NSString *)message {
  NSString *html = [NSString stringWithFormat:
      @"<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>"
      @"html,body{height:100%%;margin:0;background:#0b101a;color:#e6edf3;"
      @"font-family:-apple-system,BlinkMacSystemFont,\"Helvetica Neue\",sans-serif;"
      @"display:flex;align-items:center;justify-content:center}"
      @".box{text-align:center}"
      @".spin{width:28px;height:28px;margin:0 auto 16px;border:3px solid #2a3344;"
      @"border-top-color:#4c8bf5;border-radius:50%%;animation:s 1s linear infinite}"
      @"@keyframes s{to{transform:rotate(360deg)}}"
      @"p{font-size:14px;opacity:.75;margin:0}</style></head><body>"
      @"<div class=\"box\"><div class=\"spin\"></div><p>%@</p></div>"
      @"</body></html>", message];
  [self.webView loadHTMLString:html baseURL:nil];
}

- (void)showErrorPage:(NSString *)title detail:(NSString *)detail {
  NSString *html = [NSString stringWithFormat:
      @"<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>"
      @"html,body{height:100%%;margin:0;background:#0b101a;color:#e6edf3;"
      @"font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;"
      @"align-items:center;justify-content:center;text-align:center;padding:40px}"
      @"h1{font-size:17px;margin:0 0 10px}p{font-size:13px;opacity:.7;margin:0;line-height:1.6}"
      @"code{background:#1a2230;padding:2px 6px;border-radius:4px}</style></head><body>"
      @"<div><h1>%@</h1><p>%@</p></div></body></html>", title, detail];
  [self.webView loadHTMLString:html baseURL:nil];
}

#pragma mark - 服务端

- (BOOL)isPortFree:(NSInteger)port {
  int handle = socket(AF_INET, SOCK_STREAM, 0);
  if (handle < 0) return NO;
  struct sockaddr_in address;
  memset(&address, 0, sizeof(address));
  address.sin_family = AF_INET;
  address.sin_port = htons((uint16_t)port);
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int reuse = 1;
  setsockopt(handle, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
  // macOS/BSD 上 bind 可能成功但 listen 失败（对方绑的是 0.0.0.0 通配地址），
  // 所以必须以 listen 的结果为准，否则会挑到一个实际占用的端口。
  BOOL free = NO;
  if (bind(handle, (struct sockaddr *)&address, sizeof(address)) == 0) {
    free = listen(handle, 1) == 0;
  }
  close(handle);
  return free;
}

- (NSInteger)findAvailablePort {
  for (NSInteger offset = 0; offset < kPortSearchCount; offset++) {
    NSInteger candidate = kPreferredPort + offset;
    if ([self isPortFree:candidate]) return candidate;
  }
  return kPreferredPort;
}

- (void)startServer {
  NSURL *nodeURL = [self bundledNodeURL];
  NSURL *appDirectory = [self bundledAppDirectory];
  NSURL *serverScript = [appDirectory URLByAppendingPathComponent:@"server.js"];

  if (![NSFileManager.defaultManager isExecutableFileAtPath:nodeURL.path]) {
    [self showErrorPage:@"应用包不完整" detail:@"未找到内置的 Node 运行时，请重新打包 LibreTV.app。"];
    [self showAlert:@"应用包不完整" detail:@"未找到内置的 Node 运行时（Resources/node/bin/node），请重新打包。"];
    return;
  }
  if (![NSFileManager.defaultManager fileExistsAtPath:serverScript.path]) {
    [self showErrorPage:@"应用包不完整" detail:@"未找到服务端产物（Resources/app/server.js），请重新打包。"];
    [self showAlert:@"应用包不完整" detail:@"未找到服务端产物（Resources/app/server.js），请重新打包。"];
    return;
  }

  self.port = [self findAvailablePort];

  NSURL *logURL = [self logURL];
  [NSFileManager.defaultManager createFileAtPath:logURL.path contents:nil attributes:nil];
  self.logHandle = [NSFileHandle fileHandleForWritingAtPath:logURL.path];
  [self.logHandle seekToEndOfFile];

  NSTask *task = [[NSTask alloc] init];
  task.executableURL = nodeURL;
  task.currentDirectoryURL = appDirectory;
  task.arguments = @[ serverScript.path ];
  // 首次启动（没有配置文件，或配置里没有 PASSWORD）时，为这台电脑生成一个专属密码并写回配置。
  // 密码不打包在 .app 里，所以把应用拷到别的 Mac 时会各自生成一个，互不影响。
  self.generatedPassword = [self ensurePasswordConfig];
  [self ensureDefaultSettings];

  NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
  environment[@"PORT"] = [NSString stringWithFormat:@"%ld", (long)self.port];
  environment[@"HOSTNAME"] = @"0.0.0.0";
  environment[@"NODE_ENV"] = @"production";
  environment[@"NEXT_TELEMETRY_DISABLED"] = @"1";
  // 用户配置优先（config.env 里的 PASSWORD / PROXY_SECRET 等覆盖默认值）
  NSDictionary<NSString *, NSString *> *userConfig = self.runtimeConfig;
  [self logMessage:[NSString stringWithFormat:@"读取到运行时配置：%@", [userConfig.allKeys componentsJoinedByString:@", "]]];
  [userConfig enumerateKeysAndObjectsUsingBlock:^(NSString *key, NSString *value, BOOL *stop) {
    environment[key] = value;
  }];
  task.environment = environment;

  self.effectivePassword = environment[@"PASSWORD"];
  if (self.effectivePassword.length == 0) {
    [self.logHandle closeFile];
    self.logHandle = nil;
    [self showErrorPage:@"访问密码创建失败" detail:@"未能把访问密码写入 ~/Library/Application Support/LibreTV/config.env，服务端会拒绝所有请求。"];
    return;
  }
  task.standardOutput = self.logHandle;
  task.standardError = self.logHandle;

  __weak typeof(self) weakSelf = self;
  task.terminationHandler = ^(NSTask *completedTask) {
    dispatch_async(dispatch_get_main_queue(), ^{
      LibreTVAppDelegate *strongSelf = weakSelf;
      if (strongSelf == nil || strongSelf.shuttingDown) return;
      if (strongSelf.serverTask != completedTask) return;
      [strongSelf.logHandle closeFile];
      strongSelf.logHandle = nil;
      strongSelf.serverTask = nil;
      [strongSelf.readinessTimer invalidate];
      strongSelf.readinessTimer = nil;
      [strongSelf showErrorPage:@"服务已停止" detail:@"LibreTV 服务意外退出，请查看 ~/Library/Logs/LibreTV/server.log。"];
    });
  };

  NSError *error = nil;
  if (![task launchAndReturnError:&error]) {
    [self.logHandle closeFile];
    self.logHandle = nil;
    [self showErrorPage:@"服务未能启动" detail:error.localizedDescription];
    [self showAlert:@"服务未能启动" detail:error.localizedDescription];
    return;
  }
  self.serverTask = task;
  self.startupDate = NSDate.date;
  self.readinessRequestInFlight = NO;
  self.readinessTimer = [NSTimer scheduledTimerWithTimeInterval:0.4
                                                          target:self
                                                        selector:@selector(checkReadiness:)
                                                        userInfo:nil
                                                         repeats:YES];
}

- (void)checkReadiness:(NSTimer *)timer {
  if (self.readinessRequestInFlight) return;
  if (!self.serverTask.isRunning) {
    [timer invalidate];
    self.readinessTimer = nil;
    return;
  }
  if (-self.startupDate.timeIntervalSinceNow > kStartupTimeout) {
    [timer invalidate];
    self.readinessTimer = nil;
    [self showErrorPage:@"启动超时" detail:@"LibreTV 服务在 90 秒内没有就绪，请查看 ~/Library/Logs/LibreTV/server.log。"];
    return;
  }

  self.readinessRequestInFlight = YES;
  NSURL *statusURL = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/api/status", (long)self.port]];
  NSURLSessionDataTask *request = [NSURLSession.sharedSession dataTaskWithURL:statusURL
      completionHandler:^(__unused NSData *data, NSURLResponse *response, __unused NSError *error) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.readinessTimer != timer) return;
      self.readinessRequestInFlight = NO;
      if (![(NSHTTPURLResponse *)response isKindOfClass:NSHTTPURLResponse.class]) return;
      if (((NSHTTPURLResponse *)response).statusCode != 200) return;
      [timer invalidate];
      self.readinessTimer = nil;
      [self finishStartup];
    });
  }];
  [request resume];
}

- (void)loadHomePage {
  [self.webView loadRequest:[NSURLRequest requestWithURL:[self serverURL]]];
}

/** 服务就绪后的收尾：注入本机会话 Cookie，再决定是显示欢迎页还是直接进入应用 */
- (void)finishStartup {
  [self injectSessionCookie];
  [self verifySessionToken];
  if (self.generatedPassword.length > 0) {
    [self showWelcomePage];
  } else {
    [self showAutoLoginPage];
  }
}

- (void)stopServer {
  [self.readinessTimer invalidate];
  self.readinessTimer = nil;
  self.readinessRequestInFlight = NO;

  NSTask *task = self.serverTask;
  self.serverTask = nil;
  if (task.isRunning) {
    pid_t pid = task.processIdentifier;
    // NSTask 在独立进程组中运行 Next，监听端口的是它派生的 worker。
    BOOL ownGroup = getpgid(pid) == pid;
    pid_t target = ownGroup ? -pid : pid;
    kill(target, SIGTERM);
    for (int i = 0; i < 100 && kill(target, 0) == 0; i++) usleep(20000);
    if (kill(target, 0) == 0) kill(target, SIGKILL);
    [task waitUntilExit];
  }
  if (self.logHandle != nil) {
    [self.logHandle closeFile];
    self.logHandle = nil;
  }
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
  if (webView.title.length > 0) self.window.title = webView.title;
  // 稍后在页面里实测一次会话，把结果写进日志（无需截图即可验证自动登录是否生效）
  __weak typeof(self) weakSelf = self;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    LibreTVAppDelegate *strongSelf = weakSelf;
    if (strongSelf == nil) return;
    [strongSelf verifySessionInPage:webView];
  });
}

/** 在当前页面里请求一次 /api/status，看拿到的是不是已登录状态 */
- (void)verifySessionInPage:(WKWebView *)webView {
  NSString *start = @"window.__ltvCheck='PENDING';fetch('/api/status',{credentials:'same-origin'}).then(function(r){return r.json()}).then(function(d){window.__ltvCheck=d.verified===true?'LTVAUTH_OK':'LTVAUTH_FAIL'}).catch(function(){window.__ltvCheck='LTVAUTH_ERROR'});'go'";
  [webView evaluateJavaScript:start completionHandler:nil];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    [webView evaluateJavaScript:@"window.__ltvCheck" completionHandler:^(id result, NSError *error) {
      [self logMessage:[NSString stringWithFormat:@"页面会话校验：%@", result ?: @"无结果"]];
    }];
  });
}

/** 用注入的 token 直接请求一次 /api/status，确认本地签名与服务端一致 */
- (void)verifySessionToken {
  NSString *token = self.sessionToken;
  if (token.length == 0) return;
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/api/status", (long)self.port]];
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
  [request setValue:[NSString stringWithFormat:@"ltv_session=%@", token] forHTTPHeaderField:@"Cookie"];
  [[NSURLSession.sharedSession dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    BOOL verified = [json[@"verified"] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
      [self logMessage:[NSString stringWithFormat:@"服务端会话校验：%@", verified ? @"通过" : @"未通过"]];
    });
  }] resume];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation
    withError:(NSError *)error {
  [self showErrorPage:@"页面加载失败" detail:error.localizedDescription];
}

#pragma mark - WKUIDelegate

/**
 * macOS 的 WKWebView 不会自动弹出文件选择面板，必须由应用自己接入 NSOpenPanel。
 * 不实现这个方法时，页面里的 <input type="file"> 点击会静默失效（无报错、无面板）。
 */
- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
    initiatedByFrame:(WKFrameInfo *)frame
    completionHandler:(void (^)(NSArray<NSURL *> * _Nullable))completionHandler {
  NSOpenPanel *panel = [NSOpenPanel openPanel];
  panel.canChooseFiles = YES;
  panel.canChooseDirectories = NO;
  panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
  panel.allowsOtherFileTypes = YES;
  panel.prompt = @"选择";
  // WKOpenPanelParameters 只暴露 allowsMultipleSelection / allowsDirectories，
  // 不带 allowedContentTypes，因此这里不做类型过滤：文件是否合法交给应用侧校验。

  __block NSArray<NSURL *> *chosen = nil;
  void (^finish)(NSModalResponse) = ^(NSModalResponse response) {
    // 用户取消时必须回调 nil，否则 WebView 的文件选择流程会卡死（后续点击都不再触发）
    if (response == NSModalResponseOK) {
      chosen = panel.URLs;
    }
    completionHandler(chosen);
  };

  if (self.window != nil) {
    [panel beginSheetModalForWindow:self.window completionHandler:finish];
  } else {
    finish([panel runModal]);
  }
}

#pragma mark - 菜单

- (void)configureMenu {
  NSMenu *mainMenu = [[NSMenu alloc] initWithTitle:kAppTitle];

  // 应用菜单
  NSMenuItem *appItem = [[NSMenuItem alloc] initWithTitle:kAppTitle action:nil keyEquivalent:@""];
  NSMenu *appMenu = [[NSMenu alloc] initWithTitle:kAppTitle];
  // 显式指定 target：菜单动作不再依赖响应链查找，避免在没有 key window 时动作失效。
  NSMenuItem *browserItem = [[NSMenuItem alloc] initWithTitle:@"在浏览器中打开" action:@selector(openInBrowser:) keyEquivalent:@"b"];
  browserItem.target = self;
  [appMenu addItem:browserItem];

  NSMenuItem *restartItem = [[NSMenuItem alloc] initWithTitle:@"重新启动服务" action:@selector(restartServer:) keyEquivalent:@"R"];
  restartItem.target = self;
  [appMenu addItem:restartItem];

  NSMenuItem *lanItem = [[NSMenuItem alloc] initWithTitle:@"复制局域网访问地址" action:@selector(copyLanAddress:) keyEquivalent:@"l"];
  lanItem.target = self;
  [appMenu addItem:lanItem];

  NSMenuItem *passwordItem = [[NSMenuItem alloc] initWithTitle:@"复制访问密码" action:@selector(copyPassword:) keyEquivalent:@""];
  passwordItem.target = self;
  [appMenu addItem:passwordItem];

  NSMenuItem *configItem = [[NSMenuItem alloc] initWithTitle:@"打开配置文件夹" action:@selector(openConfigFolder:) keyEquivalent:@""];
  configItem.target = self;
  [appMenu addItem:configItem];
  [appMenu addItem:NSMenuItem.separatorItem];
  [appMenu addItem:NSMenuItem.separatorItem];
  [appMenu addItemWithTitle:[NSString stringWithFormat:@"退出 %@", kAppTitle] action:@selector(terminate:) keyEquivalent:@"q"];
  appItem.submenu = appMenu;
  [mainMenu addItem:appItem];

  // 编辑菜单（WKWebView 里的文本框必须依赖这些项才能剪切/复制/粘贴）
  NSMenuItem *editItem = [[NSMenuItem alloc] initWithTitle:@"编辑" action:nil keyEquivalent:@""];
  NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
  [editMenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
  [editMenu addItemWithTitle:@"重做" action:@selector(redo:) keyEquivalent:@"Z"];
  [editMenu addItem:NSMenuItem.separatorItem];
  [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
  [editMenu addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
  [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
  [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
  editItem.submenu = editMenu;
  [mainMenu addItem:editItem];

  // 视图菜单
  NSMenuItem *viewItem = [[NSMenuItem alloc] initWithTitle:@"视图" action:nil keyEquivalent:@""];
  NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"视图"];
  [viewMenu addItemWithTitle:@"重新加载页面" action:@selector(reloadPage:) keyEquivalent:@"r"];
  [viewMenu addItemWithTitle:@"后退" action:@selector(goBack:) keyEquivalent:@"["];
  [viewMenu addItemWithTitle:@"前进" action:@selector(goForward:) keyEquivalent:@"]"];
  [viewMenu addItem:NSMenuItem.separatorItem];
  [viewMenu addItemWithTitle:@"实际大小" action:@selector(zoomPage:) keyEquivalent:@"0"];
  [viewMenu addItemWithTitle:@"进入全屏幕" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
  viewItem.submenu = viewMenu;
  [mainMenu addItem:viewItem];

  // 窗口菜单
  NSMenuItem *windowItem = [[NSMenuItem alloc] initWithTitle:@"窗口" action:nil keyEquivalent:@""];
  NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"窗口"];
  [windowMenu addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  [windowMenu addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
  [windowMenu addItem:NSMenuItem.separatorItem];
  [windowMenu addItemWithTitle:@"前置全部窗口" action:@selector(arrangeInFront:) keyEquivalent:@""];
  windowItem.submenu = windowMenu;
  [mainMenu addItem:windowItem];

  NSApp.mainMenu = mainMenu;
  NSApp.windowsMenu = windowMenu;
}

- (void)openInBrowser:(id)sender {
  [NSWorkspace.sharedWorkspace openURL:[self serverURL]];
}

/** 取本机局域网 IPv4（跳过回环与虚拟网卡，取第一个可用地址） */
- (NSString *)lanIPv4Address {
  struct ifaddrs *interfaces = NULL;
  if (getifaddrs(&interfaces) != 0) return nil;
  NSString *result = nil;
  for (struct ifaddrs *cursor = interfaces; cursor != NULL; cursor = cursor->ifa_next) {
    if (cursor->ifa_addr == NULL) continue;
    if ((cursor->ifa_flags & IFF_UP) == 0) continue;
    if ((cursor->ifa_flags & IFF_LOOPBACK) != 0) continue;
    if (cursor->ifa_addr->sa_family != AF_INET) continue;
    char buffer[INET_ADDRSTRLEN] = {0};
    struct sockaddr_in *addr = (struct sockaddr_in *)cursor->ifa_addr;
    if (inet_ntop(AF_INET, &addr->sin_addr, buffer, sizeof(buffer)) == NULL) continue;
    NSString *name = [NSString stringWithUTF8String:cursor->ifa_name];
    // 优先常见物理网卡
    if ([name isEqualToString:@"en0"] || [name isEqualToString:@"en1"]) {
      result = [NSString stringWithUTF8String:buffer];
      break;
    }
    if (result == nil) result = [NSString stringWithUTF8String:buffer];
  }
  freeifaddrs(interfaces);
  return result;
}

/** 局域网访问地址：手机 / 平板在同一 Wi-Fi 下直接用浏览器打开 */
- (NSString *)lanAddress {
  NSString *ip = [self lanIPv4Address];
  if (ip.length == 0) return [self serverURL].absoluteString;
  return [NSString stringWithFormat:@"http://%@:%ld", ip, (long)self.port];
}

- (void)copyLanAddress:(id)sender {
  NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
  [pasteboard clearContents];
  [pasteboard setString:[self lanAddress] forType:NSPasteboardTypeString];
}

- (void)copyPassword:(id)sender {
  NSString *password = self.effectivePassword;
  if (password.length == 0) return;
  NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
  [pasteboard clearContents];
  [pasteboard setString:password forType:NSPasteboardTypeString];
}

- (void)openConfigFolder:(id)sender {
  [NSWorkspace.sharedWorkspace openURL:[self configURL].URLByDeletingLastPathComponent];
}

- (void)restartServer:(id)sender {
  [self stopServer];
  [self showPlaceholder:@"正在重启 LibreTV 服务…"];
  [self startServer];
}

- (void)reloadPage:(id)sender {
  [self.webView reload];
}

- (void)goBack:(id)sender {
  [self.webView goBack];
}

- (void)goForward:(id)sender {
  [self.webView goForward];
}

- (void)zoomPage:(id)sender {
  self.webView.pageZoom = 1.0;
}

- (void)toggleFullScreen:(id)sender {
  [self.window toggleFullScreen:nil];
}

- (void)showAlert:(NSString *)title detail:(NSString *)detail {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = title;
  alert.informativeText = detail;
  alert.alertStyle = NSAlertStyleWarning;
  [alert runModal];
}

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSApplication *application = NSApplication.sharedApplication;
    application.activationPolicy = NSApplicationActivationPolicyRegular;
    // NSApplication.delegate 是弱引用：这里用静态变量强持有，保证菜单动作与生命周期回调始终有效。
    static LibreTVAppDelegate *delegate = nil;
    delegate = [[LibreTVAppDelegate alloc] init];
    application.delegate = delegate;
    [application run];
  }
  return 0;
}

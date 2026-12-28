#import <Cocoa/Cocoa.h>
#import <signal.h>
#import <unistd.h>

@interface LibreTVAppDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSTask *serverTask;
@property(nonatomic, strong) NSFileHandle *logHandle;
@property(nonatomic, strong) NSTimer *readinessTimer;
@property(nonatomic, strong) NSDate *startupDate;
@property(nonatomic, assign) BOOL browserOpenedForLaunch;
@property(nonatomic, assign) BOOL readinessRequestInFlight;
@end

@implementation LibreTVAppDelegate

- (NSURL *)projectDirectory {
  return NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
}

- (NSURL *)serverURL {
  return [NSURL URLWithString:@"http://127.0.0.1:8080"];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  [self configureMenu];
  [self startServer];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  [self stopServer];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  [self openLibreTV:nil];
  return NO;
}

- (void)configureMenu {
  NSMenu *mainMenu = [[NSMenu alloc] initWithTitle:@"LibreTV"];
  NSMenuItem *applicationItem = [[NSMenuItem alloc] initWithTitle:@"LibreTV" action:nil keyEquivalent:@""];
  NSMenu *applicationMenu = [[NSMenu alloc] initWithTitle:@"LibreTV"];
  [applicationMenu addItemWithTitle:@"打开 LibreTV" action:@selector(openLibreTV:) keyEquivalent:@"o"];
  [applicationMenu addItemWithTitle:@"重新启动服务" action:@selector(restartServer:) keyEquivalent:@"r"];
  [applicationMenu addItem:NSMenuItem.separatorItem];
  [applicationMenu addItemWithTitle:@"退出 LibreTV" action:@selector(terminate:) keyEquivalent:@"q"];
  applicationItem.submenu = applicationMenu;
  [mainMenu addItem:applicationItem];
  NSApp.mainMenu = mainMenu;
}

- (void)openLibreTV:(id)sender {
  [NSWorkspace.sharedWorkspace openURL:self.serverURL];
}

- (void)restartServer:(id)sender {
  [self stopServer];
  [self startServer];
}

- (BOOL)isPortInUse {
  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/lsof"];
  task.arguments = @[ @"-nP", @"-iTCP:8080", @"-sTCP:LISTEN", @"-t" ];
  NSPipe *pipe = [NSPipe pipe];
  task.standardOutput = pipe;
  task.standardError = [NSFileHandle fileHandleWithNullDevice];
  @try {
    [task launchAndReturnError:nil];
    [task waitUntilExit];
  } @catch (NSException *exception) {
    return NO;
  }
  NSData *output = [pipe.fileHandleForReading readDataToEndOfFile];
  return output.length > 0;
}

- (NSString *)nodeExecutable {
  for (NSString *candidate in @[ @"/opt/homebrew/bin/node", @"/usr/local/bin/node", @"/usr/bin/node" ]) {
    if ([NSFileManager.defaultManager isExecutableFileAtPath:candidate]) return candidate;
  }
  return nil;
}

- (NSURL *)logURL {
  NSURL *directory = [NSFileManager.defaultManager URLsForDirectory:NSLibraryDirectory inDomains:NSUserDomainMask].firstObject;
  directory = [directory URLByAppendingPathComponent:@"Logs/LibreTV" isDirectory:YES];
  [NSFileManager.defaultManager createDirectoryAtURL:directory withIntermediateDirectories:YES attributes:nil error:nil];
  return [directory URLByAppendingPathComponent:@"server.log"];
}

- (void)startServer {
  if (self.serverTask.running) return;
  if ([self isPortInUse]) {
    [self showError:@"端口 8080 正被占用" detail:@"请先在终端停止旧的 LibreTV 服务，然后重新打开此应用。"];
    return;
  }

  NSString *nodePath = [self nodeExecutable];
  NSURL *nextURL = [self.projectDirectory URLByAppendingPathComponent:@"node_modules/next/dist/bin/next"];
  if (!nodePath) {
    [self showError:@"未找到 Node.js" detail:@"请安装 Node.js 后再打开 LibreTV.app。"];
    return;
  }
  if (![NSFileManager.defaultManager fileExistsAtPath:nextURL.path]) {
    [self showError:@"未找到项目依赖" detail:@"请先在项目目录运行 npm install，然后重新打开 LibreTV.app。"];
    return;
  }

  NSURL *logURL = self.logURL;
  [NSFileManager.defaultManager createFileAtPath:logURL.path contents:nil attributes:nil];
  self.logHandle = [NSFileHandle fileHandleForWritingAtPath:logURL.path];
  [self.logHandle seekToEndOfFile];

  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:nodePath];
  task.currentDirectoryURL = self.projectDirectory;
  task.arguments = @[ nextURL.path, @"dev", @"-p", @"8080", @"--hostname", @"0.0.0.0" ];
  task.standardOutput = self.logHandle;
  task.standardError = self.logHandle;
  __weak typeof(self) weakSelf = self;
  task.terminationHandler = ^(NSTask *completedTask) {
    dispatch_async(dispatch_get_main_queue(), ^{
      LibreTVAppDelegate *strongSelf = weakSelf;
      if (strongSelf.serverTask != completedTask) return;
      [strongSelf.logHandle closeFile];
      strongSelf.logHandle = nil;
      strongSelf.serverTask = nil;
      [strongSelf.readinessTimer invalidate];
      NSString *title = completedTask.terminationStatus == 0 ? @"LibreTV 服务已停止" : @"LibreTV 服务未能启动";
      [strongSelf showError:title detail:@"请查看 ~/Library/Logs/LibreTV/server.log；常见原因是端口被占用或 Node.js 配置异常。"];
    });
  };

  NSError *error = nil;
  if (![task launchAndReturnError:&error]) {
    [self.logHandle closeFile];
    self.logHandle = nil;
    [self showError:@"LibreTV 服务未能启动" detail:error.localizedDescription];
    return;
  }
  self.serverTask = task;
  self.startupDate = NSDate.date;
  self.browserOpenedForLaunch = NO;
  self.readinessRequestInFlight = NO;
  self.readinessTimer = [NSTimer scheduledTimerWithTimeInterval:0.5 target:self selector:@selector(checkReadiness:) userInfo:nil repeats:YES];
}

- (void)checkReadiness:(NSTimer *)timer {
  if (self.readinessRequestInFlight) return;
  if (!self.serverTask.running) {
    [timer invalidate];
    return;
  }
  if (-[self.startupDate timeIntervalSinceNow] > 45) {
    [timer invalidate];
    [self showError:@"LibreTV 启动超时" detail:@"请查看 ~/Library/Logs/LibreTV/server.log。"];
    return;
  }
  self.readinessRequestInFlight = YES;
  NSURLSessionDataTask *request = [NSURLSession.sharedSession dataTaskWithURL:self.serverURL completionHandler:^(__unused NSData *data, NSURLResponse *response, __unused NSError *error) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.readinessTimer != timer) return;
      self.readinessRequestInFlight = NO;
      if (![(NSHTTPURLResponse *)response isKindOfClass:NSHTTPURLResponse.class]) return;
      if (self.browserOpenedForLaunch) return;
      self.browserOpenedForLaunch = YES;
      [timer invalidate];
      [self openLibreTV:nil];
    });
  }];
  [request resume];
}

- (void)stopServer {
  [self.readinessTimer invalidate];
  self.readinessTimer = nil;
  self.readinessRequestInFlight = NO;
  NSTask *task = self.serverTask;
  self.serverTask = nil;
  if (task.running) {
    pid_t pid = task.processIdentifier;
    // NSTask 在独立进程组中运行 Next，监听端口的是它派生的 worker。
    BOOL ownGroup = getpgid(pid) == pid;
    pid_t target = ownGroup ? -pid : pid;
    kill(target, SIGTERM);
    for (int i = 0; i < 100 && kill(target, 0) == 0; i++) usleep(20000);
    if (kill(target, 0) == 0) kill(target, SIGKILL);
    [task waitUntilExit];
  }
  [self.logHandle closeFile];
  self.logHandle = nil;
}

- (void)showError:(NSString *)title detail:(NSString *)detail {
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
    LibreTVAppDelegate *delegate = [[LibreTVAppDelegate alloc] init];
    application.delegate = delegate;
    [application run];
  }
  return 0;
}

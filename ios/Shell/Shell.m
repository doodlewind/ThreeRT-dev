// The iOS shell for one packaged ThreeRT game (ios/README.md).
//
// One window, one view controller, one page. The page runs on the main thread:
// CADisplayLink ticks it, touches, controllers and the keyboard reach it as the
// same events the Android shell sends (android/INPUT.md), and its fetches read
// the game's own folder (app/ in the bundle, or the CLI's dev server).
#import <UIKit/UIKit.h>
#import <QuartzCore/CAMetalLayer.h>
#import <GameController/GameController.h>
#import "Splash.h"
#include "threert.h"

static NSString *const Page = @"https://app.threert.local/index.html";
static const CGFloat Width = 960, Height = 540;

// ---- The game's files ---------------------------------------------------------

/** The file a request names inside the game's folder, or nil (Bundled.java has the same rules). */
static NSString *BundledPath(NSString *url) {
    NSURLComponents *c = [NSURLComponents componentsWithString:url];
    if (!c || ![c.scheme isEqualToString:@"https"] || ![c.host isEqualToString:@"app.threert.local"] || c.port || c.user || c.password) return nil;
    NSString *path = c.path;
    if (path.length < 2 || ![path hasPrefix:@"/"] || [path hasSuffix:@"/"]) return nil;
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    for (NSString *part in [[path substringFromIndex:1] componentsSeparatedByString:@"/"]) {
        if (part.length == 0) return nil;
        if ([part isEqualToString:@"."]) continue;
        if ([part isEqualToString:@".."]) { if (!parts.count) return nil; [parts removeLastObject]; continue; }
        if ([part hasPrefix:@"."] || [part containsString:@"\\"]) return nil;
        [parts addObject:part];
    }
    return parts.count ? [parts componentsJoinedByString:@"/"] : nil;
}

static NSString *Mime(NSString *path) {
    static NSDictionary<NSString *, NSString *> *types;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        types = @{@"js": @"text/javascript", @"mjs": @"text/javascript", @"json": @"application/json", @"html": @"text/html",
                  @"txt": @"text/plain", @"css": @"text/css", @"png": @"image/png", @"jpg": @"image/jpeg", @"jpeg": @"image/jpeg",
                  @"webp": @"image/webp", @"ktx2": @"image/ktx2", @"svg": @"image/svg+xml", @"glb": @"model/gltf-binary",
                  @"gltf": @"model/gltf+json", @"mp3": @"audio/mpeg", @"ogg": @"audio/ogg", @"wav": @"audio/wav",
                  @"m4a": @"audio/mp4", @"wasm": @"application/wasm", @"woff2": @"font/woff2", @"ttf": @"font/ttf"};
    });
    return types[path.pathExtension.lowercaseString] ?: @"application/octet-stream";
}

static NSString *JSON(id object) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
    return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
}

// ---- The view the page draws into ------------------------------------------------

@protocol TouchSink
- (void)touches:(NSSet<UITouch *> *)touches phase:(NSString *)phase;
@end

@interface GameView : UIView
@property (weak) id<TouchSink> sink;
@end

@implementation GameView
+ (Class)layerClass { return [CAMetalLayer class]; }
- (void)touchesBegan:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self.sink touches:t phase:@"down"]; }
- (void)touchesMoved:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self.sink touches:t phase:@"move"]; }
- (void)touchesEnded:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self.sink touches:t phase:@"up"]; }
- (void)touchesCancelled:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self.sink touches:t phase:@"cancel"]; }
@end

// ---- The page -----------------------------------------------------------------------

@interface ShellViewController : UIViewController <TouchSink>
- (void)message:(NSString *)json;
@end

static void Sink(const char *message, void *context) {
    [(__bridge ShellViewController *)context message:[NSString stringWithUTF8String:message]];
}

@implementation ShellViewController {
    GameView *_game;
    SplashView *_splash;
    UIButton *_card;
    CADisplayLink *_link;
    NSDictionary *_app;
    NSString *_dev;
    BOOL _started, _presented, _failed, _background;
    CGSize _drawable;
    NSMutableDictionary<NSNumber *, NSURLSessionTask *> *_tasks;
    NSMapTable<UITouch *, NSNumber *> *_touches;
    int _nextTouch;
    NSMutableDictionary<NSString *, NSNumber *> *_held;
    float _axes[4];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    _tasks = [NSMutableDictionary dictionary];
    _touches = [NSMapTable weakToStrongObjectsMapTable];
    _held = [NSMutableDictionary dictionary];
    _game = [[GameView alloc] initWithFrame:self.view.bounds];
    _game.multipleTouchEnabled = YES;
    _game.sink = self;
    _game.backgroundColor = UIColor.blackColor;
    [self.view addSubview:_game];
    _splash = [[SplashView alloc] initWithFrame:self.view.bounds];
    [self.view addSubview:_splash];
#if THREERT_DEV
    _dev = [NSUserDefaults.standardUserDefaults stringForKey:@"threertDev"];
#endif
    threert_set_sink(Sink, (__bridge void *)self);
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(controllersChanged) name:GCControllerDidConnectNotification object:nil];
    [center addObserver:self selector:@selector(controllersChanged) name:GCControllerDidDisconnectNotification object:nil];
    [center addObserver:self selector:@selector(background) name:UIApplicationDidEnterBackgroundNotification object:nil];
    [center addObserver:self selector:@selector(foreground) name:UIApplicationWillEnterForegroundNotification object:nil];
    [self controllersChanged];
    [self load];
}

- (BOOL)prefersStatusBarHidden { return YES; }
- (BOOL)prefersHomeIndicatorAutoHidden { return YES; }
- (UIRectEdge)preferredScreenEdgesDeferringSystemGestures { return UIRectEdgeAll; }
- (UIInterfaceOrientationMask)supportedInterfaceOrientations { return UIInterfaceOrientationMaskLandscape; }
- (BOOL)canBecomeFirstResponder { return YES; }
- (void)viewDidAppear:(BOOL)animated { [super viewDidAppear:animated]; [self becomeFirstResponder]; }

/** The game's box: 16:9, as large as fits, centered. Its pixels: the manifest's resolution at most. */
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    CGRect bounds = self.view.bounds;
    CGFloat w = MIN(bounds.size.width, bounds.size.height * 16 / 9), h = round(w * 9 / 16);
    _game.frame = CGRectMake(round((bounds.size.width - w) / 2), round((bounds.size.height - h) / 2), w, h);
    _splash.frame = bounds;
    _card.frame = bounds;
    CGFloat scale = self.view.window.screen.scale ?: UIScreen.mainScreen.scale;
    CGFloat height = MIN([_app[@"resolution"] doubleValue] ?: 720, round(h * scale));
    CGSize drawable = CGSizeMake(round(height * 16 / 9), height);
    if (CGSizeEqualToSize(drawable, _drawable) || drawable.width < 16) return;
    _drawable = drawable;
    ((CAMetalLayer *)_game.layer).drawableSize = drawable;
    if (_started) [self check:threert_resize(drawable.width, drawable.height, drawable.height / Height)];
    else if (_app) [self start];
}

// ---- Starting ------------------------------------------------------------------------

/** Reads app.json, from the bundle or the dev server, then starts once the view has a size. */
- (void)load {
    [self read:@"app.json" done:^(NSData *data, NSString *error) {
        NSDictionary *app = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        if (![app isKindOfClass:NSDictionary.class]) { [self fail:error ?: @"app.json is not valid JSON"]; return; }
        self->_app = app;
        [self splash];
        self->_drawable = CGSizeZero;
        [self.view setNeedsLayout];
    }];
}

/** The game's splash until its first frame; its colour behind the game's box as well. */
- (void)splash {
    NSDictionary *splash = _app[@"splash"];
    [_splash splash:splash];
    self.view.backgroundColor = _game.backgroundColor = _splash.backgroundColor;
    NSString *image = [splash isKindOfClass:NSDictionary.class] ? splash[@"image"] : nil;
    if ([image isKindOfClass:NSString.class] && image.length) [self read:image done:^(NSData *data, NSString *error) {
        UIImage *picture = data ? [UIImage imageWithData:data] : nil;
        if (picture) [self->_splash image:picture];
    }];
}

/** A file of the game's folder. The callback runs on the main thread. */
- (NSURLSessionTask *)read:(NSString *)path done:(void (^)(NSData *data, NSString *error))done {
    if (!_dev) {
        NSString *file = [[NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"app"] stringByAppendingPathComponent:path];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSData *data = [NSData dataWithContentsOfFile:file options:NSDataReadingMappedIfSafe error:nil];
            dispatch_async(dispatch_get_main_queue(), ^{ done(data, data ? nil : @"404"); });
        });
        return nil;
    }
    NSURL *url = [NSURL URLWithString:path relativeToURL:[NSURL URLWithString:[_dev stringByAppendingString:@"/"]]];
    NSURLSessionTask *task = [NSURLSession.sharedSession dataTaskWithURL:url completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (error) done(nil, error.localizedDescription);
            else if (status != 200) done(nil, status == 404 ? @"404" : [NSString stringWithFormat:@"HTTP %ld", (long)status]);
            else done(data, nil);
        });
    }];
    [task resume];
    return task;
}

/** What this device gives a game (android/INPUT.md). A phone or tablet always has touch. */
- (NSArray<NSString *> *)capabilities {
    NSMutableArray *caps = [NSMutableArray arrayWithObject:@"input.touch"];
    for (GCController *c in GCController.controllers) {
        if (!c.extendedGamepad && !c.microGamepad) continue;
        if (![caps containsObject:@"input.buttons"]) [caps addObject:@"input.buttons"];
        if (c.extendedGamepad && ![caps containsObject:@"input.analog.left"]) [caps addObjectsFromArray:@[@"input.analog.left", @"input.analog.right"]];
    }
    if (GCKeyboard.coalescedKeyboard) [caps addObject:@"input.text"];
    return caps;
}

/** The scheme this device plays the game with, or nil and why not (catalog/capabilities.ts admit). */
- (NSString *)schemeFor:(NSArray<NSString *> *)caps mode:(NSString *)mode reason:(NSString **)reason {
    NSDictionary *input = _app[@"input"];
    NSString *other = [mode isEqualToString:@"touch"] ? @"gamepad" : @"touch";
    for (NSString *scheme in @[mode, other]) {
        NSDictionary *spec = input[scheme];
        if (![spec isKindOfClass:NSDictionary.class]) continue;
        BOOL ok = YES;
        for (NSString *need in spec[@"needs"]) if (![caps containsObject:need]) ok = NO;
        if (ok) return scheme;
    }
    *reason = input[@"touch"] ? @"This game needs a touchscreen it can use." : @"This game needs a game controller. Connect one and try again.";
    return nil;
}

- (void)start {
    if (_started || _failed || CGSizeEqualToSize(_drawable, CGSizeZero)) return;
    NSArray *caps = [self capabilities];
    // As on Android: a controller means controller mode; touch still works.
    NSString *mode = [caps containsObject:@"input.buttons"] ? @"gamepad" : @"touch", *reason = nil;
#if THREERT_DEV
    // -threertInput touch|gamepad: try the other mode in a development build.
    NSString *forced = [NSUserDefaults.standardUserDefaults stringForKey:@"threertInput"];
    if ([forced isEqualToString:@"touch"] || [forced isEqualToString:@"gamepad"]) mode = forced;
#endif
    NSString *scheme = [self schemeFor:caps mode:mode reason:&reason];
    if (!scheme) { [self fail:reason]; return; }
    _started = YES;
    [self read:@"game.js" done:^(NSData *code, NSString *error) {
        if (!code) { self->_started = NO; [self fail:self->_dev ? [NSString stringWithFormat:@"No game.js from the dev server %@: %@", self->_dev, error] : @"This app has no game.js"]; return; }
        NSString *runtime = [NSString stringWithContentsOfFile:[NSBundle.mainBundle pathForResource:@"runtime" ofType:@"js"] encoding:NSUTF8StringEncoding error:nil];
        NSString *three = [NSString stringWithContentsOfFile:[NSBundle.mainBundle pathForResource:@"three" ofType:@"js"] encoding:NSUTF8StringEncoding error:nil];
        NSString *game = [[NSString alloc] initWithData:code encoding:NSUTF8StringEncoding];
        if (!runtime || !three || !game) { self->_started = NO; [self fail:@"The app is missing its runtime"]; return; }
        NSString *title = self->_app[@"name"] ?: @"Game";
        NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
        NSMutableDictionary *boot = [@{
            @"platform": @"ios",
            @"game": @{@"slug": @"app", @"title": title, @"input": self->_app[@"input"] ?: @{}},
            @"url": Page, @"title": title, @"tune": @"handheld", @"resolution": @(self->_drawable.height),
            // Where the page library keeps what the game saves (its localStorage).
            @"saves": @{@"folder": [support stringByAppendingPathComponent:@"Saves"], @"game": @"app"},
            @"input": @{@"capabilities": caps, @"mode": mode, @"scheme": scheme},
        } mutableCopy];
        if (self->_dev) boot[@"devServer"] = self->_dev;
        CGSize d = self->_drawable;
        if (![self check:threert_start((__bridge void *)self->_game.layer, d.width, d.height, d.height / Height, JSON(boot).UTF8String, runtime.UTF8String)]) return;
        if (![self check:threert_eval(three.UTF8String, "three.js")]) return;
        if (![self check:threert_eval(game.UTF8String, "game.js")]) return;
        self->_link = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick)];
        if (@available(iOS 15.0, *)) self->_link.preferredFrameRateRange = CAFrameRateRangeMake(30, 60, 60);
        [self->_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    }];
}

- (void)tick {
    if (_background || _failed) return;
    bool presented = false;
    if (![self check:threert_frame(&presented)]) return;
    if (presented && !_presented) {
        _presented = YES;
        [_splash stop];
        [UIView animateWithDuration:0.15 animations:^{ self->_splash.alpha = 0; } completion:^(BOOL done) { self->_splash.hidden = YES; }];
        [self drive];
    }
}

/** -threertDrive '[[ms, event], …]' in a development build: input events at
 * times after the first frame, for smoke tests on a simulator nobody touches. */
- (void)drive {
#if THREERT_DEV
    // Read raw: NSUserDefaults drops an argument it cannot parse as a property list.
    NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
    NSUInteger at = [args indexOfObject:@"-threertDrive"];
    NSString *script = at != NSNotFound && at + 1 < args.count ? args[at + 1] : nil;
    NSArray *steps = script ? [NSJSONSerialization JSONObjectWithData:[script dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil] : nil;
    if (![steps isKindOfClass:NSArray.class]) return;
    for (NSArray *step in steps) {
        if (![step isKindOfClass:NSArray.class] || step.count != 2 || ![step[1] isKindOfClass:NSDictionary.class]) continue;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)([step[0] doubleValue] * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            [self send:step[1]];
        });
    }
#endif
}

/** False, and the error card, when a call failed. */
- (BOOL)check:(char *)error {
    if (!error) return YES;
    NSString *text = [NSString stringWithUTF8String:error];
    threert_free(error);
    [self fail:text];
    return NO;
}

- (void)fail:(NSString *)reason {
    if (_failed) return;
    _failed = YES;
    NSLog(@"ThreeRT: %@", reason);
    [_splash stop];
    [_link invalidate];
    _link = nil;
    for (NSURLSessionTask *task in _tasks.allValues) [task cancel];
    [_tasks removeAllObjects];
    if (_started) threert_stop();
    _started = NO;
    UIButtonConfiguration *style = [UIButtonConfiguration plainButtonConfiguration];
    style.contentInsets = NSDirectionalEdgeInsetsMake(40, 60, 40, 60);
    style.baseForegroundColor = [UIColor colorWithWhite:0.9 alpha:1];
    style.title = [NSString stringWithFormat:@"%@\n\n%@\n\nTap to try again", _app[@"name"] ?: @"ThreeRT", reason];
    style.titleAlignment = UIButtonConfigurationTitleAlignmentCenter;
    _card = [UIButton buttonWithConfiguration:style primaryAction:nil];
    _card.backgroundColor = [UIColor colorWithWhite:0.04 alpha:0.92];
    [_card addTarget:self action:@selector(retry) forControlEvents:UIControlEventTouchUpInside];
    _card.frame = self.view.bounds;
    [self.view addSubview:_card];
}

- (void)retry {
    [_card removeFromSuperview];
    _card = nil;
    _failed = _presented = NO;
    _splash.hidden = NO;
    _splash.alpha = 1;
    [_splash start];
    _drawable = CGSizeZero;
    if (_app) [self.view setNeedsLayout]; else [self load];
}

// ---- What the page asks for ---------------------------------------------------------

- (void)message:(NSString *)json {
    NSDictionary *m = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *type = m[@"type"];
    if ([type isEqualToString:@"fetch"]) [self fetch:m];
    else if ([type isEqualToString:@"abort"]) { [_tasks[m[@"id"]] cancel]; [_tasks removeObjectForKey:m[@"id"]]; }
    else if ([type isEqualToString:@"error"]) dispatch_async(dispatch_get_main_queue(), ^{ [self fail:m[@"message"] ?: @"The game stopped"]; });
}

- (void)fetch:(NSDictionary *)m {
    NSNumber *ident = m[@"id"];
    NSString *url = m[@"url"], *method = m[@"method"] ?: @"GET", *path = BundledPath(url);
    if (!path || !([method isEqualToString:@"GET"] || [method isEqualToString:@"HEAD"])) {
        NSString *error = [NSString stringWithFormat:@"A packaged game reads only its own files: %@", url];
        dispatch_async(dispatch_get_main_queue(), ^{ [self reply:@{@"type": @"net", @"id": ident, @"error": error} data:nil]; });
        return;
    }
    NSURLSessionTask *task = [self read:path done:^(NSData *data, NSString *error) {
        if (self->_dev && !self->_tasks[ident]) return;
        [self->_tasks removeObjectForKey:ident];
        if (data) [self reply:@{@"type": @"net", @"id": ident, @"url": url, @"status": @200, @"mime": Mime(path)} data:[method isEqualToString:@"HEAD"] ? [NSData data] : data];
        else if ([error isEqualToString:@"404"]) [self reply:@{@"type": @"net", @"id": ident, @"url": url, @"status": @404, @"mime": @"text/plain"} data:[[@"Not in the app: " stringByAppendingString:path] dataUsingEncoding:NSUTF8StringEncoding]];
        else [self reply:@{@"type": @"net", @"id": ident, @"error": error} data:nil];
    }];
    if (task) _tasks[ident] = task;
}

- (void)reply:(NSDictionary *)info data:(NSData *)data {
    if (!_started || _failed) return;
    [self check:threert_event(JSON(info).UTF8String, data ? data.bytes ?: (const uint8_t *)"" : NULL, data.length)];
}

- (void)send:(NSDictionary *)event {
    if (_started && !_failed) [self check:threert_event(JSON(event).UTF8String, NULL, 0)];
}

// ---- Input ---------------------------------------------------------------------------

- (void)touches:(NSSet<UITouch *> *)touches phase:(NSString *)phase {
    CGSize size = _game.bounds.size;
    if (size.width <= 0) return;
    for (UITouch *touch in touches) {
        NSNumber *ident = [_touches objectForKey:touch];
        if (!ident) {
            if (![phase isEqualToString:@"down"]) continue;
            ident = @(++_nextTouch);
            [_touches setObject:ident forKey:touch];
        }
        CGPoint p = [touch locationInView:_game];
        [self send:@{@"type": @"touch", @"phase": phase, @"id": ident, @"x": @(p.x * Width / size.width), @"y": @(p.y * Height / size.height)}];
        if ([phase isEqualToString:@"up"] || [phase isEqualToString:@"cancel"]) [_touches removeObjectForKey:touch];
    }
}

- (void)button:(NSString *)code down:(BOOL)down {
    BOOL was = [_held[code] boolValue];
    if (was == down) return;
    _held[code] = @(down);
    [self send:@{@"type": @"button", @"code": code, @"down": @(down)}];
}

- (void)controllersChanged {
    for (GCController *c in GCController.controllers) {
        GCExtendedGamepad *pad = c.extendedGamepad;
        if (!pad) continue;
        __weak ShellViewController *weak = self;
        pad.valueChangedHandler = ^(GCExtendedGamepad *g, GCControllerElement *element) { [weak gamepad:g]; };
    }
}

- (void)gamepad:(GCExtendedGamepad *)g {
    NSDictionary<NSString *, GCControllerButtonInput *> *buttons = @{
        @"a": g.buttonA, @"b": g.buttonB, @"x": g.buttonX, @"y": g.buttonY,
        @"l1": g.leftShoulder, @"r1": g.rightShoulder, @"l2": g.leftTrigger, @"r2": g.rightTrigger,
        @"up": g.dpad.up, @"down": g.dpad.down, @"left": g.dpad.left, @"right": g.dpad.right, @"start": g.buttonMenu};
    for (NSString *code in buttons) [self button:code down:buttons[code].isPressed];
    if (g.buttonOptions) [self button:@"select" down:g.buttonOptions.isPressed];
    // The page's y points down the screen, as on Android.
    float axes[4] = {g.leftThumbstick.xAxis.value, -g.leftThumbstick.yAxis.value, g.rightThumbstick.xAxis.value, -g.rightThumbstick.yAxis.value};
    BOOL moved = NO;
    for (int i = 0; i < 4; i++) if (fabsf(axes[i] - _axes[i]) > 0.01f) moved = YES;
    if (!moved) return;
    memcpy(_axes, axes, sizeof axes);
    [self send:@{@"type": @"axis", @"lx": @(axes[0]), @"ly": @(axes[1]), @"rx": @(axes[2]), @"ry": @(axes[3])}];
}

/** A hardware keyboard (and the Mac's, in the simulator): arrows, Space or Return for A, Escape for B. */
- (NSString *)keyCode:(UIPress *)press {
    switch (press.key.keyCode) {
        case UIKeyboardHIDUsageKeyboardUpArrow: return @"up";
        case UIKeyboardHIDUsageKeyboardDownArrow: return @"down";
        case UIKeyboardHIDUsageKeyboardLeftArrow: return @"left";
        case UIKeyboardHIDUsageKeyboardRightArrow: return @"right";
        case UIKeyboardHIDUsageKeyboardSpacebar: case UIKeyboardHIDUsageKeyboardReturnOrEnter: return @"a";
        case UIKeyboardHIDUsageKeyboardEscape: return @"b";
        case UIKeyboardHIDUsageKeyboardX: return @"x";
        case UIKeyboardHIDUsageKeyboardY: return @"y";
        default: return nil;
    }
}
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    BOOL used = NO;
    for (UIPress *p in presses) { NSString *code = [self keyCode:p]; if (code) { [self button:code down:YES]; used = YES; } }
    if (!used) [super pressesBegan:presses withEvent:event];
}
- (void)pressesEnded:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    BOOL used = NO;
    for (UIPress *p in presses) { NSString *code = [self keyCode:p]; if (code) { [self button:code down:NO]; used = YES; } }
    if (!used) [super pressesEnded:presses withEvent:event];
}
- (void)pressesCancelled:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event { [self pressesEnded:presses withEvent:event]; }

// ---- Lifecycle -----------------------------------------------------------------------

- (void)background {
    _background = YES;
    _link.paused = YES;
    [_held removeAllObjects];
    if (_started && !_failed) {
        [self send:@{@"type": @"suspend"}];
        [self check:threert_visible(false)];
    }
}

- (void)foreground {
    _background = NO;
    if (_started && !_failed) {
        [self check:threert_visible(true)];
        [self send:@{@"type": @"resume"}];
    }
    _link.paused = NO;
}

@end

// ---- App -------------------------------------------------------------------------------

@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@end

@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.rootViewController = [ShellViewController new];
    [self.window makeKeyAndVisible];
}
@end

@interface AppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation AppDelegate
- (UISceneConfiguration *)application:(UIApplication *)app configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    UISceneConfiguration *config = [[UISceneConfiguration alloc] initWithName:@"Default" sessionRole:session.role];
    config.delegateClass = SceneDelegate.class;
    return config;
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(AppDelegate.class));
    }
}

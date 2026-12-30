import Combine
import GameController
import QuartzCore
import SwiftUI
import UIKit
import WebKit

// One running title on iPhone: the Android host's page (android/native, src/ios.rs C ABI) presenting into a
// CAMetalLayer, as in ThreeRT for macOS (macos/ThreeRT/Page.swift) and the game shell (ios/Shell). The library opens
// one page at a time. The native page (its state is thread-local in src/ios.rs) lives on a thread of its own, where its
// display link ticks: a frame that holds the page for seconds (the first one compiles the shaders and builds the ray
// tracing structures) leaves the main thread free, so the loading card keeps moving and the back button works. Touches
// go to the page as Android's do (the titles draw their own touch controls), through the HUD's web view once the page
// has one.

private let sink: threert_sink = { message, context in
    guard let message, let context else { return }
    let engine = Unmanaged<Engine>.fromOpaque(context).takeUnretainedValue()
    engine.message(String(cString: message))
}

/// The page's thread: a run loop for the page's calls (in the order they were posted) and its display link.
final class PageThread: Thread {
    static let shared: PageThread = {
        let thread = PageThread()
        thread.name = "ThreeRT page"
        thread.qualityOfService = .userInteractive
        // JavaScriptCore without a JIT and naga recurse deeply; a secondary thread's stack is 512 KB by default.
        thread.stackSize = 16 << 20
        thread.start()
        thread.ready.wait()
        return thread
    }()

    private var loop: CFRunLoop?
    private let ready = DispatchSemaphore(value: 0)

    override func main() {
        loop = CFRunLoopGetCurrent()
        RunLoop.current.add(Port(), forMode: .default)
        ready.signal()
        while true { _ = autoreleasepool { RunLoop.current.run(mode: .default, before: .distantFuture) } }
    }

    /// Runs `block` on the page's thread after what was posted before it.
    func post(_ block: @escaping () -> Void) {
        CFRunLoopPerformBlock(loop, CFRunLoopMode.commonModes.rawValue) { autoreleasepool { block() } }
        CFRunLoopWakeUp(loop)
    }
}

/// One started page, on the page's thread. It reaches the Page (main thread) with DispatchQueue.main.async, the Page
/// reaches it with PageThread.post; what a closed page still had on its way is dropped on either side.
private final class Engine: NSObject {
    private unowned let page: Page
    private let diagnostic: Bool
    /// The view's layer, held until the native page has let go of it.
    private var layer: CAMetalLayer?
    private var size: CGSize
    private var paused: Bool
    private var link: CADisplayLink?
    private var running = false
    private var drawn = false
    /// The page has asked for files since it last built, and how many of its fetches are still open.
    private var reading = false
    private var pending = 0
    private var frames = 0, shown = 0
    /// The page answered the ray tracing switch: the next frame on screen has the change.
    private var rayFramePending = false
    private var stamp = CACurrentMediaTime(), busy: CFTimeInterval = 0
    private let lock = NSLock()
    private var _closed = false
    /// Set by the Page (any thread): the page's next call is its stop.
    var closed: Bool {
        get { lock.withLock { _closed } }
        set { lock.withLock { _closed = newValue } }
    }

    init(page: Page, layer: CAMetalLayer, size: CGSize, paused: Bool, diagnostic: Bool) {
        self.page = page
        self.layer = layer
        self.size = size
        self.paused = paused
        self.diagnostic = diagnostic
    }

    /// Runs `f` with the Page on the main thread unless the Page has moved on from this engine.
    private func main(_ f: @escaping (Page) -> Void) {
        DispatchQueue.main.async { [self] in
            guard page.engine === self else { return }
            f(page)
        }
    }

    func start(boot: String, runtime: String, scripts: [(code: String, url: String)]) {
        guard !closed, let layer else { return }
        threert_set_sink(sink, Unmanaged.passUnretained(self).toOpaque())
        running = true
        let target = Unmanaged.passUnretained(layer).toOpaque()
        guard check(threert_start(target, Int32(size.width), Int32(size.height), Float(size.height / StageHeight), boot, runtime)) else { return }
        for script in scripts {
            guard !closed else { return }
            guard check(threert_eval(script.code, script.url)) else { return }
        }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
        link.add(to: .current, forMode: .common)
        link.isPaused = paused
        self.link = link
        thermal()
        if paused { _ = check(threert_visible(false)) }
    }

    /// How hot the phone is: the quality controller gives up some of the picture before iOS lowers the clocks.
    func thermal() {
        event(json(["type": "stats", "thermal": ProcessInfo.processInfo.thermalState.rawValue, "refresh": 60]))
    }

    /// Closes the native page and gives the layer back to the main thread.
    func stop() {
        link?.invalidate()
        link = nil
        if running { threert_stop() }
        running = false
        if let held = layer { DispatchQueue.main.async { withExtendedLifetime(held) {} } }
        layer = nil
    }

    @objc private func tick() {
        guard running, !paused else { return }
        guard !closed else { return stop() }
        // The page has the files it asked for and works on them: its next frame builds the scene with what it has.
        if !drawn, reading, pending == 0 {
            reading = false
            main { $0.building() }
        }
        var presented = false
        let begin = CACurrentMediaTime()
        #if !targetEnvironment(simulator)
        // What the processor saves is the GPU's: the phone has one budget for both. (In the simulator the thread would be of
        // a class for which macOS calls the link six times a second.)
        if let link { threert_pace(link.targetTimestamp - link.timestamp) }
        #endif
        guard check(threert_frame(&presented)) else { return }
        frames += 1
        if presented { shown += 1 }
        if presented, !drawn {
            drawn = true
            main { $0.firstFrame() }
        }
        if presented, rayFramePending {
            rayFramePending = false
            main { $0.state.rayFrame() }
        }
        if diagnostic {
            let now = CACurrentMediaTime()
            busy += now - begin
            if frames % 120 == 0 {
                NSLog("ThreeRT frames %d presented %d · %.1f fps · %.1f ms in frame", frames, shown, 120 / (now - stamp), busy / 120 * 1000)
                let rate = String(format: "%.1f fps · %.1f ms in frame · %dx%d", 120 / (now - stamp), busy / 120 * 1000, Int(size.width), Int(size.height))
                main { $0.rate(rate) }
                stamp = now
                busy = 0
            }
        }
    }

    @discardableResult
    private func check(_ error: UnsafeMutablePointer<CChar>?) -> Bool {
        guard let error else { return true }
        let text = String(cString: error)
        threert_free(error)
        stop()
        main { $0.fail(text) }
        return false
    }

    func event(_ json: String) {
        guard running, !closed else { return }
        check(threert_event(json, nil, 0))
    }

    /// A fetch's answer from the main thread.
    func reply(_ event: [String: Any], _ data: Data?) {
        pending = max(0, pending - 1)
        guard running, !closed else { return }
        if let data, !data.isEmpty {
            _ = data.withUnsafeBytes { raw in
                check(threert_event(json(event), raw.bindMemory(to: UInt8.self).baseAddress, data.count))
            }
        } else if data != nil {
            // An empty body still needs a pointer: NULL means "no body".
            var zero: UInt8 = 0
            check(threert_event(json(event), &zero, 0))
        } else {
            check(threert_event(json(event), nil, 0))
        }
    }

    func resize(_ size: CGSize) {
        self.size = size
        guard running, !closed else { return }
        check(threert_resize(Int32(size.width), Int32(size.height), Float(size.height / StageHeight)))
    }

    func visible(_ on: Bool) {
        paused = !on
        link?.isPaused = !on
        guard running, !closed else { return }
        check(threert_visible(on))
    }

    /// What the page posted during one of its calls. Its answers wait for the next turn of the page's run loop.
    func message(_ text: String) {
        guard let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any], let type = m["type"] as? String else { return }
        switch type {
        case "fetch":
            guard let id = m["id"] as? Int, let url = m["url"] as? String else { return }
            pending += 1
            if !drawn { reading = true }
            let method = (m["method"] as? String) ?? "GET"
            main { $0.fetch(id: id, method: method, url: url) }
        case "abort":
            if let id = m["id"] as? Int { main { $0.abort(id) } }
        case "error":
            let reason = (m["message"] as? String) ?? "The game stopped"
            main { $0.fail(reason) }
        case "status":
            if let s = m["message"] as? String, !s.isEmpty {
                let short = s.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? s
                main { $0.status(short) }
            }
        case "overlay":
            main { $0.overlay(m, raw: text) }
        case "cursor":
            // No pointer to lock on a touchscreen: the page keeps its touch look.
            if (m["grab"] as? Bool) == true {
                let answer = json(["type": "pointerLock", "active": false])
                PageThread.shared.post { self.event(answer) }
            }
        case "rayTracing":
            let on = (m["enabled"] as? Bool) ?? false, available = (m["available"] as? Bool) ?? false
            let reason = m["reason"] as? String
            NSLog("ThreeRT ray tracing: %@, %@", available ? "available" : "unavailable", on ? "on" : "off")
            RunLog.line("ray tracing: \(available ? "available" : "unavailable"), \(on ? "on" : "off")\(reason.map { " (\($0))" } ?? "")")
            rayFramePending = true
            main { $0.state.rayReport(enabled: on, available: available, reason: reason) }
        case "gpu":
            let name = (m["name"] as? String) ?? "", rays = (m["rayQueries"] as? Bool) ?? false
            RunLog.line("gpu \(name) · ray queries \(rays ? "yes" : "no")")
            main { _ in RayDevice.shared.report(gpu: name, rayQueries: rays) }
        case "compatibility":
            main { _ in Reports.shared.page(m) }
        case "stats":
            // The records a measuring run asked for (THREERT_STATS_LOG), and the answer to a question (Hooks).
            if let line = m["log"] as? String { StatsLog.write(Data(line.utf8)) }
            if let value = m["value"], let line = try? JSONSerialization.data(withJSONObject: value) { StatsLog.write(line) }
        case "frameRate":
            // The rate the quality controller settled on: an even 30 instead of anything between 30 and 60.
            if let fps = (m["fps"] as? NSNumber)?.floatValue, fps > 0 {
                link?.preferredFrameRateRange = CAFrameRateRange(minimum: min(30, fps), maximum: fps < 60 ? fps : 60, preferred: min(fps, 60))
            }
        case "diagnostic":
            guard diagnostic else { return }
            NSLog("ThreeRT diagnostic: %@", text)
            RunLog.line(text)
            main { $0.diagnostic(m) }
        default:
            break
        }
    }
}

/// The CAMetalLayer view the page draws into. Touches on it (before the page has a HUD) reach the page directly.
final class GameView: UIView {
    weak var page: Page?
    override class var layerClass: AnyClass { CAMetalLayer.self }
    var metal: CAMetalLayer { layer as! CAMetalLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = true
        // Clear until the first frame (PlayerView.drawn): the loading card behind shows through.
        backgroundColor = .clear
        metal.isOpaque = false
        metal.contentsGravity = .resize
        metal.needsDisplayOnBoundsChange = false
    }
    required init?(coder: NSCoder) { fatalError() }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) { page?.touches(touches, "down", in: self) }
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) { page?.touches(touches, "move", in: self) }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { page?.touches(touches, "up", in: self) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { page?.touches(touches, "cancel", in: self) }
}

/// The game's box (16:9, centred) and the HUD view on top of it.
final class PlayerView: UIView {
    let game = GameView(frame: .zero)
    var hud: WKWebView? { didSet { oldValue?.removeFromSuperview(); if let hud { insertSubview(hud, aboveSubview: game); setNeedsLayout() } } }
    var onLayout: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isMultipleTouchEnabled = true
        addSubview(game)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The first frame is on the screen: from now on the view is the game in black bars. Until then it is clear, and the
    /// player's loading card (the poster and what the page is doing) shows through it and under the HUD.
    func drawn() {
        backgroundColor = .black
        game.backgroundColor = .black
        game.metal.isOpaque = true
    }

    /// The largest 16:9 box that fits, centred (on a phone held sideways: the full height, bars at the sides).
    var box: CGRect {
        let w = min(bounds.width, bounds.height * 16 / 9), h = (w * 9 / 16).rounded()
        return CGRect(x: ((bounds.width - w) / 2).rounded(), y: ((bounds.height - h) / 2).rounded(), width: w.rounded(), height: h)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        game.frame = box
        // (The HUD's document is 960 CSS pixels wide: its viewport scales it to the box.)
        hud?.frame = box
        onLayout?()
    }
}

/// The page's UIKit view in SwiftUI.
struct PageHost: UIViewRepresentable {
    let view: PlayerView
    func makeUIView(context: Context) -> UIView {
        let box = UIView()
        // Clear: before the first frame the loading card behind shows through the page's view.
        box.backgroundColor = .clear
        view.frame = box.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        box.addSubview(view)
        return box
    }
    func updateUIView(_ box: UIView, context: Context) {
        guard view.superview !== box else { return }
        box.subviews.forEach { $0.removeFromSuperview() }
        view.frame = box.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        box.addSubview(view)
    }
}

/// The HUD's web view: transparent, never scrolls or zooms, no callouts.
final class HUDView: WKWebView {
    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        isOpaque = false
        backgroundColor = .clear
        scrollView.backgroundColor = .clear
        scrollView.isScrollEnabled = false
        scrollView.bounces = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.pinchGestureRecognizer?.isEnabled = false
        allowsLinkPreview = false
        isMultipleTouchEnabled = true
        #if DEBUG
        isInspectable = true
        #endif
    }
    required init?(coder: NSCoder) { fatalError() }
    override var safeAreaInsets: UIEdgeInsets { .zero }
}

/// Style sheets, pictures and fonts of the HUD in an app that carries its game: a web view asks for https addresses
/// itself, and nobody answers at this one. So the HUD's document is in another scheme, and what the page names from its
/// own place is found there too.
final class CarriedFiles: NSObject, WKURLSchemeHandler {
    static let scheme = "threert-game"
    private let resources: Resources
    private var next = 0, open: [ObjectIdentifier: Int] = [:]
    init(_ resources: Resources) { self.resources = resources }

    /// What the page says, or its own address, with the files of the app in this scheme.
    static func point(_ said: String, _ page: URL) -> String {
        guard let host = page.host else { return said }
        return said.replacingOccurrences(of: "https://\(host)/", with: "\(scheme)://\(host)/")
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let asked = task.request.url, var parts = URLComponents(url: asked, resolvingAgainstBaseURL: true) else { return task.didFailWithError(URLError(.badURL)) }
        parts.scheme = "https"
        next += 1
        let id = -next, key = ObjectIdentifier(task)
        open[key] = id
        resources.fetch(id: id, method: "GET", url: parts.url?.absoluteString ?? "") { [weak self] event, data in
            guard let self, self.open[key] == id else { return }
            self.open[key] = nil
            guard let data, event["status"] as? Int == 200 else { return task.didFailWithError(URLError(.fileDoesNotExist)) }
            task.didReceive(URLResponse(url: asked, mimeType: event["mime"] as? String, expectedContentLength: data.count, textEncodingName: nil))
            task.didReceive(data)
            task.didFinish()
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { open[ObjectIdentifier(task)] = nil }
}

/// The running title: its views, files and input. Main thread only; the page itself runs on PageThread (Engine).
final class Page: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let shared = Page()

    let state = PlayerState()
    private(set) var launch: Launch?
    private(set) var view: PlayerView?
    private var resources: Resources?
    /// The started page, until it stops or fails.
    fileprivate private(set) var engine: Engine?
    private var failed = false
    private var drawable = CGSize.zero
    private var hudReady = false
    private var observers: [NSObjectProtocol] = []
    private var held: [String: Bool] = [:]
    private var axes: [Float] = [0, 0, 0, 0]
    private var touchIds: [ObjectIdentifier: Int] = [:]
    private var nextTouch = 0
    private var progress: Timer?
    private var background = false
    /// Package files the page has read (each counted once).
    private var servedURLs: Set<String> = []
    /// THREERT_DIAGNOSTIC=1 in a test run, or Settings → Diagnostics: the page reports its GPU and ray tracing
    /// state (three-hybrid.ts) and the player shows them with the frame rate, for a screenshot sent as TestFlight
    /// feedback.
    private var diagnostic: Bool { ProcessInfo.processInfo.environment["THREERT_DIAGNOSTIC"] == "1" || Preferences.shared.diagnostics }
    private var diagnosticReport: [String] = [], diagnosticRate = "", diagnosticNotes: [String] = []

    /// The view to show for `launch`; the page starts once it has a size.
    func open(_ launch: Launch) -> PlayerView {
        close()
        Reports.shared.begin(launch)
        RunLog.line("open \(launch.id) (\(launch.renderer)) · \(RunLog.memory())")
        self.launch = launch
        failed = false
        hudReady = false
        background = UIApplication.shared.applicationState == .background
        drawable = .zero
        state.stage = "Opening"
        state.presented = false
        state.drawn = false
        state.served = 0
        state.expected = launch.bytes
        state.reading = false
        servedURLs = []
        state.failure = nil
        state.locked = false
        state.rayOpen(hybrid: launch.renderer == "hybrid", locked: RayLocks.locked(launch.id, gpu: RayDevice.shared.gpu))
        state.diagnostics = []
        diagnosticReport = []
        diagnosticRate = ""
        diagnosticNotes = []
        let start = HTTP.shared.received
        progress = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self else { return }
            let now = HTTP.shared.received - start
            if self.state.received != now { self.state.received = now }
        }
        resources = Resources(scope: launch.scope, pins: launch.pins)
        let view = PlayerView(frame: .zero)
        view.game.page = self
        view.onLayout = { [weak self] in self?.layout() }
        self.view = view
        installInput()
        // A game is played without touching the screen for a while (a controller, a cutscene): keep it awake.
        UIApplication.shared.isIdleTimerDisabled = true
        return view
    }

    /// Stops the page and forgets the title. The page stops on its thread once its current call returns (a long
    /// frame finishes first); `wait` holds the main thread for that, up to two seconds, before the app exits.
    func close(wait: Bool = false) {
        progress?.invalidate()
        progress = nil
        stopEngine(wait: wait)
        Reports.shared.end()
        state.reportShown = false
        resources?.close()
        resources = nil
        if let hud = view?.hud {
            hud.configuration.userContentController.removeScriptMessageHandler(forName: "trt")
            hud.navigationDelegate = nil
        }
        view?.hud = nil
        view = nil
        launch = nil
        removeInput()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func stopEngine(wait: Bool = false) {
        guard let engine else { return }
        self.engine = nil
        engine.closed = true
        let done = DispatchSemaphore(value: 0)
        PageThread.shared.post {
            engine.stop()
            done.signal()
        }
        if wait { _ = done.wait(timeout: .now() + 2) }
    }

    // ---- Size and start ---------------------------------------------------------------

    private func layout() {
        guard let view, let launch, !failed else { return }
        let box = view.box
        let scale = view.window?.screen.scale ?? view.traitCollection.displayScale
        // Until the page has said whether it traces, what the person chose stands for it.
        let traced = launch.renderer == "hybrid" && rayTracingWanted && RayDevice.hardware && (!state.rayReported || state.rayTracingAvailable)
        let cap = Preferences.shared.resolution(for: launch, traced: traced)
        let height = min(CGFloat(cap), (box.height * max(scale, 1)).rounded())
        let size = CGSize(width: (height * 16 / 9).rounded(), height: height)
        guard size.width >= 16, size != drawable else { return }
        drawable = size
        // (The page sets the layer's drawable size when it configures its surface.)
        if let engine { PageThread.shared.post { engine.resize(size) } }
        else { start() }
    }

    private func asset(_ name: String) -> String? {
        guard let url = Bundle.main.url(forResource: name, withExtension: nil, subdirectory: "page") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    private var rayTracingWanted: Bool { state.rayLocked || Preferences.shared.rayTracing }

    private func start() {
        guard let launch, let view, engine == nil, !failed, drawable != .zero else { return }
        guard let runtime = asset("runtime.js"), let player = asset("player.js"), let pad = asset("pad.js") else {
            return fail("ThreeRT is missing its page runtime. Reinstall the app.")
        }
        let hybrid = launch.renderer == "hybrid"
        let three = launch.needsThree ? asset(hybrid ? "three-hybrid.js" : "three.js") : nil
        if launch.needsThree, three == nil { return fail("ThreeRT is missing three.js. Reinstall the app.") }
        // What the phone has and the scheme the title declares for it (android/INPUT.md). The page shows the controls
        // that scheme calls for (its own touch controls on a coarse pointer); the app adds none. The library has
        // already said when a title cannot be played here; this refuses one that got past it.
        let device = InputDevice.shared
        device.update()
        let admission = device.admit(launch.game["input"])
        guard admission.ok, let scheme = admission.scheme else { return fail("\(launch.title): \(admission.reason)") }
        RunLog.line("input \(device.mode.rawValue) [\(device.capabilities.sorted().joined(separator: ","))] → \(scheme.rawValue), pointer \(admission.pointer)")
        var boot: [String: Any] = [
            "platform": "ios",
            "game": launch.game,
            "url": launch.url.absoluteString,
            "title": launch.title,
            "resolution": Int(drawable.height),
            "benchmark": false,
            "renderer": "native",
            "adaptive": false,
            "initialHeight": Int(drawable.height),
            "minNormalHeight": 324,
            "targetFps": 0,
            "quality": "",
            "fixed": true,
            "preset": "original",
            "frameLatency": 2,
            "tune": hybrid ? "stock" : "handheld",
            "saves": Paths.saves(launch.id),
            "companion": false,
            "input": ["capabilities": device.capabilities.sorted(), "mode": device.mode.rawValue, "scheme": scheme.rawValue],
        ]
        if hybrid { boot["rayTracing"] = rayTracingWanted }
        if diagnostic { boot["diagnostic"] = true }
        // What it can cool away without a fan, with the display on: a game chooses the scene it loads by it (docs/STATS.md).
        boot["watts"] = UIDevice.current.userInterfaceIdiom == .pad ? 8 : 5
        // The rendering statistics (docs/STATS.md): the panel, and what a measuring run sets.
        var stats = (ProcessInfo.processInfo.environment["THREERT_STATS"].flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [String: Any]) ?? [:]
        if stats["shown"] == nil { stats["shown"] = false }
        boot["stats"] = stats
        // Settings of the rays for a measuring run, in place of the game's own (THREERT_TRACING, Hooks.swift).
        if let tracing = ProcessInfo.processInfo.environment["THREERT_TRACING"].flatMap({ try? JSONSerialization.jsonObject(with: Data($0.utf8)) }) { boot["tracingTrial"] = tracing }
        boot["client"] = ClientFacts.json
        boot["package"] = launch.package
        // First, what the page's GPU is and whether it traces (Settings' capability line).
        var scripts: [(code: String, url: String)] = [(RayDevice.probe, "gpu-probe.js")]
        if let three { scripts.append((three, hybrid ? "three-hybrid.js" : "three.js")) }
        scripts += [(pad, "pad.js"), (player, "player.js")]
        let engine = Engine(page: self, layer: view.game.metal, size: drawable, paused: background, diagnostic: diagnostic)
        self.engine = engine
        let text = json(boot)
        PageThread.shared.post { engine.start(boot: text, runtime: runtime, scripts: scripts) }
    }

    /// The page's first frame reached the screen.
    fileprivate func firstFrame() {
        guard !state.drawn else { return }
        state.drawn = true
        state.stage = "Playing"
        view?.drawn()
        RunLog.line("first frame drawn · \(RunLog.memory())")
        // Revealed by the HUD's first layout, the page may have answered before it made its renderer: ask again.
        if state.presented { askRayTracing() }
        reveal()
    }

    /// The first frame reached the screen, or the publisher's own menu laid out in the HUD
    /// (as on Android: a page may show its CSS menu before its first WebGPU frame).
    private func reveal() {
        guard !state.presented else { return }
        state.presented = true
        RunLog.line("first frame · \(RunLog.memory())")
        progress?.invalidate()
        progress = nil
        askRayTracing()
        NotificationCenter.default.post(name: .pagePresented, object: nil)
    }

    /// Tells a hybrid project's page the setting (traced when its lock holds); it answers with its report.
    private func askRayTracing() {
        guard launch?.renderer == "hybrid" else { return }
        send(["type": "rayTracing", "enabled": rayTracingWanted])
    }

    func fail(_ reason: String) {
        guard !failed else { return }
        failed = true
        NSLog("ThreeRT: %@", reason)
        RunLog.line("failure: \(reason)")
        Reports.shared.failed(reason)
        let traced = state.rayTracing != false
        stopEngine()
        resources?.close()
        if !traced, lockAndReopen(reason) { return }
        state.failure = reason
    }

    /// The lock: a hybrid project that failed in a way drawing raster causes, with tracing off on a GPU that traces,
    /// is recorded for this GPU and opens again traced (docs/RAY-TRACING-SWITCH.md § Rules). Once: a traced failure
    /// shows as any other.
    private func lockAndReopen(_ reason: String) -> Bool {
        guard let launch, state.hybrid, !state.rayLocked, state.rayReported, state.rayTracingAvailable, RayLocks.rasterFault(reason) else { return false }
        let gpu = RayDevice.shared.gpu
        guard !gpu.isEmpty else { return false }
        RayLocks.record(launch.id, gpu: gpu)
        RunLog.line("\(launch.id) failed raster on \(gpu); reopening it traced")
        let id = launch.id
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                AppState.shared.play(id)
                if Page.shared.state.rayLocked { Page.shared.state.rayAnnounceLock = true }
            }
        }
        return true
    }

    /// Opens the same title again after a failure.
    func retry() {
        guard let launch else { return }
        let fresh = open(launch)
        MainActor.assumeIsolated { AppState.shared.playerView = fresh }
    }

    // ---- To and from the page ----------------------------------------------------------

    func send(_ event: [String: Any]) {
        guard let engine, !failed else { return }
        let text = json(event)
        PageThread.shared.post { engine.event(text) }
    }

    fileprivate func fetch(id: Int, method: String, url: String) {
        guard let engine else { return }
        reading()
        guard let resources else { return PageThread.shared.post { engine.reply(["type": "net", "id": id, "error": "The page closed"], nil) } }
        resources.fetch(id: id, method: method, url: url) { [weak self] event, data in
            if let self, self.engine === engine, let data, self.servedURLs.insert(url).inserted {
                self.state.served = min(self.state.expected, self.state.served + Int64(data.count))
            }
            PageThread.shared.post { engine.reply(event, data) }
        }
    }

    fileprivate func abort(_ id: Int) { resources?.abort(id) }

    fileprivate func status(_ line: String) {
        if !state.reading, servedURLs.isEmpty { state.stage = line }
    }

    fileprivate func diagnostic(_ m: [String: Any]) {
        if m["gpu"] != nil || m["hybrid"] != nil {
            diagnosticReport = Self.describe(m)
        } else if let level = m["level"] as? String, level == "warn" || level == "error", let note = m["message"] as? String {
            diagnosticNotes = Array((diagnosticNotes + ["\(level): \(note.prefix(140))"]).suffix(3))
        } else { return }
        showDiagnostics()
    }

    fileprivate func rate(_ line: String) {
        diagnosticRate = line
        RunLog.line(line)
        showDiagnostics()
    }

    private func showDiagnostics() {
        guard diagnostic else { return }
        let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?") + " (" + (Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?") + ")"
        let device = UIDevice.current
        var lines = ["ThreeRT \(version) · \(RunLog.model()) · \(device.systemName) \(device.systemVersion)"]
        lines += diagnosticReport
        lines.append(RunLog.memory())
        if !diagnosticRate.isEmpty { lines.append(diagnosticRate) }
        lines += diagnosticNotes
        state.diagnostics = lines
    }

    /// The page's report (three-hybrid.ts) as the panel's lines.
    private static func describe(_ m: [String: Any]) -> [String] {
        var lines = ["GPU \((m["gpu"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "?") · ray queries \((m["rayQueries"] as? Bool) == true ? "yes" : "no")"]
        func yes(_ v: Any?) -> String { (v as? Bool) == true ? "yes" : "no" }
        if let h = m["hybrid"] as? [String: Any] {
            if let error = h["error"] as? String { lines.append("ray tracing error: \(error.prefix(160))") }
            else {
                lines.append("ray tracing: available \(yes(h["available"])) · on \(yes(h["enabled"])) · active \(yes(h["active"]))"
                    + ((h["rasterReason"] as? String).map { " · raster: \($0)" } ?? ""))
                lines.append("traced \(h["size"] as? String ?? "?") · denoiser \(h["denoiser"] as? String ?? "?") · upscaler \(h["upscaler"] as? String ?? "?") · \(h["instances"] as? Int ?? 0) instances, \(h["skippedMeshes"] as? Int ?? 0) skipped")
            }
        } else if let h = m["hybrid"] as? String { lines.append("ray tracing: \(h)") }
        return lines
    }

    /// The loading card's line while the page waits on files (the engine says when it builds with what it has).
    private func reading() {
        guard !state.drawn, let launch, !state.reading else { return }
        state.reading = true
        state.stage = launch.kind == .package ? "Loading the scene" : "Downloading"
    }

    /// The page has the files it asked for and works on them: its next frames compile the shaders and build the ray
    /// tracing structures (seconds; longer on a phone than on a Mac). The main thread stays free meanwhile.
    fileprivate func building() {
        guard !state.drawn, let launch else { return }
        state.reading = false
        state.stage = launch.renderer == "hybrid" ? "Building the scene: shaders and ray tracing structures" : "Building the scene: shaders"
        RunLog.line("read \(servedURLs.count) files, \(bytes(state.served)) · building · \(RunLog.memory())")
    }

    /// The switch (the pill, Settings): one preference for every hybrid project; a running one follows it.
    func setRayTracing(_ on: Bool) {
        if Preferences.shared.rayTracing != on { Preferences.shared.rayTracing = on }
        guard engine != nil, !failed, state.hybrid, !state.rayLocked else { return }
        // Before the first report the page opens with the preference; without ray queries there is nothing to switch.
        if state.rayReported, state.rayTracingAvailable, state.rayTracing != on { state.rayAsk(on) }
        send(["type": "rayTracing", "enabled": on])
        layout()
    }

    // ---- HUD: the page's CSS overlay, drawn by WebKit (android/runtime/hud.ts) ----------

    fileprivate func overlay(_ message: [String: Any], raw: String) {
        guard let view, let launch, !failed else { return }
        if view.hud == nil {
            guard let hud = asset("hud.js") else { return }
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.allowsInlineMediaPlayback = true
            config.dataDetectorTypes = []
            let content = WKUserContentController()
            content.add(self, name: "trt")
            // hud.js talks to its host on the console, as with Android's WebView; a touchscreen must not select,
            // magnify or call out what the fingers hold.
            content.addUserScript(WKUserScript(source: """
                (()=>{const log=console.log.bind(console);console.log=(m,...r)=>{if(typeof m==='string'&&m.startsWith('TRT:'))webkit.messageHandlers.trt.postMessage(m.slice(4));else log(m,...r);};
                const s=document.createElement('style');s.textContent='html,body{touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;-webkit-text-size-adjust:100%}input,textarea,select{-webkit-user-select:auto;user-select:auto}';
                document.documentElement.appendChild(s);})();
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController = content
            if Resources.ownGame, let resources { config.setURLSchemeHandler(CarriedFiles(resources), forURLScheme: CarriedFiles.scheme) }
            let web = HUDView(frame: view.box, configuration: config)
            web.navigationDelegate = self
            view.hud = web
            let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            let files = "https: \(CarriedFiles.scheme):"
            let html = "<html><head><meta name='viewport' content='width=960,user-scalable=no'>"
                + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src \(files) data: blob:; style-src 'unsafe-inline' \(files); font-src \(files) data:; script-src 'nonce-\(nonce)'; base-uri 'none'\">"
                + "<style>html,body{margin:0;background:transparent}</style>"
                + "</head><body><script nonce='\(nonce)'>\(hud)</script></body></html>"
            HUDView.rules(for: launch.scope) { rules in
                if let rules { config.userContentController.add(rules) }
                web.loadHTMLString(html, baseURL: Resources.ownGame ? URL(string: CarriedFiles.point(launch.url.absoluteString, launch.url)) : launch.url)
            }
            return
        }
        guard hudReady, let hud = view.hud else { return }
        hud.evaluateJavaScript("window.applyHUD(\(Resources.ownGame ? CarriedFiles.point(raw, launch.url) : raw))", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === view?.hud, engine != nil else { return }
        hudReady = true
        send(["type": "hud-ready"])
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        // The HUD never navigates; its first document is the only one.
        decisionHandler(action.navigationType == .other && !hudReady ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // iOS reclaims a web view's process under memory pressure: the menus come back with a fresh document.
        guard webView === view?.hud else { return }
        hudReady = false
        view?.hud = nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let text = message.body as? String,
              let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let type = m["type"] as? String,
              ["layout", "touch", "form", "hud-ready", "fonts"].contains(type) else { return }
        send(m)
        if type == "layout" { reveal() }
    }

    // ---- Touches, controllers, the app's lifecycle --------------------------------------

    /// Touches on the game's own view, in stage coordinates (960×540), one id per finger.
    fileprivate func touches(_ touches: Set<UITouch>, _ phase: String, in game: GameView) {
        let size = game.bounds.size
        guard size.width > 0, engine != nil, !failed else { return }
        for touch in touches {
            let key = ObjectIdentifier(touch)
            var id = touchIds[key]
            if id == nil {
                guard phase == "down" else { continue }
                nextTouch += 1
                id = nextTouch
                touchIds[key] = nextTouch
            }
            let p = touch.location(in: game)
            send(["type": "touch", "phase": phase, "id": id!, "x": p.x * StageWidth / size.width, "y": p.y * StageHeight / size.height,
                  "pointerType": "touch", "pressure": phase == "up" || phase == "cancel" ? 0 : max(0.5, touch.force / max(touch.maximumPossibleForce, 1))])
            if phase == "up" || phase == "cancel" { touchIds[key] = nil }
        }
    }

    private func installInput() {
        removeInput()
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: .GCControllerDidConnect, object: nil, queue: .main) { [weak self] _ in self?.controllers() })
        observers.append(center.addObserver(forName: .GCControllerDidDisconnect, object: nil, queue: .main) { [weak self] _ in self?.controllers() })
        observers.append(center.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            guard let engine = self?.engine else { return }
            PageThread.shared.post { engine.thermal() }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.setBackground(true) })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in self?.setBackground(false) })
        // Control Center, a call, the app switcher: let go of what the fingers and the controller were holding.
        observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.letGo() })
        controllers()
    }

    private func removeInput() {
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        held = [:]
        touchIds = [:]
    }

    private func setBackground(_ on: Bool) {
        guard on != background else { return }
        background = on
        // iOS may end an app in the background without a word: that is not a crash.
        if on { Reports.shared.end(paused: true) } else { Reports.shared.resumed() }
        if diagnostic { NSLog("ThreeRT %@", on ? "background" : "foreground") }
        guard let engine, !failed else { return }
        if on {
            letGo()
            send(["type": "suspend"])
        }
        PageThread.shared.post { engine.visible(!on) }
        if !on { send(["type": "resume"]) }
    }

    private func letGo() {
        guard engine != nil, !failed else { return }
        for (key, id) in touchIds { send(["type": "touch", "phase": "cancel", "id": id, "x": 0, "y": 0, "pointerType": "touch", "pressure": 0]); touchIds[key] = nil }
        for code in held.keys.sorted() where code.hasPrefix("pad.") { send(["type": "button", "code": String(code.dropFirst(4)), "down": false]) }
        held = [:]
    }

    private func controllers() {
        for c in GCController.controllers() {
            guard let pad = c.extendedGamepad else { continue }
            pad.valueChangedHandler = { [weak self] g, _ in self?.gamepad(g) }
        }
    }

    private func button(_ code: String, _ down: Bool) {
        let key = "pad." + code
        guard (held[key] ?? false) != down else { return }
        held[key] = down ? true : nil
        send(["type": "button", "code": code, "down": down])
    }

    private func gamepad(_ g: GCExtendedGamepad) {
        guard !background else { return }
        let buttons: [(String, GCControllerButtonInput)] = [
            ("a", g.buttonA), ("b", g.buttonB), ("x", g.buttonX), ("y", g.buttonY),
            ("l1", g.leftShoulder), ("r1", g.rightShoulder), ("l2", g.leftTrigger), ("r2", g.rightTrigger),
            ("up", g.dpad.up), ("down", g.dpad.down), ("left", g.dpad.left), ("right", g.dpad.right), ("start", g.buttonMenu)]
        for (code, b) in buttons { button(code, b.isPressed) }
        if let options = g.buttonOptions { button("select", options.isPressed) }
        // The page's y points down the screen, as on Android.
        let now: [Float] = [g.leftThumbstick.xAxis.value, -g.leftThumbstick.yAxis.value, g.rightThumbstick.xAxis.value, -g.rightThumbstick.yAxis.value]
        guard zip(now, axes).contains(where: { abs($0 - $1) > 0.01 }) else { return }
        axes = now
        send(["type": "axis", "lx": now[0], "ly": now[1], "rx": now[2], "ry": now[3]])
    }
}

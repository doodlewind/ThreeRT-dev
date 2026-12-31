import AppKit
import Combine
import GameController
import QuartzCore
import WebKit

// Rust keeps one page in thread-local storage. Run every native call on the
// same thread, even across retries. AppKit owns input, HUD and display link.
// At most one frame is in flight, even if a pipeline takes seconds to build.
private let sink: threert_sink = { message, context in
    guard let message, let context else { return }
    let engine = Unmanaged<Engine>.fromOpaque(context).takeUnretainedValue()
    let text = String(cString: message)
    engine.main { $0.message(text) }
}

private final class Engine {
    private unowned let page: Page
    private let layer: CAMetalLayer
    private let lock = NSLock()
    private var closed = false
    private var running = false // page thread only

    init(page: Page, layer: CAMetalLayer) {
        self.page = page
        self.layer = layer
    }

    /// Drop late events, including errors and frame completions, after a close or retry.
    func main(_ receive: @escaping (Page) -> Void) {
        DispatchQueue.main.async { [self] in
            guard page.engine === self else { return }
            receive(page)
        }
    }

    @discardableResult
    private func check(_ error: UnsafeMutablePointer<CChar>?) -> Bool {
        guard let error else { return true }
        let text = String(cString: error)
        threert_free(error)
        lock.withLock { closed = true }
        main { $0.fail(text) }
        return false
    }

    private func post(_ work: @escaping () -> Void) {
        PageThread.shared.post { [self] in
            guard !lock.withLock({ closed }) else { return }
            work()
        }
    }

    func start(_ size: CGSize, boot: String, runtime: String, scripts: [(String, String)]) {
        post { [self] in
            threert_set_sink(sink, Unmanaged.passUnretained(self).toOpaque())
            running = true
            let target = Unmanaged.passUnretained(layer).toOpaque()
            guard check(threert_start(target, Int32(size.width), Int32(size.height), Float(size.height / StageHeight), boot, runtime)) else { return }
            for (code, name) in scripts {
                guard !lock.withLock({ closed }), check(threert_eval(code, name)) else { return }
            }
        }
    }

    func stop() {
        lock.withLock { closed = true }
        PageThread.shared.post { [self] in
            if running { threert_stop() }
            running = false
            // Keep the surface alive through stop, release it on the main thread.
            DispatchQueue.main.async { [self] in withExtendedLifetime(layer) {} }
        }
    }

    func frame() {
        post { [self] in
            var presented = false
            let begin = CACurrentMediaTime()
            guard check(threert_frame(&presented)) else { return }
            main { [presented] in $0.finished(presented, begin) }
        }
    }

    func resize(_ size: CGSize) {
        post { [self] in check(threert_resize(Int32(size.width), Int32(size.height), Float(size.height / StageHeight))) }
    }

    func visible(_ on: Bool) {
        post { [self] in check(threert_visible(on)) }
    }

    func event(_ text: String, data: Data? = nil) {
        post { [self] in
            if let data, !data.isEmpty {
                _ = data.withUnsafeBytes { raw in
                    check(threert_event(text, raw.bindMemory(to: UInt8.self).baseAddress, data.count))
                }
            } else if data != nil {
                // NULL means "no body", even an empty response needs a pointer.
                var zero: UInt8 = 0
                check(threert_event(text, &zero, 0))
            } else {
                check(threert_event(text, nil, 0))
            }
        }
    }
}

/// The CAMetalLayer view the page draws into. Its coordinates are flipped so y grows down, as on the page.
final class GameView: NSView {
    weak var page: Page?
    var metal: CAMetalLayer { layer as! CAMetalLayer }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
    }
    required init?(coder: NSCoder) { fatalError() }

    override func makeBackingLayer() -> CALayer {
        let layer = CAMetalLayer()
        // Clear until the first frame (PlayerView.drawn): the loading card behind shows through.
        layer.isOpaque = false
        layer.backgroundColor = NSColor.clear.cgColor
        layer.contentsGravity = .resize
        layer.needsDisplayOnBoundsChange = false
        return layer
    }
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// A point in the window → stage coordinates.
    func stage(_ event: NSEvent) -> CGPoint {
        let p = convert(event.locationInWindow, from: nil)
        return CGPoint(x: p.x * StageWidth / max(bounds.width, 1), y: p.y * StageHeight / max(bounds.height, 1))
    }

    // Without a HUD view on top, the mouse reaches the page from here (with a HUD, hud.js relays it).
    override func mouseDown(with event: NSEvent) { contact("down", event) }
    override func mouseDragged(with event: NSEvent) { contact("move", event) }
    override func mouseUp(with event: NSEvent) { contact("up", event) }
    private func contact(_ phase: String, _ event: NSEvent) {
        let p = stage(event)
        page?.send(["type": "touch", "phase": phase, "id": 0, "x": p.x, "y": p.y, "pointerType": "mouse", "pressure": phase == "up" ? 0 : 0.5])
    }
}

/// The game's box (16:9, centred) and the HUD view on top of it.
final class PlayerView: NSView {
    let game = GameView(frame: .zero)
    var hud: WKWebView? { didSet { oldValue?.removeFromSuperview(); if let hud { addSubview(hud, positioned: .above, relativeTo: game); needsLayout = true } } }
    var onLayout: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        addSubview(game)
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    /// The first frame is on the screen: from now on the view is the game in black bars. Until then it is clear, and the
    /// player's loading card (the poster and what the page is doing) shows through it and under the HUD.
    func drawn() {
        layer?.backgroundColor = NSColor.black.cgColor
        game.metal.backgroundColor = NSColor.black.cgColor
        game.metal.isOpaque = true
    }

    /// The largest 16:9 box that fits, centred.
    var box: CGRect {
        let w = min(bounds.width, bounds.height * 16 / 9), h = (w * 9 / 16).rounded()
        return CGRect(x: ((bounds.width - w) / 2).rounded(), y: ((bounds.height - h) / 2).rounded(), width: w.rounded(), height: h)
    }

    override func layout() {
        super.layout()
        game.frame = box
        if let hud {
            hud.frame = box
            hud.pageZoom = max(box.width, 1) / StageWidth
        }
        onLayout?()
    }
}

/// The running page. Main thread only.
final class Page: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let shared = Page()

    let state = PlayerState()
    private(set) var launch: Launch?
    private(set) var view: PlayerView?
    private var resources: Resources?
    private var link: CADisplayLink?
    // A window covered during a scripted test stops receiving display callbacks.
    private var scriptedFrames: Timer?
    private var stamp = CACurrentMediaTime()
    private var busy: CFTimeInterval = 0
    fileprivate var engine: Engine?
    private var started: Bool { engine != nil }
    private var framePending = false
    private var failed = false
    private var drawable = CGSize.zero
    private var hudReady = false
    private var monitor: Any?
    private var observers: [NSObjectProtocol] = []
    /// Keeps App Nap from throttling timers, I/O and the GPU while a title is open.
    private var activity: NSObjectProtocol?
    private var held: [String: Bool] = [:]
    private var axes: [Float] = [0, 0, 0, 0]
    private var grabbed = false
    private var progress: Timer?
    private var startedAt = Date()
    private var frames = 0, shown = 0
    /// The page answered the ray tracing switch: the next frame on screen has the change.
    private var rayFramePending = false, rayReportAt: CFTimeInterval = 0
    /// Give the ray switch a chance to show its pending state before a pipeline rebuild.
    private var holdUntil: CFTimeInterval = 0
    /// Package files the page has read (each counted once), and the page's fetches still open.
    private var servedURLs: Set<String> = []
    private var pending = 0
    private let diagnostic = ProcessInfo.processInfo.environment["THREERT_DIAGNOSTIC"] == "1"
    /// THREERT_DIAGNOSTIC: where an opening's time goes, in seconds since open.
    private func trace(_ text: @autoclosure () -> String) {
        if diagnostic { NSLog("ThreeRT +%.2fs %@", Date().timeIntervalSince(startedAt), text()) }
    }

    /// The view to show for `launch`; the page starts once it has a size.
    func open(_ launch: Launch) -> PlayerView {
        close()
        Reports.shared.begin(launch)
        self.launch = launch
        failed = false
        hudReady = false
        visible = true
        drawable = .zero
        state.stage = "Opening"
        state.preparation = nil
        state.presented = false
        state.drawn = false
        state.served = 0
        state.expected = launch.bytes
        state.reading = false
        servedURLs = []
        pending = 0
        state.failure = nil
        state.locked = false
        state.rayOpen(hybrid: launch.renderer == "hybrid", locked: RayLocks.locked(launch.id, gpu: RayDevice.shared.gpu))
        rayFramePending = false
        holdUntil = 0
        startedAt = Date()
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
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "Playing \(launch.title)")
        return view
    }

    /// Stops the page and forgets the title.
    func close() {
        release()
        scriptedFrames?.invalidate()
        scriptedFrames = nil
        link?.invalidate()
        link = nil
        progress?.invalidate()
        progress = nil
        stopEngine()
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
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = nil
    }

    // ---- Size and start ---------------------------------------------------------------

    private func layout() {
        guard let view, let launch, !failed else { return }
        let box = view.box
        let scale = view.window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
        let cap = Preferences.shared.resolution(for: launch)
        let height = min(CGFloat(cap), (box.height * scale).rounded())
        let size = CGSize(width: (height * 16 / 9).rounded(), height: height)
        guard size.width >= 16, size != drawable else { return }
        drawable = size
        view.game.metal.drawableSize = size
        if let engine { engine.resize(size) }
        else { start() }
    }

    private func asset(_ name: String) -> String? {
        guard let url = Bundle.main.url(forResource: name, withExtension: nil, subdirectory: "page") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    private var rayTracingWanted: Bool { state.rayLocked || Preferences.shared.rayTracing }

    private func start() {
        guard let launch, let view, !started, !failed, drawable != .zero else { return }
        guard let runtime = asset("runtime.js"), let player = asset("player.js"), let pad = asset("pad.js") else {
            return fail("ThreeRT is missing its page runtime. Reinstall the app.")
        }
        let hybrid = launch.renderer == "hybrid"
        let three = launch.needsThree ? asset(hybrid ? "three-hybrid.js" : "three.js") : nil
        if launch.needsThree, three == nil { return fail("ThreeRT is missing three.js. Reinstall the app.") }
        // What this Mac has and the scheme the title declares for it (android/INPUT.md): the keyboard mode, so the page
        // runs as the desktop page it was written as. The library has already said when a title cannot be played
        // here; this refuses one that got past it.
        let device = InputDevice.shared
        device.update()
        let admission = device.admit(launch.game["input"])
        guard admission.ok, let scheme = admission.scheme else { return fail("\(launch.title): \(admission.reason)") }
        var boot: [String: Any] = [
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
            "desktop": "macos",
            "input": ["capabilities": device.capabilities.sorted(), "mode": device.mode.rawValue, "scheme": scheme.rawValue],
        ]
        boot["openLink"] = launch.openLink
        if hybrid { boot["rayTracing"] = rayTracingWanted }
        // The rendering statistics (docs/STATS.md): the panel's switch, and what a measuring run sets.
        var stats = (ProcessInfo.processInfo.environment["THREERT_STATS"].flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [String: Any]) ?? [:]
        if stats["shown"] == nil { stats["shown"] = state.statsShown }
        state.statsShown = stats["shown"] as? Bool ?? false
        boot["stats"] = stats
        if ProcessInfo.processInfo.environment["THREERT_DIAGNOSTIC"] == "1" { boot["diagnostic"] = true }
        boot["client"] = ClientFacts.json
        boot["package"] = launch.package
        let engine = Engine(page: self, layer: view.game.metal)
        self.engine = engine
        var scripts = [(RayDevice.probe, "gpu-probe.js")]
        if let three { scripts.append((three, hybrid ? "three-hybrid.js" : "three.js")) }
        scripts.append((pad, "pad.js"))
        scripts.append((player, "player.js"))
        trace("start \(Int(drawable.width))x\(Int(drawable.height))")
        engine.start(drawable, boot: json(boot), runtime: runtime, scripts: scripts)
        tellDevice()
        if Hooks.installedOnly && ProcessInfo.processInfo.environment["THREERT_TEST_FRAMES"] == "1" {
            scriptedFrames = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.tick() }
            }
            return
        }
        let link = view.game.displayLink(target: self, selector: #selector(tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 120, preferred: 60)
        link.add(to: .main, forMode: .common)
        self.link = link
        if let window = view.window { setVisible(window.occlusionState.contains(.visible)) }
    }

    /// What the statistics cannot measure from inside the page: the system's thermal state and the display's rate.
    private func tellDevice() {
        let hz = view?.window?.screen?.maximumFramesPerSecond ?? 60
        send(["type": "stats", "thermal": ProcessInfo.processInfo.thermalState.rawValue, "refresh": hz])
    }

    /// The panel with the rendering statistics (docs/STATS.md), over the picture on the screen.
    func showStats(_ shown: Bool) {
        state.statsShown = shown
        send(["type": "stats", "shown": shown])
    }

    @objc private func tick() {
        guard let engine, !failed, !framePending else { return }
        building()
        if CACurrentMediaTime() < holdUntil { return }
        framePending = true
        engine.frame()
    }

    fileprivate func finished(_ presented: Bool, _ begin: CFTimeInterval) {
        framePending = false
        frames += 1
        if presented { shown += 1 }
        if presented, !state.drawn {
            state.drawn = true
            if state.preparation == nil || state.preparation?.percent == 100 { state.stage = "Playing" }
            view?.drawn()
            // Revealed by the HUD's first layout, the page may have answered before it made its renderer: ask again.
            if state.presented { askRayTracing() }
        }
        if presented, rayFramePending {
            rayFramePending = false
            trace(String(format: "ray tracing: a frame on screen %.0f ms after the report", (CACurrentMediaTime() - rayReportAt) * 1000))
            state.rayFrame()
        }
        if diagnostic {
            let now = CACurrentMediaTime()
            if !state.presented || now - begin > 0.1 { if now - begin > 0.05 || (presented && shown == 1) { trace(String(format: "frame %d took %.0f ms%@", frames, (now - begin) * 1000, presented ? " (presented)" : "")) } }
            busy += now - begin
            if frames % 120 == 0 {
                NSLog("ThreeRT frames %d presented %d · %.1f fps · %.1f ms in frame", frames, shown, 120 / (now - stamp), busy / 120 * 1000)
                stamp = now
                busy = 0
            }
        }
        if presented { reveal() }
    }

    /// The first frame reached the screen, or the publisher's own menu laid out in the HUD
    /// (as on Android: a page may show its CSS menu before its first WebGPU frame).
    private func reveal() {
        guard !state.presented else { return }
        trace("revealed (\(shown > 0 ? "first frame" : "HUD layout"))")
        state.presented = true
        progress?.invalidate()
        progress = nil
        askRayTracing()
        NotificationCenter.default.post(name: .pagePresented, object: nil)
    }

    /// Tells a hybrid project's page the setting (traced when its lock holds); it answers with its report.
    private func askRayTracing() {
        guard launch?.renderer == "hybrid" else { return }
        trace("ray tracing: asking the page (\(rayTracingWanted ? "on" : "off"))")
        send(["type": "rayTracing", "enabled": rayTracingWanted])
    }

    private func stopEngine() {
        engine?.stop()
        engine = nil
        framePending = false
    }

    func fail(_ reason: String) {
        guard !failed else { return }
        failed = true
        NSLog("ThreeRT: %@", reason)
        Reports.shared.failed(reason)
        let traced = state.rayTracing != false
        release()
        scriptedFrames?.invalidate()
        scriptedFrames = nil
        link?.invalidate()
        link = nil
        resources?.close()
        stopEngine()
        if !traced, lockAndReopen(reason) { return }
        state.failure = reason
    }

    /// The bar's button and ⌘I: this session's compatibility report over the player.
    func showReport() {
        guard Reports.shared.current != nil else { return }
        release(notify: true)
        state.reportShown.toggle()
    }

    /// Opens the same title again after a failure.
    func retry() {
        guard let launch else { return }
        let old = view
        let fresh = open(launch)
        if let old, let parent = old.superview {
            fresh.frame = old.frame
            fresh.autoresizingMask = [.width, .height]
            parent.replaceSubview(old, with: fresh)
        }
    }

    // ---- To and from the page ----------------------------------------------------------

    func send(_ event: [String: Any]) {
        engine?.event(json(event))
    }

    fileprivate func message(_ text: String) {
        guard let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any], let type = m["type"] as? String else { return }
        switch type {
        case "fetch":
            guard let engine, let id = m["id"] as? Int, let url = m["url"] as? String else { return }
            let asked = CACurrentMediaTime()
            reading(+1)
            resources?.fetch(id: id, method: (m["method"] as? String) ?? "GET", url: url) { [weak self, weak engine] event, data in
                guard let self, let engine, self.engine === engine else { return }
                self.trace(String(format: "fetched %@ %@ in %.0f ms", URL(string: url)?.lastPathComponent ?? url, bytes(Int64(data?.count ?? 0)), (CACurrentMediaTime() - asked) * 1000))
                if let data, self.servedURLs.insert(url).inserted { self.state.served = min(self.state.expected, self.state.served + Int64(data.count)) }
                self.reading(-1)
                engine.event(json(event), data: data)
            }
        case "abort":
            if let id = m["id"] as? Int { resources?.abort(id) }
        case "error":
            let reason = (m["message"] as? String) ?? "The game stopped"
            fail(reason)
        case "status":
            if let label = m["label"] as? String, let percent = m["percent"] as? Int, (0...100).contains(percent) {
                // A preparation pass can present an intermediate frame. Track
                // the publisher's progress through its explicit ready signal.
                let short = String(label.prefix(120))
                state.preparation = (short, percent)
                state.stage = state.drawn && percent == 100 ? "Playing" : short
                trace("preparation \(percent)% \(short)")
            } else if let s = m["message"] as? String, !s.isEmpty {
                let short = s.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? s
                trace("status \(short)")
                if !state.reading, servedURLs.isEmpty { state.stage = short }
            }
        case "overlay":
            overlay(m, raw: text)
        case "cursor":
            let grab = (m["grab"] as? Bool) ?? false
            grab ? self.grab() : release(notify: true)
        case "stats":
            // A page that shows or hides the panel itself, or the answer to a question (Hooks).
            if let shown = m["shown"] as? Bool { state.statsShown = shown }
            if let line = m["log"] as? String { StatsLog.write(Data(line.utf8)) }
            if let value = m["value"], let line = try? JSONSerialization.data(withJSONObject: value) { StatsLog.write(line) }
        case "frameRate":
            // The rate the quality controller settled on: an even 30 instead of anything between 30 and 60.
            if let fps = (m["fps"] as? NSNumber)?.floatValue, fps > 0 {
                link?.preferredFrameRateRange = CAFrameRateRange(minimum: min(30, fps), maximum: fps < 60 ? fps : 120, preferred: fps)
            }
        case "rayTracing":
            let on = (m["enabled"] as? Bool) ?? false, available = (m["available"] as? Bool) ?? false
            let reason = m["reason"] as? String
            trace("ray tracing report: \(available ? "available" : "unavailable"), \(on ? "on" : "off")\(reason.map { " (\($0))" } ?? "")")
            rayFramePending = true
            rayReportAt = CACurrentMediaTime()
            state.rayReport(enabled: on, available: available, reason: reason)
        case "gpu":
            let name = (m["name"] as? String) ?? "", rays = (m["rayQueries"] as? Bool) ?? false
            RayDevice.shared.report(gpu: name, rayQueries: rays)
        case "compatibility":
            Reports.shared.page(m)
        case "diagnostic":
            if ProcessInfo.processInfo.environment["THREERT_DIAGNOSTIC"] == "1" { NSLog("ThreeRT diagnostic: %@", text) }
        default:
            break
        }
    }

    /// The loading card's line while the page waits on files (tick() says when it builds with what it has).
    private func reading(_ change: Int) {
        pending = max(0, pending + change)
        guard !state.drawn, let launch, pending > 0, !state.reading else { return }
        state.reading = true
        if state.preparation == nil { state.stage = launch.kind == .package ? "Loading the scene" : "Downloading" }
    }

    /// Fallback for titles without a loading hook.
    private func building() {
        guard !state.drawn, state.reading, pending == 0, let launch else { return }
        state.reading = false
        guard state.preparation == nil else { return }
        state.stage = launch.renderer == "hybrid" ? "Building the scene: shaders and ray tracing structures" : "Building the scene: shaders"
    }

    /// The switch (the pill, ⌘T, Settings): one preference for every hybrid project; a running one follows it.
    func setRayTracing(_ on: Bool) {
        if Preferences.shared.rayTracing != on { Preferences.shared.rayTracing = on }
        guard started, !failed, state.hybrid, !state.rayLocked else { return }
        // Before the first report the page opens with the preference; without ray queries there is nothing to switch.
        if state.rayReported, state.rayTracingAvailable, state.rayTracing != on {
            state.rayAsk(on)
            holdUntil = CACurrentMediaTime() + 0.25
        }
        trace("ray tracing: switched \(on ? "on" : "off")")
        send(["type": "rayTracing", "enabled": on])
    }

    /// The pill shows the switch: frames again after two more display refreshes (SwiftUI's commit, then the screen).
    func raySwitchShown() {
        let soon = CACurrentMediaTime() + 0.034
        if holdUntil > soon { holdUntil = soon }
    }

    /// The lock: a hybrid project that failed in a way drawing raster causes, with tracing off on a GPU that traces,
    /// is recorded for this GPU and opens again traced (docs/RAY-TRACING-SWITCH.md § Rules). Once: a traced failure
    /// shows as any other.
    private func lockAndReopen(_ reason: String) -> Bool {
        guard let launch, state.hybrid, !state.rayLocked, state.rayReported, state.rayTracingAvailable, RayLocks.rasterFault(reason) else { return false }
        let gpu = RayDevice.shared.gpu
        guard !gpu.isEmpty else { return false }
        RayLocks.record(launch.id, gpu: gpu)
        NSLog("ThreeRT: %@ failed raster on %@; reopening it traced", launch.id, gpu)
        let id = launch.id
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                AppState.shared.play(id)
                if Page.shared.state.rayLocked { Page.shared.state.rayAnnounceLock = true }
            }
        }
        return true
    }

    // ---- HUD: the page's CSS overlay, drawn by WebKit (android/runtime/hud.ts) ----------

    private func overlay(_ message: [String: Any], raw: String) {
        guard let view, let launch, !failed else { return }
        if view.hud == nil {
            trace("first overlay")
            guard let hud = asset("hud.js") else { return }
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            let content = WKUserContentController()
            content.add(self, name: "trt")
            // hud.js talks to its host on the console, as with Android's WebView.
            content.addUserScript(WKUserScript(source: """
                (()=>{const log=console.log.bind(console);console.log=(m,...r)=>{if(typeof m==='string'&&m.startsWith('TRT:'))webkit.messageHandlers.trt.postMessage(m.slice(4));else log(m,...r);};})();
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController = content
            let web = HUDView(frame: view.box, configuration: config)
            web.setValue(false, forKey: "drawsBackground")
            web.navigationDelegate = self
            web.allowsMagnification = false
            view.hud = web
            let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            let html = "<html><head><meta name='viewport' content='width=960,user-scalable=no'>"
                + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src https: data: blob:; style-src 'unsafe-inline' https:; font-src https: data:; script-src 'nonce-\(nonce)'; base-uri 'none'\">"
                + "<style>html,body{margin:0;background:transparent}</style>"
                + "</head><body><script nonce='\(nonce)'>\(hud)</script></body></html>"
            HUDView.rules(for: launch.scope) { rules in
                if let rules { config.userContentController.add(rules) }
                web.loadHTMLString(html, baseURL: launch.url)
            }
            return
        }
        guard hudReady, let hud = view.hud else { return }
        hud.evaluateJavaScript("window.applyHUD(\(raw))", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === view?.hud, started else { return }
        hudReady = true
        send(["type": "hud-ready"])
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // The HUD never navigates; its first document is the only one.
        decisionHandler(action.navigationType == .other && !hudReady ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let text = message.body as? String,
              let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let type = m["type"] as? String,
              ["layout", "touch", "form", "hud-ready", "fonts"].contains(type) else { return }
        send(m)
        if type == "layout" { reveal() }
    }

    // ---- Keyboard, mouse and controllers -------------------------------------------------

    private func installInput() {
        removeInput()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
                                                              .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .scrollWheel]) { [weak self] event in
            // Not `self?.handle(event) ?? event`: optional chaining flattens handle's nil ("the page took it") into the
            // same nil as "no page", and `?? event` then hands every key back to AppKit too, which beeps at the end of
            // the responder chain (NSWindow keyDown → NSBeep) on each key the game reads.
            guard let self else { return event }
            return self.handle(event)
        }
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: .GCControllerDidConnect, object: nil, queue: .main) { [weak self] _ in self?.controllers() })
        observers.append(center.addObserver(forName: .GCControllerDidDisconnect, object: nil, queue: .main) { [weak self] _ in self?.controllers() })
        observers.append(center.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.tellDevice() })
        // Another app in front: the game keeps running where it can be seen, as a browser tab does,
        // but lets go of the mouse and of any key it was holding.
        observers.append(center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.blur() })
        observers.append(center.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: .main) { [weak self] _ in self?.blur() })
        // Hidden (covered, minimized, another Space): the page stops drawing.
        observers.append(center.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: nil, queue: .main) { [weak self] note in
            guard let self, let window = note.object as? NSWindow, window === self.view?.window else { return }
            self.setVisible(window.occlusionState.contains(.visible))
        })
        GCController.shouldMonitorBackgroundEvents = false
        controllers()
    }

    private var visible = true

    private func setVisible(_ on: Bool) {
        guard scriptedFrames == nil, on != visible else { return }
        visible = on
        if diagnostic { NSLog("ThreeRT window %@", on ? "visible" : "occluded") }
        engine?.visible(on)
    }

    /// The window lost the keyboard: release pointer lock and every key and button still down.
    private func blur() {
        release(notify: true)
        guard started, !failed else { return }
        for code in held.keys.sorted() where !code.hasPrefix("pad.") {
            send(["type": "key", "code": code, "key": Keys.names[code] ?? "", "down": false, "repeat": false, "mods": 0])
        }
        held = held.filter { $0.key.hasPrefix("pad.") }
    }

    private func removeInput() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        held = [:]
    }

    /// The window event, or nil when the page took it.
    private func handle(_ event: NSEvent) -> NSEvent? {
        guard let view, let window = view.window, event.window === window, started, !failed else { return event }
        switch event.type {
        case .keyDown, .keyUp:
            // ⌘ shortcuts stay with the app's menus.
            if event.modifierFlags.contains(.command) { return event }
            if event.type == .keyDown, event.keyCode == 53, grabbed { release(notify: true); return nil }
            key(event, down: event.type == .keyDown)
            return nil
        case .flagsChanged:
            modifier(event)
            return event
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            if grabbed { send(["type": "motion", "dx": event.deltaX, "dy": event.deltaY]); return nil }
            if event.type == .mouseMoved, inside(event) {
                let p = view.game.stage(event)
                let k = StageWidth / max(view.game.bounds.width, 1)
                send(["type": "hover", "x": p.x, "y": p.y, "mx": event.deltaX * k, "my": event.deltaY * k])
            }
            return event
        case .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp:
            let down = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event.type)
            let button = event.type == .leftMouseDown || event.type == .leftMouseUp ? 0 : event.type == .rightMouseDown || event.type == .rightMouseUp ? 2 : 1
            if grabbed { send(["type": "mouse", "down": down, "button": button]); return nil }
            return event
        case .scrollWheel:
            guard grabbed || inside(event) else { return event }
            let p = view.game.stage(event), k: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 40
            send(["type": "wheel", "x": p.x, "y": p.y, "dx": -event.scrollingDeltaX * k, "dy": -event.scrollingDeltaY * k])
            return nil
        default:
            return event
        }
    }

    private func inside(_ event: NSEvent) -> Bool {
        guard let game = view?.game else { return false }
        return game.bounds.contains(game.convert(event.locationInWindow, from: nil))
    }

    private static func mods(_ flags: NSEvent.ModifierFlags) -> Int {
        (flags.contains(.shift) ? 1 : 0) | (flags.contains(.control) ? 2 : 0) | (flags.contains(.option) ? 4 : 0) | (flags.contains(.command) ? 8 : 0)
    }

    private func key(_ event: NSEvent, down: Bool) {
        guard let code = Keys.code[event.keyCode] else { return }
        let key = Keys.key(event)
        if !down { held[code] = nil } else { held[code] = true }
        send(["type": "key", "code": code, "key": key, "down": down, "repeat": event.isARepeat, "mods": Page.mods(event.modifierFlags)])
    }

    private func modifier(_ event: NSEvent) {
        guard let code = Keys.code[event.keyCode], let flag = Keys.modifier[event.keyCode] else { return }
        let down = event.modifierFlags.contains(flag)
        guard held[code] != (down ? true : nil) else { return }
        held[code] = down ? true : nil
        send(["type": "key", "code": code, "key": Keys.names[code] ?? code, "down": down, "repeat": false, "mods": Page.mods(event.modifierFlags)])
    }

    /// The page asked for pointer lock (a click activated it): hide the cursor and keep it still.
    private func grab() {
        guard let view, let window = view.window, window.isKeyWindow, started, !failed else {
            send(["type": "pointerLock", "active": false])
            return
        }
        if !grabbed {
            grabbed = true
            let box = view.convert(view.box, to: nil)
            let screen = window.convertToScreen(box)
            let main = NSScreen.screens.first?.frame.height ?? screen.maxY
            CGWarpMouseCursorPosition(CGPoint(x: screen.midX, y: main - screen.midY))
            CGAssociateMouseAndMouseCursorPosition(0)
            NSCursor.hide()
        }
        state.locked = true
        send(["type": "pointerLock", "active": true])
    }

    private func release(notify: Bool = false) {
        guard grabbed else { return }
        grabbed = false
        CGAssociateMouseAndMouseCursorPosition(1)
        NSCursor.unhide()
        state.locked = false
        if notify { send(["type": "pointerLock", "active": false]) }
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
        guard view?.window?.isKeyWindow == true else { return }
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

/// The HUD's web view: transparent, never a drop target, no context menu.
final class HUDView: WKWebView {
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) { menu.removeAllItems() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func registerForDraggedTypes(_ newTypes: [NSPasteboard.PasteboardType]) {}
}

/// macOS virtual key codes → DOM KeyboardEvent.code.
enum Keys {
    static let code: [UInt16: String] = {
        var m: [UInt16: String] = [:]
        let letters: [(UInt16, String)] = [(0, "A"), (11, "B"), (8, "C"), (2, "D"), (14, "E"), (3, "F"), (5, "G"), (4, "H"), (34, "I"), (38, "J"), (40, "K"), (37, "L"), (46, "M"),
                                           (45, "N"), (31, "O"), (35, "P"), (12, "Q"), (15, "R"), (1, "S"), (17, "T"), (32, "U"), (9, "V"), (13, "W"), (7, "X"), (16, "Y"), (6, "Z")]
        for (k, l) in letters { m[k] = "Key" + l }
        let digits: [(UInt16, String)] = [(29, "0"), (18, "1"), (19, "2"), (20, "3"), (21, "4"), (23, "5"), (22, "6"), (26, "7"), (28, "8"), (25, "9")]
        for (k, d) in digits { m[k] = "Digit" + d }
        let pad: [(UInt16, String)] = [(82, "0"), (83, "1"), (84, "2"), (85, "3"), (86, "4"), (87, "5"), (88, "6"), (89, "7"), (91, "8"), (92, "9"),
                                       (65, "Decimal"), (67, "Multiply"), (69, "Add"), (75, "Divide"), (76, "Enter"), (78, "Subtract"), (81, "Equal")]
        for (k, d) in pad { m[k] = "Numpad" + d }
        let fn: [(UInt16, Int)] = [(122, 1), (120, 2), (99, 3), (118, 4), (96, 5), (97, 6), (98, 7), (100, 8), (101, 9), (109, 10), (103, 11), (111, 12)]
        for (k, n) in fn { m[k] = "F\(n)" }
        let rest: [(UInt16, String)] = [
            (36, "Enter"), (48, "Tab"), (49, "Space"), (51, "Backspace"), (53, "Escape"), (117, "Delete"),
            (115, "Home"), (119, "End"), (116, "PageUp"), (121, "PageDown"),
            (123, "ArrowLeft"), (124, "ArrowRight"), (125, "ArrowDown"), (126, "ArrowUp"),
            (24, "Equal"), (27, "Minus"), (30, "BracketRight"), (33, "BracketLeft"), (39, "Quote"), (41, "Semicolon"),
            (42, "Backslash"), (43, "Comma"), (44, "Slash"), (47, "Period"), (50, "Backquote"),
            (56, "ShiftLeft"), (60, "ShiftRight"), (59, "ControlLeft"), (62, "ControlRight"),
            (58, "AltLeft"), (61, "AltRight"), (55, "MetaLeft"), (54, "MetaRight"), (57, "CapsLock"),
        ]
        for (k, c) in rest { m[k] = c }
        return m
    }()

    static let modifier: [UInt16: NSEvent.ModifierFlags] = [56: .shift, 60: .shift, 59: .control, 62: .control, 58: .option, 61: .option, 55: .command, 54: .command, 57: .capsLock]

    static let names: [String: String] = [
        "Enter": "Enter", "NumpadEnter": "Enter", "Tab": "Tab", "Space": " ", "Backspace": "Backspace", "Escape": "Escape", "Delete": "Delete",
        "Home": "Home", "End": "End", "PageUp": "PageUp", "PageDown": "PageDown",
        "ArrowLeft": "ArrowLeft", "ArrowRight": "ArrowRight", "ArrowDown": "ArrowDown", "ArrowUp": "ArrowUp",
        "ShiftLeft": "Shift", "ShiftRight": "Shift", "ControlLeft": "Control", "ControlRight": "Control",
        "AltLeft": "Alt", "AltRight": "Alt", "MetaLeft": "Meta", "MetaRight": "Meta", "CapsLock": "CapsLock",
    ]

    /// KeyboardEvent.key: the character typed, or the key's name.
    static func key(_ event: NSEvent) -> String {
        guard let code = code[event.keyCode] else { return "Unidentified" }
        if let name = names[code] { return name }
        if code.hasPrefix("F"), code.count <= 3, Int(code.dropFirst()) != nil { return code }
        let typed = event.modifierFlags.contains(.option) ? event.charactersIgnoringModifiers : event.characters
        guard let typed, !typed.isEmpty, typed.unicodeScalars.allSatisfy({ $0.value >= 0x20 && !(0xF700...0xF8FF).contains($0.value) }) else { return "Unidentified" }
        return typed
    }
}

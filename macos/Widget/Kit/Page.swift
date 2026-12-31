// One running page: ThreeRT's runtime (ios/Shell/threert.h) on a CAMetalLayer, and a WKWebView above it once the page has
// HTML of its own (Overlay.swift). Everything here is on the main thread, and there is one page in a process.
//
// Between frames nothing runs. After every call the page is asked how long it can be left alone (threert_rest): the
// display's clock ticks only while it asks for frames, a timer waits for its timers, and an event or finished work
// (threert_set_waker) wakes it. A page behind other windows gets no animation frames; its timers and its sound go on.
import AppKit
import QuartzCore
import WebKit

private let sink: threert_sink = { message, context in
    guard let message, let context else { return }
    let page = Unmanaged<Page>.fromOpaque(context).takeUnretainedValue(), text = String(cString: message)
    MainActor.assumeIsolated { page.message(text) }
}
/// Called from any thread; one turn of the main queue for however many calls.
private final class Waker: @unchecked Sendable {
    static let shared = Waker()
    private let lock = NSLock()
    private var waiting = false
    weak var page: Page?
    func wake() {
        lock.lock(); defer { lock.unlock() }
        if waiting { return }
        waiting = true
        DispatchQueue.main.async { MainActor.assumeIsolated {
            self.lock.lock(); self.waiting = false; self.lock.unlock()
            self.page?.wake()
        } }
    }
}

/// The canvas. The runtime sets a layer up for a window full of picture; this one stays clear.
final class CanvasView: NSView {
    private final class ClearLayer: CAMetalLayer {
        override var isOpaque: Bool { get { false } set { super.isOpaque = false } }
    }
    var metal: CAMetalLayer { layer as! CAMetalLayer }
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
    }
    required init?(coder: NSCoder) { fatalError() }
    override func makeBackingLayer() -> CALayer {
        let layer = ClearLayer()
        layer.isOpaque = false
        layer.backgroundColor = .clear
        layer.contentsGravity = .resize
        return layer
    }
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override var needsPanelToBecomeKey: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class Page: NSObject {
    struct Launch {
        var title: String
        var content: PageContent
        /// The folder with runtime.js, three.js, player.js and hud.js of ThreeRT (android/build.ts --js-only).
        var scripts: URL
        var contract: Contract
        /// More for `boot.host`: "widget" (Widget.swift), "messages" for ThreeRT.host.post and onMessage.
        var host: [String: Any] = [:]
        /// Of what the contract says `varies`: what is there now.
        var present: [String] = []
        /// Where localStorage is kept, and under what name. nil: nowhere.
        var saves: (folder: URL, name: String)?
        var diagnostic = false
    }

    // ---- For the program around it. They may call back into the page.

    /// Messages the page's own program understands: {type:"widget"…}, {type:"host"…}, {type:"status"…}.
    var onMessage: ((_ type: String, _ message: [String: Any]) -> Void)?
    /// The first picture is on the screen.
    var onPicture: (() -> Void)?
    var onFailure: ((String) -> Void)?
    /// Before every frame, on the display's clock.
    var onFrame: (() -> Void)?

    private(set) var drawn = false
    private(set) var failure: String?
    /// The size of the page in its own pixels, and points on the screen for each of them.
    private(set) var size = CGSize.zero, scale: CGFloat = 1
    /// Frames a second while it asks for frames; 0 the display's own.
    var rate: Float = 0 { didSet { applyRate() } }
    private(set) var canvas: CanvasView?
    private(set) var overlay: Overlay?
    /// A text field has the keyboard: keys are WebKit's, input methods included.
    var typing: Bool { overlay?.typing ?? false }

    private var launch: Launch?, running = false, started = false, pixels = CGSize.zero, ratio: CGFloat = 0
    private var link: CADisplayLink?, timer: Timer?, covered = false, stepped = 0.0
    private var frames = 0, busy = 0.0, slowest = 0.0

    // ---- Opening and closing

    /// The page starts once `fit` has said how large it is.
    func open(_ launch: Launch, on canvas: CanvasView) {
        close()
        self.launch = launch
        self.canvas = canvas
        failure = nil; drawn = false; pixels = .zero; covered = false
    }
    func close() {
        link?.invalidate(); link = nil
        timer?.invalidate(); timer = nil
        overlay?.close(); overlay = nil
        if running { threert_stop() }
        running = false; started = false
        launch = nil
    }
    private func fail(_ why: String) {
        guard failure == nil else { return }
        close()
        failure = why
        NSLog("%@", why)
        // Never from inside a call into the page.
        DispatchQueue.main.async { self.onFailure?(why) }
    }
    @discardableResult
    private func check(_ error: UnsafeMutablePointer<CChar>?) -> Bool {
        guard let error else { return true }
        let why = String(cString: error)
        threert_free(error)
        fail(why)
        return false
    }

    /// The page's size in its own pixels and how large they are; `backing` is the display's.
    func fit(_ size: CGSize, scale: CGFloat, backing: CGFloat) {
        guard launch != nil, let canvas, failure == nil, size.width >= 1, size.height >= 1 else { return }
        self.size = size
        self.scale = scale
        overlay?.fit(size, scale: scale)
        let ratio = scale * backing, now = CGSize(width: max(16, (size.width * ratio).rounded()), height: max(16, (size.height * ratio).rounded()))
        guard now != pixels || ratio != self.ratio else { return }
        pixels = now
        self.ratio = ratio
        canvas.metal.contentsScale = backing
        canvas.metal.drawableSize = now
        if started { check(threert_resize(Int32(now.width), Int32(now.height), Float(ratio))); plan() } else if !running { start(canvas) }
    }

    private func start(_ canvas: CanvasView) {
        guard let launch else { return }
        do {
            func script(_ name: String) throws -> String {
                guard let text = try? String(contentsOf: launch.scripts.appendingPathComponent(name), encoding: .utf8) else { throw Failure("\(name) is missing") }
                return text
            }
            let contract = launch.contract, here = contract.capabilities + contract.varies.filter(launch.present.contains), inputs = here.filter { $0.hasPrefix("input.") }
            var host = launch.host
            host["id"] = contract.id; host["platform"] = contract.platform; host["form"] = contract.form; host["capabilities"] = here
            var boot: [String: Any] = [
                "game": try launch.content.game(launch.title), "url": PageContent.origin + "index.html", "title": launch.title, "host": host,
                "desktop": "macos", "platform": "macos", "clear": contract.has("display.clear"), "demand": contract.has("frame.demand"),
                "adaptive": false, "fixed": false, "benchmark": false, "companion": false, "renderer": "native", "preset": "original", "tune": "handheld", "quality": "", "targetFps": 0,
                "lang": Locale.preferredLanguages.first ?? "en-US", "input": ["capabilities": inputs, "mode": "keyboard", "scheme": "keyboard"],
            ]
            if let saves = launch.saves { boot["saves"] = ["folder": saves.folder.path, "game": saves.name] }
            if launch.diagnostic { boot["diagnostic"] = true }
            threert_set_sink(sink, Unmanaged.passUnretained(self).toOpaque())
            Waker.shared.page = self
            threert_set_waker({ _ in Waker.shared.wake() }, nil)
            running = true
            guard check(threert_start(Unmanaged.passUnretained(canvas.metal).toOpaque(), Int32(pixels.width), Int32(pixels.height), Float(ratio), jsonText(boot), try script("runtime.js"))) else { return }
            for name in ["three.js", "player.js"] { guard check(threert_eval(try script(name), name)) else { return } }
        } catch { return fail(error.localizedDescription) }
        started = true
        let link = canvas.displayLink(target: self, selector: #selector(tick))
        link.isPaused = true
        link.add(to: .main, forMode: .common)
        self.link = link
        applyRate()
        plan()
    }

    // ---- Its turns

    private func applyRate() {
        let hz = rate > 0 ? rate : 60
        link?.preferredFrameRateRange = CAFrameRateRange(minimum: min(30, hz), maximum: rate > 0 ? hz : 120, preferred: hz)
    }
    /// When its next turn is.
    private func plan() {
        guard started, failure == nil else { return }
        let rest = threert_rest()
        let clocked = rest < 9 && !covered
        link?.isPaused = !clocked
        timer?.invalidate()
        timer = nil
        guard clocked || rest.isFinite else { return }
        // Out of sight, ten turns a second are enough for anything but sound, which has a clock of its own. And a display
        // that is asleep has no clock. (Both counted from the last turn: events in between do not put the next one off.)
        let since = (CACurrentMediaTime() - stepped) * 1000, wait = clocked ? (Hooks.locked ? 1000 / Double(rate > 0 ? rate : 60) : 250) - since : covered ? max(rest, 100 - since) : rest
        let next = Timer(timeInterval: max(wait, 1) / 1000, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.step() } }
        RunLoop.main.add(next, forMode: .common)
        timer = next
    }
    @objc private func tick() { step() }
    fileprivate func wake() { if started, failure == nil { step() } }
    private func step() {
        guard started, failure == nil else { return }
        let begin = CACurrentMediaTime()
        stepped = begin
        onFrame?()
        var presented = false
        guard check(threert_frame(&presented)) else { return }
        let took = CACurrentMediaTime() - begin
        if presented { frames += 1 }
        busy += took
        if drawn { slowest = max(slowest, took) }
        if presented, !drawn { drawn = true; onPicture?() }
        plan()
    }
    /// Pictures, seconds spent on them and the longest turn since the last time it was asked.
    func pace() -> (frames: Int, busy: Double, slowest: Double) { defer { frames = 0; busy = 0; slowest = 0 }; return (frames, busy, slowest) }

    /// Nobody can see it: behind other windows, on another Space, with the display asleep.
    func cover(_ on: Bool) {
        guard started, on != covered else { return }
        covered = on
        check(threert_covered(on))
        plan()
    }

    // ---- To and from the page

    func send(_ event: [String: Any], _ data: Data? = nil) {
        guard started, failure == nil else { return }
        let text = jsonText(event)
        if let data {
            // An empty body still needs a pointer: NULL means "no body".
            if data.isEmpty { var zero: UInt8 = 0; check(threert_event(text, &zero, 0)) }
            else { _ = data.withUnsafeBytes { raw in check(threert_event(text, raw.bindMemory(to: UInt8.self).baseAddress, data.count)) } }
        } else { check(threert_event(text, nil, 0)) }
        plan()
    }
    /// ThreeRT.host.onMessage gets it.
    func post(_ value: Any, _ data: Data? = nil) { send(["type": "host", "value": value], data) }

    fileprivate func message(_ text: String) {
        guard let m = jsonObject(text), let type = m["type"] as? String else { return }
        switch type {
        case "fetch":
            guard let id = m["id"] as? Int, let url = m["url"] as? String, let content = launch?.content else { return }
            let head = m["method"] as? String == "HEAD"
            DispatchQueue.global(qos: .userInitiated).async {
                let found = content.file(url)
                DispatchQueue.main.async { MainActor.assumeIsolated {
                    self.send(["type": "net", "id": id, "url": url, "status": found == nil ? 404 : 200, "mime": found?.1 ?? "text/plain"], head ? Data() : found?.0 ?? Data())
                } }
            }
        case "error":
            let why = m["message"] as? String ?? "The page stopped"
            DispatchQueue.main.async { MainActor.assumeIsolated { self.fail(why) } }
        case "overlay": DispatchQueue.main.async { MainActor.assumeIsolated { self.markup(m, text) } }
        case "diagnostic": if launch?.diagnostic == true { NSLog("page: %@", text) }
        // An answer the program waits for in this very call.
        case "widget" where m["op"] as? String == "answer": onMessage?(type, m)
        default: DispatchQueue.main.async { MainActor.assumeIsolated { self.onMessage?(type, m) } }
        }
    }

    private func markup(_ m: [String: Any], _ text: String) {
        guard let canvas, let launch, started, failure == nil else { return }
        if let overlay { return overlay.apply(text) }
        // A page that only draws needs no web view, nor the process behind it.
        if launch.diagnostic, let body = m["body"] as? String { NSLog("page: its HTML is %@", String(body.prefix(300))) }
        guard let body = m["body"] as? String else {
            // With what has changed there may be something to see now. The page tells everything again.
            if m["patches"] != nil { send(["type": "hud-ready"]) }
            return
        }
        guard Overlay.shows(body), let script = try? String(contentsOf: launch.scripts.appendingPathComponent("hud.js"), encoding: .utf8) else { return }
        let overlay = Overlay(script: script, size: size)
        overlay.onMessage = { [weak self] in self?.send($0) }
        overlay.onType = { [weak self] on in
            guard let self, let window = self.canvas?.window, let overlay = self.overlay else { return }
            if on { if (window.firstResponder as? NSView)?.isDescendant(of: overlay.view) != true { window.makeFirstResponder(overlay.view) } }
            else if window.isKeyWindow { window.makeFirstResponder(self.canvas) }
        }
        // The web view's own process ended (memory pressure): another one is told everything again.
        overlay.onEnd = { [weak self] in self?.overlay = nil; self?.markup(m, text) }
        canvas.superview?.addSubview(overlay.view, positioned: .above, relativeTo: canvas)
        overlay.fit(size, scale: scale)
        self.overlay = overlay
    }

    // ---- What the person does, in the page's pixels

    func press(_ phase: String, _ at: CGPoint, button: Int = 0) {
        send(["type": "touch", "phase": phase, "id": 0, "x": at.x, "y": at.y, "pointerType": "mouse", "pressure": phase == "up" ? 0 : 0.5])
    }
    func hover(_ at: CGPoint) { send(["type": "hover", "x": at.x, "y": at.y, "mx": 0, "my": 0]) }
    func wheel(_ at: CGPoint, _ event: NSEvent) {
        let k: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 40
        send(["type": "wheel", "x": at.x, "y": at.y, "dx": -event.scrollingDeltaX * k, "dy": -event.scrollingDeltaY * k])
    }
    private var held: Set<String> = []
    /// True when the page took it.
    func key(_ event: NSEvent) -> Bool {
        guard started, failure == nil, !typing, let code = Keys.code[event.keyCode] else { return false }
        let mods = Keys.mods(event.modifierFlags)
        switch event.type {
        case .keyDown, .keyUp:
            // ⌘ shortcuts are the menu's.
            if event.modifierFlags.contains(.command) { return false }
            let down = event.type == .keyDown
            if down { held.insert(code) } else { held.remove(code) }
            send(["type": "key", "code": code, "key": Keys.key(event), "down": down, "repeat": event.isARepeat, "mods": mods])
            return true
        case .flagsChanged:
            guard let flag = Keys.modifier[event.keyCode] else { return false }
            let down = event.modifierFlags.contains(flag)
            guard held.contains(code) != down else { return false }
            if down { held.insert(code) } else { held.remove(code) }
            send(["type": "key", "code": code, "key": Keys.names[code] ?? code, "down": down, "repeat": false, "mods": mods])
            return false
        default: return false
        }
    }
    /// The keyboard goes elsewhere: nothing stays held down.
    func letGo() {
        for code in held.sorted() { send(["type": "key", "code": code, "key": Keys.names[code] ?? "", "down": false, "repeat": false, "mods": 0]) }
        held = []
    }
}

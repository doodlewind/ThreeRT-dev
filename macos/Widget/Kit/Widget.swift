// A thing on the desktop: a panel without a frame, a background or a shadow, clear where its page is clear. What the page
// asks of it comes as {type:"widget", op, …} (ThreeRT.widget, android/runtime/widget.ts).
//
//   shape   where the thing is: 0 the desktop's (clicks go to what lies behind), 1 the thing (hold it to move it, a click is
//           the page's), 2 the page's, 3 the page's with text (a click there gives the panel the keyboard)
//   focus   a click leaves what the person was doing as it is; only a text field takes the keyboard
//   menu    a right click: the page's items, the program's, size, pin, quit
// The page gets what the contract of its host says and no more: another request does nothing. Place, size and pin are kept.
import AppKit

@MainActor
final class Widget: NSObject, NSWindowDelegate {
    private final class ClearPanel: NSPanel {
        override var canBecomeKey: Bool { true }
        override var canBecomeMain: Bool { false }
        /// Part of the clear page may lie outside the screen.
        override func constrainFrameRect(_ frame: NSRect, to screen: NSScreen?) -> NSRect { frame }
    }
    private struct Kept: Codable { var x: Double?, y: Double?, scale: Double?, pinned: Bool? }

    let page = Page()
    let window: NSWindow
    let name: String
    /// Points on the screen for each of the page's pixels, and the choices in the menu.
    private(set) var scale: CGFloat
    var scales: [(name: String, value: CGFloat)] = [("Small", 0.6), ("Medium", 0.8), ("Large", 1), ("Extra Large", 1.3)]
    /// The page's size in its own pixels.
    private(set) var size: CGSize
    private(set) var pinned = true
    private(set) var shown = false

    // ---- For the program around it
    /// Items of its own, between the page's and the widget's.
    var items: (() -> [NSMenuItem])?
    /// Files held over it and dropped on it. Without `onDrop` they go to the page.
    var onOver: ((Bool) -> Void)?
    var onDrop: (([URL]) -> Void)?
    /// Other messages of the page (ThreeRT.host.post: type "host").
    var onMessage: ((String, [String: Any]) -> Void)?
    var onFailure: ((String) -> Void)?
    /// Another place, size or pin.
    var onChange: (() -> Void)?
    /// The pointer came onto the thing or left it.
    var onHover: ((Bool) -> Void)?

    private let contract: Contract, keep: URL, live: Bool
    private var cells: [UInt8] = [], columns = 0, rows = 0, asks = false, answer: UInt8 = 0, asked = 0.0
    private var over = false, cursor = NSPoint(x: -1, y: -1), stale = true, near = false
    private var pageItems: [Any] = [], dropped: [Int: URL] = [:], drops = 0, monitors: [Any] = [], observers: [(NotificationCenter, NSObjectProtocol)] = []

    /// `keep`: the file with its place and size. `fixed`: the page keeps its size.
    init(name: String, contract: Contract, keep: URL, size: CGSize, scale: CGFloat = 1, fixed: Bool = true) {
        self.name = name; self.contract = contract; self.keep = keep; self.size = size
        live = !fixed && contract.has("display.viewport.live")
        let kept = (try? JSONDecoder().decode(Kept.self, from: Data(contentsOf: keep))) ?? Kept()
        self.scale = Self.within(CGFloat(kept.scale ?? scale))
        pinned = kept.pinned ?? true
        let panel = ClearPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window = panel
        super.init()
        panel.title = name
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = false
        panel.animationBehavior = .none
        panel.acceptsMouseMovedEvents = true
        panel.delegate = self
        var foot: NSPoint?
        if let x = kept.x, let y = kept.y { foot = NSPoint(x: x, y: y) }
        if let f = foot, !NSScreen.screens.contains(where: { $0.visibleFrame.insetBy(dx: -80, dy: -80).contains(NSPoint(x: f.x, y: f.y + size.height / 2 * self.scale)) }) { foot = nil }
        window.setFrame(frame(foot ?? middle), display: false)
        level()
        page.onMessage = { [weak self] type, m in if type == "widget" { self?.message(m) } else { self?.onMessage?(type, m) } }
        page.onPicture = { [weak self] in self?.show() }
        page.onFailure = { [weak self] in self?.shown = false; self?.window.orderOut(nil); self?.onFailure?($0) }
        page.onFrame = { [weak self] in self?.framed() }
        listen()
    }

    // ---- The page in it

    func open(_ launch: Page.Launch) {
        shown = false
        cells = []; columns = 0; rows = 0; asks = false; over = false; stale = true; near = false; pageItems = []; dropped = [:]
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        let canvas = CanvasView(frame: NSRect(origin: .zero, size: window.frame.size)), view = StageView(frame: canvas.frame)
        view.widget = self
        view.canvas = canvas
        view.addSubview(canvas)
        var launch = launch
        if contract.form == "widget" || contract.capabilities.contains(where: { $0.hasPrefix("widget.") }) { launch.host["widget"] = state }
        page.open(launch, on: canvas)
        window.contentView = view
        window.initialFirstResponder = canvas
        window.orderFrontRegardless()
        fit()
    }
    func close() { standing?.invalidate(); page.close(); keepPlace() }
    fileprivate func fit() { page.fit(size, scale: scale, backing: window.backingScaleFactor) }

    private func show() {
        shown = true
        stale = true
        window.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { $0.duration = 0.35; window.animator().alphaValue = 1 }
        track()
    }
    /// The Dock icon: it comes to the front, and back onto a screen if it was left outside.
    func summon() {
        guard shown else { return }
        let f = window.frame
        if !NSScreen.screens.contains(where: { $0.visibleFrame.intersects(f.insetBy(dx: f.width / 4, dy: f.height / 4)) }) { window.setFrame(frame(middle), display: true); changed() }
        window.orderFrontRegardless()
    }

    // ---- Size, place, pin

    private static func within(_ k: CGFloat) -> CGFloat { min(max(k, 0.25), 4) }
    private var middle: NSPoint { let s = NSScreen.main?.visibleFrame ?? .zero; return NSPoint(x: s.midX, y: s.midY - size.height * scale / 2) }
    /// `foot`: the middle of its lower edge.
    private func frame(_ foot: NSPoint) -> NSRect {
        let w = (size.width * scale).rounded(), h = (size.height * scale).rounded()
        return NSRect(x: (foot.x - w / 2).rounded(), y: foot.y.rounded(), width: w, height: h)
    }
    private var foot: NSPoint { NSPoint(x: window.frame.midX, y: window.frame.minY) }
    func resize(_ to: CGSize) {
        guard live else { return }
        let low = contract.smallest ?? to, high = contract.largest ?? to
        let next = CGSize(width: min(max(to.width, low.width), high.width).rounded(), height: min(max(to.height, low.height), high.height).rounded())
        guard next != size else { return }
        let at = foot
        size = next
        window.setFrame(frame(at), display: true)
        fit()
        changed()
    }
    func rescale(_ k: CGFloat) {
        let k = Self.within(k), at = foot
        guard k != scale else { return }
        scale = k
        window.setFrame(frame(at), display: true)
        fit()
        changed()
    }
    func pin(_ on: Bool) {
        guard on != pinned else { return }
        pinned = on
        level()
        changed()
    }
    private func level() {
        window.level = pinned ? .floating : .normal
        window.collectionBehavior = pinned ? [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle] : [.managed, .ignoresCycle]
    }
    private var state: [String: Any] {
        var s: [String: Any] = ["scale": Double(scale), "pinned": pinned]
        if let v = (window.screen ?? NSScreen.main)?.visibleFrame {
            let f = window.frame
            s["screen"] = ["left": (v.minX - f.minX) / scale, "top": (f.maxY - v.maxY) / scale, "right": (v.maxX - f.minX) / scale, "bottom": (f.maxY - v.minY) / scale]
        }
        return s
    }
    private func changed() {
        stale = true
        keepPlace()
        tell("state", state)
        onChange?()
    }
    /// By the page's own steps, many a second and smaller than a point, so what a window's whole points leave over is
    /// carried on, and the place is kept once it stands.
    private var walking: (at: NSPoint, exact: NSPoint)?, standing: Timer?
    private func walk(_ x: CGFloat, _ y: CGFloat) {
        guard x.isFinite, y.isFinite else { return }
        let from = walking.flatMap { $0.at == window.frame.origin ? $0.exact : nil } ?? window.frame.origin, to = NSPoint(x: from.x + x, y: from.y + y)
        window.setFrameOrigin(NSPoint(x: to.x.rounded(), y: to.y.rounded()))
        walking = (window.frame.origin, to)
        stale = true
        tell("state", state)
        standing?.invalidate()
        standing = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.keepPlace(); self?.onChange?() } }
    }
    private func keepPlace() {
        let k = Kept(x: foot.x, y: foot.y, scale: scale, pinned: pinned)
        try? JSONEncoder().encode(k).write(to: keep, options: .atomic)
    }
    private func tell(_ event: String, _ more: [String: Any] = [:]) { page.send(more.merging(["type": "widget", "event": event]) { $1 }) }

    // ---- What the page asks

    /// What each request needs. Quitting is for a program that is nothing but the thing.
    private func may(_ op: String) -> Bool {
        switch op {
        case "shape", "answer": contract.has("widget.shape")
        case "resize": contract.has("display.viewport.live")
        case "scale": contract.has("widget.scale")
        case "pin": contract.has("widget.level")
        case "move", "pickup": contract.has("widget.move")
        case "menu": contract.has("widget.menu")
        case "near": contract.has("widget.near")
        case "read": contract.has("widget.drop")
        case "close": contract.form == "widget"
        default: true
        }
    }
    private func message(_ m: [String: Any]) {
        guard let op = m["op"] as? String, may(op) else { return }
        func number(_ key: String) -> CGFloat { CGFloat((m[key] as? NSNumber)?.doubleValue ?? 0) }
        switch op {
        case "answer": answer = UInt8(clamping: (m["value"] as? NSNumber)?.intValue ?? 0)
        case "shape":
            asks = m["ask"] as? Bool ?? false
            stale = true
            if asks { columns = 0; rows = 0; cells = []; track(); return }
            guard let w = m["columns"] as? Int, let h = m["rows"] as? Int, let text = m["cells"] as? String, w > 0, h > 0, text.utf8.count == w * h else { return }
            cells = text.utf8.map { min($0 &- 48, 3) }
            (columns, rows) = (w, h)
            track()
        case "resize": resize(CGSize(width: number("width"), height: number("height")))
        case "scale": rescale(number("value"))
        case "pin": pin(m["value"] as? Bool ?? true)
        case "move":
            walk(number("x") * scale, -number("y") * scale)
        case "pickup": if NSEvent.pressedMouseButtons & 1 != 0 || Hooks.pressing { carry() }
        case "menu": pageItems = m["items"] as? [Any] ?? []
        case "rate": page.rate = Float(min(max(number("value"), 0), 240))
        case "near": near = m["value"] as? Bool ?? false; stale = true; track()
        case "read":
            guard let id = m["id"] as? Int else { return }
            guard let url = dropped[id] else { return tell("file", ["id": id, "error": "This file was dropped before the last ones"]) }
            DispatchQueue.global(qos: .userInitiated).async {
                let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0, data = size <= 1 << 28 ? try? Data(contentsOf: url) : nil
                DispatchQueue.main.async { MainActor.assumeIsolated {
                    if let data { self.page.send(["type": "widget", "event": "file", "id": id], data) } else { self.tell("file", ["id": id, "error": "\(url.lastPathComponent) cannot be read"]) }
                } }
            }
        case "close": NSApp.terminate(nil)
        default: break
        }
    }

    // ---- The pointer

    /// Tests (Hooks.swift): where the pointer is on the screen.
    var pretended: NSPoint?
    private var mouse: NSPoint { pretended ?? NSEvent.mouseLocation }
    private func onPage(_ at: NSPoint) -> CGPoint { CGPoint(x: (at.x - window.frame.minX) / scale, y: (window.frame.maxY - at.y) / scale) }
    /// A place in the window's own coordinates.
    func onPage(_ event: NSEvent) -> CGPoint { CGPoint(x: event.locationInWindow.x / scale, y: (window.frame.height - event.locationInWindow.y) / scale) }

    /// 0–3 at a point of the screen.
    private func cell(_ at: NSPoint) -> UInt8 {
        let f = window.frame
        guard shown, f.contains(at) else { return 0 }
        if asks {
            let p = onPage(at)
            answer = 0
            asked = CACurrentMediaTime()
            tell("ask", ["x": p.x, "y": p.y])
            return min(answer, 3)
        }
        guard columns > 0 else { return 1 }
        let x = min(columns - 1, Int((at.x - f.minX) / f.width * CGFloat(columns))), y = min(rows - 1, Int((f.maxY - at.y) / f.height * CGFloat(rows)))
        return cells[max(0, y) * columns + max(0, x)]
    }
    /// A window takes the mouse as a whole or not at all: this one does while the pointer is on the thing. Called when the
    /// pointer moved anywhere on the screen, which needs no permission, and when the thing did.
    func track() {
        let at = mouse
        guard shown, at != cursor || stale else { return }
        let moved = at != cursor
        cursor = at
        stale = false
        if near, moved { let p = onPage(at); tell("near", ["x": p.x, "y": p.y]) }
        guard over || window.frame.contains(at) else { return }
        // A press that began on the thing stays with it (a slider's knob).
        let held = NSEvent.pressedMouseButtons != 0 && !window.ignoresMouseEvents
        var on = cell(at) != 0
        if !held, window.ignoresMouseEvents == on { window.ignoresMouseEvents = !on }
        // Not pinned, another window may lie over it.
        if on, !pinned, NSWindow.windowNumber(at: at, belowWindowWithWindowNumber: 0) != window.windowNumber { on = false }
        guard on || over || held else { return }
        if on != over {
            over = on
            tell("hover", ["value": on])
            onHover?(on)
        }
        // (With the button down the page has the press itself.)
        if !held { page.hover(onPage(at)) }
    }
    /// What is under a resting pointer may have moved away.
    private func framed() {
        guard asks, shown, CACurrentMediaTime() - asked > 0.1, window.frame.contains(mouse) else { return }
        stale = true
        DispatchQueue.main.async { [weak self] in self?.track() }
    }

    private func listen() {
        let moved: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .rightMouseDragged]
        if let m = NSEvent.addGlobalMonitorForEvents(matching: moved, handler: { [weak self] _ in MainActor.assumeIsolated { self?.track() } }) { monitors.append(m) }
        if let m = NSEvent.addLocalMonitorForEvents(matching: moved, handler: { [weak self] event in MainActor.assumeIsolated { self?.track() }; return event }) { monitors.append(m) }
        if let m = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged, .scrollWheel], handler: { [weak self] event in
            MainActor.assumeIsolated {
                guard let self, event.window === self.window else { return event }
                if event.type == .scrollWheel { self.page.wheel(self.onPage(event), event); return nil }
                return self.page.key(event) ? nil : event
            }
        }) { monitors.append(m) }
        func on(_ name: Notification.Name, _ object: Any?, _ center: NotificationCenter = .default, _ run: @escaping @MainActor () -> Void) {
            observers.append((center, center.addObserver(forName: name, object: object, queue: .main) { _ in MainActor.assumeIsolated(run) }))
        }
        on(NSWindow.didResignKeyNotification, window) { [weak self] in self?.page.letGo() }
        on(NSWindow.didChangeOcclusionStateNotification, window) { [weak self] in self?.looked() }
        on(NSWindow.didChangeBackingPropertiesNotification, window) { [weak self] in self?.fit() }
        on(NSApplication.didChangeScreenParametersNotification, nil) { [weak self] in self?.changed() }
    }

    /// Whether anybody can see it. Until it is shown the panel is clear, and still has to draw its first picture.
    func looked() { page.cover(shown && !(Hooks.locked ? window.isVisible : window.occlusionState.contains(.visible))) }

    // ---- Presses

    /// Who takes a click: true the thing itself, which moves and has the menu; false the page; nil nobody here.
    fileprivate func hit(_ event: NSEvent?) -> Bool? {
        let c = cell(event.map { $0.window == nil ? $0.locationInWindow : window.convertPoint(toScreen: $0.locationInWindow) } ?? mouse)
        if c == 0 { return nil }
        if event?.type == .rightMouseDown || event?.type == .leftMouseDown && event?.modifierFlags.contains(.control) == true { return true }
        if c == 3, event?.type == .leftMouseDown, !window.isKeyWindow { window.makeKey() }
        return c == 1
    }

    /// Held and moved: it follows the pointer from where it was taken. Its events may go to the web view, so they are read
    /// before anybody gets them.
    private var carrying: Any?, taken = NSPoint.zero
    /// `press`: where it was taken, a few points before it began to move.
    fileprivate func carry(from press: NSEvent? = nil) {
        guard carrying == nil, contract.has("widget.move") else { return }
        taken = press?.locationInWindow ?? NSPoint(x: mouse.x - window.frame.minX, y: mouse.y - window.frame.minY)
        tell("drag", ["value": true])
        carrying = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDragged, .leftMouseUp]) { [weak self] event in
            MainActor.assumeIsolated {
                guard let self else { return event }
                if event.type == .leftMouseDragged {
                    let p = self.mouse
                    self.window.setFrameOrigin(NSPoint(x: (p.x - self.taken.x).rounded(), y: (p.y - self.taken.y).rounded()))
                    return nil
                }
                if let m = self.carrying { NSEvent.removeMonitor(m) }
                self.carrying = nil
                self.tell("drag", ["value": false])
                self.changed()
                return event
            }
        }
    }
    func windowDidMove(_ notification: Notification) { stale = true }

    // ---- The menu

    func menu() -> NSMenu {
        let menu = NSMenu(title: name)
        menu.autoenablesItems = false
        func add(_ items: [NSMenuItem]) { if !items.isEmpty { items.forEach(menu.addItem); menu.addItem(.separator()) } }
        add(pageItems.compactMap(pageItem))
        add(items?() ?? [])
        if contract.has("widget.scale") {
            let one = NSMenuItem(title: "Size", action: nil, keyEquivalent: ""), choices = NSMenu()
            choices.autoenablesItems = false
            for s in scales { choices.addItem(Item(s.name, on: abs(s.value - scale) < 0.01) { [weak self] in self?.rescale(s.value) }) }
            one.submenu = choices
            menu.addItem(one)
        }
        if contract.has("widget.level") { menu.addItem(Item("Keep Above Other Windows", on: pinned) { [weak self] in guard let self else { return }; self.pin(!self.pinned) }) }
        menu.addItem(.separator())
        menu.addItem(Item("Quit \(name)") { NSApp.terminate(nil) })
        return menu
    }
    private func pageItem(_ raw: Any) -> NSMenuItem? {
        guard let m = raw as? [String: Any], let title = m["title"] as? String else { return raw as? String == "-" ? .separator() : nil }
        let id = m["id"] as? String ?? ""
        let one = Item(String(title.prefix(80)), on: m["checked"] as? Bool ?? false) { [weak self] in self?.tell("menu", ["id": id]) }
        one.isEnabled = m["enabled"] as? Bool ?? true
        if let items = m["items"] as? [Any], !items.isEmpty {
            one.submenu = NSMenu()
            one.submenu?.autoenablesItems = false
            items.compactMap(pageItem).forEach { one.submenu?.addItem($0) }
        }
        return one
    }
    final class Item: NSMenuItem {
        private var run: () -> Void = {}
        convenience init(_ title: String, on: Bool = false, _ run: @escaping () -> Void) {
            self.init(title: title, action: #selector(act), keyEquivalent: "")
            self.run = run
            target = self
            state = on ? .on : .off
        }
        @objc private func act() { DispatchQueue.main.async { [run] in run() } }
    }

    // ---- Files

    fileprivate func overIt(_ on: Bool) { if let onOver { onOver(on) } else { tell("over", ["value": on]) } }
    func drop(_ urls: [URL]) {
        if let onDrop { return onDrop(urls) }
        var files: [[String: Any]] = []
        // The files of a drop can be read until the next one, as often as the page likes.
        dropped = [:]
        for url in urls {
            drops += 1
            let id = drops
            dropped[id] = url
            files.append(["id": id, "name": url.lastPathComponent, "size": (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0])
        }
        tell("drop", ["files": files])
    }
    fileprivate var takesFiles: Bool { onDrop != nil || contract.has("widget.drop") }

    /// For tests: how things are.
    var facts: [String: Any] {
        let f = window.frame
        return ["shown": shown, "scale": scale, "size": [size.width, size.height], "pinned": pinned, "over": over, "clicksPass": window.ignoresMouseEvents, "key": window.isKeyWindow, "cell": Int(cell(mouse)),
                "frame": [f.minX, f.minY, f.width, f.height], "number": window.windowNumber, "html": page.overlay != nil,
                "shape": columns > 0 ? (0..<rows).map { y in String(decoding: cells[(y * columns)..<((y + 1) * columns)].map { $0 + 48 }, as: UTF8.self) } : []]
    }
}

/// The panel's view: the canvas, the HTML over it, and what is dropped on them.
private final class StageView: NSView {
    weak var widget: Widget?
    weak var canvas: CanvasView?
    /// A press on the thing itself becomes a move after a few points; before that it is a click, the page's.
    private var press: NSEvent?, mine = false

    override init(frame: NSRect) { super.init(frame: frame); wantsLayer = true; registerForDraggedTypes([.fileURL]) }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }
    override func layout() { super.layout(); canvas?.frame = bounds }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func updateTrackingAreas() {
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        super.updateTrackingAreas()
    }
    override func mouseMoved(with event: NSEvent) { widget?.track() }
    override func mouseEntered(with event: NSEvent) { widget?.track() }
    override func mouseExited(with event: NSEvent) { widget?.track() }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let widget, let thing = widget.hit(NSApp.currentEvent) else { return nil }
        mine = thing
        // The web view reports presses on the page itself (hud.js); without one they are read here.
        return thing || widget.page.overlay == nil ? self : super.hitTest(point)
    }
    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { return rightMouseDown(with: event) }
        press = event
        if !mine, let widget { widget.page.press("down", widget.onPage(event)) }
    }
    override func mouseDragged(with event: NSEvent) {
        guard let from = press, let widget else { return }
        if !mine { return widget.page.press("move", widget.onPage(event)) }
        if hypot(event.locationInWindow.x - from.locationInWindow.x, event.locationInWindow.y - from.locationInWindow.y) < 3 { return }
        press = nil
        widget.carry(from: from)
    }
    override func mouseUp(with event: NSEvent) {
        if let from = press, let widget {
            if mine { widget.page.press("down", widget.onPage(from)) }
            widget.page.press("up", widget.onPage(event))
        }
        press = nil
    }
    override func rightMouseDown(with event: NSEvent) {
        guard let menu = widget?.menu() else { return }
        // Scripted (Hooks.swift): nobody is there to close it.
        if Hooks.testing { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { menu.cancelTracking() } }
        NSMenu.popUpContextMenu(menu, with: event, for: self)
    }

    override func draggingEntered(_ info: NSDraggingInfo) -> NSDragOperation {
        guard widget?.takesFiles == true else { return [] }
        widget?.overIt(true)
        return .copy
    }
    override func draggingUpdated(_ info: NSDraggingInfo) -> NSDragOperation { widget?.takesFiles == true ? .copy : [] }
    override func draggingExited(_ info: NSDraggingInfo?) { widget?.overIt(false) }
    override func performDragOperation(_ info: NSDraggingInfo) -> Bool {
        widget?.overIt(false)
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        if urls.isEmpty { return false }
        widget?.drop(urls)
        return true
    }
}

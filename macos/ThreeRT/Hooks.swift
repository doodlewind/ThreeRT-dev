// Test hooks, for scripts that check a build without anyone at the Mac:
//
//   THREERT_OPEN=<id>          open a title (a catalog slug) or a GitHub project
//                              (github.com/owner/repo; installed first if needed) at launch
//   THREERT_TEST_FRAMES=1      macOS only, with THREERT_INSTALLED. Drive a covered test window with a timer.
//                              For functional checks only. Do not measure frame rate with this option.
//   THREERT_INSTALLED=1        with THREERT_DATA, play the cached package without refreshing it first
//   THREERT_TEST_PORT=<port>  with THREERT_INSTALLED, test unpinned assets on a loopback HTTP server.
//                              Applies only to a test package ending in .invalid, after its normal URL checks.
//   THREERT_DRIVE='[[ms,{…}]]' events to the page at times after its first frame
//                              (the shell's own: key, hover, touch, button, axis, rayTracing…;
//                              {"type":"back"} returns to the library, {"type":"open","id":…} plays a title,
//                              {"type":"fail","message":…} stops the page as a failure would, {"type":"report",
//                              "enabled":…,"available":…,"reason":…} acts as the page's ray tracing report,
//                              {"type":"compatibilityReport","shown":…} opens or closes the session's report,
//                              {"type":"settings"} opens Settings (the Mac's window, the iPhone's sheet), {"type":"click","x":…,"y":…} clicks the
//                              main window (or the one titled "window") through AppKit's event queue at points from
//                              its top left (a negative x counts from its right edge); for ⌘ shortcuts send real
//                              keystrokes (System Events) to the app in front: the menus' state isn't visible here)
//   THREERT_STATE=<path>       writes where the app is as JSON every second
//                              (screen, stage, presented, failure, rayTracing, ray: the switch's case, rayNotice, gpu)
//   THREERT_QUIT=<seconds>     quits that long after the first frame
//   THREERT_RAY_STATE=<case>   holds the player's ray tracing switch in a case, for pictures of it where the page
//                              can't run (the iOS Simulator): on, off, switching-on, switching-off, no-hardware,
//                              locked-on, waiting-on, waiting-off; `+notice` adds the notice, `+explainer` the
//                              explainer (e.g. `off+notice`)
//   THREERT_STATS='{…}'        the rendering statistics' boot field (docs/STATS.md): {"shown":true} opens the panel,
//                              {"levels":{"resolution":2}} starts an axis elsewhere, {"adaptive":false} holds them all
//   THREERT_TRACING='{…}'      on an iPhone, settings of the rays that take the place of the game's: {"renderScale":0.75}
//   THREERT_STATS_LOG=<path>   appends every answer to {"type":"stats","read":true} there, one JSON line each
//   THREERT_SHOTS=<folder>     {"type":"stats","film":{"name":"a","rate":10,"seconds":5,"shrink":2}} writes the pictures
//                              as the display gets them, with the panel: a-0001.png… (no seconds: one picture)
//   THREERT_DATA=<folder>      keeps the library, downloads, game saves and caches there
//                              (a fresh download without touching the person's own); settings are read from UserDefaults
//                              but no change is saved: set them for a run with launch arguments, e.g. `--args -rayTracing NO`
//                              These paths may be relative to the app's home (on an iPhone, its container)
//
// An app with one game (iphone/Game) has no library: there the first two do nothing.
//
// Shared with ThreeRT for iPhone (iphone/): there the variables come from `simctl launch` (SIMCTL_CHILD_THREERT_…) or
// `devicectl device process launch --environment-variables`.
import Foundation
#if os(macOS)
import AppKit
#endif

/// The statistics a run asked for (THREERT_STATS_LOG), one JSON line per answer.
enum StatsLog {
    private static let file: FileHandle? = {
        guard let path = Paths.given("THREERT_STATS_LOG") else { return nil }
        FileManager.default.createFile(atPath: path, contents: nil)
        return FileHandle(forWritingAtPath: path)
    }()

    static func write(_ line: Data) {
        guard let file else { return }
        file.write(line + Data("\n".utf8))
    }
}

@MainActor
enum Hooks {
    static let installedOnly = !Preferences.saves && ProcessInfo.processInfo.environment["THREERT_INSTALLED"] == "1"

    static func start() {
        let env = ProcessInfo.processInfo.environment
        #if !THREERT_GAME
        if installedOnly, Paths.given("THREERT_DATA") != nil,
           let port = Int(env["THREERT_TEST_PORT"] ?? ""), (1024...65535).contains(port) {
            Resources.fixturePort = port
        }
        if let open = env["THREERT_OPEN"], !open.isEmpty {
            AppState.shared.pendingLink = open
            if Library.shared.titles.contains(where: { $0.id == open }) { AppState.shared.play(open) }
            else if installedOnly, let repo = Library.repo(from: open) {
                // Open through the real launch path. An old fixture must not silently become today's package.
                AppState.shared.play("github.com/" + repo)
            }
            else if let repo = Library.repo(from: open) {
                Task {
                    do {
                        let p = (try? await Library.shared.add(repo: repo)) ?? Library.shared.project("github.com/" + repo)
                        guard let p else { throw Failure("No project \(repo)") }
                        if Library.shared.installed(p) { await Library.shared.updateIfNeeded(p.id) }
                        else { try await Library.shared.install(p.id) }
                        AppState.shared.play(p.id)
                    } catch {
                        AppState.shared.notice = error.localizedDescription
                    }
                }
            }
        }
        #endif
        NotificationCenter.default.addObserver(forName: .pagePresented, object: nil, queue: .main) { _ in
            Task { @MainActor in presented() }
        }
        if let forced = env["THREERT_RAY_STATE"], !forced.isEmpty {
            Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in Task { @MainActor in hold(forced) } }
        }
        if let path = Paths.given("THREERT_STATE") {
            Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in Task { @MainActor in write(path) } }
        }
    }

    private static var driven = false

    /// The first frame of the first title: start the scripted steps and the quit timer.
    private static func presented() {
        guard !driven else { return }
        driven = true
        let env = ProcessInfo.processInfo.environment
        if let script = env["THREERT_DRIVE"], let steps = (try? JSONSerialization.jsonObject(with: Data(script.utf8))) as? [[Any]] {
            for step in steps {
                guard step.count == 2, let ms = (step[0] as? NSNumber)?.doubleValue, let event = step[1] as? [String: Any] else { continue }
                DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) {
                    MainActor.assumeIsolated {
                        switch event["type"] as? String {
                        case "rayTracing": Page.shared.setRayTracing(event["enabled"] as? Bool ?? true)
                        case "fail": Page.shared.fail(event["message"] as? String ?? "Test failure")
                        case "report":
                            Page.shared.state.rayReport(enabled: event["enabled"] as? Bool ?? false, available: event["available"] as? Bool ?? true, reason: event["reason"] as? String)
                        #if os(iOS) && !THREERT_GAME
                        case "settings": AppState.shared.settingsShown = true
                        #endif
                        #if os(macOS)
                        case "settings": openSettings()
                        case "click": click(event)
                        #endif
                        case "compatibilityReport": Page.shared.state.reportShown = event["shown"] as? Bool ?? true
                        #if !THREERT_GAME
                        case "back": AppState.shared.stop()
                        case "open": if let id = event["id"] as? String { AppState.shared.play(id) }
                        #endif
                        default: Page.shared.send(event)
                        }
                    }
                }
            }
        }
        if let s = env["THREERT_QUIT"], let seconds = Double(s) {
            #if os(macOS)
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { NSApp.terminate(nil) }
            #else
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { Page.shared.close(wait: true); exit(0) }
            #endif
        }
    }

    #if os(macOS)
    /// A real click (mouse down, mouse up through the event queue), so hit testing decides what gets it.
    private static func click(_ event: [String: Any]) {
        let title = event["window"] as? String ?? "ThreeRT"
        guard let w = NSApp.windows.first(where: { $0.isVisible && $0.title == title }), let content = w.contentView,
              let x = (event["x"] as? NSNumber)?.doubleValue, let y = (event["y"] as? NSNumber)?.doubleValue else { return }
        w.makeKeyAndOrderFront(nil)
        let at = NSPoint(x: x < 0 ? content.bounds.width + x : x, y: content.bounds.height - y)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let e = NSEvent.mouseEvent(with: type, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)
            else { continue }
            NSApp.postEvent(e, atStart: false)
        }
    }

    /// The app menu's Settings… item, as a click on it.
    private static func openSettings() {
        guard let item = NSApp.mainMenu?.items.first?.submenu?.items.first(where: { $0.keyEquivalent == "," }), let action = item.action else {
            NSLog("ThreeRT hooks: no Settings item")
            return
        }
        NSApp.sendAction(action, to: item.target, from: item)
    }
    #endif

    /// THREERT_RAY_STATE: the switch held in one case while a title is in the player.
    private static func hold(_ spec: String) {
        guard AppState.shared.playing else { return }
        let parts = spec.split(separator: "+").map(String.init)
        let s = Page.shared.state
        if !s.hybrid { s.hybrid = true }
        let name = parts.first ?? "on"
        let want: (reported: Bool, available: Bool, on: Bool, asked: Bool?, locked: Bool) = switch name {
        case "off": (true, true, false, nil, false)
        case "switching-on": (true, true, false, true, false)
        case "switching-off": (true, true, true, false, false)
        case "no-hardware": (true, false, false, nil, false)
        case "locked-on": (true, true, true, nil, true)
        case "waiting-on", "waiting-off": (false, false, false, nil, false)
        default: (true, true, true, nil, false)
        }
        if name.hasPrefix("waiting") { Preferences.shared.rayTracing = name == "waiting-on" }
        if s.rayReported != want.reported { s.rayReported = want.reported }
        if s.rayTracingAvailable != want.available { s.rayTracingAvailable = want.available }
        let on: Bool? = want.available ? want.on : nil
        if s.rayTracing != on { s.rayTracing = on }
        if s.rayAsked != want.asked { s.rayAsked = want.asked }
        if s.rayLocked != want.locked { s.rayLocked = want.locked }
        if !want.available, want.reported, s.rayReason == nil { s.rayReason = "hardware" }
        if parts.contains("notice"), s.rayNotice == nil {
            s.rayNotice = want.locked ? .locked : on == false ? .off : .on
        }
        if parts.contains("explainer"), !s.rayExplainer { s.rayExplainer = true }
    }

    private static func write(_ path: String) {
        let s = Page.shared.state
        #if THREERT_GAME
        let screen = "player", library: [String: Any] = [:]
        #else
        var screen = "library"
        switch AppState.shared.screen {
        case .library: break
        case .detail(let id): screen = "detail:" + id
        case .player(let id): screen = "player:" + id
        }
        var library: [String: Any] = [
            "installs": Library.shared.installs.mapValues { ["done": $0.done, "total": $0.total, "exact": $0.exact, "failure": $0.failure ?? ""] },
            "sizes": Dictionary(uniqueKeysWithValues: Library.shared.projects.compactMap { p in
                p.size.map { (p.id, ["transfer": $0.transfer, "disk": $0.disk, "exact": $0.exact] as [String: Any]) }
            }),
        ]
        // docs/CONTENT-UPDATES.md: the picture each project shows and how its package stands.
        library["listing"] = Dictionary(uniqueKeysWithValues: Library.shared.projects.map { p in
            (p.id, ["picture": Library.shared.pictures[p.id] ?? "", "version": p.version ?? "", "installed": p.installed ?? "", "installedVersion": p.installedVersion ?? "",
                    "published": p.published?.digest ?? "", "updates": p.updates, "problem": p.problem ?? ""] as [String: Any])
        })
        #endif
        var now: [String: Any] = [
            "screen": screen, "stage": s.stage, "presented": s.presented, "failure": s.failure ?? NSNull(),
            "rayTracing": s.rayTracing.map { $0 as Any } ?? NSNull(), "rayTracingAvailable": s.rayTracingAvailable,
            "locked": s.locked, "received": s.received, "notice": AppState.shared.notice ?? NSNull(),
            "drawn": s.drawn, "served": s.served, "expected": s.expected, "wire": HTTP.shared.wire,
        ]
        if let progress = s.preparation {
            now["preparation"] = ["label": progress.label, "percent": progress.percent]
        }
        now.merge(library) { $1 }
        now["ray"] = s.raySwitch(preference: Preferences.shared.rayTracing)?.name ?? NSNull()
        now["rayNotice"] = s.rayNotice?.text ?? NSNull()
        now["rayReason"] = s.rayReason ?? NSNull()
        now["gpu"] = ["name": RayDevice.shared.gpu, "traces": RayDevice.shared.traces]
        now["rayTracingPreference"] = Preferences.shared.rayTracing
        // The newest session's compatibility report (docs/DIAGNOSTICS.md): its verdict and the text Copy gives.
        now["report"] = Reports.shared.list.first.map { report in
            let running = Reports.shared.current == report.id && report.failure == nil, v = report.verdict(running: running)
            return ["level": v.level, "title": v.title, "reasons": v.reasons, "text": report.text(running: running)] as [String: Any]
        } ?? NSNull()
        #if os(macOS)
        now["window"] = NSApp.windows.first(where: \.isVisible).map { "\(Int($0.windowNumber))" } ?? ""
        now["windows"] = Dictionary(NSApp.windows.filter(\.isVisible).map { ($0.title.isEmpty ? "untitled" : $0.title, Int($0.windowNumber)) }, uniquingKeysWith: { a, _ in a })
        #endif
        if let data = try? JSONSerialization.data(withJSONObject: now, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: path), options: .atomic)
        }
    }
}

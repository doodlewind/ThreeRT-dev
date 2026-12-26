// ThreeRT for macOS: a library of three.js games and projects, played natively.
//
//   Library   projects from GitHub (a repository with a threert.json, such as
//             EdinburghRT) and, when Settings turns them on, Meshy Land's
//             checked titles (the Android client's catalog). A card opens its
//             page; Play opens the player.
//   Player    the page: JavaScriptCore + WebGPU on Metal (android/native),
//             three.js r188, and for hybrid projects hardware ray tracing.
//
// Links: threert://github.com/<owner>/<repo> adds a GitHub project and shows it.
import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in for url in urls { AppState.shared.open(url) } }
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor in Hooks.start() }
    }
    // An app stays open for days: what the library shows is asked for again when someone comes back to it.
    func applicationDidBecomeActive(_ notification: Notification) {
        Task { @MainActor in if !AppState.shared.playing { Library.shared.wake() } }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { Page.shared.close(); Reports.shared.flush() }
}

@main
struct ThreeRTApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var app = AppState.shared
    @StateObject private var library = Library.shared
    @StateObject private var settings = Preferences.shared
    @ObservedObject private var updates = Updates.shared

    init() { Fonts.register() }

    var body: some Scene {
        Window("ThreeRT", id: "main") {
            RootView()
                .environmentObject(app).environmentObject(library).environmentObject(settings)
                .preferredColorScheme(.dark)
                .onOpenURL { app.open($0) }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1360, height: 860)
        .handlesExternalEvents(matching: ["*"])
        .commands {
            CommandGroup(after: .appInfo) {
                if updates.enabled { Button("Check for Updates…") { updates.check() }.disabled(!updates.canCheck) }
            }
            CommandGroup(replacing: .newItem) {
                Button("Add a GitHub Project…") { if app.playing { app.stop() }; app.screen = .library; app.adding = true }.keyboardShortcut("o")
            }
            GameCommands(app: app, settings: settings, player: Page.shared.state)
        }
        Settings {
            SettingsView().environmentObject(library).environmentObject(settings).environmentObject(updates).preferredColorScheme(.dark)
        }
    }
}

/// The Game menu. It observes the player: the page reports whether it can trace only after the game opens, and a
/// scene's commands read `Page.shared.state` once, so Turn Ray Tracing Off (⌘T) stayed disabled for the whole game.
/// ⌘T does what a click on the bar's pill does (docs/RAY-TRACING-SWITCH.md): off while it can't switch.
struct GameCommands: Commands {
    @ObservedObject var app: AppState
    @ObservedObject var settings: Preferences
    @ObservedObject var player: PlayerState

    var body: some Commands {
        let rays = app.playing ? player.raySwitch(preference: settings.rayTracing) : nil
        CommandMenu("Game") {
            Button("Restart") { Page.shared.retry() }.keyboardShortcut("r").disabled(!app.playing)
            Button(player.statsShown ? "Hide Rendering Statistics" : "Show Rendering Statistics") {
                Page.shared.showStats(!Page.shared.state.statsShown)
            }
            .keyboardShortcut("i", modifiers: [.command, .shift])
            .disabled(!app.playing)
            // The action reads the switch when it runs: a menu keeps the closure of the body it was built from.
            Button(rays?.lit ?? settings.rayTracing ? "Turn Ray Tracing Off" : "Turn Ray Tracing On") {
                guard let now = Page.shared.state.raySwitch(preference: Preferences.shared.rayTracing), now.toggles else { return }
                Page.shared.setRayTracing(!now.lit)
            }
            .keyboardShortcut("t").disabled(!(rays?.toggles ?? false))
            Button("Compatibility Report") { Page.shared.showReport() }.keyboardShortcut("i").disabled(!app.playing)
            Divider()
            Button("Back to Library") { app.back() }.keyboardShortcut("[").disabled(app.screen == .library)
        }
    }
}

struct RootView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library

    var body: some View {
        VStack(spacing: 0) {
            TopBar().zIndex(1)
            Rectangle().fill(Ink.hairline).frame(height: 1).zIndex(1)
            ZStack {
                switch app.screen {
                case .library:
                    LibraryView().transition(.opacity)
                case .detail(let id):
                    DetailView(id: id).id(id).transition(.asymmetric(insertion: .opacity.combined(with: .offset(x: 28)), removal: .opacity))
                case .player:
                    PlayerScreen()
                }
                if let notice = app.notice {
                    VStack {
                        Spacer()
                        Notice(symbol: "exclamationmark.triangle", text: notice, tone: .warn, action: "Dismiss") { app.notice = nil }
                            .frame(maxWidth: 560).padding(20)
                    }
                    .transition(.opacity)
                }
            }
            .clipped()
        }
        .background(Ink.bg)
        .ignoresSafeArea()
        .tint(Ink.bone2)
        .frame(minWidth: 860, minHeight: 560)
        .background(WindowSetup())
        .animation(.easeOut(duration: 0.2), value: app.screen)
        .sheet(isPresented: $app.adding) { AddProjectSheet() }
    }
}

// ---------------------------------------------------------------------------------------------- the bar

struct TopBar: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var settings: Preferences
    @ObservedObject private var state = Page.shared.state

    var body: some View {
        HStack(spacing: 12) {
            Color.clear.frame(width: 78)
            switch app.screen {
            case .player(let id):
                Button { app.stop() } label: { Label("Library", systemImage: "chevron.left") }
                    .buttonStyle(InkButtonStyle(kind: .ghost, inset: true)).keyboardShortcut("[", modifiers: .command)
                Text(Library.shared.titles.first { $0.id == id }?.name ?? Library.shared.project(id)?.name ?? "")
                    .font(.title).foregroundStyle(Ink.bone).lineLimit(1)
                if state.locked { Text("Esc releases the mouse").font(.caption).foregroundStyle(Ink.mute) }
                Spacer(minLength: 12)
                IconButton(symbol: "checklist", on: state.reportShown, help: "Compatibility Report (⌘I)") { Page.shared.showReport() }
                    .accessibilityLabel("Compatibility Report")
                if let rays = state.raySwitch(preference: settings.rayTracing) { RayPill(state: rays) }
            case .detail:
                Button { app.back() } label: { Label("Library", systemImage: "chevron.left") }
                    .buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                Spacer(minLength: 12)
                settingsLink
            case .library:
                Lockup()
                Spacer(minLength: 12)
                Button { app.adding = true } label: { Label("Add from GitHub", systemImage: "plus") }.buttonStyle(InkButtonStyle(kind: .secondary, inset: true))
                settingsLink
            }
        }
        .padding(.trailing, 16)
        .frame(height: 52)
        .background(Ink.bg)
    }

    private var settingsLink: some View {
        SettingsLink { Image(systemName: "gearshape").font(.system(size: 14, weight: .medium)).foregroundStyle(Ink.bone2).frame(width: 36, height: 36).contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .help("Settings")
    }
}

/// The player's ray tracing switch (docs/RAY-TRACING-SWITCH.md, RayTracing.swift): at the bar's right end the whole
/// time a hybrid project plays. A click switches (⌘T too); hovering brings up the explainer over the picture's corner
/// below it (PlayerScreen); where it can't switch (no ray queries, locked on) a click brings it up and keeps it.
struct RayPill: View {
    let state: RaySwitch
    @ObservedObject private var player = Page.shared.state
    @State private var hover = false
    @State private var pending: DispatchWorkItem?

    var body: some View {
        Button {
            pending?.cancel()
            if state.toggles {
                player.rayExplainer = false
                Page.shared.setRayTracing(!state.lit)
            } else {
                withAnimation(.easeOut(duration: 0.15)) { player.rayExplainer.toggle() }
            }
        } label: {
            RayPillFace(state: state, hover: hover)
        }
        .buttonStyle(.plain)
        .onHover { inside in
            hover = inside
            pending?.cancel()
            if inside {
                let show = DispatchWorkItem { withAnimation(.easeOut(duration: 0.15)) { player.rayExplainer = true } }
                pending = show
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: show)
            } else {
                withAnimation(.easeIn(duration: 0.12)) { player.rayExplainer = false }
            }
        }
        .accessibilityLabel(state.spoken)
        .accessibilityHint(state.toggles ? "Turns ray tracing \(state.lit ? "off" : "on") (⌘T)" : state.reason ?? "")
        // The page holds its frames until the switching state is in the bar (Page.raySwitchShown).
        .onChange(of: state) { _, now in if now.pulsing { Page.shared.raySwitchShown() } }
    }
}

/// The window: its content runs under a transparent title bar, and the app's own bar (52 tall) is where the title bar
/// would be, with the traffic lights centred in it.
struct WindowSetup: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { Chrome() }
    func updateNSView(_ v: NSView, context: Context) {}

    final class Chrome: NSView {
        static let bar: CGFloat = 52
        static let inset: CGFloat = 20
        private var watching: [NSObjectProtocol] = []

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            for w in watching { NotificationCenter.default.removeObserver(w) }
            watching = []
            guard let w = window else { return }
            w.titlebarAppearsTransparent = true
            w.titleVisibility = .hidden
            w.styleMask.insert(.fullSizeContentView)
            w.toolbar = nil
            w.backgroundColor = NSColor(red: 6 / 255, green: 7 / 255, blue: 9 / 255, alpha: 1)
            w.minSize = NSSize(width: 860, height: 560)
            w.tabbingMode = .disallowed
            w.collectionBehavior.insert(.fullScreenPrimary)
            for name in [NSWindow.didResizeNotification, NSWindow.didUpdateNotification, NSWindow.didExitFullScreenNotification, NSWindow.didBecomeKeyNotification] {
                watching.append(NotificationCenter.default.addObserver(forName: name, object: w, queue: nil) { [weak self] _ in self?.place() })
            }
            place()
        }

        private func place() {
            guard let w = window, !w.styleMask.contains(.fullScreen),
                  let close = w.standardWindowButton(.closeButton), let titlebar = close.superview, let container = titlebar.superview else { return }
            let h = Chrome.bar
            var f = container.frame
            let y = w.frame.height - h
            if f.height != h || f.origin.y != y {
                f.size.height = h
                f.origin.y = y
                container.frame = f
            }
            let shift = Chrome.inset - close.frame.minX
            for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
                guard let b = w.standardWindowButton(kind) else { continue }
                let to = NSPoint(x: b.frame.minX + shift, y: ((h - b.frame.height) / 2).rounded())
                if b.frame.origin != to { b.setFrameOrigin(to) }
            }
        }
    }
}

// ThreeRT for iPhone: a library of three.js games and projects, played natively. The same app as ThreeRT for macOS
// (macos/), with a phone's screens:
//
//   Library   projects from GitHub (a repository with a threert.json, such as EdinburghRT) and, when Settings turns
//             them on, Meshy Land's checked titles (the Android client's catalog). A card opens its page; Play opens
//             the player.
//   Player    the page, held sideways: JavaScriptCore + WebGPU on Metal (android/native), three.js r188, and for
//             hybrid projects hardware ray tracing (iPhone 15 Pro and later). Input follows android/INPUT.md: the
//             phone has touch, and a connected controller adds buttons and sticks (macos/ThreeRT/Controls.swift). A
//             title plays in a scheme it declares for what the phone has and shows that scheme's controls itself; the
//             app draws none. A title the phone cannot play says so in the library.
//
// Links: threert://github.com/<owner>/<repo> adds a GitHub project and shows it.
import SwiftUI
import UIKit

final class AppDelegate: NSObject, UIApplicationDelegate {
    /// What the screen may turn to: anything in the library, sideways in the player.
    static var orientations: UIInterfaceOrientationMask = .allButUpsideDown

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        RunLog.start()
        Task { @MainActor in Hooks.start() }
        return true
    }
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        AppDelegate.orientations
    }
    func applicationWillTerminate(_ application: UIApplication) { Page.shared.close(wait: true) }
}

enum Orientation {
    /// Sideways for the player; the library follows the phone.
    @MainActor static func playing(_ on: Bool) {
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        AppDelegate.orientations = on ? .landscape : pad ? .all : .allButUpsideDown
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: on ? .landscape : pad ? .all : .portrait)) { _ in }
        }
    }
}

@main
struct ThreeRTApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var app = AppState.shared
    @StateObject private var library = Library.shared
    @StateObject private var settings = Preferences.shared

    init() { Fonts.register() }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(app).environmentObject(library).environmentObject(settings)
                .preferredColorScheme(.dark)
                .onOpenURL { app.open($0) }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ZStack {
            Ink.bg.ignoresSafeArea()
            switch app.screen {
            case .library:
                LibraryView(settings: $app.settingsShown).transition(.opacity)
            case .detail(let id):
                DetailView(id: id).id(id).transition(.asymmetric(insertion: .opacity.combined(with: .offset(x: 28)), removal: .opacity))
            case .player:
                PlayerScreen().transition(.opacity)
            }
            if let notice = app.notice {
                VStack {
                    Spacer()
                    Notice(symbol: "exclamationmark.triangle", text: notice, tone: .warn, action: "Dismiss") { app.notice = nil }
                        .frame(maxWidth: 560).padding(16)
                }
                .transition(.opacity)
            }
        }
        .tint(Ink.bone2)
        .animation(.easeOut(duration: 0.2), value: app.screen)
        .sheet(isPresented: $app.adding) { AddProjectSheet().presentationDetents([.medium]).presentationBackground(Ink.bg) }
        .sheet(isPresented: $app.settingsShown) { SettingsView().presentationBackground(Ink.bg) }
        // iOS keeps an app alive for days: what the library shows is asked for again when someone comes back to it.
        // A cold project link can select the player before the first view
        // update, while the scene has no window to rotate. Apply it again
        // once the window is active, including after a background handoff.
        .onChange(of: phase, initial: true) { _, phase in
            guard phase == .active else { return }
            if app.playing { Orientation.playing(true) }
            else { library.wake() }
        }
        .onChange(of: app.playing) { _, playing in Orientation.playing(playing) }
    }
}

struct SettingsView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var settings: Preferences
    @ObservedObject private var device = InputDevice.shared
    @ObservedObject private var reports = Reports.shared
    @Environment(\.dismiss) private var dismiss
    @State private var cache: Int64 = 0

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    // docs/RAY-TRACING-SWITCH.md: the default for every hybrid project; a running one follows it.
                    Toggle(isOn: Binding(get: { settings.rayTracing }, set: { Page.shared.setRayTracing($0) })) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(RayWords.name)
                            Text(RayWords.setting).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .tint(Ink.tungsten)
                    RayCapabilityRow()
                    Picker("Resolution", selection: $settings.resolutionCap) {
                        ForEach(Preferences.caps, id: \.0) { Text($0.1).tag($0.0) }
                    }
                } header: { Text("Graphics") } footer: {
                    Text("Resolution: the most pixels a game draws (its height); the screen scales the picture to fit. Automatic is 1080p with ray tracing and 720p without.")
                }
                Section {
                    Toggle("Meshy Land games", isOn: $settings.meshyLand)
                } header: { Text("Library") } footer: {
                    Text("Shows a Meshy Land section in the library: three.js games published on meshy.land that ThreeRT has checked. They play from meshy.land. Off, the library has EdinburghRT and the GitHub projects you add.")
                }
                Section {
                    if device.offersChoice {
                        Picker("With a controller", selection: $settings.controls) {
                            Text("Controller").tag("gamepad")
                            Text("Touch").tag("touch")
                        }
                        .pickerStyle(.segmented)
                    } else {
                        LabeledContent("Mode", value: "Touch")
                    }
                } header: { Text("Controls") } footer: {
                    Text(device.offersChoice
                         ? device.mode == .touch
                            ? "Games show their touch controls. The controller still works."
                            : "Games play with the controller and show its hints. Touch still reaches them."
                         : "Games show their own touch controls. Connect a controller to play the games that need one; the library says which.")
                }
                Section {
                    ForEach(reports.list) { report in
                        NavigationLink {
                            ReportView(id: report.id).navigationTitle("Compatibility Report").navigationBarTitleDisplayMode(.inline)
                        } label: { ReportRow(report: report, running: reports.current == report.id) }
                    }
                    if !reports.list.isEmpty { Button("Clear Reports", role: .destructive) { reports.removeAll() } }
                } header: { Text("Reports") } footer: {
                    Text("How each project you opened matched this device, for when something looks wrong. The last \(Reports.kept) are kept on this device and never sent: open one to copy or share it.")
                }
                Section {
                    Toggle("Diagnostics", isOn: $settings.diagnostics)
                    if let log = RunLog.previousTail() {
                        NavigationLink("Last run’s log") { PreviousLog(text: log) }
                    }
                } footer: {
                    Text("Shows the GPU, the ray tracing state and the frame rate over a game, and keeps a log of each run (from the next launch). The game’s compatibility report is then a button beside the picture. To report a problem, share the project’s report from Reports; after a crash, share Last run’s log too.")
                }
                Section("Downloads") {
                    LabeledContent("Packages and game files", value: bytes(cache))
                    Button("Clear Downloads", role: .destructive) { library.clearCache(); cache = library.cacheSize() }
                }
                Section {
                    LabeledContent("Version", value: "\(Bundle.main.shortVersion) (\(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""))")
                    Link("threert.dev", destination: URL(string: "https://threert.dev")!)
                    Link("Privacy", destination: URL(string: "https://threert.dev/privacy/")!)
                    Link("Make a project ThreeRT opens", destination: URL(string: "https://github.com/meshy-dev/ThreeRT/blob/main/docs/PROJECTS.md")!)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Ink.bg)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .onAppear { cache = library.cacheSize() }
    }
}

/// Settings › Graphics: what this phone's GPU can do with ray tracing (from the GPU, then from what a page reported).
struct RayCapabilityRow: View {
    @ObservedObject private var device = RayDevice.shared
    var body: some View {
        HStack(spacing: 8) {
            RayLamp(lit: device.traces, size: 6)
            Text(device.line).font(.footnote).foregroundStyle(.secondary)
        }
    }
}

/// The previous run's log (RunLog), newest lines at the bottom, for a screenshot or Share.
struct PreviousLog: View {
    let text: String
    var body: some View {
        ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
                Text(text).font(.system(size: 9, design: .monospaced)).textSelection(.enabled).padding(10).id("log")
            }
            .onAppear { proxy.scrollTo("log", anchor: .bottomLeading) }
        }
        .navigationTitle("Last run’s log")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ShareLink(item: RunLog.previous) }
    }
}

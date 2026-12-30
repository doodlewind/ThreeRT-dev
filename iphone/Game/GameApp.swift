// One game as an app of its own (`threert build ios`, iphone/game.ts): the player of ThreeRT for iPhone (ThreeRT/Page.swift)
// without its library. It opens the game it carries and shows nothing of its own beside it: a game that wants a menu or a ray
// tracing switch draws it.
import SwiftUI
import UIKit

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        RunLog.start()
        Task { @MainActor in Hooks.start() }
        return true
    }
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask { .landscape }
    func applicationWillTerminate(_ application: UIApplication) { Page.shared.close(wait: true) }
}

@main
struct GameApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    var body: some Scene { WindowGroup { GameScreen().preferredColorScheme(.dark) } }
}

/// The game in the app: the folder `game` of its resources, which is its package (docs/PROJECTS.md) with app.json.
enum Carried {
    private static let folder = Bundle.main.resourceURL!.appendingPathComponent("game", isDirectory: true)
    /// Where the page finds its files. Nobody answers there: all it may read is in the app.
    private static let address = URL(string: "https://app.threert.local/files.json")!
    static let app = (try? JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("app.json")))) as? [String: Any] ?? [:]
    /// Its scripts are machine code. The page they make runs once in a process.
    static let compiled = Bundle.main.object(forInfoDictionaryKey: "ThreeRTCompiled") as? Bool ?? false

    static func launch() throws -> Launch {
        #if THREERT_DEV
        // `threert dev ios` starts the app with its server's address (cli/src/ios.ts).
        Resources.server = UserDefaults.standard.string(forKey: "threertDev").flatMap { URL(string: $0) }
        #endif
        let files = try PackageFiles.parse(Data(contentsOf: (Resources.server ?? folder).appendingPathComponent("files.json")))
        // iOS checks the app's signature, and with it every file.
        if Resources.server == nil { for (path, file) in files.files { Blobs.carried[file.sha256] = folder.appendingPathComponent(path) } }
        let id = app["id"] as? String ?? "game", name = app["name"] as? String ?? files.name ?? ""
        return try Launch(files, at: address, id: id, title: name, renderer: "webgpu", source: "app")
    }

    static var splash: UIImage? {
        guard let name = (app["splash"] as? [String: Any])?["image"] as? String else { return nil }
        return UIImage(contentsOfFile: folder.appendingPathComponent(name).path)
    }
}

/// What Page.swift and Hooks.swift ask of the app.
@MainActor
final class AppState: ObservableObject {
    static let shared = AppState()
    @Published var playerView: PlayerView?
    /// Why the game could not even be opened.
    @Published var notice: String?
    var playing: Bool { playerView != nil }

    func play(_ id: String = "") {
        do { playerView = Page.shared.open(try Carried.launch()) } catch { notice = error.localizedDescription }
    }
}

struct GameScreen: View {
    @ObservedObject private var app = AppState.shared
    @ObservedObject private var state = Page.shared.state

    var body: some View {
        ZStack {
            Color.black
            // The page's view is clear until its first frame: what the page lays out early, a menu say, is over the splash.
            if !state.drawn { Splash().transition(.opacity) }
            if let view = app.playerView { PageHost(view: view) }
            if let failure = state.failure ?? app.notice { stopped(failure) }
        }
        .ignoresSafeArea()
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .defersSystemGestures(on: .all)
        .animation(.easeOut(duration: 0.25), value: state.drawn)
        .onAppear { if !app.playing { app.play() } }
        // The game's switch is the only one here: what a player chose with it holds for the next start.
        .onChange(of: state.rayTracing) { _, on in if let on, state.drawn { Preferences.shared.rayTracing = on } }
    }

    private func stopped(_ failure: String) -> some View {
        VStack(spacing: 14) {
            Text("The game stopped").font(.title2.bold())
            Text(failure).font(.footnote.monospaced()).foregroundStyle(.secondary).multilineTextAlignment(.center).textSelection(.enabled).lineLimit(8)
            if Carried.compiled { Text("Close the app and open it again.").font(.callout) }
            else { Button("Try Again") { app.play() }.buttonStyle(.borderedProminent).tint(.white).foregroundStyle(.black) }
        }
        .foregroundStyle(.white)
        .padding(28).frame(maxWidth: 560)
        .background(RoundedRectangle(cornerRadius: 16).fill(Color(white: 0.07)))
        .padding(40)
    }
}

/// threert.json's splash, as every app with one game has it (ios/Shell/Splash.m).
struct Splash: UIViewRepresentable {
    func makeUIView(context: Context) -> SplashView {
        let view = SplashView(frame: .zero)
        view.splash(Carried.app["splash"])
        if let image = Carried.splash { view.image(image) }
        return view
    }
    func updateUIView(_ view: SplashView, context: Context) {}
    static func dismantleUIView(_ view: SplashView, coordinator: ()) { view.stop() }
}

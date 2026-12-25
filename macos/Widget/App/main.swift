// A page as a program of its own on the Mac's desktop: `threert build macos` puts the page, ThreeRT's scripts and the host's
// contract into its bundle (cli/src/macos.ts). Resources: app/ (the package), page/ (scripts), threert.host.json, widget.json.
import AppKit

@MainActor
final class Program: NSObject, NSApplicationDelegate {
    private let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Widget"
    private var widget: Widget!, launch: Page.Launch!

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            let resources = Bundle.main.resourceURL!, contract = try Contract(at: resources.appendingPathComponent("threert.host.json"))
            let settings = jsonObject((try? String(contentsOf: resources.appendingPathComponent("widget.json"), encoding: .utf8)) ?? "") ?? [:]
            let id = Bundle.main.bundleIdentifier ?? "threert.widget"
            let support = Hooks.data ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent(id, isDirectory: true)
            try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
            var size = contract.size
            if let s = settings["size"] as? [Double], s.count == 2 { size = CGSize(width: s[0], height: s[1]) }
            launch = Page.Launch(title: name, content: PageContent(resources.appendingPathComponent("app", isDirectory: true)), scripts: resources.appendingPathComponent("page", isDirectory: true), contract: contract,
                                 saves: (support, "storage"), diagnostic: Hooks.testing)
            widget = Widget(name: name, contract: contract, keep: support.appendingPathComponent("place.json"), size: size, fixed: settings["fixed"] as? Bool ?? true)
        } catch { return stopped(error.localizedDescription) }
        widget.onFailure = { [weak self] in self?.stopped($0) }
        widget.open(launch)
        Hooks.start(widget)
    }
    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool { widget?.summon(); return false }
    func applicationWillTerminate(_ notification: Notification) { widget?.close() }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    private func stopped(_ why: String) {
        if Hooks.testing { return }
        let alert = NSAlert()
        alert.messageText = "\(name) stopped"
        alert.informativeText = String(why.prefix(400))
        if widget != nil { alert.addButton(withTitle: "Open Again") }
        alert.addButton(withTitle: "Quit")
        NSApp.activate()
        if alert.runModal() == .alertFirstButtonReturn, widget != nil { widget.open(launch) } else { NSApp.terminate(nil) }
    }
}

@main
@MainActor
enum Main {
    static func main() {
        let app = NSApplication.shared, program = Program()
        app.delegate = program
        // A thing on the desktop has no icon in the Dock unless its bundle says otherwise.
        app.setActivationPolicy(Bundle.main.object(forInfoDictionaryKey: "LSUIElement") as? Bool == true ? .accessory : .regular)
        withExtendedLifetime(program) { app.run() }
    }
}

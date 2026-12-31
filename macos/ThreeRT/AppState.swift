// Where the app is (the library, a title's page, the player) and what moves it: shared by ThreeRT for macOS and
// for iPhone (iphone/), whose Page classes have the same interface.
import Foundation
import SwiftUI

enum Screen: Equatable {
    case library
    case detail(String)
    case player(String)
}

@MainActor
final class AppState: ObservableObject {
    static let shared = AppState()
    @Published var screen: Screen = .library
    /// Where the player came from, to go back to.
    @Published var returnTo: Screen = .library
    @Published var adding = false
    /// ThreeRT for iPhone's Settings sheet (the Mac has a Settings window).
    @Published var settingsShown = false
    @Published var notice: String?
    @Published var playerView: PlayerView?

    var pendingLink: String?
    private var linkGeneration = 0
    var playing: Bool { if case .player = screen { return true } else { return false } }

    func show(_ id: String) { screen = .detail(id) }

    func back() {
        if playing { stop() } else { screen = .library }
    }

    /// Opens a title or project in the player.
    func play(_ id: String) {
        let library = Library.shared
        do {
            var launch: Launch
            if let t = library.titles.first(where: { $0.id == id }) { launch = try library.launch(t) }
            else if let p = library.project(id) { launch = try library.launch(p) }
            else { throw Failure("Nothing called \(id) in the library") }
            launch.openLink = pendingLink
            pendingLink = nil
            if !playing { returnTo = screen }
            playerView = Page.shared.open(launch)
            screen = .player(id)
            Recents.played(id)
        } catch {
            notice = error.localizedDescription
            refused(id, error)
        }
    }

    /// The library could not open it: the reason stays in Settings' reports after the notice is gone.
    private func refused(_ id: String, _ error: Error) {
        let project = Library.shared.project(id)
        var package: [String: Any] = ["source": project == nil ? "Meshy Land" : "GitHub"]
        if let project {
            package["renderer"] = project.renderer
            package["files"] = (project.installedURL ?? project.filesURL)?.absoluteString
        }
        Reports.shared.refused(title: Library.shared.titles.first { $0.id == id }?.name ?? project?.name ?? id, package: package, reason: error.localizedDescription)
    }

    /// Plays a GitHub project: downloads it first, or brings an installed copy up to date.
    func start(_ project: Project) {
        Task {
            let library = Library.shared
            do {
                if library.installed(project) { await library.updateIfNeeded(project.id) }
                else { try await library.install(project.id) }
                play(project.id)
            } catch {
                notice = "\(project.name): \(error.localizedDescription)"
                refused(project.id, error)
            }
        }
    }

    func stop() {
        Page.shared.close()
        playerView = nil
        screen = returnTo == .library ? .library : returnTo
        Library.shared.wake()
    }

    /// A link from outside: threert://github.com/owner/repo (or an https://github.com address).
    func open(_ url: URL) {
        guard let repo = Library.repo(from: url.absoluteString) else {
            // threert://host:port and threerts:// package links are ThreeRT 0.5's scenes and dev servers.
            notice = "This version opens GitHub projects (threert://github.com/owner/repo). \(url.absoluteString) is a link for ThreeRT 0.5's scenes and dev servers."
            return
        }
        if playing { stop() }
        linkGeneration &+= 1
        let generation = linkGeneration
        pendingLink = url.absoluteString
        let id = "github.com/" + repo
        if Library.shared.project(id) != nil { screen = .detail(Library.shared.project(id)!.id) }
        Task {
            do {
                let p = try await Library.shared.add(repo: repo)
                guard generation == linkGeneration, !playing else { return }
                screen = .detail(p.id)
            } catch {
                guard generation == linkGeneration, !playing else { return }
                if Library.shared.project(id) == nil { notice = error.localizedDescription }
            }
        }
    }
}

/// What was played last, newest first.
enum Recents {
    static func played(_ id: String) {
        guard Preferences.saves else { return }
        var list = UserDefaults.standard.stringArray(forKey: "recents") ?? []
        list.removeAll { $0 == id }
        list.insert(id, at: 0)
        UserDefaults.standard.set(Array(list.prefix(12)), forKey: "recents")
    }
    static var list: [String] { UserDefaults.standard.stringArray(forKey: "recents") ?? [] }
}

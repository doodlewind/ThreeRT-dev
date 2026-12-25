// What a page is made of: the folder `threert package` writes, and the contract of the host that runs it.
import Foundation
import UniformTypeIdentifiers

struct Failure: LocalizedError {
    let text: String
    init(_ text: String) { self.text = text }
    var errorDescription: String? { text }
}

func jsonText(_ value: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])).map { String(decoding: $0, as: UTF8.self) } ?? "null"
}
func jsonObject(_ text: String) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] }

/// threert.host.json (docs/HOSTS.md).
struct Contract {
    let id: String, platform: String, form: String, capabilities: [String]
    /// What depends on the device or the person: the program says which of them are there (Page.Launch.present).
    let varies: [String]
    /// The first of logicalViewports: the size of a page that does not name one.
    let size: CGSize
    let smallest: CGSize?, largest: CGSize?

    init(at url: URL) throws {
        guard let text = try? String(contentsOf: url, encoding: .utf8), let raw = jsonObject(text), let id = raw["id"] as? String, let platform = raw["platform"] as? String, let form = raw["form"] as? String,
              let display = raw["display"] as? [String: Any], let first = (display["logicalViewports"] as? [[Double]])?.first, first.count == 2 else { throw Failure("\(url.lastPathComponent) is not a host contract") }
        func size(_ v: Any?) -> CGSize? { (v as? [Double]).flatMap { $0.count == 2 ? CGSize(width: $0[0], height: $0[1]) : nil } }
        let dynamic = display["dynamicViewport"] as? [String: Any]
        self.id = id; self.platform = platform; self.form = form
        self.size = CGSize(width: first[0], height: first[1])
        smallest = size(dynamic?["min"]); largest = size(dynamic?["max"])
        capabilities = raw["capabilities"] as? [String] ?? []
        varies = raw["varies"] as? [String] ?? []
    }
    func has(_ capability: String) -> Bool { capabilities.contains(capability) }
}

/// A packaged page (cli/src/package.ts). To the page its files are at https://app.threert.local/.
struct PageContent: Sendable {
    static let origin = "https://app.threert.local/"
    let folder: URL
    /// More that the page may read, by its path from the site root, which never leads out of it. Called on a queue of its own.
    var more: (@Sendable (String) -> (Data, String)?)?

    init(_ folder: URL, more: (@Sendable (String) -> (Data, String)?)? = nil) { self.folder = folder.standardizedFileURL; self.more = more }

    var plan: [String: Any] {
        get throws {
            guard let text = try? String(contentsOf: folder.appendingPathComponent("files.json"), encoding: .utf8), let plan = jsonObject(text), plan["modules"] != nil, plan["entry"] is String else {
                throw Failure("There is no page in \(folder.path)")
            }
            return plan
        }
    }
    /// `boot.game` for the player bundle (android/catalog/player.ts).
    func game(_ title: String) throws -> [String: Any] {
        let plan = try plan
        return ["slug": "app", "id": plan["id"] ?? "app", "title": title, "entry": plan["entry"]!, "renderer": plan["renderer"] ?? "webgpu", "input": plan["input"] ?? [:], "revision": ["modules": plan["modules"]!]]
    }
    /// The bytes behind an address, or nil. Never outside the folder.
    func file(_ address: String) -> (Data, String)? {
        guard address.hasPrefix(Self.origin), let url = URL(string: address) else { return nil }
        // (Already decoded: "50%25.png" is the file 50%.png.)
        let path = String(url.path.dropFirst())
        guard !path.split(separator: "/").contains("..") else { return nil }
        if let found = more?(path) { return found }
        let file = folder.appendingPathComponent(path).standardizedFileURL.resolvingSymlinksInPath()
        guard file.path.hasPrefix(folder.resolvingSymlinksInPath().path + "/"), let data = try? Data(contentsOf: file, options: .mappedIfSafe) else { return nil }
        return (data, Self.mime(file.pathExtension))
    }
    static func mime(_ ext: String) -> String {
        switch ext.lowercased() {
        case "js", "mjs": "text/javascript"
        case "wasm": "application/wasm"
        case "glb": "model/gltf-binary"
        case "gltf": "model/gltf+json"
        default: UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}

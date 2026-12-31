// What a running page may read, and from where. As on Android (android/app/src/dev/threert/play/Resources.java):
// a hosted title (Meshy Land) reads its publisher's version directory, every executable module pinned by the
// catalog's plan; a project from GitHub reads its own origin, every file its files.json lists pinned. Pinned bytes
// are kept by digest under Application Support, so a title opens offline once it has been played; everything else
// goes through an HTTP cache.
import CryptoKit
import Foundation

enum Paths {
    /// A path a test run gives (Hooks.swift). One without a leading slash is in the app's home: on an iPhone nobody knows
    /// the folder of the app's container before the app is there.
    static func given(_ name: String) -> String? {
        guard let path = ProcessInfo.processInfo.environment[name], !path.isEmpty else { return nil }
        return path.hasPrefix("/") ? path : NSHomeDirectory() + "/" + path
    }
    /// THREERT_DATA=<folder>: a test run's own library, downloads and caches (Hooks.swift).
    private static let data = given("THREERT_DATA").map { URL(fileURLWithPath: $0, isDirectory: true) }
    static let support: URL = {
        let base = data?.appendingPathComponent("support", isDirectory: true)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("ThreeRT", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }()
    /// Where the page library keeps what a title saves (its localStorage), by its library id.
    static func saves(_ id: String) -> [String: String] {
        ["folder": support.appendingPathComponent("Saves", isDirectory: true).path, "game": id]
    }
    static let blobs: URL = {
        let dir = support.appendingPathComponent("Blobs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
    static let caches: URL = {
        let dir = data?.appendingPathComponent("caches", isDirectory: true)
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("ThreeRT", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
}

func sha256Hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

func sha256Hex(file: URL) -> String? {
    guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try? handle.read(upToCount: 8 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

/// Content-addressed bytes: what a pin promised, once checked.
enum Blobs {
    /// The files of the game that an app of its own carries (iphone/Game). It has no others.
    static var carried: [String: URL] = [:]
    static func url(_ sha: String) -> URL { carried[sha] ?? Paths.blobs.appendingPathComponent(sha) }
    static func has(_ sha: String) -> Bool { FileManager.default.fileExists(atPath: url(sha).path) }
    static func read(_ sha: String) -> Data? { try? Data(contentsOf: url(sha), options: .mappedIfSafe) }
    /// Moves a downloaded file in when it is what `sha` names.
    static func adopt(_ file: URL, sha: String) -> Bool {
        guard sha256Hex(file: file) == sha else { return false }
        let to = url(sha)
        try? FileManager.default.removeItem(at: to)
        do { try FileManager.default.moveItem(at: file, to: to) } catch { return false }
        return true
    }
    static func size() -> Int64 {
        let items = (try? FileManager.default.contentsOfDirectory(at: Paths.blobs, includingPropertiesForKeys: [.fileSizeKey])) ?? []
        return items.reduce(0) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    }
    /// Every kept file and when it arrived.
    static func list() -> [(sha: String, added: Date)] {
        let items = (try? FileManager.default.contentsOfDirectory(at: Paths.blobs, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        return items.map { ($0.lastPathComponent, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date()) }
    }
    static func clear() {
        try? FileManager.default.removeItem(at: Paths.blobs)
        try? FileManager.default.createDirectory(at: Paths.blobs, withIntermediateDirectories: true)
    }
}

/// The network: one session with an on-disk HTTP cache, and a byte count for what is arriving.
final class HTTP: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate {
    static let shared = HTTP()
    private(set) var session: URLSession!
    private let lock = NSLock()
    private var downloads: [Int: (URL?, URLResponse?, Error?) -> Void] = [:]
    private var progress: [Int: (Int64) -> Void] = [:]
    private var data: [Int: (Data, URLResponse?, Error?) -> Void] = [:]
    private var buffers: [Int: Data] = [:]
    /// Bytes received since launch, for "loading" lines (decoded: URLSession reports bytes after Content-Encoding).
    private(set) var received: Int64 = 0
    /// Response body bytes as they came over the network, for finished requests (URLSessionTaskMetrics).
    private(set) var wire: Int64 = 0

    override init() {
        super.init()
        let config = URLSessionConfiguration.default
        config.urlCache = URLCache(memoryCapacity: 32 << 20, diskCapacity: 2 << 30, directory: Paths.caches.appendingPathComponent("http"))
        config.requestCachePolicy = .useProtocolCachePolicy
        config.httpMaximumConnectionsPerHost = 8
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 60 * 60
        #if os(macOS)
        config.httpAdditionalHeaders = ["User-Agent": "ThreeRT/\(Bundle.main.shortVersion) (Macintosh)"]
        #else
        config.httpAdditionalHeaders = ["User-Agent": "ThreeRT/\(Bundle.main.shortVersion) (iPhone)"]
        #endif
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    func get(_ request: URLRequest, done: @escaping (Data, URLResponse?, Error?) -> Void) -> URLSessionTask {
        let task = session.dataTask(with: request)
        lock.lock(); data[task.taskIdentifier] = done; buffers[task.taskIdentifier] = Data(); lock.unlock()
        task.resume()
        return task
    }

    /// `progress` hears the bytes written so far: decoded, so more than arrive when the server compresses the file.
    func download(_ url: URL, progress: ((Int64) -> Void)? = nil, done: @escaping (URL?, URLResponse?, Error?) -> Void) -> URLSessionTask {
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let task = session.downloadTask(with: request)
        lock.lock(); downloads[task.taskIdentifier] = done; self.progress[task.taskIdentifier] = progress; lock.unlock()
        task.resume()
        return task
    }

    private func count(_ n: Int64) { lock.lock(); received += n; lock.unlock() }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        count(Int64(chunk.count))
        lock.lock(); buffers[dataTask.taskIdentifier]?.append(chunk); lock.unlock()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData written: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        count(written)
        lock.lock(); let hear = progress[downloadTask.taskIdentifier]; lock.unlock()
        hear?(totalBytesWritten)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        // The file is deleted when this returns: keep it for the completion.
        let keep = Paths.caches.appendingPathComponent("dl-\(UUID().uuidString)")
        try? FileManager.default.moveItem(at: location, to: keep)
        lock.lock(); let done = downloads.removeValue(forKey: downloadTask.taskIdentifier); lock.unlock()
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 200 { done?(keep, downloadTask.response, nil) } else {
            try? FileManager.default.removeItem(at: keep)
            done?(nil, downloadTask.response, NSError(domain: "ThreeRT", code: status, userInfo: [NSLocalizedDescriptionKey: "HTTP \(status)"]))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        let n = metrics.transactionMetrics.reduce(Int64(0)) { $0 + $1.countOfResponseBodyBytesReceived }
        lock.lock(); wire += n; lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let download = downloads.removeValue(forKey: task.taskIdentifier)
        progress.removeValue(forKey: task.taskIdentifier)
        let get = data.removeValue(forKey: task.taskIdentifier)
        let body = buffers.removeValue(forKey: task.taskIdentifier) ?? Data()
        lock.unlock()
        if let get { get(body, task.response, error) }
        if let download, let error { download(nil, task.response, error) }
    }
}

/// One page's view of the network: what it may read, which bytes are pinned.
final class Resources {
    enum Scope {
        /// A hosted title: its version directory on the publisher, and Meshy's shared landing assets.
        case hosted(base: URL)
        /// A package (a GitHub project's files.json): anything on the package's own origin. The
        /// package's folder is the page's site root: "/scene/a.bin" reads <root>/scene/a.bin.
        case package(origin: URL, root: URL)
    }
    /// `threert dev`: the server that has the files of a game's own app (iphone/Game), in place of those it carries.
    static var server: URL?
    /// Local test fixtures of an installed package. The hook is opt-in and
    /// independent from the single-game dev server (which carries the shell).
    static var fixturePort: Int?
    /// The app is one game. Nobody but the app itself answers for the game's files.
    static var ownGame: Bool { server != nil || !Blobs.carried.isEmpty }

    let scope: Scope
    /// "host/path" → sha256.
    private var pins: [String: String] = [:]
    private var tasks: [Int: URLSessionTask] = [:]

    init(scope: Scope, pins: [URL: String]) {
        self.scope = scope
        for (url, sha) in pins { self.pins[Resources.key(url)] = sha }
    }

    static func key(_ url: URL) -> String { (url.host ?? "") + url.path }

    func allowed(_ url: URL) -> Bool {
        guard url.scheme == "https", url.user == nil, url.port == nil, let host = url.host else { return false }
        let raw = url.absoluteString.lowercased()
        if raw.contains("%2e") || raw.contains("%2f") || raw.contains("%5c") || raw.contains("\\") { return false }
        let path = url.standardized.path
        switch scope {
        case .hosted(let base):
            if host == base.host { return path.hasPrefix(base.path) || path.hasPrefix("/landing-assets/3d-games/_site/") }
            return host == "cdn.meshy.ai" && path.hasPrefix("/landing-assets/")
        case .package(let origin, _):
            return host == origin.host
        }
    }

    func pin(_ url: URL) -> String? {
        if let sha = pins[Resources.key(url)] { return sha }
        if case .package(_, let root) = scope, url.host == root.host {
            let base = root.path.hasSuffix("/") ? root.path : root.path + "/"
            if !url.path.hasPrefix(base) { return pins[(root.host ?? "") + base + String(url.path.drop(while: { $0 == "/" }))] }
        }
        return nil
    }

    /// The page's fetch. `reply` runs on the main thread with the net event and the body.
    func fetch(id: Int, method: String, url text: String, reply: @escaping ([String: Any], Data?) -> Void) {
        func answer(_ event: [String: Any], _ body: Data?) { DispatchQueue.main.async { reply(event, body) } }
        guard let url = URL(string: text), method == "GET" || method == "HEAD" else {
            return answer(["type": "net", "id": id, "error": "ThreeRT reads files with GET only"], nil)
        }
        guard allowed(url) else { return answer(["type": "net", "id": id, "error": "Outside this title: \(url.host ?? "")\(url.path)"], nil) }
        let mime = Resources.mime(url)
        func load(_ request: URLRequest, from: URL) {
            var request = request
            request.httpMethod = method
            tasks[id] = HTTP.shared.get(request) { data, response, error in
                if let error { return answer(["type": "net", "id": id, "error": error.localizedDescription], nil) }
                let http = response as? HTTPURLResponse
                let type = (http?.value(forHTTPHeaderField: "Content-Type")?.split(separator: ";").first.map(String.init)) ?? mime
                answer(["type": "net", "id": id, "url": from == url ? http?.url?.absoluteString ?? text : text, "status": http?.statusCode ?? 200, "mime": type], data)
            }
        }
        if let server = Resources.server, var at = URLComponents(url: url, resolvingAgainstBaseURL: true) {
            (at.scheme, at.host, at.port) = (server.scheme, server.host, server.port)
            guard let there = at.url else { return answer(["type": "net", "id": id, "error": "Invalid address \(text)"], nil) }
            return load(URLRequest(url: there, cachePolicy: .reloadIgnoringLocalCacheData), from: there)
        }
        if let sha = pin(url) {
            if Blobs.has(sha), let data = Blobs.read(sha) {
                return answer(["type": "net", "id": id, "url": text, "status": 200, "mime": mime], method == "HEAD" ? Data() : data)
            }
            if !Blobs.carried.isEmpty { return answer(["type": "net", "id": id, "error": "\(url.path) is missing from the app"], nil) }
            tasks[id] = HTTP.shared.download(url) { file, _, error in
                guard let file else { return answer(["type": "net", "id": id, "error": error?.localizedDescription ?? "Download failed"], nil) }
                guard Blobs.adopt(file, sha: sha), let data = Blobs.read(sha) else {
                    try? FileManager.default.removeItem(at: file)
                    return answer(["type": "net", "id": id, "error": "\(url.lastPathComponent) is not the version this title was checked with"], nil)
                }
                answer(["type": "net", "id": id, "url": text, "status": 200, "mime": mime], method == "HEAD" ? Data() : data)
            }
            return
        }
        if case .package = scope, let port = Resources.fixturePort, url.host?.hasSuffix(".invalid") == true,
           var at = URLComponents(url: url, resolvingAgainstBaseURL: true) {
            (at.scheme, at.host, at.port) = ("http", "127.0.0.1", port)
            guard let local = at.url else { return answer(["type": "net", "id": id, "error": "Invalid fixture address"], nil) }
            return load(URLRequest(url: local, cachePolicy: .reloadIgnoringLocalCacheData), from: local)
        }
        // As a web server answers for a file it does not have.
        if !Blobs.carried.isEmpty { return answer(["type": "net", "id": id, "url": text, "status": 404, "mime": "text/plain"], Data()) }
        load(URLRequest(url: url), from: url)
    }

    func abort(_ id: Int) { tasks.removeValue(forKey: id)?.cancel() }
    func close() { for t in tasks.values { t.cancel() }; tasks = [:] }

    static func mime(_ url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "js", "mjs": return "text/javascript"
        case "html", "htm": return "text/html"
        case "css": return "text/css"
        case "json": return "application/json"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "ktx2": return "image/ktx2"
        case "glb": return "model/gltf-binary"
        case "gltf": return "model/gltf+json"
        case "mp3": return "audio/mpeg"
        case "ogg": return "audio/ogg"
        case "wav": return "audio/wav"
        case "wasm": return "application/wasm"
        case "woff2": return "font/woff2"
        case "svg": return "image/svg+xml"
        default: return "application/octet-stream"
        }
    }
}

func bytes(_ n: Int64) -> String {
    let f = ByteCountFormatter()
    f.countStyle = .file
    return f.string(fromByteCount: n)
}

extension Bundle {
    var shortVersion: String { infoDictionary?["CFBundleShortVersionString"] as? String ?? "0" }
}

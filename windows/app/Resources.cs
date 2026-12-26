// What a running page may read, and from where. As on Android (android/app/src/dev/threert/play/Resources.java) and
// macOS (macos/ThreeRT/Resources.swift): a hosted title (Meshy Land) reads its publisher's version directory, every
// executable module pinned by the catalog's plan; a project from GitHub reads its own origin, every file its
// files.json lists pinned. Pinned bytes are kept by digest under %LOCALAPPDATA%\ThreeRT\Blobs, so a title opens
// offline once it has been played; everything else goes through a small HTTP cache (revalidated, used offline).
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace ThreeRT;

public static class Paths
{
    public static string Support => Dir(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ThreeRT"));
    public static string Blobs => Dir(Path.Combine(Support, "Blobs"));
    public static string Cache => Dir(Path.Combine(Support, "Cache"));
    public static string Packages => Dir(Path.Combine(Support, "packages"));
    static string Dir(string d)
    {
        Directory.CreateDirectory(d);
        return d;
    }
}

public static class Hash
{
    public static string Hex(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
    public static string? File(string path)
    {
        try
        {
            using var s = System.IO.File.OpenRead(path);
            return Convert.ToHexString(SHA256.HashData(s)).ToLowerInvariant();
        }
        catch { return null; }
    }
}

/// Content-addressed bytes: what a pin promised, once checked.
public static class Blobs
{
    public static string Path(string sha) => System.IO.Path.Combine(Paths.Blobs, sha);
    public static bool Has(string sha) => File.Exists(Path(sha));
    public static byte[]? Read(string sha)
    {
        try { return File.ReadAllBytes(Path(sha)); } catch { return null; }
    }
    /// Moves a downloaded file in when it is what `sha` names.
    public static bool Adopt(string file, string sha)
    {
        if (Hash.File(file) != sha) return false;
        try
        {
            File.Move(file, Path(sha), true);
            return true;
        }
        catch { return false; }
    }
    public static long Size()
    {
        try { return new DirectoryInfo(Paths.Blobs).EnumerateFiles().Sum(f => f.Length); } catch { return 0; }
    }
    public static void Clear()
    {
        try { Directory.Delete(Paths.Blobs, true); } catch { }
    }
}

/// The network: one HttpClient (the system proxy), a byte count for what is arriving, and an on-disk cache for what
/// is not pinned: kept with its validators, revalidated each time, served as is when the network is away.
public static class Http
{
    public static readonly HttpClient Client = new(new SocketsHttpHandler
    {
        AutomaticDecompression = DecompressionMethods.All,
        MaxConnectionsPerServer = 8,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    })
    { Timeout = TimeSpan.FromMinutes(60) };

    static long received;
    /// Bytes received since launch, for "loading" lines.
    public static long Received => Interlocked.Read(ref received);

    static Http()
    {
        Client.DefaultRequestHeaders.UserAgent.ParseAdd($"ThreeRT/{Program.Version} (Windows)");
    }

    static string Cached(string url) => Path.Combine(Paths.Cache, Hash.Hex(System.Text.Encoding.UTF8.GetBytes(url))[..40]);

    public sealed record Answer(int Status, string Url, string? Type, byte[] Body);

    /// GET (or HEAD) `url`, from the cache when the server says it has not changed or cannot be reached.
    public static async Task<Answer> Get(string url, string method, CancellationToken cancel)
    {
        var file = Cached(url);
        JsonObject? meta = null;
        try { if (File.Exists(file + ".json")) meta = JsonNode.Parse(await File.ReadAllTextAsync(file + ".json", cancel)) as JsonObject; } catch { }
        using var request = new HttpRequestMessage(method == "HEAD" ? HttpMethod.Head : HttpMethod.Get, url);
        if (meta != null && File.Exists(file))
        {
            if (meta["etag"]?.GetValue<string>() is { } etag) request.Headers.TryAddWithoutValidation("If-None-Match", etag);
            if (meta["modified"]?.GetValue<string>() is { } modified) request.Headers.TryAddWithoutValidation("If-Modified-Since", modified);
        }
        HttpResponseMessage response;
        try { response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel); }
        catch (HttpRequestException) when (meta != null && File.Exists(file))
        {
            return new Answer(200, meta["url"]?.GetValue<string>() ?? url, meta["type"]?.GetValue<string>(), await File.ReadAllBytesAsync(file, cancel));
        }
        using (response)
        {
            if (response.StatusCode == HttpStatusCode.NotModified && meta != null && File.Exists(file))
                return new Answer(200, meta["url"]?.GetValue<string>() ?? url, meta["type"]?.GetValue<string>(), method == "HEAD" ? [] : await File.ReadAllBytesAsync(file, cancel));
            var body = method == "HEAD" ? [] : await Read(response.Content, cancel);
            var type = response.Content.Headers.ContentType?.MediaType;
            var final = response.RequestMessage?.RequestUri?.AbsoluteUri ?? url;
            if (method == "GET" && response.StatusCode == HttpStatusCode.OK && (response.Headers.ETag != null || response.Content.Headers.LastModified != null))
            {
                try
                {
                    await File.WriteAllBytesAsync(file, body, cancel);
                    var m = new JsonObject { ["url"] = final, ["type"] = type };
                    if (response.Headers.ETag != null) m["etag"] = response.Headers.ETag.ToString();
                    if (response.Content.Headers.LastModified is { } lm) m["modified"] = lm.ToString("R");
                    await File.WriteAllTextAsync(file + ".json", m.ToJsonString(), cancel);
                }
                catch { }
            }
            return new Answer((int)response.StatusCode, final, type, body);
        }
    }

    static async Task<byte[]> Read(HttpContent content, CancellationToken cancel)
    {
        using var s = await content.ReadAsStreamAsync(cancel);
        using var into = new MemoryStream();
        var buffer = new byte[1 << 16];
        int n;
        while ((n = await s.ReadAsync(buffer, cancel)) > 0)
        {
            into.Write(buffer, 0, n);
            Interlocked.Add(ref received, n);
        }
        return into.ToArray();
    }

    /// HEADs without decoding, asking for the encodings Client accepts: what a download of the file moves. Client's
    /// automatic decompression drops Content-Length and Content-Encoding from what it hands back, so this uses its own.
    static readonly HttpClient Raw = new(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.None, MaxConnectionsPerServer = 8 })
    { Timeout = TimeSpan.FromSeconds(10) };

    /// The bytes a GET of `url` moves (its Content-Length, compressed where the server compresses it), or null when the
    /// server names none or names a length that cannot be the file (`bytes` uncompressed).
    public static async Task<long?> EncodedLength(Uri url, long bytes)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Head, url);
            request.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, deflate, br");
            request.Headers.UserAgent.ParseAdd($"ThreeRT/{Program.Version} (Windows)");
            using var response = await Raw.SendAsync(request);
            if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentLength is not { } length) return null;
            var encoded = response.Content.Headers.ContentEncoding.Any(e => !e.Equals("identity", StringComparison.OrdinalIgnoreCase));
            return encoded || length == bytes ? length : null;
        }
        catch { return null; }
    }

    /// These small manifests are read before the player starts, outside its first-frame watchdog.
    /// Bound the whole response, including a server that sends headers and then stops.
    public static async Task<HttpResponseMessage> Manifest(Uri url)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        try { return await Client.SendAsync(request, HttpCompletionOption.ResponseContentRead, limit.Token); }
        catch (OperationCanceledException) when (limit.IsCancellationRequested)
        {
            throw new Failure($"Could not read {Path.GetFileName(url.AbsolutePath)} within 45 seconds. Check the connection and try again.");
        }
    }

    static readonly Downloader Files = new(new HttpClient(new SocketsHttpHandler
    {
        AutomaticDecompression = DecompressionMethods.None,
        MaxConnectionsPerServer = 8,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    })
    { Timeout = Timeout.InfiniteTimeSpan, DefaultRequestHeaders = { { "User-Agent", $"ThreeRT/{Program.Version} (Windows)" } } });

    /// Downloads `url` into Blobs, going on from what an interrupted download of it left (Download.cs); false when the
    /// file is not what `sha` names. `progress` hears the bytes of it that have travelled so far.
    public static Task<bool> Download(Uri url, string sha, CancellationToken cancel, Action<long>? progress = null) =>
        Files.Fetch(url, Path.Combine(Paths.Cache, sha + ".part"), file => Blobs.Adopt(file, sha), cancel, progress,
            n => Interlocked.Add(ref received, n), () => Blobs.Has(sha));

    /// Removes interrupted downloads nobody came back to for two weeks.
    public static void Prune() => Downloader.Prune(Paths.Cache, DateTime.UtcNow.AddDays(-14));

    public static void ClearCache()
    {
        try
        {
            foreach (var f in Directory.EnumerateFiles(Paths.Cache)) try { File.Delete(f); } catch { }
        }
        catch { }
    }
}

/// One page's view of the network: what it may read, which bytes are pinned.
public sealed class Resources
{
    public abstract record Scope
    {
        /// A hosted title: its version directory on the publisher, and Meshy's shared landing assets.
        public sealed record Hosted(Uri Base) : Scope;
        /// A package (a GitHub project's files.json): anything on the package's own origin. The package's folder is
        /// the page's site root: "/scene/a.bin" reads <root>/scene/a.bin.
        public sealed record Package(Uri Origin, Uri Root) : Scope;
    }

    public readonly Scope Area;
    /// "host/path" → sha256.
    readonly Dictionary<string, string> pins = new();
    readonly Dictionary<int, CancellationTokenSource> tasks = new();
    readonly CancellationTokenSource all = new();

    public Resources(Scope scope, Dictionary<Uri, string> pins)
    {
        Area = scope;
        foreach (var (url, sha) in pins) this.pins[Key(url)] = sha;
    }

    static string Key(Uri url) => url.Host + url.AbsolutePath;

    public bool Allowed(Uri url)
    {
        if (url.Scheme != "https" || !string.IsNullOrEmpty(url.UserInfo) || !url.IsDefaultPort) return false;
        var raw = url.OriginalString.ToLowerInvariant();
        if (raw.Contains("%2e") || raw.Contains("%2f") || raw.Contains("%5c") || raw.Contains('\\')) return false;
        var path = url.AbsolutePath;
        switch (Area)
        {
            case Scope.Hosted h:
                if (url.Host == h.Base.Host) return path.StartsWith(h.Base.AbsolutePath, StringComparison.Ordinal) || path.StartsWith("/landing-assets/3d-games/_site/", StringComparison.Ordinal);
                return url.Host == "cdn.meshy.ai" && path.StartsWith("/landing-assets/", StringComparison.Ordinal);
            case Scope.Package p:
                return url.Host == p.Origin.Host;
        }
        return false;
    }

    public string? Pin(Uri url)
    {
        if (pins.TryGetValue(Key(url), out var sha)) return sha;
        if (Area is Scope.Package p && url.Host == p.Root.Host)
        {
            var b = p.Root.AbsolutePath.EndsWith('/') ? p.Root.AbsolutePath : p.Root.AbsolutePath + "/";
            if (!url.AbsolutePath.StartsWith(b, StringComparison.Ordinal) && pins.TryGetValue(p.Root.Host + b + url.AbsolutePath.TrimStart('/'), out sha)) return sha;
        }
        return null;
    }

    /// The page's fetch. `reply` gets the net event and the body (null: none), on whatever thread finished.
    public void Fetch(int id, string method, string text, Action<JsonObject, byte[]?> reply)
    {
        JsonObject Error(string message) => new() { ["type"] = "net", ["id"] = id, ["error"] = message };
        if (!Uri.TryCreate(text, UriKind.Absolute, out var url) || (method != "GET" && method != "HEAD"))
        {
            reply(Error("ThreeRT reads files with GET only"), null);
            return;
        }
        if (!Allowed(url))
        {
            reply(Error($"Outside this title: {url.Host}{url.AbsolutePath}"), null);
            return;
        }
        var mime = Mime(url);
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(all.Token);
        lock (tasks) tasks[id] = cancel;
        var sha = Pin(url);
        _ = Task.Run(async () =>
        {
            try
            {
                if (sha != null)
                {
                    if (!Blobs.Has(sha))
                    {
                        if (!await Http.Download(url, sha, cancel.Token))
                        {
                            reply(Error($"{Path.GetFileName(url.AbsolutePath)} is not the version this title was checked with"), null);
                            return;
                        }
                    }
                    var data = Blobs.Read(sha);
                    if (data == null) { reply(Error("Could not read a downloaded file"), null); return; }
                    reply(new JsonObject { ["type"] = "net", ["id"] = id, ["url"] = text, ["status"] = 200, ["mime"] = mime }, method == "HEAD" ? [] : data);
                    return;
                }
                var answer = await Http.Get(url.AbsoluteUri, method, cancel.Token);
                reply(new JsonObject { ["type"] = "net", ["id"] = id, ["url"] = answer.Url, ["status"] = answer.Status, ["mime"] = answer.Type ?? mime }, answer.Body);
            }
            catch (OperationCanceledException) { }
            catch (Exception e)
            {
                reply(Error(e.Message), null);
            }
            finally
            {
                lock (tasks) tasks.Remove(id);
            }
        });
    }

    public void Abort(int id)
    {
        lock (tasks) if (tasks.Remove(id, out var t)) t.Cancel();
    }

    public void Close() => all.Cancel();

    public static string Mime(Uri url) => Path.GetExtension(url.AbsolutePath).ToLowerInvariant() switch
    {
        ".js" or ".mjs" => "text/javascript",
        ".html" or ".htm" => "text/html",
        ".css" => "text/css",
        ".json" => "application/json",
        ".png" => "image/png",
        ".jpg" or ".jpeg" => "image/jpeg",
        ".webp" => "image/webp",
        ".ktx2" => "image/ktx2",
        ".glb" => "model/gltf-binary",
        ".gltf" => "model/gltf+json",
        ".mp3" => "audio/mpeg",
        ".ogg" => "audio/ogg",
        ".wav" => "audio/wav",
        ".wasm" => "application/wasm",
        ".woff2" => "font/woff2",
        ".svg" => "image/svg+xml",
        _ => "application/octet-stream",
    };
}

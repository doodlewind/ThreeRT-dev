// The library: projects from GitHub, and the Meshy Land titles this build checked (Resources\page\catalog.json, the
// Android catalog with its module plans), which the library shows only when Settings turns them on
// (Preferences.MeshyLand). A GitHub project is any repository with a threert.json at its root that
// names a published package (docs/desktop-client.md): the package's files.json lists every file with its digest, the
// app downloads them once and opens the project from that copy. macos/ThreeRT/Library.swift is the same on macOS.
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ThreeRT;

/// What a package costs: the bytes a download moves and the bytes it keeps. Servers often compress a package's files on
/// the way (EdinburghRT's are stored brotli-compressed: 643 MB of files, 206 MB over the network), so the files.json
/// sizes overstate the download. Library.Probe asks the server: a HEAD request per file with the encodings the app
/// accepts, whose Content-Length is what a download of it moves. A file whose server names no length (compressed on the
/// fly) counts at its full size, so Transfer is then an upper bound. macos/ThreeRT/Library.swift's PackageSize.
public sealed class PackageSize
{
    /// The files.json (SHA-256 of its bytes) these are for.
    public string Digest { get; set; } = "";
    /// Bytes to download.
    public long Transfer { get; set; }
    /// Bytes stored: the files decoded.
    public long Disk { get; set; }
    /// Every file's server named its length.
    public bool Exact { get; set; }
    /// Path in files.json → bytes it moves, for progress.
    public Dictionary<string, long> Files { get; set; } = new();

    public string Download => (Exact ? "" : "≈") + Format.Bytes(Transfer);
    /// "206 MB download · 643 MB on disk".
    public string Line => $"{Download} download · {Format.Bytes(Disk)} on disk";
}

/// A project from GitHub.
public sealed class Project
{
    public string Repo { get; set; } = "";
    public string Name { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Renderer { get; set; } = "webgpu";
    public string? Package { get; set; }
    public string? Web { get; set; }
    public string? Poster { get; set; }
    public string? Version { get; set; }
    public int? Resolution { get; set; }
    /// The digest of the files.json installed, and its size on disk.
    public string? Installed { get; set; }
    public Uri? InstalledUrl { get; set; }
    public long? Bytes { get; set; }
    /// The installed package's own version: Version is the repository's, which can be ahead.
    public string? InstalledVersion { get; set; }
    /// The package the publisher has now (Library.Check).
    public Published? Published { get; set; }
    /// The published package's download and disk sizes (Library.Check).
    public PackageSize? Size { get; set; }
    public bool Featured { get; set; }
    /// What each way of playing it needs (threert.json `input`; android/INPUT.md). null: it declares none, and plays
    /// in the device's mode.
    public JsonObject? Input { get; set; }

    public string Id => "github.com/" + Repo;
    public string Owner => Repo.Split('/')[0];
    public string Page => "https://github.com/" + Repo;
    /// The package's files.json.
    public Uri? FilesUrl
    {
        get
        {
            if (Package == null || !Uri.TryCreate(Package, UriKind.Absolute, out var url) || url.Scheme != "https") return null;
            if (!url.AbsolutePath.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
                url = new Uri(url.AbsoluteUri.EndsWith('/') ? url.AbsoluteUri + "files.json" : url.AbsoluteUri + "/files.json");
            return url;
        }
    }

    /// A package other than the installed one is published. Play brings it in.
    bool Behind => Published is { } now && now.Url == FilesUrl && now.Digest != Installed;
    /// Why the published package cannot be opened here, if so. An installed copy still plays.
    [System.Text.Json.Serialization.JsonIgnore] public string? Problem => Behind ? Published!.Problem : null;
    [System.Text.Json.Serialization.JsonIgnore] public bool Updates => Installed != null && Behind && Problem == null;
    /// "12 MB update", under Play.
    [System.Text.Json.Serialization.JsonIgnore] public string? UpdateLine => Updates && Published!.Download > 0 ? Format.Bytes(Published.Download) + " update" : null;

    public Project Copy() => (Project)MemberwiseClone();

    public static Project Edinburgh() => new()
    {
        Repo = "threert/EdinburghRT", Name = "EdinburghRT",
        Summary = "Walk the Royal Mile past St Giles' Cathedral, ray traced: 3.95 million triangles of Edinburgh's Old Town, with hardware ray-traced shadows, reflections and indirect light.",
        Renderer = "hybrid", Package = "https://edinburgh.threert.app/threert/", Web = "https://edinburgh.threert.app/play/",
        Poster = "https://raw.githubusercontent.com/threert/EdinburghRT/HEAD/docs/after-rain.webp", Resolution = 1080, Featured = true,
        Input = new JsonObject
        {
            ["touch"] = new JsonObject { ["needs"] = new JsonArray("input.touch"), ["controls"] = "page" },
            ["keyboard"] = new JsonObject { ["needs"] = new JsonArray("input.text", "input.pointer") },
        },
    };
}

/// A Meshy Land title from the catalog.
public sealed record Title(string Id, string Name, string Author, string Genre, string Summary, string Renderer, string? Page, bool Multiplayer);

/// An install under way, in bytes over the network (PackageSize.Transfer: what a progress bar should count).
public sealed class Install
{
    public long Done, Total;
    /// The total is an upper bound (PackageSize.Exact).
    public bool Exact = true;
    public string? Failure;
    public double Fraction => Total > 0 ? Math.Min(1, (double)Done / Total) : 0;
    /// "48 MB of 206 MB", or what it is doing before it knows.
    public string Line => Total > 0 ? $"{Format.Bytes(Interlocked.Read(ref Done))} of {(Exact ? "" : "≈")}{Format.Bytes(Total)}" : "Reading the package…";
}

/// What the player opens: a checked Meshy Land title or a GitHub project's package.
public sealed record Launch(
    string Id, string Title,
    /// The catalog entry the page reads as `boot.game`, its plan in `revision`.
    JsonObject Game,
    /// The publisher's index.html.
    Uri Url,
    /// "webgpu" | "webgl" | "hybrid".
    string Renderer,
    Resources.Scope Scope,
    Dictionary<Uri, string> Pins,
    /// The most pixels (height) the title asks for.
    int Resolution)
{
    /// A package's files as stored (its files.json total), for the loading card's progress; 0 for a hosted title.
    public long Bytes { get; init; }
    /// Where it comes from and what it declares, for the compatibility report (Reports.cs, `boot.package`).
    public JsonObject Package { get; init; } = new();
}

public sealed class Library
{
    public static readonly Library Shared = new();

    public List<Title> Titles { get; } = [];
    public List<Project> Projects { get; private set; } = [];
    /// Pictures, as files: a bundled one, or the kept copy of a project's poster.
    public Dictionary<string, string> Covers { get; } = new();
    public Dictionary<string, Install> Installs { get; } = new();
    public string? Problem { get; private set; }
    /// Something in the library changed (on the UI thread).
    public event Action? Changed;
    readonly Dictionary<string, JsonObject> entries = new();
    /// Manifests, posters and files.json, each kept with its validators (Published.cs).
    readonly Revalidated listing = new(Path.Combine(Paths.Support, "listing"), Http.Client);
    readonly RefreshClock clock = new();
    bool refreshing;
    Microsoft.UI.Dispatching.DispatcherQueue? ui;

    static string Page => Path.Combine(Program.Resources, "page");

    Library() { }

    public void Load()
    {
        ui = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread();
        LoadCatalog();
        LoadProjects();
        Wake();
    }

    /// The library is on screen (launch, back to the app, back from a game): asks the publishers what changed, unless it
    /// just did. Never during a game, which has the network and the GPU to itself. On the UI thread.
    public async void Wake()
    {
        if (refreshing || Playing || !clock.Due(DateTime.UtcNow)) return;
        refreshing = true;
        var reached = false;
        try
        {
            reached = (await Task.WhenAll(Projects.Select(p => Refresh(p.Id)).ToList())).Any(ok => ok);
            SaveProjects();
            Notify();
        }
        catch (Exception e) { Log.Write("Refresh: " + e.Message); }
        clock.Finished(reached, DateTime.UtcNow);
        refreshing = false;
        await Sweep();
    }

    static bool Playing => MainWindow.Current?.Playing == true;

    void Notify()
    {
        if (ui == null || ui.HasThreadAccess) Changed?.Invoke();
        else ui.TryEnqueue(() => Changed?.Invoke());
    }

    // ---- Meshy Land ------------------------------------------------------------------------

    void LoadCatalog()
    {
        JsonObject? catalog = null;
        try { catalog = JsonNode.Parse(File.ReadAllBytes(Path.Combine(Page, "catalog.json"))) as JsonObject; } catch { }
        if (catalog?["games"] is not JsonArray games)
        {
            Problem = "The bundled catalog is missing";
            return;
        }
        foreach (var node in games)
        {
            if (node is not JsonObject g || J.S(g["slug"]) is not { } slug || J.S(g["entry"]) == null || J.S(g["playUrl"]) == null || J.S(g["source"]) != "meshy.land") continue;
            entries[slug] = g;
            Titles.Add(new Title(slug, J.S(g["title"]) ?? slug, J.S(g["author"]) ?? "", J.S(g["genre"]) ?? "",
                J.S(g["start"]) ?? J.S(g["description"]) ?? "", J.S(g["renderer"]) ?? "webgpu", J.S(g["pageUrl"]), J.B(g["multiplayer"])));
            // windows/build.ts writes the catalog's covers out as JPEG (WebP needs a codec Windows may not have).
            var cover = Path.Combine(Page, "covers", slug + ".jpg");
            if (File.Exists(cover)) Covers[slug] = cover;
        }
    }

    /// What the page needs to open a Meshy Land title.
    public Launch Launch(Title title)
    {
        if (!entries.TryGetValue(title.Id, out var entry) || J.S(entry["playUrl"]) is not { } play || !Uri.TryCreate(play, UriKind.Absolute, out var url)
            || J.S(entry["entry"]) is not { } main || J.S(entry["entrySha256"]) is not { } sha)
            throw new Failure($"{title.Name} is not in this build's catalog");
        JsonObject? revision = null;
        try { revision = JsonNode.Parse(File.ReadAllBytes(Path.Combine(Page, "plans", sha + ".json"))) as JsonObject; } catch { }
        if (revision?["modules"] is not JsonObject modules || J.S(modules[main]?["sha256"]) != sha) throw new Failure("Missing verified game revision");
        var game = (JsonObject)entry.DeepClone();
        game["revision"] = revision.DeepClone();
        var b = new Uri(url, ".");
        var pins = new Dictionary<Uri, string>();
        foreach (var (path, plan) in modules)
            if (J.S(plan?["sha256"]) is { } s && Uri.TryCreate(url, path, out var u)) pins[u] = s;
        if (revision["files"] is JsonObject pageFiles)
            foreach (var (path, plan) in pageFiles)
                if (J.S(plan?["sha256"]) is { } sha256 && Uri.TryCreate(url, path, out var file) && file.AbsoluteUri.StartsWith(b.AbsoluteUri)) pins.TryAdd(file, sha256);
        if (revision["metadata"] is JsonObject metadata)
            foreach (var (name, s) in metadata)
                if (name.EndsWith(".json") && J.S(s) is { } digest && Uri.TryCreate(url, name, out var u) && u.AbsoluteUri.StartsWith(b.AbsoluteUri)) pins[u] = digest;
        var about = new JsonObject { ["digest"] = sha };
        if (entry["rendererRequirements"] is { } needs) about["rendererRequirements"] = needs.DeepClone();
        return new Launch(title.Id, title.Name, game, url, title.Renderer, new Resources.Scope.Hosted(b), pins, 0) { Package = About(about, "Meshy Land", play) };
    }

    // ---- GitHub projects --------------------------------------------------------------------

    static string ProjectsFile => Path.Combine(Paths.Support, "projects.json");
    static string FilesCopy(Project p) => Path.Combine(Paths.Packages, p.Repo.Replace("/", "__") + ".files.json");

    void LoadProjects()
    {
        List<Project> list = [];
        try { list = JsonSerializer.Deserialize<List<Project>>(File.ReadAllText(ProjectsFile)) ?? []; } catch { }
        var edinburgh = ThreeRT.Project.Edinburgh();
        var i = list.FindIndex(p => p.Id.Equals(edinburgh.Id, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) { list[i].Featured = true; list[i].Input ??= edinburgh.Input; } else list.Insert(0, edinburgh);
        foreach (var p in list)
        {
            if (p.Installed == null) continue;
            p.InstalledUrl ??= p.FilesUrl;
            // Installed before the two versions were kept apart: the package says its own.
            if (p.InstalledVersion == null) try { p.InstalledVersion = PackageFiles.Parse(File.ReadAllBytes(FilesCopy(p))).Version; } catch { }
        }
        Projects = list;
        foreach (var p in list) if (p.Poster != null && listing.Kept(p.Poster) != null) Covers[p.Id] = listing.File(p.Poster);
        // The app's own picture is for a first launch without a network, never in place of the publisher's.
        var featured = Path.Combine(Program.Resources, "featured", "edinburghrt.jpg");
        if (File.Exists(featured)) Covers.TryAdd(list.First(p => p.Featured).Id, featured);
        // Posters were kept here before `listing`.
        try { Directory.Delete(Path.Combine(Paths.Support, "pictures"), true); } catch { }
    }

    void SaveProjects()
    {
        try { File.WriteAllText(ProjectsFile, JsonSerializer.Serialize(Projects, new JsonSerializerOptions { WriteIndented = true })); } catch { }
    }

    public Project? Project(string id) => Projects.FirstOrDefault(p => p.Id.Equals(id, StringComparison.OrdinalIgnoreCase));

    /// A title's or project's `input` (android/INPUT.md), for admission; null when it declares none.
    public JsonNode? Input(string id) => entries.TryGetValue(id, out var entry) ? entry["input"] : Project(id)?.Input;

    /// Whether this PC can play a title or project, and how (Page.Capabilities, the keyboard mode).
    public Admission Admit(string id)
    {
        var caps = ThreeRT.Page.Capabilities();
        return InputModel.Admit(Input(id), caps, InputModel.Mode(caps, "keyboard"));
    }

    /// "owner/repo", "github.com/owner/repo", an https://github.com address or a threert:// link → "owner/repo".
    public static string? Repo(string text)
    {
        var s = text.Trim();
        foreach (var prefix in new[] { "threert://", "threerts://", "https://", "http://" })
            if (s.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) s = s[prefix.Length..];
        if (s.StartsWith("www.", StringComparison.OrdinalIgnoreCase)) s = s[4..];
        if (s.StartsWith("github.com/", StringComparison.OrdinalIgnoreCase)) s = s["github.com/".Length..];
        var parts = s.Split('/', StringSplitOptions.RemoveEmptyEntries).Take(2).ToArray();
        if (parts.Length != 2) return null;
        var name = parts[1].EndsWith(".git") ? parts[1][..^4] : parts[1];
        var ok = new Regex("^[A-Za-z0-9._-]+$");
        if (!ok.IsMatch(parts[0]) || !ok.IsMatch(name)) return null;
        return parts[0] + "/" + name;
    }

    /// Reads a repository's threert.json and adds (or updates) the project.
    public async Task<Project> Add(string repo)
    {
        var manifest = await FetchManifest(repo);
        var p = Project("github.com/" + repo)?.Copy() ?? new Project { Repo = repo, Name = repo.Split('/').Last() };
        Apply(manifest, p);
        var i = Projects.FindIndex(q => q.Id.Equals(p.Id, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) Projects[i] = p; else Projects.Add(p);
        SaveProjects();
        Notify();
        _ = RefreshPoster(p.Id);
        return p;
    }

    /// The whole listing is the manifest's: a field its author removed goes here too.
    static void Apply(JsonObject m, Project p)
    {
        p.Name = J.S(m["name"]) is { Length: > 0 } name ? name : p.Repo.Split('/').Last();
        p.Summary = J.S(m["description"]) ?? "";
        p.Renderer = J.S(m["renderer"]) ?? "webgpu";
        p.Package = J.S(m["package"]);
        p.Web = J.S(m["web"]);
        p.Version = J.S(m["version"]);
        p.Input = (m["input"] as JsonObject)?.DeepClone() as JsonObject;
        p.Resolution = J.I(m["resolution"]);
        p.Poster = J.S(m["poster"]) is { } poster
            ? poster.StartsWith("https://") ? poster : $"https://raw.githubusercontent.com/{p.Repo}/HEAD/" + poster.Trim('/')
            : null;
    }

    static string ManifestUrl(string repo) => $"https://raw.githubusercontent.com/{repo}/HEAD/threert.json";

    async Task<JsonObject> FetchManifest(string repo)
    {
        try { return (JsonObject)JsonNode.Parse((await listing.Check(ManifestUrl(repo), 1 << 20, Revalidated.IsJson)).Data)!; }
        catch (Revalidated.Status s) { throw new Failure(s.Code == 404 ? $"github.com/{repo} has no threert.json at its root" : $"GitHub answered HTTP {s.Code} for {repo}"); }
    }

    /// One project: its manifest, then what the manifest names. Quietly: what is kept stays when nobody answers.
    async Task<bool> Refresh(string id)
    {
        if (Project(id) is not { } p) return false;
        var reached = false;
        try
        {
            var m = await FetchManifest(p.Repo);
            reached = true;
            var i = Projects.FindIndex(q => q.Id == p.Id);
            if (i < 0) return true;
            var q = Projects[i].Copy();
            Apply(m, q);
            Projects[i] = q;
        }
        catch { }
        await RefreshPoster(p.Id);
        await Check(p.Id);
        return reached;
    }

    async Task RefreshPoster(string id)
    {
        if (Project(id)?.Poster is not { } url || !url.StartsWith("https://")) return;
        try
        {
            await listing.Check(url, 16 << 20, Thumbs.Opens, 30);
            // The manifest may have named another picture meanwhile. Thumbs reads the file again when it changed.
            if (Project(id)?.Poster != url) return;
            Covers[id] = listing.File(url);
            Notify();
        }
        catch { }
    }

    public void Remove(Project p)
    {
        if (p.Featured) return;
        Release(p);
        Projects.RemoveAll(q => q.Id == p.Id);
        try { File.Delete(FilesCopy(p)); } catch { }
        foreach (var url in new[] { ManifestUrl(p.Repo), p.Poster, p.FilesUrl?.AbsoluteUri }) if (url != null) listing.Forget(url);
        Covers.Remove(p.Id);
        SaveProjects();
        Notify();
        _ = Sweep();
    }

    // ---- Downloaded files nothing uses any more ----------------------------------------------

    /// Files of packages that were replaced or removed since the app started (Retention).
    HashSet<string> released = [];
    int commits;
    /// What the bundled Meshy Land titles pin: their files stay for playing offline.
    static readonly Lazy<HashSet<string>?> bundled = new(() =>
    {
        try
        {
            var all = new HashSet<string>();
            foreach (var plan in Directory.GetFiles(Path.Combine(Page, "plans"), "*.json"))
            {
                if (Retention.Digests(File.ReadAllBytes(plan)) is not { } found) return null;
                all.UnionWith(found);
            }
            return all;
        }
        catch { return null; }
    });

    /// The installed package of `p` is about to be replaced or removed.
    void Release(Project p)
    {
        commits++;
        try { if (Retention.Digests(File.ReadAllBytes(FilesCopy(p))) is { } files) released.UnionWith(files); } catch { }
    }

    bool Busy => Playing || Installs.Values.Any(i => i.Failure == null);

    /// Deletes downloaded files no package names (Retention). An update used to leave the files it replaced forever.
    async Task Sweep()
    {
        if (Busy) return;
        var (gone, at) = (released.ToHashSet(), commits);
        var remove = await Task.Run(() =>
        {
            try
            {
                if (bundled.Value is not { } titles) return null;
                var named = titles.ToHashSet();
                foreach (var copy in Directory.GetFiles(Paths.Packages, "*.files.json"))
                {
                    if (Retention.Digests(File.ReadAllBytes(copy)) is not { } files) return null;
                    named.UnionWith(files);
                }
                return Retention.Removable(new DirectoryInfo(Paths.Blobs).EnumerateFiles().Select(f => (f.Name, f.LastWriteTimeUtc)), named, gone, DateTime.UtcNow);
            }
            catch { return null; }
        });
        // Deleting happens on the UI thread, where installs start: none began, and no package changed, since the look.
        if (remove == null || Busy || at != commits) return;
        foreach (var sha in remove) try { File.Delete(Blobs.Path(sha)); } catch { }
        released = [];
    }

    public bool IsInstalled(Project p) => p.Installed != null && File.Exists(FilesCopy(p));

    /// Brings an installed project up to its published package: reads files.json (briefly; offline, the installed
    /// copy plays) and, when it changed, downloads the files the new one adds.
    public async Task UpdateIfNeeded(string id)
    {
        if (Project(id) is not { } p || !IsInstalled(p) || p.FilesUrl is not { } filesUrl) return;
        try
        {
            using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            using var request = new HttpRequestMessage(HttpMethod.Get, filesUrl);
            request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
            using var response = await Http.Client.SendAsync(request, cancel.Token);
            if ((int)response.StatusCode != 200) return;
            var data = await response.Content.ReadAsByteArrayAsync(cancel.Token);
            if (Project(id) is not { } current || current.FilesUrl != filesUrl || current.Installed != p.Installed) return;
            if (Hash.Hex(data) == p.Installed)
            {
                current.Published = new Published { Url = filesUrl, Digest = p.Installed, Version = p.InstalledVersion, Checked = DateTime.UtcNow };
                if (Installs.TryGetValue(id, out var old) && old.Failure != null) { Installs.Remove(id); Notify(); }
                return;
            }
            await Install(id, data);
        }
        catch { /* Offline or rejected update. The installed plan is still playable. */ }
    }

    /// Downloads the project's package: files.json, then every file it lists (checked against its digest).
    public async Task Install(string id, byte[]? candidate = null)
    {
        var p = Project(id);
        if (p?.FilesUrl is not { } filesUrl) throw new Failure("This project has not published a ThreeRT package yet");
        var install = new Install();
        Installs[id] = install;
        Notify();
        try
        {
            var data = candidate;
            if (data == null)
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, filesUrl);
                request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
                using var response = await Http.Client.SendAsync(request);
                if ((int)response.StatusCode != 200) throw new Failure($"No package at {filesUrl.AbsoluteUri}");
                data = await response.Content.ReadAsByteArrayAsync();
            }
            var files = PackageFiles.Parse(data);
            var digest = Hash.Hex(data);
            // Progress counts bytes over the network: each file's compressed length where its server compresses it.
            var size = p.Size is { } known && known.Digest == digest ? known : await Probe(files, filesUrl, digest);
            if (size != p.Size)
            {
                var k = Projects.FindIndex(q => q.Id == id);
                if (k >= 0) { var q = Projects[k].Copy(); q.Size = size; Projects[k] = q; }
            }
            long Moves(string path, PackageFiles.File f) => size.Files.TryGetValue(path, out var n) ? n : f.Bytes;
            install.Total = files.Files.Sum(f => Moves(f.Key, f.Value));
            install.Exact = size.Exact;
            var missing = files.Files.Where(f => !Blobs.Has(f.Value.Sha256)).ToList();
            foreach (var (path, _) in missing)
                if (!Uri.TryCreate(filesUrl, path, out var u) || u.Host != filesUrl.Host) throw new Failure("The package lists a file outside its own site");
            Interlocked.Exchange(ref install.Done, files.Files.Where(f => Blobs.Has(f.Value.Sha256)).Sum(f => Moves(f.Key, f.Value)));
            Notify();
            var queue = new System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<string, PackageFiles.File>>(missing);
            using var cancel = new CancellationTokenSource();
            var last = DateTime.UtcNow;
            async Task Worker()
            {
                while (queue.TryDequeue(out var item))
                {
                    var url = new Uri(filesUrl, item.Key);
                    long moves = Moves(item.Key, item.Value), counted = 0;
                    var matches = await Http.Download(url, item.Value.Sha256, cancel.Token, travelled =>
                    {
                        // (Less than before when a server without ranges starts the file again.)
                        var now = Math.Min(moves, travelled);
                        Interlocked.Add(ref install.Done, now - counted);
                        counted = now;
                        if ((DateTime.UtcNow - last).TotalMilliseconds > 200) { last = DateTime.UtcNow; Notify(); }
                    });
                    Interlocked.Add(ref install.Done, moves - counted);
                    if (!matches)
                        throw new Failure($"{Path.GetFileName(url.AbsolutePath)} does not match the package's digest");
                }
            }
            try { await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Task.Run(Worker))); }
            catch { cancel.Cancel(); throw; }
            if (Project(id) is not { } current || current.FilesUrl != filesUrl || current.Installed != p.Installed)
                throw new Failure("The project changed during this download. Please try again.");
            Release(p);
            files.Commit(FilesCopy(p), Blobs.Has);
            var i = Projects.FindIndex(q => q.Id == id);
            if (i >= 0)
            {
                var q = Projects[i].Copy();
                q.Installed = digest;
                q.InstalledUrl = filesUrl;
                q.Bytes = files.Total;
                q.InstalledVersion = files.Version;
                q.Published = new Published { Url = filesUrl, Digest = digest, Version = files.Version, Checked = DateTime.UtcNow };
                Projects[i] = q;
            }
            SaveProjects();
            Installs.Remove(id);
            Notify();
            await Sweep();
            Http.Prune();
        }
        catch (Exception e)
        {
            install.Failure = IsInstalled(p) ? "Playing the installed copy. " + e.Message : e.Message;
            Notify();
            throw;
        }
    }

    /// Asks for the project's published files.json: whether it is the installed package, whether this client can open it,
    /// and what a download of it moves. One request when it has not changed. `measure`: the sizes of an installed, current
    /// package too, for its page.
    public async Task Check(string id, bool measure = false)
    {
        if (Project(id) is not { FilesUrl: { } filesUrl } p || !measuring.Add(id)) return;
        try
        {
            var data = (await listing.Check(filesUrl.AbsoluteUri, 8 << 20, Revalidated.IsJson)).Data;
            var digest = Hash.Hex(data);
            var now = new Published { Url = filesUrl, Digest = digest, Checked = DateTime.UtcNow };
            var size = p.Size;
            try
            {
                var files = PackageFiles.Parse(data);
                now.Version = files.Version;
                if (size?.Digest != digest && (measure || digest != p.Installed)) size = await Probe(files, filesUrl, digest);
                now.Download = files.Files.DistinctBy(f => f.Value.Sha256).Where(f => !Blobs.Has(f.Value.Sha256))
                    .Sum(f => size?.Digest == digest && size.Files.TryGetValue(f.Key, out var n) ? n : f.Value.Bytes);
            }
            catch (Failure e) { now.Problem = e.Message; }
            // An install that finished meanwhile knows better.
            var i = Projects.FindIndex(q => q.Id == id);
            if (i < 0 || Projects[i].FilesUrl != filesUrl || Projects[i].Installed != p.Installed) return;
            var before = Projects[i];
            var q = before.Copy();
            q.Size = size;
            q.Published = now;
            Projects[i] = q;
            SaveProjects();
            // The page asks when it is shown, and is shown again when this says so: only for something new.
            if (before.Published?.Digest != digest || before.Published?.Url != filesUrl || before.Size != size || before.Problem != q.Problem) Notify();
        }
        catch { }
        finally { measuring.Remove(id); }
    }
    readonly HashSet<string> measuring = new();

    /// A HEAD for each file of a package (8 at a time): the bytes a download of it moves (PackageSize).
    public static async Task<PackageSize> Probe(PackageFiles files, Uri filesUrl, string digest)
    {
        var sizes = new System.Collections.Concurrent.ConcurrentDictionary<string, long>();
        var exact = true;
        using var gate = new SemaphoreSlim(8);
        await Task.WhenAll(files.Files.Select(async f =>
        {
            await gate.WaitAsync();
            try
            {
                var length = Uri.TryCreate(filesUrl, f.Key, out var url) && url.Host == filesUrl.Host ? await Http.EncodedLength(url, f.Value.Bytes) : null;
                if (length == null) exact = false;
                sizes[f.Key] = length ?? f.Value.Bytes;
            }
            finally { gate.Release(); }
        }));
        return new PackageSize { Digest = digest, Transfer = sizes.Values.Sum(), Disk = files.Total, Exact = exact, Files = new(sizes) };
    }

    /// Removes a project's downloaded files, except those another package lists too.
    public void Uninstall(string id)
    {
        var i = Projects.FindIndex(q => q.Id == id);
        if (i < 0) return;
        Release(Projects[i]);
        try { File.Delete(FilesCopy(Projects[i])); } catch { }
        var q = Projects[i].Copy();
        q.Installed = null;
        q.InstalledUrl = null;
        q.Bytes = null;
        q.InstalledVersion = null;
        Installs.Remove(id);
        Projects[i] = q;
        SaveProjects();
        Notify();
        _ = Sweep();
    }

    /// What the page needs to open an installed project.
    public Launch Launch(Project p)
    {
        byte[] data;
        try { data = File.ReadAllBytes(FilesCopy(p)); } catch { throw new Failure($"{p.Name} is not installed"); }
        if ((p.InstalledUrl ?? p.FilesUrl) is not { } filesUrl) throw new Failure($"{p.Name} is not installed");
        var files = PackageFiles.Parse(data);
        if (!Uri.TryCreate(filesUrl, files.Html ?? "index.html", out var index)) throw new Failure("Invalid package");
        var pins = new Dictionary<Uri, string>();
        foreach (var (path, file) in files.Files)
            if (Uri.TryCreate(filesUrl, path, out var u) && u.Host == filesUrl.Host) pins[u] = file.Sha256;
        foreach (var (path, plan) in files.Modules)
            if (J.S(plan?["sha256"]) is { } sha && Uri.TryCreate(index, path, out var u)) pins[u] = sha;
        var renderer = files.Renderer ?? p.Renderer;
        var game = new JsonObject
        {
            ["slug"] = p.Id, ["id"] = p.Id, ["title"] = p.Name, ["author"] = p.Owner, ["entry"] = files.Entry,
            ["renderer"] = renderer,
            ["revision"] = new JsonObject { ["modules"] = files.Modules.DeepClone() },
        };
        if ((files.Input ?? p.Input) is { } input) game["input"] = input.DeepClone();
        if (files.Hybrid != null) game["hybrid"] = files.Hybrid.DeepClone();
        if (files.HybridV2 != null) game["hybridV2"] = files.HybridV2.DeepClone();
        var package = About(files.About, "GitHub", filesUrl.AbsoluteUri);
        // Whether this copy is the published one, for the compatibility report.
        if (p.Published is { } now && now.Url == p.FilesUrl)
            package["published"] = new JsonObject { ["digest"] = now.Digest, ["version"] = now.Version, ["problem"] = now.Problem, ["checked"] = now.Checked.ToString("s") + "Z" };
        var origin = new Uri($"https://{filesUrl.Host}/");
        return new Launch(p.Id, p.Name, game, index, renderer, new Resources.Scope.Package(origin, new Uri(filesUrl, ".")), pins, files.Resolution ?? p.Resolution ?? 0)
        {
            Bytes = files.Total, Package = package,
        };
    }

    static JsonObject About(JsonObject about, string source, string? files)
    {
        about["source"] = source;
        about["files"] = files;
        return about;
    }

    /// What the library knows of a title it could not open, for the compatibility report.
    public (string Title, JsonObject Package) Known(string id) => Project(id) is { } p
        ? (p.Name, About(new JsonObject { ["renderer"] = p.Renderer }, "GitHub", (p.InstalledUrl ?? p.FilesUrl)?.AbsoluteUri))
        : (Titles.FirstOrDefault(t => t.Id == id)?.Name ?? id, new JsonObject { ["source"] = "Meshy Land" });

    /// Bytes the downloaded packages and pinned files take.
    public long CacheSize() => Blobs.Size();

    public void ClearCache()
    {
        Blobs.Clear();
        Http.ClearCache();
        Projects = Projects.Select(p => { var q = p.Copy(); q.Installed = null; q.InstalledUrl = null; q.InstalledVersion = null; q.Bytes = null; return q; }).ToList();
        try { Directory.Delete(Paths.Packages, true); } catch { }
        SaveProjects();
        Notify();
    }
}

/// What was played last, newest first.
public static class Recents
{
    public static void Played(string id)
    {
        var list = Preferences.Shared.Recents;
        list.Remove(id);
        list.Insert(0, id);
        if (list.Count > 12) list.RemoveRange(12, list.Count - 12);
        Preferences.Shared.Save();
    }
}

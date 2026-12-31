// Test hooks, for scripts that check a build without anyone at the PC (as macos/ThreeRT/Hooks.swift):
//
//   THREERT_OPEN=<id>          open a title (a catalog slug) or a GitHub project
//                              (github.com/owner/repo; installed first if needed) at launch
//   THREERT_DRIVE='[[ms,{…}]]' events to the page at times after its first frame
//                              (the shell's own: key, hover, touch, button, axis…;
//                              {"type":"rayTracing","enabled":b} is the switch, as the pill and Ctrl+Shift+T;
//                              {"type":"back"} returns to the library, {"type":"open","id":…} plays a title;
//                              {"type":"settings"} opens Settings;
//                              {"type":"compatibilityReport"} opens the session's compatibility report;
//                              {"type":"fail","message":…} fails the page as an error would (the lock);
//                              {"type":"report","enabled":b,"available":b,"reason":…} a ray tracing report as
//                              the page's)
//   THREERT_STATE=<path>       writes where the app is as JSON every second
//                              (screen, stage, presented, drawn, loadingPoster, failure, rayTracing; ray: the switch's case,
//                              rayNotice, rayReason, rayTracingPreference, gpu {name, traces};
//                              hud {shown, focused, x, y, width, height, clip}: the HUD's window; at: when written)
//   THREERT_QUIT=<seconds>     quits that long after the first frame
using System.Text.Json.Nodes;

namespace ThreeRT;

public static class Hooks
{
    static MainWindow? window;
    /// The hooks' timers, held: a DispatcherQueueTimer nothing refers to can be collected and stop (the state file
    /// stopped mid-run on the hosted runner).
    static readonly List<Microsoft.UI.Dispatching.DispatcherQueueTimer> timers = [];

    public static async void Start(MainWindow w)
    {
        window = w;
        var open = Environment.GetEnvironmentVariable("THREERT_OPEN");
        if (Environment.GetEnvironmentVariable("THREERT_STATE") is { Length: > 0 } path)
        {
            var timer = w.DispatcherQueue.CreateTimer();
            timer.Interval = TimeSpan.FromSeconds(1);
            timer.Tick += (_, _) => Write(path);
            timers.Add(timer);
            timer.Start();
        }
        if (string.IsNullOrEmpty(open)) return;
        var lib = Library.Shared;
        if (lib.Titles.Any(t => t.Id == open)) { w.Play(open); return; }
        if (Library.Repo(open) is not { } repo) return;
        try
        {
            Project? p;
            try { p = await lib.Add(repo); } catch { p = lib.Project("github.com/" + repo); }
            if (p == null) throw new Failure($"No project {repo}");
            if (lib.IsInstalled(p)) await lib.UpdateIfNeeded(p.Id);
            else await lib.Install(p.Id);
            w.PendingLink = open;
            w.Play(p.Id);
        }
        catch (Exception e)
        {
            Log.Write("THREERT_OPEN: " + e.Message);
            w.Notify(e.Message);
        }
    }

    static bool driven;

    /// The first frame of the first title: start the scripted steps and the quit timer (once: a step may open another).
    public static void OnPresented()
    {
        if (window is not { } w || driven) return;
        driven = true;
        if (Environment.GetEnvironmentVariable("THREERT_DRIVE") is { Length: > 0 } script && JsonNode.Parse(script) is JsonArray steps)
        {
            foreach (var step in steps)
            {
                if (step is not JsonArray { Count: 2 } s || s[1] is not JsonObject e) continue;
                var ms = s[0]?.GetValue<double>() ?? 0;
                var timer = w.DispatcherQueue.CreateTimer();
                timer.Interval = TimeSpan.FromMilliseconds(Math.Max(1, ms));
                timer.IsRepeating = false;
                timer.Tick += (_, _) =>
                {
                    switch (J.S(e["type"]))
                    {
                        case "rayTracing": Page.Shared.SetRayTracing(J.B(e["enabled"])); break;
                        case "settings": w.Settings(); break;
                        case "compatibilityReport": w.ShowReport(); break;
                        case "fail": Page.Shared.Fail(J.S(e["message"]) ?? "The game stopped"); break;
                        case "report": Page.Shared.State.RayReport(J.B(e["enabled"]), J.B(e["available"]), J.S(e["reason"])); break;
                        case "back": w.Stop(); break;
                        case "open": if (J.S(e["id"]) is { } id) w.Play(id); break;
                        default: Page.Shared.Send((JsonObject)e.DeepClone()); break;
                    }
                };
                timers.Add(timer);
                timer.Start();
            }
        }
        if (Environment.GetEnvironmentVariable("THREERT_QUIT") is { } q && double.TryParse(q, System.Globalization.CultureInfo.InvariantCulture, out var seconds))
        {
            var timer = w.DispatcherQueue.CreateTimer();
            timer.Interval = TimeSpan.FromSeconds(seconds);
            timer.IsRepeating = false;
            timer.Tick += (_, _) => w.Close();
            timers.Add(timer);
            timer.Start();
        }
    }

    /// The newest session's compatibility report (docs/DIAGNOSTICS.md): its verdict and the text Copy gives.
    static JsonObject? Said(Report? r)
    {
        if (r == null) return null;
        var running = ClientFacts.Kept.Current?.Id == r.Id && r.Failure == null;
        var v = r.Verdict(running);
        return new JsonObject
        {
            ["level"] = v.Level, ["title"] = v.Title, ["text"] = r.Text(running),
            ["reasons"] = new JsonArray(v.Reasons.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
        };
    }

    static void Write(string path)
    {
        if (window is not { } w) return;
        var s = Page.Shared.State;
        var screen = w.Screen switch
        {
            ScreenKind.Detail => "detail:" + w.ScreenId,
            ScreenKind.Player => "player:" + w.ScreenId,
            _ => "library",
        };
        var installs = new JsonObject();
        foreach (var (id, i) in Library.Shared.Installs) installs[id] = new JsonObject { ["done"] = i.Done, ["total"] = i.Total, ["exact"] = i.Exact, ["failure"] = i.Failure ?? "" };
        var sizes = new JsonObject();
        foreach (var p in Library.Shared.Projects)
            if (p.Size is { } z) sizes[p.Id] = new JsonObject { ["transfer"] = z.Transfer, ["disk"] = z.Disk, ["exact"] = z.Exact };
        // docs/CONTENT-UPDATES.md: the picture each project shows and how its package stands.
        var listing = new JsonObject();
        foreach (var p in Library.Shared.Projects)
            listing[p.Id] = new JsonObject
            {
                ["picture"] = Library.Shared.Covers.TryGetValue(p.Id, out var cover) ? cover.StartsWith(Program.Resources) ? "bundled" : Hash.File(cover) : "",
                ["version"] = p.Version, ["installed"] = p.Installed, ["installedVersion"] = p.InstalledVersion,
                ["published"] = p.Published?.Digest, ["updates"] = p.Updates, ["problem"] = p.Problem,
            };
        var now = new JsonObject
        {
            ["listing"] = listing,
            ["screen"] = screen, ["stage"] = s.Stage, ["presented"] = s.Presented, ["failure"] = s.Failure,
            ["loadingPoster"] = w.LoadingPosterVisible,
            ["rayTracing"] = s.RayTracing, ["rayTracingAvailable"] = s.RayTracingAvailable,
            ["ray"] = s.Switch(Preferences.Shared.RayTracing)?.Name(), ["rayNotice"] = s.Notice?.Text(), ["rayReason"] = s.RayReason,
            ["rayPill"] = w.RayPillText,
            ["rayTracingPreference"] = Preferences.Shared.RayTracing,
            ["gpu"] = new JsonObject { ["name"] = RayDevice.Gpu, ["traces"] = RayDevice.Traces },
            ["report"] = Said(ClientFacts.Kept.List.FirstOrDefault()),
            ["locked"] = s.Locked, ["received"] = s.Received, ["notice"] = w.NoticeText,
            ["installs"] = installs, ["window"] = w.Hwnd.ToInt64().ToString(),
            ["drawn"] = s.Drawn, ["served"] = s.Served, ["expected"] = s.Expected, ["sizes"] = sizes, ["httpReceived"] = Http.Received,
            ["hud"] = Page.Shared.HudInfo, ["at"] = DateTime.UtcNow.ToString("o"),
        };
        try
        {
            File.WriteAllText(path + ".tmp", now.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
            File.Move(path + ".tmp", path, true);
        }
        catch { }
    }
}

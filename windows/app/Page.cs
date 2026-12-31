// One running title: the Android host's page (android/native, the src/ios.rs C ABI) presenting into a XAML
// SwapChainPanel on DirectX 12. The library opens one page at a time; the Rust side keeps it on the UI thread, where
// CompositionTarget.Rendering ticks it. macos/ThreeRT/Page.swift is the same on macOS.
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using VirtualKey = Windows.System.VirtualKey;

namespace ThreeRT;

/// What the player shows around the game (its ray tracing: RayTracing.cs).
public sealed partial class PlayerState
{
    string stage = "Opening";
    /// What the player is doing before its first frame, and since when (Since).
    public string Stage
    {
        get => stage;
        set
        {
            if (value != stage) Since = DateTime.UtcNow;
            stage = value;
        }
    }
    public DateTime Since = DateTime.UtcNow;
    /// The loading line: the stage, with how long it has taken once that is more than a moment.
    public (string Label, int Percent)? Preparation;
    public string Line => Preparation?.Label ?? ((DateTime.UtcNow - Since).TotalSeconds is var s and >= 5 ? $"{Stage} · {s:0} s" : Stage);
    /// Something to show: the first frame, or the HUD's first layout (a page may show its CSS menu before it draws).
    public bool Presented;
    /// The first WebGPU frame reached the screen. Until then the player shows the title's poster and the loading line
    /// (MainWindow.RebuildOverlay), never a black screen.
    public bool Drawn;
    /// What the page has read of its package (each file once), of Expected (Launch.Bytes).
    public long Served, Expected;
    /// The page is waiting on files.
    public bool Reading;
    public string? Failure;
    public bool Locked;
    public long Received;
    public event Action? Changed;
    public void Notify() => Changed?.Invoke();
    /// A second of loading went by: the line's clock (Line), without rebuilding the card.
    public event Action? Ticked;
    public void Tick() => Ticked?.Invoke();
}

/// The game's box (16:9, centred) and the swap chain in it (the HUD's web view is a window over it: HudWindow.cs).
public sealed class PlayerView : Grid
{
    /// The stage every page lays out on, as on Android: 960×540 logical pixels.
    public const double StageWidth = 960, StageHeight = 540;

    public readonly SwapChainPanel Panel = new();
    readonly Canvas canvas = new() { Background = new SolidColorBrush(Colors.Transparent) };
    IntPtr surface;
    public event Action? Layout;

    public PlayerView()
    {
        // The loading poster covers the swap chain until Drawn, including the bars around it.
        Background = new SolidColorBrush(Colors.Transparent);
        IsTabStop = true;
        AllowFocusOnInteraction = true;
        UseSystemFocusVisuals = false;
        canvas.Children.Add(Panel);
        Children.Add(canvas);
        SizeChanged += (_, _) => Arrange();
        Loaded += (_, _) =>
        {
            if (XamlRoot != null) XamlRoot.Changed += (_, _) => Arrange();
            Arrange();
        };
    }

    public double RasterScale => XamlRoot?.RasterizationScale ?? 1;

    /// The first frame is on the screen: from now on the view is the game in black bars.
    public void Drawn()
    {
        Background = new SolidColorBrush(Colors.Black);
        canvas.Background = new SolidColorBrush(Colors.Black);
    }

    /// The largest 16:9 box that fits, centred (DIPs).
    public Windows.Foundation.Rect Box
    {
        get
        {
            var w = Math.Min(ActualWidth, ActualHeight * 16 / 9);
            var h = Math.Round(w * 9 / 16);
            w = Math.Round(w);
            return new(Math.Round((ActualWidth - w) / 2), Math.Round((ActualHeight - h) / 2), w, h);
        }
    }

    /// The swap chain's pixels: the panel is that many units, scaled to the box (one swap chain pixel per unit).
    public (int Width, int Height) Drawable;

    public void SetDrawable(int width, int height)
    {
        Drawable = (width, height);
        Arrange();
    }

    void Arrange()
    {
        if (ActualWidth < 1 || ActualHeight < 1) return;
        var box = Box;
        canvas.Clip = new RectangleGeometry { Rect = new(0, 0, ActualWidth, ActualHeight) };
        if (Drawable.Width > 0)
        {
            Panel.Width = Drawable.Width;
            Panel.Height = Drawable.Height;
            Panel.RenderTransform = new ScaleTransform { ScaleX = box.Width / Drawable.Width, ScaleY = box.Height / Drawable.Height };
            Canvas.SetLeft(Panel, box.X);
            Canvas.SetTop(Panel, box.Y);
        }
        Layout?.Invoke();
    }

    /// The panel's ISwapChainPanelNative, for the page's surface.
    public IntPtr Surface()
    {
        if (surface != IntPtr.Zero) return surface;
        var unknown = ((WinRT.IWinRTObject)Panel).NativeObject.ThisPtr;
        var iid = new Guid("63aad0b8-7c24-40ff-85a8-640d944cc325");
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(unknown, ref iid, out surface));
        return surface;
    }

    /// Takes the swap chain off the panel and lets go of the panel (after threert_stop).
    public unsafe void ReleaseSurface()
    {
        if (surface == IntPtr.Zero) return;
        // ISwapChainPanelNative::SetSwapChain is the first method after IUnknown's three.
        var vtable = *(IntPtr**)surface;
        var setSwapChain = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, int>)vtable[3];
        _ = setSwapChain(surface, IntPtr.Zero);
        Marshal.Release(surface);
        surface = IntPtr.Zero;
    }
}

/// The running page. UI thread only.
public sealed class Page
{
    public static readonly Page Shared = new();

    public readonly PlayerState State = new();
    public Launch? Launch { get; private set; }
    public PlayerView? View { get; private set; }
    Resources? resources;
    bool started, failed, hudReady, rendering;
    (int, int) drawable;
    readonly List<string> inbox = [];
    readonly Native.Sink sink;
    DispatcherQueue? ui;
    DispatcherQueueTimer? progress;
    /// The last time loading moved: a stage, a file read, bytes from the network (Watch).
    DateTime moved;
    long receivedAtStart;
    int frames, shown;
    /// The page answered the ray tracing switch: the next frame on screen has the change.
    bool rayFramePending;
    long rayReportAt;
    /// No frames for a moment after the switch: the pill's switching state reaches the screen before the frame that
    /// rebuilds the pipelines holds the UI thread.
    long holdUntil;
    /// Package files the page has read (each counted once), and the page's fetches still open.
    readonly HashSet<string> servedUrls = [];
    int pending;
    readonly bool diagnostic = Environment.GetEnvironmentVariable("THREERT_DIAGNOSTIC") == "1";
    // Input.
    readonly Dictionary<string, bool> held = new();
    float[] axes = [0, 0, 0, 0];
    bool grabbed;
    (double X, double Y)? hover;
    GameInput? raw;

    Page()
    {
        sink = (message, _) =>
        {
            var text = Marshal.PtrToStringUTF8(message);
            if (text != null) inbox.Add(text);
        };
    }

    MainWindow? Window => MainWindow.Current;

    /// The view to show for `launch`; the page starts once it has a size.
    public PlayerView Open(Launch launch)
    {
        Close();
        var about = (JsonObject)launch.Package.DeepClone();
        about["renderer"] = launch.Renderer;
        ClientFacts.Kept.Begin(launch.Title, ClientFacts.Json(), about);
        ui = DispatcherQueue.GetForCurrentThread();
        Launch = launch;
        failed = false;
        hudReady = false;
        drawable = (0, 0);
        State.Stage = "Opening";
        State.Since = moved = DateTime.UtcNow;
        State.Presented = false;
        State.Failure = null;
        State.Locked = false;
        State.RayOpen(launch.Renderer == "hybrid", RayLocks.Locked(launch.Id, RayDevice.Gpu));
        rayFramePending = false;
        holdUntil = 0;
        State.Received = 0;
        State.Drawn = false;
        State.Preparation = null;
        State.Served = 0;
        State.Expected = launch.Bytes;
        State.Reading = false;
        servedUrls.Clear();
        pending = 0;
        frames = shown = 0;
        receivedAtStart = Http.Received;
        opened = DateTime.UtcNow;
        var tick = 0;
        progress = ui.CreateTimer();
        progress.Interval = TimeSpan.FromMilliseconds(250);
        progress.Tick += (_, _) =>
        {
            var now = Http.Received - receivedAtStart;
            if (State.Received != now) { State.Received = now; moved = DateTime.UtcNow; State.Notify(); }
            else if (++tick % 4 == 0 && !State.Drawn && State.Failure == null) State.Tick();
            Watch();
        };
        progress.Start();
        resources = new Resources(launch.Scope, launch.Pins);
        Native.SetThreadExecutionState(Native.EsContinuous | Native.EsSystemRequired);
        var view = new PlayerView();
        view.Layout += LayoutChanged;
        // The box can move in the window without changing size (the bar in full screen): the HUD's window follows.
        view.LayoutUpdated += FollowLayout;
        view.PointerPressed += (_, e) => Contact("down", e);
        view.PointerMoved += (_, e) => { if (e.Pointer.IsInContact) Contact("move", e); };
        view.PointerReleased += (_, e) => Contact("up", e);
        View = view;
        if (!rendering)
        {
            CompositionTarget.Rendering += Tick;
            rendering = true;
        }
        State.Notify();
        return view;
    }

    /// Stops the page and forgets the title.
    public void Close()
    {
        Native.SetThreadExecutionState(Native.EsContinuous);
        Release(false);
        if (rendering)
        {
            CompositionTarget.Rendering -= Tick;
            rendering = false;
        }
        progress?.Stop();
        progress = null;
        // Before the stop, which waits for the frame being drawn: the person closed it, however long that takes.
        ClientFacts.Kept.End();
        if (started)
        {
            Native.threert_stop();
            Log.Write("stopped");
        }
        started = false;
        inbox.Clear();
        resources?.Close();
        resources = null;
        hud?.Dispose();
        hud = null;
        if (View is { } v)
        {
            v.LayoutUpdated -= FollowLayout;
            v.ReleaseSurface();
        }
        View = null;
        Launch = null;
        held.Clear();
    }

    // ---- Size and start ---------------------------------------------------------------

    void LayoutChanged()
    {
        PlaceHud();
        if (View is not { } view || Launch is not { } launch || failed) return;
        var box = view.Box;
        if (box.Width < 16) return;
        var cap = Preferences.Shared.Resolution(launch);
        var height = (int)Math.Min(cap, Math.Round(box.Height * view.RasterScale));
        var size = ((int)Math.Round(height * 16.0 / 9), height);
        ZoomHud();
        if (size.Item1 < 16 || size == drawable) return;
        drawable = size;
        view.SetDrawable(size.Item1, size.Item2);
        if (started) Check(Native.threert_resize(size.Item1, size.Item2, (float)(size.Item2 / PlayerView.StageHeight)));
        else Start();
    }

    static string? Asset(string name)
    {
        try { return File.ReadAllText(Path.Combine(Program.Resources, "page", name)); } catch { return null; }
    }

    bool RayTracingWanted => State.RayLocked || Preferences.Shared.RayTracing;

    void Start()
    {
        if (Launch is not { } launch || View is not { } view || started || failed || drawable.Item1 == 0) return;
        var runtime = Asset("runtime.js");
        var player = Asset("player.js");
        var pad = Asset("pad.js");
        if (runtime == null || player == null || pad == null) { Fail("ThreeRT is missing its page runtime. Reinstall the app."); return; }
        var hybrid = launch.Renderer == "hybrid";
        var needsThree = launch.Scope is Resources.Scope.Package || hybrid || launch.Renderer == "webgl" || launch.Game["rendererRequirements"] != null;
        var three = needsThree ? Asset(hybrid ? "three-hybrid.js" : "three.js") : null;
        if (needsThree && three == null) { Fail("ThreeRT is missing three.js. Reinstall the app."); return; }
        // What this PC has and the scheme the title declares for it (android/INPUT.md): the keyboard mode, so the page
        // runs as the desktop page it was written as. The library has already said when a title cannot be played
        // here; this refuses one that got past it.
        var caps = Capabilities();
        var mode = InputModel.Mode(caps, "keyboard");
        var admission = InputModel.Admit(launch.Game["input"], caps, mode);
        if (!admission.Ok) { Fail($"{launch.Title}: {admission.Reason}"); return; }
        var boot = new JsonObject
        {
            ["game"] = launch.Game.DeepClone(),
            ["url"] = launch.Url.AbsoluteUri,
            ["openLink"] = launch.OpenLink,
            ["title"] = launch.Title,
            ["resolution"] = drawable.Item2,
            ["benchmark"] = false,
            ["renderer"] = "native",
            ["adaptive"] = false,
            ["initialHeight"] = drawable.Item2,
            ["minNormalHeight"] = 324,
            ["targetFps"] = 0,
            ["quality"] = "",
            ["fixed"] = true,
            ["preset"] = "original",
            ["frameLatency"] = 2,
            ["tune"] = hybrid ? "stock" : "handheld",
            // Where the page library keeps what the title saves (its localStorage), by its library id.
            ["saves"] = new JsonObject { ["folder"] = Path.Combine(Paths.Support, "Saves"), ["game"] = launch.Id },
            ["companion"] = false,
            ["desktop"] = "windows",
            ["input"] = new JsonObject
            {
                ["capabilities"] = new JsonArray(caps.Order().Select(c => (JsonNode?)JsonValue.Create(c)).ToArray()),
                ["mode"] = mode,
                ["scheme"] = admission.Scheme,
            },
        };
        if (hybrid) boot["rayTracing"] = RayTracingWanted;
        if (diagnostic) boot["diagnostic"] = true;
        boot["client"] = ClientFacts.Json();
        boot["package"] = launch.Package.DeepClone();
        Native.threert_set_sink(sink, IntPtr.Zero);
        started = true;
        IntPtr layer;
        try { layer = view.Surface(); }
        catch (Exception e) { Fail("The game view could not get a DirectX surface: " + e.Message); return; }
        Log.Write($"start {launch.Id} {drawable.Item1}x{drawable.Item2} renderer {launch.Renderer}");
        if (!Check(Native.threert_start(layer, drawable.Item1, drawable.Item2, (float)(drawable.Item2 / PlayerView.StageHeight), boot.ToJsonString(), runtime))) return;
        // What the page's GPU is and whether it traces (Settings' capability line, the lock's adapter).
        if (!Check(Native.threert_eval(RayDevice.Probe, "gpu-probe.js"))) return;
        if (three != null && !Check(Native.threert_eval(three, hybrid ? "three-hybrid.js" : "three.js"))) return;
        if (!Check(Native.threert_eval(pad, "pad.js"))) return;
        if (!Check(Native.threert_eval(player, "player.js"))) return;
        if (!visible) Check(Native.threert_visible(0));
    }

    void Tick(object? sender, object e)
    {
        if (!started || failed) return;
        PollGamepad();
        PollHover();
        // A new loading line reaches the screen before a frame that may hold the UI thread for seconds.
        if (Building()) return;
        if (Stopwatch.GetTimestamp() < holdUntil) return;
        byte presented = 0;
        unsafe
        {
            if (!Check(Native.threert_frame(&presented))) return;
        }
        frames++;
        if (presented != 0) shown++;
        if (presented != 0 && !State.Drawn)
        {
            State.Drawn = true;
            State.Stage = "Playing";
            View?.Drawn();
            progress?.Stop();
            progress = null;
            Log.Write($"first frame {Launch?.Id} after {(DateTime.UtcNow - opened).TotalSeconds:0.0} s");
            // Revealed by the HUD's first layout, the page may have answered before it made its renderer: ask again.
            if (State.Presented) AskRayTracing();
            State.Notify();
        }
        if (presented != 0 && rayFramePending)
        {
            rayFramePending = false;
            Log.Write($"ray tracing: a frame on screen {Stopwatch.GetElapsedTime(rayReportAt).TotalMilliseconds:0} ms after the report");
            ui?.TryEnqueue(State.RayFrame);
        }
        if (diagnostic && frames % 120 == 0) Log.Write($"frames {frames} presented {shown}");
        if (presented != 0) Reveal();
    }

    /// The first frame reached the screen, or the publisher's own menu laid out in the HUD (as on Android: a page may
    /// show its CSS menu before its first WebGPU frame).
    void Reveal()
    {
        if (State.Presented) return;
        State.Presented = true;
        Log.Write($"presented {Launch?.Id}");
        AskRayTracing();
        State.Notify();
        Presented?.Invoke();
    }

    /// Tells a hybrid project's page the setting (traced when its lock holds); it answers with its report.
    void AskRayTracing()
    {
        if (Launch?.Renderer != "hybrid") return;
        var on = RayTracingWanted;
        Log.Write($"ray tracing: asking the page ({(on ? "on" : "off")})");
        Send(new JsonObject { ["type"] = "rayTracing", ["enabled"] = on });
    }

    public event Action? Presented;

    /// How long loading may stand still (no stage, file or byte) before the player says it failed, rather than
    /// leaving its spinner up: a page that never draws, a fetch that never answers. A first frame that holds the UI
    /// thread (Building) does not count: this runs on that thread, after it.
    public static readonly TimeSpan Stuck = TimeSpan.FromMinutes(3);
    DateTime opened;

    void Watch()
    {
        if (State.Drawn || failed || !started || Launch is not { } launch) return;
        if (DateTime.UtcNow - moved < Stuck) return;
        var what = State.Reading ? $"waiting for its files ({Format.Bytes(State.Served)} of {Format.Bytes(State.Expected)} read)" : State.Stage.ToLowerInvariant();
        Fail($"{launch.Title} has not drawn a first frame: it has been {what} for {Stuck.TotalMinutes:0} minutes. "
            + $"Try again, or turn ray tracing off or lower the resolution in Settings. The log is in {Log.Dir}.");
    }

    /// The loading line while the page waits on files (Building says when it works with what it has).
    void Reading(int change)
    {
        moved = DateTime.UtcNow;
        pending = Math.Max(0, pending + change);
        if (State.Drawn || Launch is not { } launch || pending == 0 || State.Reading) return;
        State.Reading = true;
        State.Stage = launch.Bytes > 0 ? "Loading the scene" : "Downloading";
        State.Notify();
    }

    /// The page has the files it asked for and works on them: its first frame compiles the shaders and builds the ray
    /// tracing structures, which holds the UI thread for seconds. Says so first.
    bool Building()
    {
        if (State.Drawn || !State.Reading || pending > 0 || Launch is not { } launch) return false;
        State.Reading = false;
        State.Stage = launch.Renderer == "hybrid" ? "Building the scene: shaders and ray tracing structures" : "Building the scene: shaders";
        moved = DateTime.UtcNow;
        State.Notify();
        return true;
    }

    /// Checks a call's result, then handles what the page posted during it. False when the page failed.
    bool Check(IntPtr error)
    {
        var text = Native.Take(error);
        Drain();
        if (text == null) return true;
        Fail(text);
        return false;
    }

    public void Fail(string reason)
    {
        if (failed) return;
        failed = true;
        PlaceHud();
        Log.Write("failed: " + reason);
        // A report the page posted just before it failed is still in the inbox.
        foreach (var m in inbox.ToArray()) if (m.StartsWith("{\"type\":\"compatibility\"")) Message(m);
        ClientFacts.Kept.Failed(reason);
        var traced = State.RayTracing != false;
        Release(false);
        resources?.Close();
        if (started) Native.threert_stop();
        started = false;
        inbox.Clear();
        if (!traced && LockAndReopen(reason)) return;
        State.Failure = reason;
        State.Notify();
    }

    /// The lock: a hybrid project that failed in a way drawing raster causes, with tracing off on a GPU that traces, is
    /// recorded for this GPU and opens again traced (docs/RAY-TRACING-SWITCH.md § Rules). Once: a traced failure shows as
    /// any other.
    bool LockAndReopen(string reason)
    {
        if (Launch is not { } launch || !State.Hybrid || State.RayLocked || !State.RayReported || !State.RayTracingAvailable || !RayLocks.RasterFault(reason)) return false;
        var gpu = RayDevice.Gpu;
        if (gpu.Length == 0 || ui == null) return false;
        RayLocks.Record(launch.Id, gpu);
        Log.Write($"{launch.Id} failed raster on {gpu}; reopening it traced");
        var id = launch.Id;
        ui.TryEnqueue(() =>
        {
            Window?.Play(id);
            if (State.RayLocked) State.RayAnnounceLock = true;
        });
        return true;
    }

    /// Opens the same title again (after a failure, or Restart).
    public void Retry()
    {
        if (Launch is { } launch) Window?.Play(launch.Id);
    }

    // ---- To and from the page ----------------------------------------------------------

    public void Send(JsonObject e)
    {
        if (!started || failed) return;
        unsafe { Check(Native.threert_event(e.ToJsonString(), null, 0)); }
    }

    void Reply(JsonObject e, byte[]? data)
    {
        if (!started || failed) return;
        unsafe
        {
            if (data == null) { Check(Native.threert_event(e.ToJsonString(), null, 0)); return; }
            // An empty body still needs a pointer: NULL means "no body".
            byte zero = 0;
            if (data.Length == 0) { Check(Native.threert_event(e.ToJsonString(), &zero, 0)); return; }
            fixed (byte* p = data) Check(Native.threert_event(e.ToJsonString(), p, (nuint)data.Length));
        }
    }

    void Drain()
    {
        while (inbox.Count > 0)
        {
            var batch = inbox.ToArray();
            inbox.Clear();
            foreach (var m in batch) Message(m);
        }
    }

    void Message(string text)
    {
        JsonObject? m;
        try { m = JsonNode.Parse(text) as JsonObject; } catch { return; }
        if (m == null || J.S(m["type"]) is not { } type) return;
        var page = Launch;
        switch (type)
        {
            case "fetch":
                if (J.I(m["id"]) is not { } id || J.S(m["url"]) is not { } url) return;
                Reading(+1);
                resources?.Fetch(id, J.S(m["method"]) ?? "GET", url, (e, data) => ui?.TryEnqueue(() =>
                {
                    if (Launch != page) return;
                    if (data != null && servedUrls.Add(url) && !State.Drawn && State.Expected > 0)
                    {
                        State.Served = Math.Min(State.Expected, State.Served + data.Length);
                        State.Notify();
                    }
                    Reading(-1);
                    Reply(e, data);
                }));
                break;
            case "abort":
                if (J.I(m["id"]) is { } abort) resources?.Abort(abort);
                break;
            case "error":
                var reason = J.S(m["message"]) ?? "The game stopped";
                ui?.TryEnqueue(() => Fail(reason));
                break;
            case "status":
                if (J.I(m["percent"]) is int percent and >= 0 and <= 100 && J.S(m["label"]) is { Length: > 0 } label)
                {
                    State.Preparation = (label[..Math.Min(label.Length, 120)], percent);
                    moved = DateTime.UtcNow;
                    State.Notify();
                }
                else if (J.S(m["message"]) is { Length: > 0 } s && !State.Reading && servedUrls.Count == 0)
                {
                    State.Stage = s.Split('·').Last().Trim();
                    moved = DateTime.UtcNow;
                    State.Notify();
                }
                break;
            case "overlay":
                ui?.TryEnqueue(() => { if (Launch == page) Overlay(text); });
                break;
            case "cursor":
                var grab = J.B(m["grab"]);
                ui?.TryEnqueue(() => { if (grab) Grab(); else Release(true); });
                break;
            case "rayTracing":
                var on = J.B(m["enabled"]);
                var available = J.B(m["available"]);
                var why = J.S(m["reason"]);
                Log.Write($"ray tracing report: {(available ? "available" : "unavailable")}, {(on ? "on" : "off")}{(why != null ? $" ({why})" : "")}");
                rayFramePending = true;
                rayReportAt = Stopwatch.GetTimestamp();
                ui?.TryEnqueue(() => { if (Launch == page) State.RayReport(on, available, why); });
                break;
            case "gpu":
                RayDevice.Report(J.S(m["name"]) ?? "", J.B(m["rayQueries"]));
                break;
            case "compatibility":
                ClientFacts.Kept.Page(m);
                break;
            case "diagnostic":
                if (diagnostic) Log.Write("diagnostic: " + text);
                break;
        }
    }

    /// The switch (the pill, Ctrl+Shift+T, Settings): one preference for every hybrid project; a running one follows it.
    public void SetRayTracing(bool on)
    {
        var prefs = Preferences.Shared;
        if (prefs.RayTracing != on) { prefs.RayTracing = on; prefs.Save(); }
        if (!started || failed || !State.Hybrid || State.RayLocked) { State.Notify(); return; }
        // Before the first report the page opens with the preference; without ray queries there is nothing to switch.
        if (State.RayReported && State.RayTracingAvailable && State.RayTracing != on)
        {
            State.RayAsk(on);
            holdUntil = Stopwatch.GetTimestamp() + Stopwatch.Frequency * 8 / 100;
        }
        Log.Write($"ray tracing: switched {(on ? "on" : "off")}");
        Send(new JsonObject { ["type"] = "rayTracing", ["enabled"] = on });
        State.Notify();
    }

    // ---- HUD: the page's CSS overlay, drawn by WebView2 (android/runtime/hud.ts) --------

    static CoreWebView2Environment? environment;
    string? hudHtml;
    HudWindow? hud;
    bool hudMaking;
    readonly HashSet<string> hudCovers = [];

    /// Hides the HUD's window while something of the app's is over the game (Settings, a notice): a window is above
    /// all XAML, and would take its clicks.
    public void CoverHud(string by, bool covered)
    {
        if (covered) hudCovers.Add(by); else hudCovers.Remove(by);
        PlaceHud();
    }

    /// The app's loading line while it shows over the game: the HUD's window stops above it.
    FrameworkElement? hudFloor;

    public void HudFloor(FrameworkElement? strip)
    {
        hudFloor = strip;
        PlaceHud();
    }

    /// The HUD's window over the game's box, shown while the game is (not failed or covered).
    void PlaceHud()
    {
        if (hud == null || View is not { } view) return;
        var box = view.Box;
        Windows.Foundation.Point at = default;
        var shown = !failed && hudCovers.Count == 0 && box.Width >= 16 && view.XamlRoot != null;
        if (shown)
            try { at = view.TransformToVisual(null).TransformPoint(new(box.X, box.Y)); }
            catch { shown = false; } // not in the window's tree (closing)
        if (!shown) { hud.Place(0, 0, 1, 1, 1, false); return; }
        var k = view.RasterScale;
        var height = (int)Math.Round(box.Height * k);
        var clip = height;
        if (hudFloor is { XamlRoot: not null, ActualHeight: > 0 } floor)
            try { clip = (int)Math.Round((floor.TransformToVisual(null).TransformPoint(default).Y - at.Y) * k); } catch { }
        hud.Place((int)Math.Round(at.X * k), (int)Math.Round(at.Y * k), (int)Math.Round(box.Width * k), height, clip, true);
    }

    void FollowLayout(object? sender, object e) => PlaceHud();

    /// The HUD's window for the test hooks' state file.
    public JsonObject? HudInfo => hud?.Info();

    async void Overlay(string raw)
    {
        if (View is not { } view || Launch is not { } launch || failed) return;
        if (hud == null)
        {
            if (hudMaking || Window is not { } window) return;
            var script = Asset("hud.js");
            if (script == null) return;
            hudMaking = true;
            hudZoom = default;
            var nonce = Guid.NewGuid().ToString("N");
            hudHtml = "<html><head><meta name='viewport' content='width=960,user-scalable=no'>"
                + $"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src https: data: blob:; style-src 'unsafe-inline' https:; font-src https: data:; script-src 'nonce-{nonce}'; base-uri 'none'\">"
                + "<style>html,body{margin:0;background:transparent}</style>"
                + $"</head><body><script nonce='{nonce}'>{script}</script></body></html>";
            HudWindow made;
            var making = Stopwatch.StartNew();
            try
            {
                environment ??= await CoreWebView2Environment.CreateWithOptionsAsync(null, Path.Combine(Paths.Support, "WebView2"), new CoreWebView2EnvironmentOptions());
                made = await HudWindow.Create(window.Hwnd, environment);
            }
            catch (Exception e)
            {
                // Without WebView2 the title still plays; its CSS menus do not show.
                Log.Write("HUD: " + e.Message);
                return;
            }
            finally { hudMaking = false; }
            if (View != view || failed) { made.Dispose(); return; }
            Log.Write($"HUD window in {making.ElapsedMilliseconds} ms");
            hud = made;
            if (grabbed) hud.Enabled = false;
            PlaceHud();
            var controller = made.Controller!;
            // Keys belong to the page (as on macOS, where the app takes them before the web view): never keep focus here.
            controller.GotFocus += (_, _) => ui?.TryEnqueue(() =>
            {
                if (hud != made) return;
                made.ReturnFocus();
                View?.Focus(FocusState.Programmatic);
            });
            controller.RasterizationScaleChanged += (_, _) => { hudZoom = default; ZoomHud(); };
            var core = controller.CoreWebView2;
            var s = core.Settings;
            s.AreDefaultContextMenusEnabled = false;
            s.AreDevToolsEnabled = diagnostic;
            s.IsZoomControlEnabled = false;
            s.AreBrowserAcceleratorKeysEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsPinchZoomEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            // hud.js talks to its host on the console, as with Android's WebView.
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                "(()=>{const log=console.log.bind(console);console.log=(m,...r)=>{if(typeof m==='string'&&m.startsWith('TRT:'))window.chrome.webview.postMessage(m.slice(4));else log(m,...r);};})();");
            core.WebMessageReceived += (_, e) =>
            {
                string text;
                try { text = e.TryGetWebMessageAsString(); } catch { return; }
                HudMessage(text);
            };
            core.NewWindowRequested += (_, e) => e.Handled = true;
            core.NavigationStarting += (_, e) => { if (hudReady || e.Uri != launch.Url.AbsoluteUri) e.Cancel = true; };
            core.NavigationCompleted += (_, e) =>
            {
                if (View != view || hud != made || !started) return;
                Log.Write(e.IsSuccess ? "HUD ready" : $"HUD navigation: {e.WebErrorStatus}");
                hudReady = true;
                ZoomHud();
                Send(new JsonObject { ["type"] = "hud-ready" });
            };
            // The HUD's document is ours, at the title's address; every request outside the title's hosts is refused.
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += (_, e) => HudRequest(core, e, launch);
            ZoomHud();
            core.Navigate(launch.Url.AbsoluteUri);
            return;
        }
        if (!hudReady || hud.Core is not { } c) return;
        try { await c.ExecuteScriptAsync($"window.applyHUD({raw})"); } catch { }
    }

    void HudRequest(CoreWebView2 core, CoreWebView2WebResourceRequestedEventArgs e, Launch launch)
    {
        var uri = e.Request.Uri;
        if (!hudReady && uri == launch.Url.AbsoluteUri && hudHtml != null)
        {
            var bytes = System.Text.Encoding.UTF8.GetBytes(hudHtml);
            var stream = new MemoryStream(bytes).AsRandomAccessStream();
            e.Response = core.Environment.CreateWebResourceResponse(stream, 200, "OK", "Content-Type: text/html; charset=utf-8");
            return;
        }
        if (uri.StartsWith("data:") || uri.StartsWith("blob:") || uri.StartsWith("about:")) return;
        var hosts = launch.Scope switch
        {
            Resources.Scope.Hosted h => new[] { h.Base.Host, "cdn.meshy.ai" },
            Resources.Scope.Package p => new[] { p.Origin.Host },
            _ => [],
        };
        if (Uri.TryCreate(uri, UriKind.Absolute, out var u) && u.Scheme == "https" && hosts.Contains(u.Host)) return;
        e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "");
    }

    void HudMessage(string text)
    {
        JsonObject? m;
        try { m = JsonNode.Parse(text) as JsonObject; } catch { return; }
        if (m == null || J.S(m["type"]) is not { } type || !new[] { "layout", "touch", "form", "hud-ready", "fonts" }.Contains(type)) return;
        // While the mouse is the game's, clicks are its buttons, not the HUD's.
        if (type == "touch" && grabbed) return;
        Send(m);
        if (type == "layout") Reveal();
    }

    (double Dsf, double Scale) hudZoom;

    /// The HUD's document is 960×540 CSS pixels whatever the box (WKWebView's pageZoom on macOS): Chromium's device
    /// metrics, as DevTools' device mode sets them, drawn at the box's pixels (deviceScaleFactor) and scaled to fit it
    /// (scale: without it the 960 emulated pixels show as 960 of the window's, 71% of a 1347-wide box at 250%).
    async void ZoomHud()
    {
        if (View is not { } view || hud?.Controller is not { } controller || controller.CoreWebView2 is not { } core) return;
        var box = view.Box;
        if (box.Width < 16) return;
        var dsf = box.Width * view.RasterScale / PlayerView.StageWidth;
        var zoom = (dsf, dsf / Math.Max(0.1, controller.RasterizationScale));
        if (Math.Abs(zoom.Item1 - hudZoom.Dsf) < 1e-4 && Math.Abs(zoom.Item2 - hudZoom.Scale) < 1e-4) return;
        hudZoom = zoom;
        var metrics = new JsonObject
        {
            ["width"] = (int)PlayerView.StageWidth, ["height"] = (int)PlayerView.StageHeight,
            ["deviceScaleFactor"] = zoom.Item1, ["scale"] = zoom.Item2, ["mobile"] = false,
        };
        try { await core.CallDevToolsProtocolMethodAsync("Emulation.setDeviceMetricsOverride", metrics.ToJsonString()); }
        catch (Exception e) { Log.Write("HUD zoom: " + e.Message); }
    }

    // ---- Keyboard, mouse and controllers -------------------------------------------------

    /// Without a HUD on top, the mouse reaches the page from the game view (with a HUD, hud.js relays it).
    void Contact(string phase, PointerRoutedEventArgs e)
    {
        if (View is not { } view || grabbed) return;
        if (phase == "down") view.Focus(FocusState.Pointer);
        var p = e.GetCurrentPoint(view).Position;
        var box = view.Box;
        Send(new JsonObject
        {
            ["type"] = "touch", ["phase"] = phase, ["id"] = 0,
            ["x"] = (p.X - box.X) * PlayerView.StageWidth / Math.Max(box.Width, 1),
            ["y"] = (p.Y - box.Y) * PlayerView.StageHeight / Math.Max(box.Height, 1),
            ["pointerType"] = "mouse", ["pressure"] = phase == "up" ? 0 : 0.5,
        });
        e.Handled = true;
    }

    /// Where the cursor is over the game, polled each frame: the HUD's web view takes the window's mouse messages.
    void PollHover()
    {
        if (View is not { } view || Window is not { } window || grabbed || !window.IsActive) { hover = null; return; }
        if (!Native.GetCursorPos(out var p) || !Native.ScreenToClient(window.Hwnd, ref p)) return;
        var scale = view.RasterScale;
        Windows.Foundation.Point at;
        try { at = view.TransformToVisual(null).Inverse.TransformPoint(new(p.X / scale, p.Y / scale)); } catch { return; }
        var box = view.Box;
        var x = (at.X - box.X) * PlayerView.StageWidth / Math.Max(box.Width, 1);
        var y = (at.Y - box.Y) * PlayerView.StageHeight / Math.Max(box.Height, 1);
        if (x < 0 || y < 0 || x > PlayerView.StageWidth || y > PlayerView.StageHeight) { hover = null; return; }
        if (hover is { } last && Math.Abs(last.X - x) < 0.01 && Math.Abs(last.Y - y) < 0.01) return;
        var (mx, my) = hover is { } h ? (x - h.X, y - h.Y) : (0, 0);
        hover = (x, y);
        Send(new JsonObject { ["type"] = "hover", ["x"] = x, ["y"] = y, ["mx"] = mx, ["my"] = my });
    }

    static int Mods() =>
        (Down(0x10) ? 1 : 0) | (Down(0x11) ? 2 : 0) | (Down(0x12) ? 4 : 0) | (Down(0x5B) || Down(0x5C) ? 8 : 0);
    static bool Down(int vk) => (Native.GetKeyState(vk) & 0x8000) != 0;

    /// A key while the player shows. True when the page took it.
    public bool Key(KeyRoutedEventArgs e, bool down)
    {
        if (!started || failed) return false;
        var status = e.KeyStatus;
        // Alt+F4 and Alt+Enter stay with Windows and the app.
        if (status.IsMenuKeyDown && (e.Key == VirtualKey.F4 || e.Key == VirtualKey.Enter)) return false;
        if (down && e.Key == VirtualKey.Escape && grabbed) { Release(true); return true; }
        var code = Keys.Code(status.ScanCode, status.IsExtendedKey, e.Key);
        if (code == null) return false;
        var repeat = down && held.ContainsKey(code);
        if (down) held[code] = true; else held.Remove(code);
        Send(new JsonObject { ["type"] = "key", ["code"] = code, ["key"] = Keys.Name(code, e.Key, status.ScanCode), ["down"] = down, ["repeat"] = repeat, ["mods"] = Mods() });
        return true;
    }

    /// The page asked for pointer lock (a click activated it): hide the cursor and keep it still.
    void Grab()
    {
        if (View is not { } view || Window is not { } window || !window.IsActive || !started || failed)
        {
            Send(new JsonObject { ["type"] = "pointerLock", ["active"] = false });
            return;
        }
        if (!grabbed)
        {
            try { raw ??= new GameInput(window.Hwnd, Motion, MouseButton, Wheel); }
            catch (Exception e) { Log.Write("raw input: " + e.Message); }
            if (raw?.Grab(true) != true)
            {
                Send(new JsonObject { ["type"] = "pointerLock", ["active"] = false });
                return;
            }
            grabbed = true;
            while (Native.ShowCursor(false) >= 0) { }
            if (hud != null) hud.Enabled = false;
        }
        State.Locked = true;
        State.Notify();
        Send(new JsonObject { ["type"] = "pointerLock", ["active"] = true });
    }

    /// A dialog opens over the game: it needs the pointer.
    public void ReleaseMouse() => Release(true);

    void Release(bool notify)
    {
        if (!grabbed) return;
        grabbed = false;
        raw?.Grab(false);
        while (Native.ShowCursor(true) < 0) { }
        if (hud != null) hud.Enabled = true;
        State.Locked = false;
        State.Notify();
        if (notify) Send(new JsonObject { ["type"] = "pointerLock", ["active"] = false });
    }

    /// The window lost the foreground: the game keeps running where it can be seen, as a browser tab does (and as on
    /// macOS), but lets go of the mouse and of every key it was holding.
    public void Active(bool active)
    {
        if (active || !started || failed) return;
        Release(true);
        foreach (var code in held.Keys.Where(k => !k.StartsWith("pad.")).OrderBy(k => k, StringComparer.Ordinal).ToList())
        {
            held.Remove(code);
            Send(new JsonObject { ["type"] = "key", ["code"] = code, ["key"] = Keys.Known(code) ?? "", ["down"] = false, ["repeat"] = false, ["mods"] = 0 });
        }
    }

    bool visible = true;

    /// Minimized or hidden: the page stops drawing, and starts again when the window shows.
    public void SetVisible(bool on)
    {
        if (on == visible) return;
        visible = on;
        if (diagnostic) Log.Write(on ? "window visible" : "window hidden");
        if (started && !failed) Check(Native.threert_visible(on ? (byte)1 : (byte)0));
    }

    void Motion(int dx, int dy)
    {
        if (grabbed) Send(new JsonObject { ["type"] = "motion", ["dx"] = dx, ["dy"] = dy });
    }

    void MouseButton(int button, bool down)
    {
        if (grabbed) Send(new JsonObject { ["type"] = "mouse", ["down"] = down, ["button"] = button });
    }

    /// The wheel over the game (raw input: the HUD's web view would take it otherwise).
    void Wheel(double dx, double dy)
    {
        if (View is not { } view || (!grabbed && hover == null)) return;
        var (x, y) = hover ?? (PlayerView.StageWidth / 2, PlayerView.StageHeight / 2);
        // A notch is 120; 40 pixels as a line on the web.
        Send(new JsonObject { ["type"] = "wheel", ["x"] = x, ["y"] = y, ["dx"] = dx / 120 * 40, ["dy"] = dy / 120 * 40 });
    }

    /// Raw input reaches the window while a page runs (the wheel), not just while the mouse is the game's.
    public void AttachInput(IntPtr hwnd)
    {
        try { raw ??= new GameInput(hwnd, Motion, MouseButton, Wheel); }
        catch (Exception e) { Log.Write("raw input: " + e.Message); }
    }

    void Button(string code, bool down)
    {
        var key = "pad." + code;
        if (held.ContainsKey(key) == down) return;
        if (down) held[key] = true; else held.Remove(key);
        Send(new JsonObject { ["type"] = "button", ["code"] = code, ["down"] = down });
    }

    /// What this PC gives a page (android/INPUT.md): the window's keys and mouse, and a connected controller's buttons
    /// and sticks (PollGamepad). Nothing it does not deliver.
    public static HashSet<string> Capabilities()
    {
        var caps = new HashSet<string> { "input.pointer", "input.text" };
        if (Windows.Gaming.Input.Gamepad.Gamepads.Count > 0) caps.UnionWith(["input.buttons", "input.analog.left", "input.analog.right"]);
        return caps;
    }

    void PollGamepad()
    {
        if (Window?.IsActive != true) return;
        var pad = Windows.Gaming.Input.Gamepad.Gamepads.FirstOrDefault();
        if (pad == null) return;
        var r = pad.GetCurrentReading();
        var b = r.Buttons;
        Button("a", b.HasFlag(Windows.Gaming.Input.GamepadButtons.A));
        Button("b", b.HasFlag(Windows.Gaming.Input.GamepadButtons.B));
        Button("x", b.HasFlag(Windows.Gaming.Input.GamepadButtons.X));
        Button("y", b.HasFlag(Windows.Gaming.Input.GamepadButtons.Y));
        Button("l1", b.HasFlag(Windows.Gaming.Input.GamepadButtons.LeftShoulder));
        Button("r1", b.HasFlag(Windows.Gaming.Input.GamepadButtons.RightShoulder));
        Button("l2", r.LeftTrigger > 0.5);
        Button("r2", r.RightTrigger > 0.5);
        Button("up", b.HasFlag(Windows.Gaming.Input.GamepadButtons.DPadUp));
        Button("down", b.HasFlag(Windows.Gaming.Input.GamepadButtons.DPadDown));
        Button("left", b.HasFlag(Windows.Gaming.Input.GamepadButtons.DPadLeft));
        Button("right", b.HasFlag(Windows.Gaming.Input.GamepadButtons.DPadRight));
        Button("start", b.HasFlag(Windows.Gaming.Input.GamepadButtons.Menu));
        Button("select", b.HasFlag(Windows.Gaming.Input.GamepadButtons.View));
        // The page's y points down the screen, as on Android.
        float[] now = [(float)r.LeftThumbstickX, -(float)r.LeftThumbstickY, (float)r.RightThumbstickX, -(float)r.RightThumbstickY];
        if (!now.Zip(axes).Any(p => Math.Abs(p.First - p.Second) > 0.01)) return;
        axes = now;
        Send(new JsonObject { ["type"] = "axis", ["lx"] = now[0], ["ly"] = now[1], ["rx"] = now[2], ["ry"] = now[3] });
    }
}

/// Windows scan codes (set 1, with the E0 prefix as "extended") → DOM KeyboardEvent.code, and KeyboardEvent.key.
public static class Keys
{
    static readonly Dictionary<uint, string> plain = new()
    {
        [0x01] = "Escape", [0x0C] = "Minus", [0x0D] = "Equal", [0x0E] = "Backspace", [0x0F] = "Tab",
        [0x1A] = "BracketLeft", [0x1B] = "BracketRight", [0x1C] = "Enter", [0x1D] = "ControlLeft",
        [0x27] = "Semicolon", [0x28] = "Quote", [0x29] = "Backquote", [0x2A] = "ShiftLeft", [0x2B] = "Backslash",
        [0x33] = "Comma", [0x34] = "Period", [0x35] = "Slash", [0x36] = "ShiftRight", [0x37] = "NumpadMultiply",
        [0x38] = "AltLeft", [0x39] = "Space", [0x3A] = "CapsLock", [0x45] = "NumLock", [0x46] = "ScrollLock",
        [0x47] = "Numpad7", [0x48] = "Numpad8", [0x49] = "Numpad9", [0x4A] = "NumpadSubtract", [0x4B] = "Numpad4",
        [0x4C] = "Numpad5", [0x4D] = "Numpad6", [0x4E] = "NumpadAdd", [0x4F] = "Numpad1", [0x50] = "Numpad2",
        [0x51] = "Numpad3", [0x52] = "Numpad0", [0x53] = "NumpadDecimal", [0x56] = "IntlBackslash", [0x57] = "F11", [0x58] = "F12",
    };
    static readonly Dictionary<uint, string> extended = new()
    {
        [0x1C] = "NumpadEnter", [0x1D] = "ControlRight", [0x35] = "NumpadDivide", [0x37] = "PrintScreen", [0x38] = "AltRight",
        [0x47] = "Home", [0x48] = "ArrowUp", [0x49] = "PageUp", [0x4B] = "ArrowLeft", [0x4D] = "ArrowRight",
        [0x4F] = "End", [0x50] = "ArrowDown", [0x51] = "PageDown", [0x52] = "Insert", [0x53] = "Delete",
        [0x5B] = "MetaLeft", [0x5C] = "MetaRight", [0x5D] = "ContextMenu",
    };

    static Keys()
    {
        var digits = "1234567890";
        for (var i = 0; i < 10; i++) plain[(uint)(0x02 + i)] = "Digit" + digits[i];
        var rows = new (uint, string)[] { (0x10, "QWERTYUIOP"), (0x1E, "ASDFGHJKL"), (0x2C, "ZXCVBNM") };
        foreach (var (start, letters) in rows)
            for (var i = 0; i < letters.Length; i++) plain[start + (uint)i] = "Key" + letters[i];
        for (var i = 0; i < 10; i++) plain[(uint)(0x3B + i)] = "F" + (i + 1);
    }

    public static string? Code(uint scan, bool isExtended, VirtualKey vk)
    {
        // Pause comes as NumLock with Ctrl; the Windows keys report extended scan codes.
        if (vk == VirtualKey.Pause) return "Pause";
        if (vk == VirtualKey.LeftWindows) return "MetaLeft";
        if (vk == VirtualKey.RightWindows) return "MetaRight";
        return (isExtended ? extended : plain).TryGetValue(scan, out var c) ? c : null;
    }

    static readonly Dictionary<string, string> names = new()
    {
        ["Enter"] = "Enter", ["NumpadEnter"] = "Enter", ["Tab"] = "Tab", ["Space"] = " ", ["Backspace"] = "Backspace", ["Escape"] = "Escape",
        ["Delete"] = "Delete", ["Insert"] = "Insert", ["Home"] = "Home", ["End"] = "End", ["PageUp"] = "PageUp", ["PageDown"] = "PageDown",
        ["ArrowLeft"] = "ArrowLeft", ["ArrowRight"] = "ArrowRight", ["ArrowDown"] = "ArrowDown", ["ArrowUp"] = "ArrowUp",
        ["ShiftLeft"] = "Shift", ["ShiftRight"] = "Shift", ["ControlLeft"] = "Control", ["ControlRight"] = "Control",
        ["AltLeft"] = "Alt", ["AltRight"] = "Alt", ["MetaLeft"] = "Meta", ["MetaRight"] = "Meta", ["CapsLock"] = "CapsLock",
        ["NumLock"] = "NumLock", ["ScrollLock"] = "ScrollLock", ["Pause"] = "Pause", ["PrintScreen"] = "PrintScreen", ["ContextMenu"] = "ContextMenu",
    };

    /// KeyboardEvent.key: the character the layout types, or the key's name.
    /// The key's name when it has one that does not depend on the layout (Enter, Shift, ArrowLeft…).
    public static string? Known(string code) => names.TryGetValue(code, out var n) ? n : null;

    public static string Name(string code, VirtualKey vk, uint scan)
    {
        if (names.TryGetValue(code, out var n)) return n;
        if (code.StartsWith('F') && code.Length <= 3 && int.TryParse(code[1..], out _)) return code;
        var state = new byte[256];
        if (!Native.GetKeyboardState(state)) return "Unidentified";
        // Ctrl changes what ToUnicode gives (control characters): the key's character without it.
        state[0x11] = state[0xA2] = state[0xA3] = 0;
        var buffer = new char[8];
        // Flag 4: do not change the keyboard's dead-key state.
        var count = Native.ToUnicodeEx((uint)vk, scan, state, buffer, buffer.Length, 4, Native.GetKeyboardLayout(0));
        if (count <= 0) return "Unidentified";
        var text = new string(buffer, 0, count);
        return text.All(c => c >= 0x20) ? text : "Unidentified";
    }
}

/// Raw mouse input (WM_INPUT): a first-person game turns without the cursor reaching an edge; the buttons and the
/// wheel while the cursor is pinned (or over the HUD's web view, which would take them).
internal sealed class GameInput : IDisposable
{
    readonly IntPtr hwnd;
    readonly SubclassProc callback;
    readonly Action<int, int> look;
    readonly Action<int, bool> button;
    readonly Action<double, double> wheel;
    bool grabbed;

    public GameInput(IntPtr window, Action<int, int> move, Action<int, bool> press, Action<double, double> scroll)
    {
        hwnd = window; look = move; button = press; wheel = scroll; callback = Message;
        if (!SetWindowSubclass(hwnd, callback, 0x335254, UIntPtr.Zero)) throw new InvalidOperationException("Could not attach Windows game input.");
        var devices = new[] { new RawDevice { Page = 1, Usage = 2, Target = hwnd } };
        if (!RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf<RawDevice>()))
        {
            RemoveWindowSubclass(hwnd, callback, 0x335254);
            throw new InvalidOperationException("Raw mouse input is unavailable.");
        }
    }

    public bool Grab(bool on)
    {
        if (on && Native.GetForegroundWindow() != hwnd) return false;
        if (on == grabbed) return grabbed;
        if (on)
        {
            GetClientRect(hwnd, out var rect);
            var point = new Native.POINT { X = (rect.Right - rect.Left) / 2, Y = (rect.Bottom - rect.Top) / 2 };
            Native.ClientToScreen(hwnd, ref point);
            Native.SetCursorPos(point.X, point.Y);
            var pin = new Native.RECT { Left = point.X, Top = point.Y, Right = point.X + 1, Bottom = point.Y + 1 };
            if (!ClipCursor(ref pin)) return false;
        }
        else ClipCursor(IntPtr.Zero);
        grabbed = on;
        return grabbed;
    }

    IntPtr Message(IntPtr window, uint message, UIntPtr wp, IntPtr lp, UIntPtr id, UIntPtr data)
    {
        if (message == 0x00ff)
        {
            uint size = 0;
            var header = (uint)Marshal.SizeOf<RawHeader>();
            if (GetRawInputData(lp, 0x10000003, IntPtr.Zero, ref size, header) == 0 && size >= header + 24 && size <= 4096)
            {
                var memory = Marshal.AllocHGlobal((int)size);
                try
                {
                    if (GetRawInputData(lp, 0x10000003, memory, ref size, header) == size)
                    {
                        var h = Marshal.PtrToStructure<RawHeader>(memory);
                        var mouse = Marshal.PtrToStructure<RawMouse>(memory + (int)header);
                        if (h.Type == 0) Mouse(mouse);
                    }
                }
                finally { Marshal.FreeHGlobal(memory); }
            }
        }
        return DefSubclassProc(window, message, wp, lp);
    }

    void Mouse(RawMouse m)
    {
        if (grabbed && (m.Flags & 1) == 0 && (m.X != 0 || m.Y != 0)) look(m.X, m.Y);
        var f = m.ButtonFlags;
        if (grabbed)
        {
            // DOM buttons: 0 main, 1 middle, 2 secondary.
            if ((f & 0x01) != 0) button(0, true);
            if ((f & 0x02) != 0) button(0, false);
            if ((f & 0x04) != 0) button(2, true);
            if ((f & 0x08) != 0) button(2, false);
            if ((f & 0x10) != 0) button(1, true);
            if ((f & 0x20) != 0) button(1, false);
        }
        // Wheel up is positive here and negative as a DOM deltaY.
        if ((f & 0x400) != 0) wheel(0, -m.ButtonData);
        if ((f & 0x800) != 0) wheel(m.ButtonData, 0);
    }

    public void Dispose()
    {
        Grab(false);
        RemoveWindowSubclass(hwnd, callback, 0x335254);
    }

    [StructLayout(LayoutKind.Sequential)] struct RawDevice { public ushort Page, Usage; public uint Flags; public IntPtr Target; }
    [StructLayout(LayoutKind.Sequential)] struct RawHeader { public uint Type, Size; public IntPtr Device; public UIntPtr Param; }
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct RawMouse
    {
        [FieldOffset(0)] public ushort Flags;
        [FieldOffset(4)] public ushort ButtonFlags;
        [FieldOffset(6)] public short ButtonData;
        [FieldOffset(12)] public int X;
        [FieldOffset(16)] public int Y;
    }
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] delegate IntPtr SubclassProc(IntPtr h, uint m, UIntPtr w, IntPtr l, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll")] static extern bool SetWindowSubclass(IntPtr h, SubclassProc f, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll")] static extern bool RemoveWindowSubclass(IntPtr h, SubclassProc f, UIntPtr id);
    [DllImport("comctl32.dll")] static extern IntPtr DefSubclassProc(IntPtr h, uint m, UIntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RawDevice[] devices, uint count, uint size);
    [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr raw, uint command, IntPtr data, ref uint size, uint header);
    [DllImport("user32.dll")] static extern bool ClipCursor(ref Native.RECT rect);
    [DllImport("user32.dll")] static extern bool ClipCursor(IntPtr rect);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Native.RECT rect);
}

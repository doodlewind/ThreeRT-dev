// The ray tracing switch (docs/RAY-TRACING-SWITCH.md) on Windows: one state with six cases, the same words and rules as
// every client. The state (PlayerState's ray part), the GPU's capability, the lock records, and the pieces MainWindow
// places: the pill at the bar's right end (a tooltip explains it; a click toggles it, or explains why it can't), the
// notice over the picture, the lamp. macos/ThreeRT/RayTracing.swift is the same for macOS and iPhone.
//
//   page → shell   {type:"rayTracing", enabled, available, reason?} after every change and once after the first frame
//   shell → page   {type:"rayTracing", enabled}
using System.Text.RegularExpressions;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.UI.Xaml.Shapes;

namespace ThreeRT;

/// What the switch shows for the open title (PlayerState.Switch); null when it is not a hybrid project (no switch).
public enum RaySwitch
{
    /// Before the page's first report: the preference, dimmed.
    WaitingOn, WaitingOff,
    On, Off,
    /// Asked, not yet in the picture (the page rebuilds its pipelines: up to a second or two). Not switchable.
    SwitchingOn, SwitchingOff,
    /// The GPU has no ray queries: the project is drawn raster.
    NoHardware,
    /// This project can't draw raster on this GPU (RayLocks): tracing stays on.
    LockedOn,
}

public static class RaySwitches
{
    public static bool Lit(this RaySwitch s) => s is RaySwitch.On or RaySwitch.LockedOn or RaySwitch.WaitingOn or RaySwitch.SwitchingOn;
    /// One click turns it over (before the first report it changes the preference the page opens with).
    public static bool Toggles(this RaySwitch s) => s is RaySwitch.On or RaySwitch.Off or RaySwitch.WaitingOn or RaySwitch.WaitingOff;
    public static string Compact(this RaySwitch s) => s == RaySwitch.NoHardware ? "Raster" : s.Lit() ? "RT On" : "RT Off";
    public static bool Dimmed(this RaySwitch s) => s is RaySwitch.WaitingOn or RaySwitch.WaitingOff;
    public static bool Pulsing(this RaySwitch s) => s is RaySwitch.SwitchingOn or RaySwitch.SwitchingOff;

    /// Why it can't be switched.
    public static string? Reason(this RaySwitch s) => s switch
    {
        RaySwitch.NoHardware => RayWords.NoHardware,
        RaySwitch.LockedOn => RayWords.Locked,
        _ => null,
    };

    /// For the test hooks' state file (Hooks.cs), as on macOS.
    public static string Name(this RaySwitch s) => s switch
    {
        RaySwitch.WaitingOn => "waiting-on",
        RaySwitch.WaitingOff => "waiting-off",
        RaySwitch.On => "on",
        RaySwitch.Off => "off",
        RaySwitch.SwitchingOn => "switching-on",
        RaySwitch.SwitchingOff => "switching-off",
        RaySwitch.NoHardware => "no-hardware",
        _ => "locked-on",
    };

    /// For Narrator.
    public static string Spoken(this RaySwitch s) => s switch
    {
        RaySwitch.WaitingOn => "Ray tracing on when the project starts",
        RaySwitch.WaitingOff => "Ray tracing off when the project starts",
        RaySwitch.On => "Ray tracing on",
        RaySwitch.Off => "Ray tracing off",
        RaySwitch.SwitchingOn => "Turning ray tracing on",
        RaySwitch.SwitchingOff => "Turning ray tracing off",
        RaySwitch.NoHardware => "Drawn raster",
        _ => "Ray tracing on, locked",
    };
}

/// The words (docs/RAY-TRACING-SWITCH.md § Words).
public static class RayWords
{
    public const string Name = "Ray tracing";
    public const string Setting = "Traced shadows, reflections and bounce light in projects that support it. Off draws them the ordinary way: faster, flatter.";
    public const string Explainer = "Ray tracing on: shadows, reflections and bounce light are traced by the GPU. Off: the same scene drawn the ordinary way, faster and flatter.";
    public const string NoHardware = "This GPU has no ray tracing hardware, so this project is drawn raster.";
    public const string Locked = "This GPU can't draw this project without ray tracing.";
    /// Before any page has said what its GPU can do.
    public const string Unknown = "Whether this GPU traces rays shows here once a project has run. Tracing needs DirectX 12 ray queries (NVIDIA RTX, AMD RX 6000 or later, Intel Arc).";

    public static string Capability(string gpu, bool traces) =>
        traces ? $"This GPU traces rays ({(gpu.Length == 0 ? "its name unknown" : gpu)})" : "This GPU has no ray tracing hardware: projects draw raster.";
}

/// The line over the picture after a change: 1.5 s (the lock's longer, it is read once).
public enum RayNotice { On, Off, Locked }

public static class RayNotices
{
    public static string Text(this RayNotice n) => n switch
    {
        RayNotice.On => "Ray tracing on",
        RayNotice.Off => "Ray tracing off · drawn raster",
        _ => "This GPU can't draw this project without ray tracing, so it stays on.",
    };
    public static bool Lit(this RayNotice n) => n != RayNotice.Off;
    public static double Seconds(this RayNotice n) => n == RayNotice.Locked ? 4 : 1.5;
}

// ---------------------------------------------------------------------------------------------- the state

/// The player's ray tracing, on the UI thread as the rest of PlayerState.
public sealed partial class PlayerState
{
    public bool Hybrid;
    /// The page has reported once since the title opened.
    public bool RayReported;
    /// Whether the page traces: null until it reports, and when its GPU has no ray queries.
    public bool? RayTracing;
    public bool RayTracingAvailable;
    /// Why the page can't trace ("hardware"), from its report.
    public string? RayReason;
    /// What the switch asked for while the page switches.
    public bool? RayAsked;
    public bool RayLocked;
    public RayNotice? Notice;
    /// Reopened traced by the lock: say so over the first frame.
    public bool RayAnnounceLock;
    bool rayAnswered;
    int rayAskToken, rayNoticeToken;

    /// The switch for the open title, with the device's preference for before the first report.
    public RaySwitch? Switch(bool preference)
    {
        if (!Hybrid) return null;
        if (RayLocked) return RaySwitch.LockedOn;
        if (RayAsked is { } asked) return asked ? RaySwitch.SwitchingOn : RaySwitch.SwitchingOff;
        if (!RayReported) return preference ? RaySwitch.WaitingOn : RaySwitch.WaitingOff;
        return RayTracingAvailable ? (RayTracing == true ? RaySwitch.On : RaySwitch.Off) : RaySwitch.NoHardware;
    }

    /// A title opens: nothing reported yet.
    public void RayOpen(bool hybrid, bool locked)
    {
        Hybrid = hybrid;
        RayReported = false;
        RayTracing = null;
        RayTracingAvailable = false;
        RayReason = null;
        RayAsked = null;
        rayAnswered = false;
        rayAskToken++;
        RayLocked = hybrid && locked;
        RayAnnounceLock = false;
        rayNoticeToken++;
        Notice = null;
    }

    /// The page's report. Only one that has what the switch asked for answers it: an earlier report still on its way
    /// (the first frame's, say) must not settle a newer switch. A change nobody asked for (the page's own) shows the
    /// notice too.
    public void RayReport(bool enabled, bool available, string? reason)
    {
        bool? before = RayReported && RayTracingAvailable ? RayTracing : null;
        RayReported = true;
        RayTracingAvailable = available;
        RayTracing = available ? enabled : null;
        RayReason = available ? null : reason ?? "hardware";
        if (RayAsked is { } asked)
        {
            if (!available || enabled == asked) rayAnswered = true;
        }
        else if (before is { } was && available && was != enabled) Show(enabled ? RayNotice.On : RayNotice.Off);
        // Over the picture: the first frame's report, not the HUD's earlier one.
        if (RayAnnounceLock && Drawn)
        {
            RayAnnounceLock = false;
            Show(RayNotice.Locked);
        }
        Notify();
    }

    /// The switch was used while the page runs: the lamp pulses until a frame after the page's answer reaches the
    /// screen (the answer comes at once; the rebuilt pipelines take the next frame), or for 8 s at most.
    public void RayAsk(bool on)
    {
        RayAsked = on;
        rayAnswered = false;
        var token = ++rayAskToken;
        After(8, () =>
        {
            if (rayAskToken != token || RayAsked == null) return;
            RaySettle();
            Notify();
        });
        Notify();
    }

    /// A frame reached the screen after a report.
    public void RayFrame()
    {
        if (RayAsked == null || !rayAnswered) return;
        RaySettle();
        Notify();
    }

    void RaySettle()
    {
        RayAsked = null;
        rayAnswered = false;
        if (RayReported && RayTracingAvailable && RayTracing is { } on) Show(on ? RayNotice.On : RayNotice.Off);
    }

    public void Show(RayNotice n)
    {
        Notice = n;
        var token = ++rayNoticeToken;
        After(n.Seconds(), () =>
        {
            if (rayNoticeToken != token) return;
            Notice = null;
            Notify();
        });
    }

    /// Timers held until they fire: one nothing refers to can be collected before it does.
    static readonly HashSet<DispatcherQueueTimer> timers = [];

    static void After(double seconds, Action action)
    {
        if (DispatcherQueue.GetForCurrentThread() is not { } queue) return;
        var timer = queue.CreateTimer();
        timer.Interval = TimeSpan.FromSeconds(seconds);
        timer.IsRepeating = false;
        timers.Add(timer);
        timer.Tick += (t, _) =>
        {
            timers.Remove(t);
            action();
        };
        timer.Start();
    }
}

/// What this PC's GPU can do, for Settings' capability line: what the last page's WebGPU device opened with
/// (RayDevice.Probe, kept in settings.json), since Windows can't say whether DirectX 12 ray queries work without one.
public static class RayDevice
{
    public static string Gpu => Preferences.Shared.Gpu ?? "";
    public static bool? Traces => Preferences.Shared.GpuRayQueries;

    /// The page's answer to the probe.
    public static void Report(string name, bool rayQueries)
    {
        var p = Preferences.Shared;
        if ((name.Length == 0 || p.Gpu == name) && p.GpuRayQueries == rayQueries) return;
        if (name.Length > 0) p.Gpu = name;
        p.GpuRayQueries = rayQueries;
        p.Save();
    }

    public static string Line => Traces is { } traces ? RayWords.Capability(Gpu, traces) : RayWords.Unknown;

    /// Evaluated in the page right after it starts: the WebGPU adapter's name and whether the device has ray queries
    /// (webgpu/src/js.rs installs createRayScene only then), as {type:"gpu", name, rayQueries}.
    public const string Probe =
        "(()=>{try{const g=globalThis.__native&&globalThis.__native.gpu;let name='';try{name=JSON.parse(g&&g.info?g.info():'null')?.info?.device??'';}catch(e){}"
        + "globalThis.__androidPost(JSON.stringify({type:'gpu',name,rayQueries:!!g&&typeof g.createRayScene==='function'}));}catch(e){}})();";
}

/// Hybrid projects that failed raster on a GPU: {version, projects: {id: adapter name}} in settings.json (RayLocks).
public sealed class RasterBroken
{
    public string Version { get; set; } = "";
    public Dictionary<string, string> Projects { get; set; } = new();
}

/// The lock (docs/RAY-TRACING-SWITCH.md § Rules): a project that lost the device, or failed to build its raster
/// pipelines, with tracing off on this GPU opens traced and its switch stays on. A new client version starts with none
/// (a fixed driver or engine gets another try).
public static class RayLocks
{
    static Dictionary<string, string> Records() =>
        Preferences.Shared.RasterBroken is { } r && r.Version == Program.Version ? r.Projects : new();

    public static bool Locked(string id, string gpu) => gpu.Length > 0 && Records().TryGetValue(id, out var g) && g == gpu;

    public static void Record(string id, string gpu)
    {
        var records = Records();
        records[id] = gpu;
        Preferences.Shared.RasterBroken = new RasterBroken { Version = Program.Version, Projects = records };
        Preferences.Shared.Save();
    }

    /// A failure that drawing raster can cause: the device lost, or a pipeline or shader that didn't build.
    public static bool RasterFault(string reason) =>
        Regex.IsMatch(reason, @"device (was |is )?lost|lost the device|devicelost|pipeline|shader|wgsl|naga", RegexOptions.IgnoreCase);
}

// ---------------------------------------------------------------------------------------------- the pieces

/// The lamp: tungsten with a glow when the light is traced, dark when not; it eases between them, and breathes while
/// the page switches (in tungsten whichever way it goes: the light is being worked on).
public sealed class RayLamp
{
    public readonly Grid Root;
    readonly Grid light;
    readonly Storyboard breath = new();
    bool breathing;

    public RayLamp(bool lit = false, double size = 7)
    {
        var glow = new Ellipse
        {
            Width = size * 2.2, Height = size * 2.2, Margin = new Thickness(-size * 0.6),
            Fill = new RadialGradientBrush
            {
                GradientStops =
                {
                    new GradientStop { Color = Ink.C(0xffb454, 0.55), Offset = 0 },
                    new GradientStop { Color = Ink.C(0xffb454, 0), Offset = 1 },
                },
            },
        };
        light = new Grid { Opacity = lit ? 1 : 0, OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(350) } };
        light.Children.Add(glow);
        light.Children.Add(new Ellipse { Width = size, Height = size, Fill = Ink.Tungsten });
        Root = new Grid { Width = size, Height = size, VerticalAlignment = VerticalAlignment.Center, IsHitTestVisible = false };
        Root.Children.Add(new Ellipse { Width = size, Height = size, Fill = Ink.Faint });
        Root.Children.Add(light);
        var a = new DoubleAnimation
        {
            From = 1, To = 0.2, Duration = new Duration(TimeSpan.FromMilliseconds(500)),
            AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever,
            EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut },
        };
        Storyboard.SetTarget(a, Root);
        Storyboard.SetTargetProperty(a, "Opacity");
        breath.Children.Add(a);
        // It breathes while it is on screen (a tooltip's copy is made before it shows).
        Root.Loaded += (_, _) => { if (breathing) breath.Begin(); };
        Root.Unloaded += (_, _) => breath.Stop();
    }

    public void Set(bool lit, bool pulsing = false)
    {
        light.Opacity = lit || pulsing ? 1 : 0;
        if (pulsing == breathing) return;
        breathing = pulsing;
        if (!pulsing) breath.Stop();
        else if (Root.IsLoaded) breath.Begin();
    }
}

public static class RayPieces
{
    /// The explainer: what the switch does, and why it can't be switched when it can't (the pill's tooltip, and its
    /// flyout when a click can't switch).
    public static FrameworkElement Explainer(RaySwitch s, string? shortcut)
    {
        var lamp = new RayLamp(s.Lit() && s != RaySwitch.NoHardware);
        lamp.Set(s.Lit() && s != RaySwitch.NoHardware, s.Pulsing());
        var head = new Grid { ColumnSpacing = 8 };
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.Children.Add(lamp.Root);
        head.Children.Add(UI.Text(RayWords.Name, 14, true).At(1));
        if (shortcut != null && s.Toggles())
        {
            var key = UI.Text(shortcut, 11, false, Ink.Mute, mono: true);
            key.VerticalAlignment = VerticalAlignment.Center;
            head.Children.Add(key.At(2));
        }
        var stack = UI.V(8, head);
        if (s.Reason() is { } reason) stack.Children.Add(UI.Caption(reason, s == RaySwitch.NoHardware ? Ink.Bone2 : Filament, 4));
        stack.Children.Add(UI.Caption(RayWords.Explainer, Ink.Mute, 4));
        stack.Width = 280;
        return stack;
    }

    /// The notice's face: the lamp and the words.
    public static FrameworkElement NoticeFace(RayNotice n)
    {
        var text = UI.Text(n.Text(), 13, true, n.Lit() ? Filament : Ink.Bone, lines: 2);
        text.TextAlignment = TextAlignment.Center;
        text.VerticalAlignment = VerticalAlignment.Center;
        var row = UI.H(8, new RayLamp(n.Lit()).Root, text);
        row.VerticalAlignment = VerticalAlignment.Center;
        return row;
    }

    /// Settings' capability line: the lamp and what this PC's GPU can do.
    public static FrameworkElement Capability()
    {
        var line = UI.Caption(RayDevice.Line, null, 3);
        var lamp = new RayLamp(RayDevice.Traces == true, 6);
        lamp.Root.VerticalAlignment = VerticalAlignment.Top;
        lamp.Root.Margin = new Thickness(0, 5, 0, 0);
        var g = new Grid { ColumnSpacing = 8 };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.Children.Add(lamp.Root);
        g.Children.Add(line.At(1));
        return g;
    }

    /// Light on bone: the words beside a lit lamp.
    public static readonly SolidColorBrush Filament = new(Ink.C(0xffebc4));

    public static Style Card(Type type) => new(type)
    {
        Setters =
        {
            new Setter(Control.BackgroundProperty, Ink.Raised),
            new Setter(Control.BorderBrushProperty, Ink.Line),
            new Setter(Control.BorderThicknessProperty, new Thickness(1)),
            new Setter(Control.PaddingProperty, new Thickness(14)),
            new Setter(Control.CornerRadiusProperty, new CornerRadius(Ink.Radius.Card)),
            new Setter(FrameworkElement.MaxWidthProperty, 340.0),
        },
    };
}

/// The player's pill at the bar's right end: the lamp and `RT On` / `RT Off` / `Raster` (with ⓘ), a lock when it is
/// held on; 28 tall with inset corners like the bar's other controls. Kept while the title plays and updated in place
/// (Show), so the lamp eases and breathes.
public sealed class RayPill
{
    public const string Shortcut = "Ctrl+Shift+T";
    public readonly Button Root;
    readonly Border face;
    readonly RayLamp lamp = new();
    readonly FontIcon info = UI.Icon("", 11);
    readonly FontIcon padlock = UI.Icon("", 9, new SolidColorBrush(Ink.C(0xffb454, 0.8)));
    readonly TextBlock label = UI.Text("", 13);
    readonly ToolTip tip = new() { Style = RayPieces.Card(typeof(ToolTip)) };
    RaySwitch? shown;
    bool hover;

    public RayPill()
    {
        info.VerticalAlignment = padlock.VerticalAlignment = VerticalAlignment.Center;
        label.TextTrimming = TextTrimming.None;
        label.VerticalAlignment = VerticalAlignment.Center;
        var mark = UI.H(4, lamp.Root, info, padlock);
        mark.VerticalAlignment = VerticalAlignment.Center;
        face = new Border
        {
            Child = UI.H(6, mark, label),
            Height = 28,
            Padding = new Thickness(10, 0, 10, 0),
            CornerRadius = new CornerRadius(Ink.Radius.Inset),
            BorderThickness = new Thickness(1),
            BackgroundTransition = new BrushTransition { Duration = TimeSpan.FromMilliseconds(300) },
        };
        Root = new Button
        {
            Content = face,
            Padding = new Thickness(0),
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(Ink.Radius.Inset),
            VerticalAlignment = VerticalAlignment.Center,
            // A click leaves the keys with the game.
            AllowFocusOnInteraction = false,
            Visibility = Visibility.Collapsed,
        };
        foreach (var k in new[] { "ButtonBackground", "ButtonBorderBrush" })
            foreach (var s in new[] { "", "PointerOver", "Pressed", "Disabled" }) Root.Resources[k + s] = Ink.Clear;
        ToolTipService.SetToolTip(Root, tip);
        ToolTipService.SetPlacement(Root, PlacementMode.Bottom);
        Root.PointerEntered += (_, _) => { hover = true; Paint(); };
        Root.PointerExited += (_, _) => { hover = false; Paint(); };
        Root.PointerCanceled += (_, _) => { hover = false; Paint(); };
        Root.Click += (_, _) =>
        {
            if (shown is not { } s) return;
            if (s.Toggles()) Page.Shared.SetRayTracing(!s.Lit());
            else Explain();
        };
    }

    /// What the pill says, for the test hooks' state file.
    public string? Text => Root.Visibility == Visibility.Visible ? label.Text : null;

    /// The switch now; null hides the pill (not a hybrid project).
    public void Show(RaySwitch? s)
    {
        if (s == shown) return;
        shown = s;
        Root.Visibility = s == null ? Visibility.Collapsed : Visibility.Visible;
        if (s is not { } now) return;
        var lit = now.Lit() && now != RaySwitch.NoHardware;
        lamp.Root.Visibility = now == RaySwitch.NoHardware ? Visibility.Collapsed : Visibility.Visible;
        lamp.Set(lit, now.Pulsing());
        info.Visibility = now == RaySwitch.NoHardware ? Visibility.Visible : Visibility.Collapsed;
        padlock.Visibility = now == RaySwitch.LockedOn ? Visibility.Visible : Visibility.Collapsed;
        // Set afresh on every change: on the hosted runner (WARP) the label kept from the waiting state was drawn with
        // the loading line's words ("606 M") once that line went; a label whose text changed was always right.
        label.Text = "";
        label.Text = now.Compact();
        label.FontWeight = lit ? Microsoft.UI.Text.FontWeights.SemiBold : Microsoft.UI.Text.FontWeights.Normal;
        face.Opacity = now.Dimmed() ? 0.55 : 1;
        tip.Content = RayPieces.Explainer(now, Shortcut);
        AutomationProperties.SetName(Root, now.Spoken());
        AutomationProperties.SetHelpText(Root, now.Toggles() ? $"Turns ray tracing {(now.Lit() ? "off" : "on")} ({Shortcut})" : now.Reason() ?? RayWords.Explainer);
        Paint();
    }

    void Paint()
    {
        if (shown is not { } s) return;
        var lit = s.Lit() && s != RaySwitch.NoHardware;
        var ink = s == RaySwitch.NoHardware ? Ink.Mute : lit ? RayPieces.Filament : Ink.Bone2;
        label.Foreground = ink;
        info.Foreground = ink;
        face.Background = new SolidColorBrush(s == RaySwitch.NoHardware ? Ink.C(0xece8e1, hover ? 0.06 : 0.03)
            : lit ? Ink.C(0xffb454, hover ? 0.18 : 0.11) : Ink.C(0xece8e1, hover ? 0.08 : 0.04));
        face.BorderBrush = lit ? new SolidColorBrush(Ink.C(0xffb454, 0.35)) : Ink.Line;
    }

    /// Why it can't be switched (a click, or the shortcut, when it can't).
    public void Explain()
    {
        if (shown is not { } s || Root.XamlRoot == null) return;
        tip.IsOpen = false;
        var flyout = new Flyout
        {
            Content = RayPieces.Explainer(s, Shortcut),
            Placement = FlyoutPlacementMode.BottomEdgeAlignedRight,
            FlyoutPresenterStyle = RayPieces.Card(typeof(FlyoutPresenter)),
            // Its own window, over the HUD's (HudWindow.cs) where it reaches the picture.
            ShouldConstrainToRootBounds = false,
        };
        flyout.ShowAt(Root);
    }
}

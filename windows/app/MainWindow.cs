// The app's one window: its own bar (48 tall, with Windows' caption buttons at its right) over the library, a title's
// page or the player. The bar is the drag region except where its controls are (InputNonClientPointerSource
// passthrough regions, kept in step with the layout). macos/ThreeRT/App.swift is the same app on macOS.
//
// Links: threert://github.com/<owner>/<repo> adds a GitHub project and shows it.
using System.Text.Json.Nodes;
using Microsoft.UI;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Windows.System;

namespace ThreeRT;

public enum ScreenKind { Library, Detail, Player }

public sealed class MainWindow : Window
{
    public static new MainWindow? Current;
    public const double BarHeight = 48;

    public ScreenKind Screen { get; private set; } = ScreenKind.Library;
    /// The title or project the screen is about.
    public string ScreenId { get; private set; } = "";
    /// Where the player came from, to go back to.
    (ScreenKind, string) returnTo = (ScreenKind.Library, "");
    public string? NoticeText { get; private set; }
    public bool IsActive { get; private set; }
    public bool Playing => Screen == ScreenKind.Player;

    readonly Grid root = new() { Background = Ink.Bg };
    readonly Grid bar = new() { Height = BarHeight, Background = Ink.Bg };
    readonly Grid content = new();
    readonly LibraryView library;
    readonly Grid detailHost = new() { Visibility = Visibility.Collapsed };
    readonly Grid playerHost = new() { Visibility = Visibility.Collapsed, Background = new SolidColorBrush(Colors.Black) };
    readonly Grid overlay = new();
    // An attached swap chain can be opaque black before the first Present. Keep the poster above it,
    // but below the HUD's child window, so an early CSS menu remains visible and interactive.
    readonly Grid loadingPoster = new() { IsHitTestVisible = false };
    internal bool LoadingPosterVisible => Playing && loadingPoster.Children.Count != 0;
    readonly Grid noticeHost = new() { VerticalAlignment = VerticalAlignment.Bottom, HorizontalAlignment = HorizontalAlignment.Center, MaxWidth = 560, Margin = new Thickness(20) };
    /// The ray tracing notice over the picture's top centre after a change (RayTracing.cs).
    readonly Border rayNotice = new()
    {
        VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center,
        Margin = new Thickness(20, 14, 20, 0), MinHeight = 34, MaxWidth = 520, Padding = new Thickness(14, 6, 14, 6),
        CornerRadius = new CornerRadius(17), BorderThickness = new Thickness(1), Background = new SolidColorBrush(Ink.C(0x060709, 0.82)),
        IsHitTestVisible = false, Opacity = 0, OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(220) },
    };
    RayNotice? noticeShown;
    /// The player bar's pieces that follow the page: the mouse line and the ray tracing pill.
    TextBlock? escCaption;
    RayPill? rayPill;
    /// What the pill says (test hooks).
    public string? RayPillText => rayPill?.Text;
    readonly List<FrameworkElement> interactive = [];
    bool closing;

    public MainWindow()
    {
        Current = this;
        Title = "ThreeRT";
        Library.Shared.Load();
        library = new LibraryView(this);

        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(BarHeight) });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1) });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.Children.Add(bar);
        root.Children.Add(new Border { Background = Ink.Hairline }.At(0, 1));
        content.Children.Add(library.Root);
        content.Children.Add(detailHost);
        content.Children.Add(playerHost);
        content.Children.Add(noticeHost);
        root.Children.Add(content.At(0, 2));
        Content = root;

        SetUpWindow();
        RebuildBar();
        Library.Shared.Changed += () =>
        {
            if (Screen == ScreenKind.Library) library.Refresh();
            if (Screen == ScreenKind.Detail) ShowDetail();
        };
        Page.Shared.State.Changed += () =>
        {
            if (!Playing) return;
            UpdateBar();
            RebuildOverlay();
            UpdateNotice();
        };
        Page.Shared.State.Ticked += () => { if (Playing && stageLine != null) stageLine.Text = Page.Shared.State.Line; };
        root.AddHandler(UIElement.PreviewKeyDownEvent, new KeyEventHandler((_, e) => Key(e, true)), true);
        root.AddHandler(UIElement.PreviewKeyUpEvent, new KeyEventHandler((_, e) => Key(e, false)), true);
        root.Loaded += (_, _) =>
        {
            Protocol.Register();
            Hooks.Start(this);
            if (Program.OpenArgument is { } initial) OpenLink(initial);
        };
        Program.Opened += link => DispatcherQueue.TryEnqueue(() =>
        {
            BringToFront();
            if (link.Length > 0) OpenLink(link);
        });
        Activated += (_, e) =>
        {
            var active = e.WindowActivationState != WindowActivationState.Deactivated;
            if (active == IsActive) return;
            IsActive = active;
            Page.Shared.Active(active);
            // An app stays open for days: what the library shows is asked for again when someone comes back to it.
            if (active) Library.Shared.Wake();
        };
        // Minimized or hidden: the page stops drawing (Page.SetVisible).
        AppWindow.Changed += (_, _) => Page.Shared.SetVisible(AppWindow.IsVisible && AppWindow.Presenter is not OverlappedPresenter { State: OverlappedPresenterState.Minimized });
        AppWindow.Closing += (_, _) => closing = true;
        Closed += (_, _) =>
        {
            closing = true;
            Log.Write("window closed");
            Page.Shared.Close();
            Log.Write("exit");
            Application.Current.Exit();
        };
    }

    // -------------------------------------------------------------------------------------------- the window

    void SetUpWindow()
    {
        ExtendsContentIntoTitleBar = true;
        var tb = AppWindow.TitleBar;
        tb.PreferredHeightOption = TitleBarHeightOption.Tall;
        tb.ButtonBackgroundColor = Colors.Transparent;
        tb.ButtonInactiveBackgroundColor = Colors.Transparent;
        tb.ButtonForegroundColor = Ink.C(0xbdb8af);
        tb.ButtonInactiveForegroundColor = Ink.C(0x5d636d);
        tb.ButtonHoverBackgroundColor = Ink.C(0xece8e1, 0.08);
        tb.ButtonHoverForegroundColor = Ink.C(0xece8e1);
        tb.ButtonPressedBackgroundColor = Ink.C(0xece8e1, 0.12);
        tb.ButtonPressedForegroundColor = Ink.C(0xece8e1);
        SetTitleBar(bar);
        var icon = Path.Combine(Program.AppDir, "ThreeRT.ico");
        if (File.Exists(icon)) AppWindow.SetIcon(icon);
        var scale = Native.GetDpiForWindow(Hwnd) is var dpi and > 0 ? dpi / 96.0 : 1;
        if (AppWindow.Presenter is OverlappedPresenter p)
        {
            p.PreferredMinimumWidth = (int)(860 * scale);
            p.PreferredMinimumHeight = (int)(560 * scale);
        }
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var w = (int)Math.Min(1360 * scale, area.Width * 0.92);
        var h = (int)Math.Min(860 * scale, area.Height * 0.92);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h));
        bar.SizeChanged += (_, _) => Passthrough();
        bar.LayoutUpdated += (_, _) => Passthrough();
    }

    public IntPtr Hwnd => WinRT.Interop.WindowNative.GetWindowHandle(this);
    public double Scale => root.XamlRoot?.RasterizationScale ?? 1;
    public bool FullScreen => AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen;
    public void ToggleFullScreen() => AppWindow.SetPresenter(FullScreen ? AppWindowPresenterKind.Overlapped : AppWindowPresenterKind.FullScreen);

    public void BringToFront()
    {
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } p) p.Restore();
        Activate();
        Native.SetForegroundWindow(Hwnd);
    }

    string lastRegions = "";

    /// The bar's controls take clicks; the rest of it drags the window.
    void Passthrough()
    {
        if (closing || root.XamlRoot == null) return;
        var s = Scale;
        var rects = new List<RectInt32>();
        foreach (var e in interactive)
        {
            if (e.Visibility != Visibility.Visible || e.ActualWidth < 1 || e.XamlRoot == null) continue;
            try
            {
                var r = e.TransformToVisual(root).TransformBounds(new Windows.Foundation.Rect(0, 0, e.ActualWidth, e.ActualHeight));
                rects.Add(new RectInt32((int)(r.X * s), (int)(r.Y * s), (int)Math.Ceiling(r.Width * s), (int)Math.Ceiling(r.Height * s)));
            }
            catch { }
        }
        var key = string.Join(";", rects.Select(r => $"{r.X},{r.Y},{r.Width},{r.Height}"));
        if (key == lastRegions) return;
        if (AppWindow is not { } window || InputNonClientPointerSource.GetForWindowId(window.Id) is not { } source) return;
        source.SetRegionRects(NonClientRegionKind.Passthrough, rects.ToArray());
        lastRegions = key;
    }

    // -------------------------------------------------------------------------------------------- the bar

    T Live<T>(T e) where T : FrameworkElement
    {
        interactive.Add(e);
        return e;
    }

    void RebuildBar()
    {
        interactive.Clear();
        bar.Children.Clear();
        var left = UI.H(12);
        var right = UI.H(8);
        left.VerticalAlignment = right.VerticalAlignment = VerticalAlignment.Center;
        var lib = Library.Shared;
        escCaption = null;
        rayPill = null;
        switch (Screen)
        {
            case ScreenKind.Player:
                left.Children.Add(Live(UI.Button("Library", Glyph.Back, Kind.Ghost, Stop, inset: true).Tip("Back to the library (Alt+Left)")));
                left.Children.Add(UI.Title(lib.Titles.FirstOrDefault(t => t.Id == ScreenId)?.Name ?? lib.Project(ScreenId)?.Name ?? ""));
                escCaption = UI.Caption("Esc releases the mouse");
                escCaption.VerticalAlignment = VerticalAlignment.Center;
                left.Children.Add(escCaption);
                // The pill stays the whole time a hybrid project plays (docs/RAY-TRACING-SWITCH.md): it is updated in
                // place, not rebuilt, so its lamp eases and breathes.
                rayPill = new RayPill();
                right.Children.Add(Live(UI.IconButton(Glyph.Report, "Compatibility report (Ctrl+Shift+I)", () => ShowReport())));
                right.Children.Add(Live(rayPill.Root));
                right.Children.Add(Live(UI.IconButton(Glyph.FullScreen, "Full screen (F11)", ToggleFullScreen)));
                UpdateBar();
                break;
            case ScreenKind.Detail:
                left.Children.Add(Live(UI.Button("Library", Glyph.Back, Kind.Ghost, Back, inset: true).Tip("Back (Alt+Left)")));
                right.Children.Add(Live(UI.IconButton(Glyph.Settings, "Settings", Settings)));
                break;
            default:
                left.Children.Add(UI.Lockup());
                right.Children.Add(Live(UI.Button("Add from GitHub", Glyph.Add, Kind.Secondary, AddProject, inset: true).Tip("Ctrl+O")));
                right.Children.Add(Live(UI.IconButton(Glyph.Settings, "Settings", Settings)));
                break;
        }
        var row = new Grid { Padding = new Thickness(16, 0, CaptionInset() + 12, 0) };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(left);
        row.Children.Add(right.At(1));
        bar.Children.Add(row);
        lastRegions = "";
    }

    /// Room for Windows' caption buttons (DIPs).
    double CaptionInset()
    {
        var inset = AppWindow?.TitleBar?.RightInset ?? 0;
        return inset > 0 ? inset / Math.Max(1, Scale) : 138;
    }

    /// The player bar's pieces that follow the page, in place.
    void UpdateBar()
    {
        var state = Page.Shared.State;
        if (escCaption != null) escCaption.Visibility = state.Locked ? Visibility.Visible : Visibility.Collapsed;
        rayPill?.Show(state.Switch(Preferences.Shared.RayTracing));
    }

    /// The ray tracing notice: fades in over the picture after a change, and out after its 1.5 s.
    void UpdateNotice()
    {
        var notice = Page.Shared.State.Notice;
        if (notice is { } n && n != noticeShown)
        {
            rayNotice.Child = RayPieces.NoticeFace(n);
            rayNotice.BorderBrush = n.Lit() ? new SolidColorBrush(Ink.C(0xffb454, 0.3)) : Ink.Line;
        }
        noticeShown = notice;
        rayNotice.Opacity = notice == null ? 0 : 1;
    }

    // -------------------------------------------------------------------------------------------- screens

    void Go(ScreenKind kind, string id)
    {
        Screen = kind;
        ScreenId = id;
        library.Root.Visibility = kind == ScreenKind.Library ? Visibility.Visible : Visibility.Collapsed;
        detailHost.Visibility = kind == ScreenKind.Detail ? Visibility.Visible : Visibility.Collapsed;
        playerHost.Visibility = kind == ScreenKind.Player ? Visibility.Visible : Visibility.Collapsed;
        if (kind == ScreenKind.Library) library.Refresh();
        if (kind == ScreenKind.Detail) ShowDetail();
        RebuildBar();
    }

    void ShowDetail()
    {
        detailHost.Children.Clear();
        detailHost.Children.Add(library.Detail(ScreenId));
    }

    public void Show(string id)
    {
        Go(ScreenKind.Detail, id);
        // The download and disk sizes of the project's published package (once per files.json).
        if (Library.Shared.Project(id) != null) _ = Library.Shared.Check(id, measure: true);
    }
    public void Home() => Go(ScreenKind.Library, "");

    public void Back()
    {
        if (Playing) Stop(); else Home();
    }

    /// Opens a title or project in the player.
    internal string? PendingLink { get; set; }
    private int linkGeneration;

    public void Play(string id)
    {
        var lib = Library.Shared;
        try
        {
            Launch launch;
            if (lib.Titles.FirstOrDefault(t => t.Id == id) is { } t) launch = lib.Launch(t);
            else if (lib.Project(id) is { } p) launch = lib.Launch(p);
            else throw new Failure($"Nothing called {id} in the library");
            launch = launch with { OpenLink = PendingLink };
            PendingLink = null;
            if (!Playing) returnTo = (Screen, ScreenId);
            Page.Shared.Presented -= Hooks.OnPresented;
            Page.Shared.Presented += Hooks.OnPresented;
            Page.Shared.AttachInput(Hwnd);
            var view = Page.Shared.Open(launch);
            playerHost.Children.Clear();
            playerHost.Children.Add(view);
            loadingPoster.Children.Clear();
            var cover = UI.Picture(lib.Covers.GetValueOrDefault(id), 44);
            cover.Opacity = 0.5;
            loadingPoster.Children.Add(cover);
            loadingPoster.Children.Add(new Border { Background = new SolidColorBrush(Ink.C(0x060709, 0.55)) });
            playerHost.Children.Add(loadingPoster);
            playerHost.Children.Add(overlay);
            noticeShown = null;
            rayNotice.Opacity = 0;
            playerHost.Children.Add(rayNotice);
            Go(ScreenKind.Player, id);
            RebuildOverlay();
            view.Focus(FocusState.Programmatic);
            Recents.Played(id);
        }
        catch (Exception e)
        {
            Notify(e.Message);
            Refused(id, e);
        }
    }

    /// The library could not open it: the reason stays in Settings' reports after the notice is gone.
    static void Refused(string id, Exception e)
    {
        var (title, package) = Library.Shared.Known(id);
        ClientFacts.Kept.Refused(title, ClientFacts.Json(), package, e.Message);
    }

    /// Plays a GitHub project: downloads it first, or brings an installed copy up to date.
    public async void Start(Project project)
    {
        var lib = Library.Shared;
        try
        {
            if (lib.IsInstalled(project)) await lib.UpdateIfNeeded(project.Id);
            else await lib.Install(project.Id);
            Play(project.Id);
        }
        catch (Exception e)
        {
            Notify($"{project.Name}: {e.Message}");
            Refused(project.Id, e);
        }
    }

    public void Stop()
    {
        Page.Shared.Close();
        loadingPoster.Children.Clear();
        playerHost.Children.Clear();
        if (FullScreen) ToggleFullScreen();
        var (kind, id) = returnTo;
        Go(kind == ScreenKind.Player ? ScreenKind.Library : kind, id);
        Library.Shared.Wake();
    }

    /// The loading line's stage text (its clock ticks without a rebuild).
    TextBlock? stageLine;

    /// A HUD layout can precede the game's first frame. Move just the loading line out of the menu's way.
    void RebuildOverlay()
    {
        overlay.Children.Clear();
        stageLine = null;
        Page.Shared.HudFloor(null);
        var state = Page.Shared.State;
        if (state.Drawn || state.Failure != null) loadingPoster.Children.Clear();
        var lib = Library.Shared;
        var name = lib.Titles.FirstOrDefault(t => t.Id == ScreenId)?.Name ?? lib.Project(ScreenId)?.Name ?? "";
        if (state.Failure is { } failure)
        {
            var message = UI.Text(failure, 12, false, Ink.Bone2, mono: true, lines: 8, select: true);
            message.TextWrapping = TextWrapping.Wrap;
            message.TextAlignment = TextAlignment.Center;
            var buttons = UI.H(8, UI.Button("Back to Library", null, Kind.Ghost, Stop), UI.Button("Report…", null, Kind.Secondary, () => ShowReport()), UI.Button("Try Again", null, Kind.Primary, () => Play(ScreenId)));
            buttons.HorizontalAlignment = HorizontalAlignment.Center;
            buttons.Margin = new Thickness(0, 6, 0, 0);
            var title = UI.Text(state.Drawn ? "The game stopped" : "The game could not start", 14, true, Ink.FaultText);
            title.HorizontalAlignment = HorizontalAlignment.Center;
            var card = UI.Raised(UI.V(12, title, message, buttons));
            card.Padding = new Thickness(24);
            card.MaxWidth = 600;
            card.HorizontalAlignment = HorizontalAlignment.Center;
            card.VerticalAlignment = VerticalAlignment.Center;
            overlay.Children.Add(card);
            return;
        }
        if (state.Drawn) return;
        stageLine = UI.Caption(state.Line, Ink.Bone2);
        var line = UI.H(10, new ProgressRing { IsActive = true, Width = 16, Height = 16, Foreground = Ink.Bone2 }, stageLine);
        var reading = state.Reading && state.Expected > 0;
        if (state.Preparation is { } job) line.Children.Add(UI.Text($"{job.Percent}%", 11, false, Ink.Mute, mono: true));
        else if (reading) line.Children.Add(UI.Text($"{Format.Bytes(state.Served)} of {Format.Bytes(state.Expected)}", 11, false, Ink.Mute, mono: true));
        else if (state.Expected == 0 && state.Received > 0) line.Children.Add(UI.Text(Format.Bytes(state.Received), 11, false, Ink.Mute, mono: true));
        line.HorizontalAlignment = HorizontalAlignment.Center;
        var stack = UI.V(10, line);
        if (state.Preparation.HasValue || reading)
        {
            var bar = new ProgressBar { Maximum = state.Preparation.HasValue ? 100 : state.Expected, Value = state.Preparation?.Percent ?? state.Served, Width = 280, Foreground = Ink.Tungsten, HorizontalAlignment = HorizontalAlignment.Center };
            stack.Children.Add(bar);
        }
        stack.HorizontalAlignment = HorizontalAlignment.Center;
        stack.IsHitTestVisible = false;
        if (state.Presented)
        {
            // Over the page's view (whatever its swap chain shows before the first frame), along the bottom.
            stack.VerticalAlignment = VerticalAlignment.Bottom;
            stack.Padding = new Thickness(16, 10, 16, 10);
            var strip = new Border { Child = stack, Background = new SolidColorBrush(Ink.C(0x060709, 0.72)), VerticalAlignment = VerticalAlignment.Bottom, IsHitTestVisible = false };
            overlay.Children.Add(strip);
            // The HUD's window is above all XAML: it stops where the strip starts.
            Page.Shared.HudFloor(strip);
            return;
        }
        var heading = UI.Text(name, 22, true);
        heading.HorizontalAlignment = HorizontalAlignment.Center;
        stack.Children.Insert(0, heading);
        stack.Children.Insert(0, UI.Mark(44, mono: false));
        stack.Spacing = 14;
        stack.VerticalAlignment = VerticalAlignment.Center;
        overlay.Children.Add(stack);
    }

    public void Notify(string? text)
    {
        NoticeText = text;
        noticeHost.Children.Clear();
        if (text != null) noticeHost.Children.Add(LibraryView.Notice(text, Tone.Warn, "Dismiss", () => Notify(null)));
        Page.Shared.CoverHud("notice", text != null);
    }

    /// A link from outside: threert://github.com/owner/repo (or an https://github.com address, or a title's id; a Meshy
    /// Land title only when Settings shows them).
    public async void OpenLink(string text)
    {
        if (Library.Shared.Titles.FirstOrDefault(t => t.Id == text) is { } title)
        {
            if (!Preferences.Shared.MeshyLand) { Notify($"{title.Name} is a Meshy Land game: turn on Settings → Meshy Land games to play it here."); return; }
            if (Playing) Stop();
            Show(text);
            return;
        }
        // threert://host:port and threerts:// package links are ThreeRT 0.5's scenes and dev servers.
        if (Library.Repo(text) is not { } repo) { Notify($"This version opens GitHub projects (threert://github.com/owner/repo). {text} is a link for ThreeRT 0.5's scenes and dev servers."); return; }
        if (Playing) Stop();
        var generation = ++linkGeneration;
        PendingLink = text;
        var id = "github.com/" + repo;
        if (Library.Shared.Project(id) is { } known) Show(known.Id);
        try
        {
            var p = await Library.Shared.Add(repo);
            if (generation == linkGeneration && !Playing) Show(p.Id);
        }
        catch (Exception e)
        {
            if (generation == linkGeneration && !Playing && Library.Shared.Project(id) == null) Notify(e.Message);
        }
    }

    // -------------------------------------------------------------------------------------------- keys

    void Key(KeyRoutedEventArgs e, bool down)
    {
        // A dialog has the keys to itself. The page only hears of those that come up: one may have been held till now.
        if (dialogOpen)
        {
            if (!down && Playing) Page.Shared.Key(e, false);
            return;
        }
        var ctrl = (Native.GetKeyState(0x11) & 0x8000) != 0;
        var shift = (Native.GetKeyState(0x10) & 0x8000) != 0;
        var alt = e.KeyStatus.IsMenuKeyDown;
        if (down)
        {
            // The app's shortcuts (not plain Ctrl+letter: games crouch on Ctrl).
            if (e.Key == VirtualKey.F11) { ToggleFullScreen(); e.Handled = true; return; }
            if (alt && e.Key == VirtualKey.Left && Screen != ScreenKind.Library) { Back(); e.Handled = true; return; }
            if (ctrl && shift && e.Key == VirtualKey.R && Playing) { Page.Shared.Retry(); e.Handled = true; return; }
            if (ctrl && shift && e.Key == VirtualKey.T && Playing && Page.Shared.State.Switch(Preferences.Shared.RayTracing) is { } rays)
            {
                // Switching, without ray queries or locked on, it says why instead.
                if (rays.Toggles()) Page.Shared.SetRayTracing(!rays.Lit()); else rayPill?.Explain();
                e.Handled = true;
                return;
            }
            if (ctrl && shift && e.Key == VirtualKey.I && Playing) { ShowReport(); e.Handled = true; return; }
            if (ctrl && e.Key == VirtualKey.O && !Playing) { AddProject(); e.Handled = true; return; }
            if (e.Key == VirtualKey.Escape && FullScreen && !Page.Shared.State.Locked && !Playing) { ToggleFullScreen(); e.Handled = true; return; }
        }
        if (Playing && Page.Shared.Key(e, down)) e.Handled = true;
    }

    // -------------------------------------------------------------------------------------------- dialogs

    bool dialogShown;
    /// A dialog of the app's is open. The HUD's window would be above it, and hides meanwhile.
    bool dialogOpen
    {
        get => dialogShown;
        set
        {
            dialogShown = value;
            Page.Shared.CoverHud("dialog", value);
        }
    }

    public async void AddProject()
    {
        if (dialogOpen || root.XamlRoot == null) return;
        if (Playing) Stop();
        dialogOpen = true;
        var box = new TextBox { PlaceholderText = "owner/repo", FontFamily = Fonts.Mono, FontSize = 13 };
        var failure = UI.Caption("", Ink.FaultText, 3);
        failure.TextWrapping = TextWrapping.Wrap;
        var note = UI.Caption("A repository with a threert.json at its root that names a published package. ThreeRT downloads the package once and plays it from this PC.", null, 4);
        note.TextWrapping = TextWrapping.Wrap;
        var dialog = new ContentDialog
        {
            XamlRoot = root.XamlRoot,
            Title = "Add a GitHub project",
            Content = UI.V(14, note, box, failure),
            PrimaryButtonText = "Add",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
            RequestedTheme = ElementTheme.Dark,
            IsPrimaryButtonEnabled = false,
        };
        box.TextChanged += (_, _) => dialog.IsPrimaryButtonEnabled = Library.Repo(box.Text) != null;
        Project? added = null;
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            args.Cancel = true;
            if (Library.Repo(box.Text) is { } repo)
            {
                dialog.IsPrimaryButtonEnabled = false;
                dialog.PrimaryButtonText = "Reading threert.json…";
                failure.Text = "";
                try
                {
                    added = await Library.Shared.Add(repo);
                    args.Cancel = false;
                }
                catch (Exception e) { failure.Text = e.Message; }
                dialog.PrimaryButtonText = "Add";
                dialog.IsPrimaryButtonEnabled = true;
            }
            deferral.Complete();
        };
        try { await dialog.ShowAsync(); } catch { }
        dialogOpen = false;
        if (added != null) Show(added.Id);
    }

    /// This session's compatibility report (ReportView.cs), or a kept one from Settings.
    public async void ShowReport(Report? report = null)
    {
        report ??= ClientFacts.Kept.Current;
        if (dialogOpen || root.XamlRoot == null || report == null) return;
        dialogOpen = true;
        Page.Shared.ReleaseMouse();
        try { await ReportView.Show(root.XamlRoot, report, Hwnd); }
        catch (Exception e) { Log.Write("report: " + e.Message); }
        dialogOpen = false;
        if (Playing) Page.Shared.View?.Focus(FocusState.Programmatic);
    }

    public async void Settings()
    {
        if (dialogOpen || root.XamlRoot == null) return;
        dialogOpen = true;
        var prefs = Preferences.Shared;
        var resolution = new ComboBox { MinWidth = 160 };
        foreach (var (_, label) in Preferences.Caps) resolution.Items.Add(label);
        resolution.SelectedIndex = Math.Max(0, Array.FindIndex(Preferences.Caps, c => c.Item1 == prefs.ResolutionCap));
        resolution.SelectionChanged += (_, _) =>
        {
            if (resolution.SelectedIndex >= 0) { prefs.ResolutionCap = Preferences.Caps[resolution.SelectedIndex].Item1; prefs.Save(); }
        };
        var rays = new ToggleSwitch { IsOn = prefs.RayTracing, OnContent = "On", OffContent = "Off" };
        // Tungsten where light is traced (the design language), the knob dark on it.
        rays.Resources["ToggleSwitchFillOn"] = Ink.Tungsten;
        rays.Resources["ToggleSwitchFillOnPointerOver"] = new SolidColorBrush(Ink.C(0xffc574));
        rays.Resources["ToggleSwitchFillOnPressed"] = new SolidColorBrush(Ink.C(0xe89d3e));
        rays.Resources["ToggleSwitchKnobFillOn"] = Ink.PrimaryText;
        rays.Resources["ToggleSwitchKnobFillOnPointerOver"] = Ink.PrimaryText;
        rays.Resources["ToggleSwitchKnobFillOnPressed"] = Ink.PrimaryText;
        // The default for every hybrid project; one playing follows it.
        rays.Toggled += (_, _) => Page.Shared.SetRayTracing(rays.IsOn);
        var raysNote = UI.Caption(RayWords.Setting, null, 4);
        var meshy = new ToggleSwitch { IsOn = prefs.MeshyLand, OnContent = "On", OffContent = "Off" };
        meshy.Toggled += (_, _) =>
        {
            prefs.MeshyLand = meshy.IsOn;
            prefs.Save();
            if (Screen == ScreenKind.Library) library.Refresh();
        };
        var meshyNote = UI.Caption("Shows a Meshy Land section in the library: three.js games published on meshy.land that ThreeRT has checked. They play from meshy.land. Off, the library has EdinburghRT and the GitHub projects you add.", null, 4);
        meshyNote.TextWrapping = TextWrapping.Wrap;
        var note = UI.Caption("The most pixels a game draws at (its height); the window scales the picture to fit.", null, 3);
        note.TextWrapping = TextWrapping.Wrap;
        var size = UI.Caption(Format.Bytes(Library.Shared.CacheSize()), Ink.Bone2);
        var clear = UI.Button("Clear Downloads", null, Kind.Secondary, () =>
        {
            Library.Shared.ClearCache();
            size.Text = Format.Bytes(Library.Shared.CacheSize());
        }, inset: true);
        ContentDialog? dialog = null;
        // WinUI shows one dialog at a time: a report opens when this one has closed.
        Report? opened = null;
        var reportsNote = UI.Caption($"How each project you opened matched this PC, for when something looks wrong. The last {Reports.Kept} are kept on this PC and never sent: open one to copy or save it.", null, 4);
        var reports = UI.V(2);
        void ListReports()
        {
            reports.Children.Clear();
            foreach (var r in ClientFacts.Kept.List)
                reports.Children.Add(ReportView.Item(r, () => { opened = r; dialog?.Hide(); }));
            if (ClientFacts.Kept.List.Count > 0)
                reports.Children.Add(UI.Button("Clear Reports", null, Kind.Secondary, () => { ClientFacts.Kept.Clear(); ListReports(); }, inset: true));
        }
        ListReports();
        FrameworkElement Line(string label, FrameworkElement control)
        {
            var g = new Grid { ColumnSpacing = 16 };
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var l = UI.Text(label, 14);
            l.VerticalAlignment = VerticalAlignment.Center;
            g.Children.Add(l);
            control.VerticalAlignment = VerticalAlignment.Center;
            g.Children.Add(control.At(1));
            return g;
        }
        var content = UI.V(14,
            UI.Label("Graphics"), Line(RayWords.Name, rays), raysNote, RayPieces.Capability(), Line("Resolution", resolution), note,
            UI.Label("Library"), Line("Meshy Land games", meshy), meshyNote,
            UI.Label("Downloads"), Line("Packages and game files", size), clear,
            UI.Label("Reports"), reportsNote, reports,
            UI.Caption($"ThreeRT {Program.Version} for Windows · logs in {Log.Dir}", Ink.Faint, 2));
        content.Width = 480;
        dialog = new ContentDialog
        {
            XamlRoot = root.XamlRoot,
            Title = "Settings",
            Content = new ScrollViewer { Content = content, Padding = new Thickness(0, 0, 14, 0) },
            CloseButtonText = "Done",
            RequestedTheme = ElementTheme.Dark,
        };
        try { await dialog.ShowAsync(); } catch { }
        dialogOpen = false;
        if (opened != null) ShowReport(opened);
    }
}

/// threert:// and threerts:// open in this app (registered for the user on every start, so a moved app keeps them).
static class Protocol
{
    public static void Register()
    {
        try
        {
            var exe = Path.Combine(Program.AppDir, "ThreeRT.exe");
            if (!File.Exists(exe)) return;
            foreach (var scheme in new[] { "threert", "threerts" })
            {
                using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey($@"Software\Classes\{scheme}");
                k.SetValue("", "URL:ThreeRT package");
                k.SetValue("URL Protocol", "");
                using (var i = k.CreateSubKey("DefaultIcon")) i.SetValue("", $"\"{exe}\",0");
                using var c = k.CreateSubKey(@"shell\open\command");
                c.SetValue("", $"\"{exe}\" \"%1\"");
            }
        }
        catch { }
    }
}

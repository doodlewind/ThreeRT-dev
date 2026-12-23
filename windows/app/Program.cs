// ThreeRT for Windows: a library of three.js games and projects, played natively (windows/README.md).
//
//   Library   Meshy Land's checked titles (the Android client's catalog) and projects from GitHub (a repository
//             with a threert.json, such as EdinburghRT). A card opens its page; Play opens the player.
//   Player    the page: JavaScriptCore + WebGPU on DirectX 12 (android/native), three.js r188, and for hybrid
//             projects hardware ray tracing (ray queries).
//
// One instance: a second start (a threert:// link, the Start menu) hands its arguments to the running one.
// macos/ThreeRT is the same app on macOS.
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;

namespace ThreeRT;

public static class Program
{
    public static string AppDir => AppContext.BaseDirectory.TrimEnd('\\', '/');
    public static string Resources => Path.Combine(AppDir, "Resources");
    public static string Version => typeof(Program).Assembly.GetName().Version is { } v ? $"{v.Major}.{v.Minor}.{v.Build}" : "0.0.0";
    /// What the app was started with (a link or a GitHub address), if anything.
    public static string? OpenArgument;
    /// Links from later starts, for the window.
    public static event Action<string>? Opened;

    [STAThread]
    static int Main(string[] args)
    {
        OpenArgument = args.FirstOrDefault(a => !a.StartsWith('-'));
        // The HUD's web view is transparent over the picture.
        Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "00000000");
        // A SwapChainPanel takes DirectX 12 swap chains only.
        Environment.SetEnvironmentVariable("WGPU_BACKEND", "dx12");
        Environment.SetEnvironmentVariable("THREERT_LOG", Log.NativePath);
        WinRT.ComWrappersSupport.InitializeComWrappers();
        if (Forward()) return 0;
        // A title's first frame can take seconds of shader compiling on this thread: keep the window, not "Not Responding".
        Native.DisableProcessWindowsGhosting();
        Application.Start(_ =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            new App();
        });
        return 0;
    }

    /// The running ThreeRT gets this start's link (and comes to the front); true when there was one.
    static bool Forward()
    {
        try
        {
            var me = AppInstance.FindOrRegisterForKey("ThreeRT.main");
            if (me.IsCurrent)
            {
                me.Activated += (_, e) =>
                {
                    var text = e.Data is Windows.ApplicationModel.Activation.ILaunchActivatedEventArgs l ? l.Arguments
                        : e.Data is Windows.ApplicationModel.Activation.IProtocolActivatedEventArgs p ? p.Uri.AbsoluteUri : "";
                    var link = Arguments(text).FirstOrDefault(a => !a.StartsWith('-')) ?? "";
                    Opened?.Invoke(link);
                };
                return false;
            }
            var args = AppInstance.GetCurrent().GetActivatedEventArgs();
            me.RedirectActivationToAsync(args).AsTask().Wait(TimeSpan.FromSeconds(5));
            return true;
        }
        catch (Exception e)
        {
            Log.Write($"single instance: {e.Message}");
            return false;
        }
    }

    /// A command line's arguments (quotes removed).
    static IEnumerable<string> Arguments(string line)
    {
        var parts = new List<string>();
        var current = new System.Text.StringBuilder();
        var quoted = false;
        foreach (var c in line)
        {
            if (c == '"') { quoted = !quoted; continue; }
            if (char.IsWhiteSpace(c) && !quoted)
            {
                if (current.Length > 0) { parts.Add(current.ToString()); current.Clear(); }
                continue;
            }
            current.Append(c);
        }
        if (current.Length > 0) parts.Add(current.ToString());
        // The first is the executable when Windows passes the whole command line.
        if (parts.Count > 0 && parts[0].EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) parts.RemoveAt(0);
        return parts;
    }
}

/// %LOCALAPPDATA%\ThreeRT\Logs: the app's log and the page's (a window program has no console).
public static class Log
{
    static readonly object gate = new();
    public static string Dir
    {
        get
        {
            var dir = Path.Combine(Paths.Support, "Logs");
            Directory.CreateDirectory(dir);
            return dir;
        }
    }
    public static string NativePath => Path.Combine(Dir, "page.log");
    static string AppPath => Path.Combine(Dir, "client.log");

    public static void Write(string line)
    {
        lock (gate)
        {
            try { File.AppendAllText(AppPath, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {line}\n"); } catch { }
        }
    }
}

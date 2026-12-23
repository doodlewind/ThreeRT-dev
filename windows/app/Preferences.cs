// What a person sets once: %LOCALAPPDATA%\ThreeRT\settings.json.
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ThreeRT;

public sealed class Preferences
{
    public static readonly Preferences Shared = Load();

    /// The most pixels (height) a page draws: 720, 1080, 1440, or 0 for the display's own.
    public int ResolutionCap { get; set; } = 1080;
    /// Ray tracing in hybrid projects, where the GPU has ray queries: Settings › Graphics › Ray tracing and the player's
    /// pill, one preference for every hybrid project (docs/RAY-TRACING-SWITCH.md).
    public bool RayTracing { get; set; } = true;
    /// The GPU the last page opened (its WebGPU adapter's name) and whether it had ray queries: Settings' capability
    /// line (RayDevice).
    public string? Gpu { get; set; }
    public bool? GpuRayQueries { get; set; }
    /// Hybrid projects that failed raster on a GPU: they open traced, their switch locked on (RayLocks).
    public RasterBroken? RasterBroken { get; set; }
    /// The Meshy Land section of the library (three.js games from meshy.land that the Android catalog checked). Off by
    /// default: the library shows the featured project and the GitHub projects a person adds, and the Meshy Land games
    /// appear only after they turn this on (the Android handheld client shows them by default; this app does not).
    public bool MeshyLand { get; set; }
    public List<string> Recents { get; set; } = [];

    static string FilePath => Path.Combine(Paths.Support, "settings.json");

    static Preferences Load()
    {
        try { return JsonSerializer.Deserialize<Preferences>(File.ReadAllText(FilePath)) ?? new(); } catch { return new(); }
    }

    public void Save()
    {
        try
        {
            var tmp = FilePath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(this));
            File.Move(tmp, FilePath, true);
        }
        catch (Exception e) { Log.Write($"settings: {e.Message}"); }
    }

    /// The drawable height for a title: its own resolution and the setting, whichever is less.
    public int Resolution(Launch launch)
    {
        var cap = ResolutionCap > 0 ? ResolutionCap : 4320;
        return Math.Max(360, Math.Min(cap, launch.Resolution > 0 ? launch.Resolution : cap));
    }

    public static readonly (int, string)[] Caps = [(720, "720p"), (1080, "1080p"), (1440, "1440p"), (0, "Display")];
}

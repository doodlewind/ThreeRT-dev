// The HUD's web view in a child window over the game's box. WinUI 3's WebView2 element cannot be transparent: where
// its document is clear it shows the theme's page colour (microsoft/microsoft-ui-xaml#6527), so the HUD covered the
// game with #202020 and the player looked like it never finished loading. A CoreWebView2Controller in a plain child
// window is clear where the document is: the picture shows through, under the HUD's own pixels.
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;

namespace ThreeRT;

sealed class HudWindow : IDisposable
{
    public IntPtr Hwnd { get; private set; }
    public CoreWebView2Controller? Controller { get; private set; }
    public CoreWebView2? Core => Controller?.CoreWebView2;
    IntPtr parent;
    (int X, int Y, int W, int H, int Clip, bool Shown) placed = (0, 0, 0, 0, 0, false);

    const string ClassName = "ThreeRT.Hud";
    static readonly WndProc proc = Proc;
    static bool registered;

    /// Over `parent` (the main window), hidden until placed.
    public static async Task<HudWindow> Create(IntPtr parent, CoreWebView2Environment environment)
    {
        if (!registered)
        {
            var wc = new WNDCLASSEX
            {
                cbSize = (uint)Marshal.SizeOf<WNDCLASSEX>(), lpfnWndProc = Marshal.GetFunctionPointerForDelegate(proc),
                hInstance = GetModuleHandle(null), lpszClassName = ClassName,
            };
            if (RegisterClassEx(ref wc) == 0) throw new InvalidOperationException($"RegisterClassEx: {Marshal.GetLastWin32Error()}");
            registered = true;
        }
        var w = new HudWindow { parent = parent };
        // WS_CHILD | WS_CLIPSIBLINGS: above the XAML island's window (created after it), not visible yet.
        w.Hwnd = CreateWindowEx(0, ClassName, "", 0x40000000 | 0x04000000, 0, 0, 1, 1, parent, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
        if (w.Hwnd == IntPtr.Zero) throw new InvalidOperationException($"CreateWindowEx: {Marshal.GetLastWin32Error()}");
        try
        {
            w.Controller = await environment.CreateCoreWebView2ControllerAsync(CoreWebView2ControllerWindowReference.CreateFromWindowHandle((ulong)w.Hwnd));
        }
        catch
        {
            w.Dispose();
            throw;
        }
        w.Controller.DefaultBackgroundColor = Windows.UI.Color.FromArgb(0, 0, 0, 0);
        w.Controller.IsVisible = false;
        return w;
    }

    /// The box in the parent's client area, in physical pixels; `clip`: the height that shows (the XAML under the
    /// rest shows and takes the clicks), the whole box when it's that or more.
    public void Place(int x, int y, int width, int height, int clip, bool shown)
    {
        if (Hwnd == IntPtr.Zero || Controller is not { } c) return;
        width = Math.Max(1, width);
        height = Math.Max(1, height);
        clip = Math.Clamp(clip, 0, height);
        if (placed == (x, y, width, height, clip, shown)) return;
        var clipped = placed.Clip != placed.H;
        placed = (x, y, width, height, clip, shown);
        if (clip < height) SetWindowRgn(Hwnd, CreateRectRgn(0, 0, width, clip), true); // the window owns the region
        else if (clipped) SetWindowRgn(Hwnd, IntPtr.Zero, true);
        // HWND_TOP, SWP_NOACTIVATE | SWP_SHOWWINDOW or SWP_HIDEWINDOW
        SetWindowPos(Hwnd, IntPtr.Zero, x, y, width, height, 0x0010 | (shown ? 0x0040u : 0x0080u));
        c.Bounds = new Windows.Foundation.Rect(0, 0, width, height);
        c.IsVisible = shown;
    }

    public bool Shown => placed.Shown;

    /// For the test hooks: shown, focused, and where (the parent's client pixels; clip: the height that shows).
    public System.Text.Json.Nodes.JsonObject Info() => new()
    {
        ["shown"] = placed.Shown, ["focused"] = Focused,
        ["x"] = placed.X, ["y"] = placed.Y, ["width"] = placed.W, ["height"] = placed.H, ["clip"] = placed.Clip,
    };

    /// Whether the mouse reaches the HUD (not while the game has it locked).
    public bool Enabled { set { if (Hwnd != IntPtr.Zero) EnableWindow(Hwnd, value); } }

    /// Keyboard focus is in the HUD's web view (test hooks).
    public bool Focused => Hwnd != IntPtr.Zero && GetFocus() is var f && f != IntPtr.Zero && (f == Hwnd || IsChild(Hwnd, f));

    /// Gives the keyboard back to the main window (the game's keys), from the web view that took it with a click.
    public void ReturnFocus()
    {
        if (parent != IntPtr.Zero) SetFocus(parent);
    }

    public void Dispose()
    {
        try { Controller?.Close(); } catch { }
        Controller = null;
        if (Hwnd != IntPtr.Zero) DestroyWindow(Hwnd);
        Hwnd = IntPtr.Zero;
    }

    static IntPtr Proc(IntPtr h, uint message, IntPtr w, IntPtr l)
    {
        // WM_ERASEBKGND: nothing to erase (the web view draws, clear where its document is).
        if (message == 0x0014) return 1;
        return DefWindowProc(h, message, w, l);
    }

    delegate IntPtr WndProc(IntPtr h, uint message, IntPtr w, IntPtr l);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASSEX
    {
        public uint cbSize, style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(uint exStyle, string className, string name, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr h, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool EnableWindow(IntPtr h, bool enable);
    [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr h, IntPtr region, bool redraw);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("user32.dll")] static extern IntPtr GetFocus();
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string? name);
}

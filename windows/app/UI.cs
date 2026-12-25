// Building blocks, as the macOS app's (macos/ThreeRT/Theme.swift), from ThreeRT 0.4 for Windows: text, buttons (36 tall, or 28 inset), icon buttons, tool groups,
// badges, raised surfaces, pictures, the mark and the lockup. Views are built in code from these.
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Shapes;
using Windows.Foundation;

namespace ThreeRT;

public enum Kind { Primary, Secondary, Ghost }
public enum Tone { Live, Warn, Fault, Light, Plain }

public static class UI
{
    // -------------------------------------------------------------------------------------------- text

    public static TextBlock Text(string text, double size = 14, bool bold = false, Brush? color = null, bool mono = false, int lines = 1, bool select = false) => new()
    {
        Text = text,
        FontFamily = mono ? Fonts.Mono : bold ? Fonts.Bold : Fonts.Regular,
        FontSize = size,
        FontWeight = bold ? Microsoft.UI.Text.FontWeights.SemiBold : Microsoft.UI.Text.FontWeights.Normal,
        Foreground = color ?? Ink.Bone,
        TextTrimming = TextTrimming.CharacterEllipsis,
        TextWrapping = lines == 1 ? TextWrapping.NoWrap : TextWrapping.Wrap,
        MaxLines = lines <= 0 ? 0 : lines,
        IsTextSelectionEnabled = select,
    };

    public static TextBlock Title(string t, Brush? c = null) => Text(t, 14, true, c);
    public static TextBlock Caption(string t, Brush? c = null, int lines = 0) => Text(t, 12, false, c ?? Ink.Mute, lines: lines);
    public static TextBlock Label(string t, Brush? c = null)
    {
        var l = Text(t.ToUpperInvariant(), 10, true, c ?? Ink.Mute);
        l.CharacterSpacing = 60;
        return l;
    }

    public static FontIcon Icon(string glyph, double size = 13, Brush? color = null) => new() { Glyph = glyph, FontFamily = Fonts.Icons, FontSize = size, Foreground = color ?? Ink.Bone };

    // -------------------------------------------------------------------------------------------- stacks

    public static StackPanel H(double spacing, params UIElement?[] children)
    {
        var s = new StackPanel { Orientation = Orientation.Horizontal, Spacing = spacing };
        foreach (var c in children) if (c != null) s.Children.Add(c);
        return s;
    }

    public static StackPanel V(double spacing, params UIElement?[] children)
    {
        var s = new StackPanel { Orientation = Orientation.Vertical, Spacing = spacing };
        foreach (var c in children) if (c != null) s.Children.Add(c);
        return s;
    }

    /// A row: `left` items, a stretching gap, `right` items.
    public static Grid Row(double spacing, UIElement?[] left, UIElement?[] right)
    {
        var g = new Grid { ColumnSpacing = spacing };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var l = H(spacing, left);
        l.VerticalAlignment = VerticalAlignment.Center;
        var r = H(spacing, right);
        r.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(r, 2);
        g.Children.Add(l);
        g.Children.Add(r);
        return g;
    }

    public static T At<T>(this T e, int column, int row = 0, int colSpan = 1) where T : FrameworkElement
    {
        Grid.SetColumn(e, column);
        Grid.SetRow(e, row);
        if (colSpan > 1) Grid.SetColumnSpan(e, colSpan);
        return e;
    }

    public static T Tip<T>(this T e, string tip) where T : FrameworkElement
    {
        if (!string.IsNullOrEmpty(tip)) ToolTipService.SetToolTip(e, tip);
        return e;
    }

    // -------------------------------------------------------------------------------------------- buttons

    static void Look(Control b, string key, Brush rest, Brush over, Brush down)
    {
        b.Resources[$"{key}"] = rest;
        b.Resources[$"{key}PointerOver"] = over;
        b.Resources[$"{key}Pressed"] = down;
        b.Resources[$"{key}Disabled"] = rest;
    }

    /// A button: 36 tall, or 28 (`inset`) inside another control.
    public static Button Button(string label, string? glyph, Kind kind, Action click, bool inset = false)
    {
        var fg = kind == Kind.Primary ? Ink.PrimaryText : Ink.Bone;
        var content = H(6);
        if (glyph != null) content.Children.Add(Icon(glyph, inset ? 11 : 12, fg));
        var text = Text(label, inset ? 13 : 14, kind == Kind.Primary, fg);
        text.TextTrimming = TextTrimming.None;
        content.Children.Add(text);
        content.VerticalAlignment = VerticalAlignment.Center;
        var b = new Button
        {
            Content = content,
            Height = inset ? 28 : 36,
            Padding = new Thickness(inset ? 10 : 14, 0, inset ? 10 : 14, 0),
            CornerRadius = new CornerRadius(inset ? Ink.Radius.Inset : Ink.Radius.Control),
            BorderThickness = new Thickness(kind == Kind.Secondary ? 1 : 0),
            VerticalAlignment = VerticalAlignment.Center,
            UseSystemFocusVisuals = true,
            Tag = text,
        };
        switch (kind)
        {
            case Kind.Primary: Look(b, "ButtonBackground", Ink.Bone, Ink.White, Ink.PrimaryDown); break;
            case Kind.Secondary: Look(b, "ButtonBackground", Ink.Field, Ink.Control, Ink.Raised); break;
            case Kind.Ghost: Look(b, "ButtonBackground", Ink.Clear, Ink.BoneA(0.06), Ink.BoneA(0.1)); break;
        }
        Look(b, "ButtonBorderBrush", kind == Kind.Secondary ? Ink.Line : Ink.Clear, kind == Kind.Secondary ? Ink.LineStrong : Ink.Clear, kind == Kind.Secondary ? Ink.Line : Ink.Clear);
        Look(b, "ButtonForeground", fg, fg, fg);
        b.Click += (_, _) => click();
        b.IsEnabledChanged += (_, _) => b.Opacity = b.IsEnabled ? 1 : 0.45;
        return b;
    }

    /// Changes a Button()'s label.
    public static void SetLabel(Button b, string label)
    {
        if (b.Tag is TextBlock t) t.Text = label;
    }

    /// A 28 square icon button (in a tool group); `on`: a pressed toggle.
    public static Button IconButton(string glyph, string help, Action click, bool on = false, double side = 28)
    {
        var b = new Button
        {
            Content = Icon(glyph, 13, on ? Ink.Bone : Ink.Bone2),
            Width = side, Height = side, Padding = new Thickness(0),
            CornerRadius = new CornerRadius(Ink.Radius.Inset),
            BorderThickness = new Thickness(0),
            VerticalAlignment = VerticalAlignment.Center,
        };
        SetOn(b, on);
        Look(b, "ButtonBorderBrush", Ink.Clear, Ink.Clear, Ink.Clear);
        b.Click += (_, _) => click();
        return b.Tip(help);
    }

    public static void SetOn(Button b, bool on)
    {
        Look(b, "ButtonBackground", on ? Ink.BoneA(0.11) : Ink.Clear, Ink.BoneA(0.08), Ink.BoneA(0.12));
        if (b.Content is FontIcon i) i.Foreground = on ? Ink.Bone : Ink.Bone2;
        b.Background = on ? Ink.BoneA(0.11) : Ink.Clear;
    }

    /// A tool group: 36 tall, ink with a line edge, holding 28 tall controls inset 4.
    public static Border ToolGroup(params UIElement[] items) => new()
    {
        Child = H(2, items),
        Padding = new Thickness(3, 0, 3, 0),
        Height = 36,
        Background = Ink.Field,
        BorderBrush = Ink.Line,
        BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(Ink.Radius.Control),
        VerticalAlignment = VerticalAlignment.Center,
    };

    /// A label on a signal's wash (22).
    public static Border Badge(string text, Tone tone = Tone.Plain, string? glyph = null)
    {
        var (wash, ink) = tone switch
        {
            Tone.Live => (0x5bd08aU, Ink.LiveText),
            Tone.Warn => (0xf2b43cU, Ink.WarnText),
            Tone.Fault => (0xf0605aU, Ink.FaultText),
            Tone.Light => (0xffb454U, Ink.Tungsten),
            _ => (0xece8e1U, Ink.Bone2),
        };
        var row = H(5);
        if (glyph != null) row.Children.Add(Icon(glyph, 8, ink));
        else if (tone != Tone.Plain) row.Children.Add(new Ellipse { Width = 5, Height = 5, Fill = new SolidColorBrush(Ink.C(wash)), VerticalAlignment = VerticalAlignment.Center });
        row.Children.Add(Label(text, ink));
        return new Border
        {
            Child = row,
            Padding = new Thickness(8, 0, 8, 0),
            Height = 22,
            VerticalAlignment = VerticalAlignment.Center,
            HorizontalAlignment = HorizontalAlignment.Left,
            CornerRadius = new CornerRadius(Ink.Radius.Inset),
            Background = new SolidColorBrush(Ink.C(wash, tone == Tone.Plain ? 0.05 : 0.09)),
            BorderBrush = new SolidColorBrush(Ink.C(wash, tone == Tone.Plain ? 0.1 : 0.25)),
            BorderThickness = new Thickness(1),
        };
    }

    /// A raised surface: light from above, a hairline edge.
    public static Border Raised(UIElement? child, double radius = Ink.Radius.Card) => new()
    {
        Child = child,
        Background = Ink.RaisedFill(),
        BorderBrush = Ink.Hairline,
        BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(radius),
    };

    /// Hover: `on(true)` when the pointer comes in, `on(false)` when it leaves.
    public static T Hover<T>(this T e, Action<bool> on) where T : UIElement
    {
        e.PointerEntered += (_, _) => on(true);
        e.PointerExited += (_, _) => on(false);
        e.PointerCanceled += (_, _) => on(false);
        return e;
    }

    public static MenuFlyoutItem Item(string text, Action click)
    {
        var i = new MenuFlyoutItem { Text = text };
        i.Click += (_, _) => click();
        return i;
    }

    // -------------------------------------------------------------------------------------------- pictures

    /// The mark, "Three bounces" (MarkShape, from brand/mark.ts), for places without a picture.
    public static Canvas Mark(double size = 40, bool mono = true)
    {
        var k = size / 64;
        var shape = size < 40 ? MarkShape.Small : MarkShape.Regular;
        Polygon Tri(double[] p, Brush stroke, double width) => new()
        {
            Points = { new Point(p[0] * k, p[1] * k), new Point(p[2] * k, p[3] * k), new Point(p[4] * k, p[5] * k) },
            Stroke = stroke, StrokeThickness = width * k, StrokeLineJoin = PenLineJoin.Round,
        };
        var c = new Canvas { Width = size, Height = size, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        var p = shape.Path;
        var light = new LinearGradientBrush { MappingMode = BrushMappingMode.Absolute, StartPoint = new Point(p[0] * k, p[1] * k), EndPoint = new Point(p[2] * k, p[3] * k) };
        for (var i = 0; i < 3; i++) light.GradientStops.Add(new GradientStop { Color = Ink.C(MarkShape.Light[i]), Offset = i / 2.0 });
        c.Children.Add(Tri(shape.Mesh, mono ? Ink.Faint : Ink.Bone, shape.MeshLine));
        c.Children.Add(Tri(p, mono ? new SolidColorBrush(Ink.C(0x5d636d, 0.6)) : light, shape.PathLine));
        return c;
    }

    /// The lockup as the site draws it, made by brand/build.ts (Resources\brand\lockup@2x.png: a 128 x 32 canvas, the lockup its top left 112 x 31).
    public static FrameworkElement Lockup()
    {
        var file = System.IO.Path.Combine(Program.Resources, "brand", "lockup@2x.png");
        if (!File.Exists(file)) return Text("ThreeRT", 20, true);
        var img = new Image { Source = new BitmapImage(new Uri(file)), Width = 128, Height = 32, Stretch = Stretch.Fill };
        return new Border { Child = img, Width = 112, Height = 31, VerticalAlignment = VerticalAlignment.Center, Clip = null }.Clipped(112, 31);
    }

    public static T Clipped<T>(this T e, double w, double h) where T : UIElement
    {
        e.Clip = new RectangleGeometry { Rect = new Rect(0, 0, w, h) };
        return e;
    }

    /// A picture (a file, or an https address kept on disk), filled; the mark while there is none (or until it arrives).
    public static Grid Picture(string? source, double markSize = 36, double radius = 0)
    {
        var g = new Grid { Background = new SolidColorBrush(Ink.C(0x1a1d23, 0.5)), CornerRadius = new CornerRadius(radius) };
        g.Children.Add(Mark(markSize));
        var src = Thumbs.Source(source);
        if (src != null)
        {
            var img = new Image { Source = src, Stretch = Stretch.UniformToFill, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Opacity = 0 };
            img.ImageOpened += (_, _) => img.Opacity = 1;
            if (src.PixelWidth > 0) img.Opacity = 1;
            g.Children.Add(img);
        }
        // Rounded corners clip the picture too.
        g.SizeChanged += (_, e) => g.Clip = radius > 0 ? null : new RectangleGeometry { Rect = new Rect(0, 0, e.NewSize.Width, e.NewSize.Height) };
        return g;
    }
}

/// Pictures from disk: the bundled covers and the kept posters (Library), read again when the file changed.
public static class Thumbs
{
    static readonly Dictionary<string, (DateTime At, BitmapImage Picture)> loaded = new();

    public static BitmapImage? Source(string? file)
    {
        if (string.IsNullOrEmpty(file)) return null;
        var at = System.IO.File.GetLastWriteTimeUtc(file);
        if (loaded.TryGetValue(file, out var b) && b.At == at) return b.Picture;
        var bmp = new BitmapImage();
        try { Load(bmp, System.IO.File.ReadAllBytes(file)); } catch { return null; }
        loaded[file] = (at, bmp);
        return bmp;
    }

    /// Whether this PC can show the picture: it is whole, and Windows has its codec (WebP is an optional one).
    public static async Task<bool> Opens(byte[] bytes)
    {
        try
        {
            using var stream = new MemoryStream(bytes).AsRandomAccessStream();
            var decoder = await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream);
            return decoder.PixelWidth > 0 && decoder.PixelHeight > 0;
        }
        catch { return false; }
    }

    static void Load(BitmapImage bmp, byte[] bytes)
    {
        var stream = new MemoryStream(bytes).AsRandomAccessStream();
        _ = bmp.SetSourceAsync(stream);
    }
}

/// Its child at a fixed aspect ratio (width / height), as wide as it is given.
public sealed class Aspect : Panel
{
    public double Ratio { get; set; } = 16.0 / 9;

    protected override Size MeasureOverride(Size available)
    {
        var w = double.IsInfinity(available.Width) ? 320 : available.Width;
        var size = new Size(w, w / Ratio);
        foreach (var c in Children) c.Measure(size);
        return size;
    }

    protected override Size ArrangeOverride(Size final)
    {
        var size = new Size(final.Width, final.Width / Ratio);
        foreach (var c in Children) c.Arrange(new Rect(0, 0, size.Width, size.Height));
        return size;
    }
}

/// Cards in columns at least `Min` wide (as many as fit), `Spacing` apart; each card as tall as it wants at that width.
public sealed class AdaptiveGrid : Panel
{
    public double Min { get; set; } = 232;
    public double Spacing { get; set; } = 16;

    int Columns(double width) => Math.Max(1, (int)Math.Floor((width + Spacing) / (Min + Spacing)));

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsInfinity(available.Width) ? Min * 3 + Spacing * 2 : available.Width;
        var cols = Columns(width);
        var cw = (width - Spacing * (cols - 1)) / cols;
        double height = 0;
        var rows = 0;
        for (var start = 0; start < Children.Count; start += cols, rows++)
        {
            double row = 0;
            for (var i = start; i < Math.Min(start + cols, Children.Count); i++)
            {
                Children[i].Measure(new Size(cw, double.PositiveInfinity));
                row = Math.Max(row, Children[i].DesiredSize.Height);
            }
            height += row;
        }
        return new Size(width, height + Spacing * Math.Max(0, rows - 1));
    }

    protected override Size ArrangeOverride(Size final)
    {
        var cols = Columns(final.Width);
        var cw = (final.Width - Spacing * (cols - 1)) / cols;
        double y = 0;
        for (var start = 0; start < Children.Count; start += cols)
        {
            double row = 0;
            for (var i = start; i < Math.Min(start + cols, Children.Count); i++) row = Math.Max(row, Children[i].DesiredSize.Height);
            for (var i = start; i < Math.Min(start + cols, Children.Count); i++) Children[i].Arrange(new Rect((i - start) * (cw + Spacing), y, cw, row));
            y += row + Spacing;
        }
        return final;
    }
}

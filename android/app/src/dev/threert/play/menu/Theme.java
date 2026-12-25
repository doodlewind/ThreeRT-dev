package dev.threert.play.menu;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.*;
import android.graphics.drawable.*;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.View;
import android.view.animation.PathInterpolator;

import dev.threert.play.MarkShape;

/**
 * The game menu's design system. One palette, one type ramp and one set of
 * shapes for every page, in dp of whichever display hosts the menu (a Retroid
 * lower panel is 640 × 480 dp, its main screen 832 × 468 dp). The colours
 * continue the PocketJS library on the main screen: warm graphite surfaces,
 * ivory ink and a single orange accent. Depth comes from tone steps, not
 * shadows.
 */
public final class Theme {
    private Theme() {}

    // Surfaces, from the deepest to the most raised.
    public static final int BG = 0xff0d0e11;
    public static final int WELL = 0xff131519;
    public static final int SURFACE = 0xff191b20;
    public static final int RAISED = 0xff22252c;
    public static final int PRESSED = 0xff2c3038;
    public static final int LINE = 0xff2a2d34;
    public static final int LINE_STRONG = 0xff3a3e47;
    // Ink.
    public static final int IVORY = 0xfff5f4ef;
    public static final int MUTED = 0xffb3b8c2;
    public static final int FAINT = 0xff7b808a;
    public static final int GHOST = 0xff4b4f58;
    // Signal colours. Orange is the only accent; state colours stay desaturated.
    public static final int ACCENT = 0xffff9145;
    public static final int ACCENT_INK = 0xff1b1004;
    public static final int GOOD = 0xffa6d189;
    public static final int WARN = 0xfff2c46d;
    public static final int BAD = 0xffff6f61;
    /** Traced light only (docs/RAY-TRACING-SWITCH.md: the lit lamp). The brand's tungsten, as in Mark. */
    public static final int TUNGSTEN = MarkShape.TUNGSTEN;

    public static final Typeface REGULAR = Typeface.create("sans-serif", Typeface.NORMAL);
    public static final Typeface MEDIUM = Typeface.create("sans-serif-medium", Typeface.NORMAL);
    public static final Typeface BOLD = Typeface.create("sans-serif", Typeface.BOLD);
    public static final Typeface CONDENSED = Typeface.create("sans-serif-condensed", Typeface.BOLD);
    public static final Typeface MONO = Typeface.MONOSPACE;

    /** Material's standard easing: quick start, long settle. */
    public static final PathInterpolator EASE = new PathInterpolator(.2f, 0f, 0f, 1f);
    public static final PathInterpolator EMPHASIZED = new PathInterpolator(.3f, 0f, .1f, 1f);

    public static float dp(Context c, float v) { return v * c.getResources().getDisplayMetrics().density; }
    public static int px(Context c, float v) { return Math.round(dp(c, v)); }

    public static int alpha(int color, float a) {
        return (Math.round(Math.max(0, Math.min(1, a)) * 255) << 24) | (color & 0xffffff);
    }

    public static int mix(int a, int b, float t) {
        t = Math.max(0, Math.min(1, t));
        int r = Math.round(Color.red(a) + (Color.red(b) - Color.red(a)) * t);
        int g = Math.round(Color.green(a) + (Color.green(b) - Color.green(a)) * t);
        int bl = Math.round(Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t);
        return Color.rgb(r, g, bl);
    }

    public static TextPaint ink(Context c, Typeface face, float sp, int color) {
        TextPaint p = new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
        p.setTypeface(face);
        p.setTextSize(dp(c, sp));
        p.setColor(color);
        return p;
    }

    /** Draws one line, shrinking up to 18 % and then ellipsizing to fit. */
    public static void line(Canvas c, TextPaint p, CharSequence s, float x, float baseline, float width) {
        if (s == null || width <= 0) return;
        float size = p.getTextSize(), measured = p.measureText(s, 0, s.length());
        if (measured > width) {
            p.setTextSize(Math.max(size * .82f, size * width / measured));
            s = TextUtils.ellipsize(s, p, width, TextUtils.TruncateAt.END);
        }
        c.drawText(s, 0, s.length(), x, baseline, p);
        p.setTextSize(size);
    }

    public static float centerBaseline(TextPaint p, float centerY) {
        Paint.FontMetrics m = p.getFontMetrics();
        return centerY - (m.ascent + m.descent) / 2f;
    }

    /** A rounded, tone-filled background with the platform ripple. */
    public static Drawable touchable(Context c, int fill, float radiusDp) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(c, radiusDp));
        GradientDrawable mask = new GradientDrawable();
        mask.setColor(0xffffffff);
        mask.setCornerRadius(dp(c, radiusDp));
        return new RippleDrawable(ColorStateList.valueOf(alpha(IVORY, .14f)), shape, mask);
    }

    public static Drawable panel(Context c, int fill, int stroke, float radiusDp) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(c, radiusDp));
        if (stroke != 0) shape.setStroke(Math.max(1, px(c, 1)), stroke);
        return shape;
    }

    /** Light, crisp feedback for a touch target. Never for a continuous drag. */
    public static void tick(View v) {
        v.performHapticFeedback(android.view.HapticFeedbackConstants.KEYBOARD_TAP);
    }

    /**
     * A controller glyph: face buttons are discs, shoulders and triggers are
     * pills, the D-pad a cross and sticks a ring. Returns the glyph's width.
     */
    public static float glyph(Canvas c, Context ctx, Paint fill, TextPaint label, String button, float x, float cy, float h) {
        float r = h / 2f;
        String text = buttonLabel(button);
        fill.setStyle(Paint.Style.FILL);
        switch (button) {
            case "a", "b", "x", "y" -> {
                fill.setColor(button.equals("a") ? ACCENT : PRESSED);
                c.drawCircle(x + r, cy, r, fill);
                label.setColor(button.equals("a") ? ACCENT_INK : IVORY);
                label.setTextAlign(Paint.Align.CENTER);
                c.drawText(text, x + r, centerBaseline(label, cy), label);
                label.setTextAlign(Paint.Align.LEFT);
                return h;
            }
            case "up", "down", "left", "right", "dpad" -> {
                float s = h * .34f, o = h / 2f;
                fill.setColor(PRESSED);
                c.drawRoundRect(x + o - s / 2, cy - o, x + o + s / 2, cy + o, s / 3, s / 3, fill);
                c.drawRoundRect(x, cy - s / 2, x + h, cy + s / 2, s / 3, s / 3, fill);
                if (!button.equals("dpad")) {
                    fill.setColor(IVORY);
                    float px = x + o, py = cy, d = o * .62f;
                    switch (button) {
                        case "up" -> py -= d;
                        case "down" -> py += d;
                        case "left" -> px -= d;
                        default -> px += d;
                    }
                    c.drawCircle(px, py, s * .3f, fill);
                }
                return h;
            }
            case "ls", "rs", "stick", "aim" -> {
                fill.setColor(PRESSED);
                c.drawCircle(x + r, cy, r, fill);
                fill.setColor(SURFACE);
                c.drawCircle(x + r, cy, r * .56f, fill);
                label.setColor(MUTED);
                label.setTextAlign(Paint.Align.CENTER);
                float size = label.getTextSize();
                label.setTextSize(size * .72f);
                c.drawText(text, x + r, centerBaseline(label, cy), label);
                label.setTextSize(size);
                label.setTextAlign(Paint.Align.LEFT);
                return h;
            }
            default -> {
                float size = label.getTextSize();
                label.setTextSize(size * .82f);
                float w = Math.max(h * 1.5f, label.measureText(text) + h * .7f);
                fill.setColor(PRESSED);
                c.drawRoundRect(x, cy - r * .82f, x + w, cy + r * .82f, r * .5f, r * .5f, fill);
                label.setColor(IVORY);
                label.setTextAlign(Paint.Align.CENTER);
                c.drawText(text, x + w / 2, centerBaseline(label, cy), label);
                label.setTextAlign(Paint.Align.LEFT);
                label.setTextSize(size);
                return w;
            }
        }
    }

    /** The width {@link #glyph} would take, without drawing. */
    public static float glyphWidth(TextPaint label, String button, float h) {
        switch (button) {
            case "a", "b", "x", "y", "up", "down", "left", "right", "dpad", "ls", "rs", "stick", "aim": return h;
            default: {
                float size = label.getTextSize();
                label.setTextSize(size * .82f);
                float w = Math.max(h * 1.5f, label.measureText(buttonLabel(button)) + h * .7f);
                label.setTextSize(size);
                return w;
            }
        }
    }

    public static String buttonLabel(String b) {
        return switch (b) {
            case "l1" -> "LB";
            case "r1" -> "RB";
            case "l2" -> "LT";
            case "r2" -> "RT";
            case "start" -> "Start";
            case "select" -> "Select";
            case "ls", "stick" -> "L";
            case "rs", "aim" -> "R";
            default -> b.toUpperCase(java.util.Locale.ROOT);
        };
    }

    /** Human words for a binding target: "KeyM" → "M", "Mouse0" → "Click", "NextPage" → "Next page". */
    public static String action(String code) {
        if (code == null || code.isEmpty()) return "";
        switch (code) {
            case "Mouse0": return "Click";
            case "Mouse2": return "Right drag";
            case "WheelUp": return "Zoom in";
            case "WheelDown": return "Zoom out";
            case "Space": return "Space";
            case "Escape": return "Esc";
            case "Enter": return "Enter";
            case "ShiftLeft": case "ShiftRight": return "Shift";
            case "ControlLeft": case "ControlRight": return "Ctrl";
            case "AltLeft": case "AltRight": return "Alt";
            case "ArrowUp": return "↑";
            case "ArrowDown": return "↓";
            case "ArrowLeft": return "←";
            case "ArrowRight": return "→";
            case "Backspace": return "⌫";
            case "Tab": return "Tab";
            default: break;
        }
        if (code.matches("Key[A-Z]")) return code.substring(3);
        if (code.matches("Digit[0-9]")) return code.substring(5);
        if (code.matches("Numpad[0-9]")) return "Num " + code.substring(6);
        if (code.matches("F[0-9]{1,2}")) return code;
        String words = code.replaceAll("([a-z])([A-Z])", "$1 $2");
        return words.charAt(0) + words.substring(1).toLowerCase(java.util.Locale.ROOT);
    }

    /** A binding as a sentence fragment: letter keys say "key" so "LB → A key" never reads as a button. */
    public static String binding(String code) {
        String a = action(code);
        if (code != null && code.matches("Key[A-Z]|Digit[0-9]")) return a + " key";
        return a;
    }

    /** Whether a binding target is a keyboard key a keycap can send. */
    public static boolean isKey(String code) {
        return code != null && code.matches("Key[A-Z]|Digit[0-9]|Numpad[0-9]|F[0-9]{1,2}|Space|Enter|Escape|Tab|Backspace|"
            + "ShiftLeft|ShiftRight|ControlLeft|ControlRight|AltLeft|AltRight|Arrow(Up|Down|Left|Right)|"
            + "Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote|Insert|Delete|Home|End|PageUp|PageDown");
    }

    /**
     * The ThreeRT mark (brand/mark.ts), as the main screen's library draws it
     * (android/ui/art.ts): the mesh and the path of light inside it, in a
     * 64-unit box at (x, y).
     */
    public static void mark(Canvas c, Paint p, float x, float y, float size) {
        float k = size / 64f;
        c.save();
        c.translate(x, y);
        c.scale(k, k);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeJoin(Paint.Join.ROUND);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeWidth(MarkShape.SMALL_MESH_LINE);
        p.setColor(MarkShape.BONE);
        c.drawPath(MARK_MESH, p);
        p.setStrokeWidth(MarkShape.SMALL_PATH_LINE);
        p.setShader(MARK_LIGHT);
        c.drawPath(MARK_PATH, p);
        p.setShader(null);
        c.restore();
        p.setStyle(Paint.Style.FILL);
    }

    private static final Path MARK_MESH = triangle(MarkShape.SMALL_MESH), MARK_PATH = triangle(MarkShape.SMALL_PATH);
    private static final Shader MARK_LIGHT = new LinearGradient(MarkShape.SMALL_PATH[0], MarkShape.SMALL_PATH[1], MarkShape.SMALL_PATH[2], MarkShape.SMALL_PATH[3],
        new int[]{MarkShape.EMBER, MarkShape.TUNGSTEN, MarkShape.FILAMENT}, null, Shader.TileMode.CLAMP);

    private static Path triangle(float... v) {
        Path t = new Path();
        t.moveTo(v[0], v[1]);
        t.lineTo(v[2], v[3]);
        t.lineTo(v[4], v[5]);
        t.close();
        return t;
    }

    /**
     * Line icons for the menu, drawn on a 24-unit grid centred at (cx, cy) with
     * a 1.8-unit stroke, in the manner of Material Symbols. Unknown names draw
     * nothing.
     */
    public static void icon(Canvas c, Paint p, String name, float cx, float cy, float size, int color) {
        float k = size / 24f;
        c.save();
        c.translate(cx - size / 2, cy - size / 2);
        c.scale(k, k);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(1.8f);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeJoin(Paint.Join.ROUND);
        p.setColor(color);
        Path q = new Path();
        switch (name) {
            case "touchpad" -> {
                c.drawRoundRect(3, 4, 21, 20, 3, 3, p);
                c.drawLine(3, 15, 21, 15, p);
                c.drawLine(12, 15, 12, 20, p);
            }
            case "keys" -> {
                c.drawRoundRect(2.5f, 6, 21.5f, 18, 2.5f, 2.5f, p);
                p.setStyle(Paint.Style.FILL);
                for (int i = 0; i < 4; i++) c.drawCircle(6.5f + i * 3.7f, 10, 1.05f, p);
                p.setStyle(Paint.Style.STROKE);
                c.drawLine(8, 14.2f, 16, 14.2f, p);
            }
            case "controls" -> {
                q.moveTo(7, 7);
                q.lineTo(17, 7);
                q.cubicTo(20.5f, 7, 22, 12, 21.6f, 16);
                q.cubicTo(21.3f, 18.6f, 18.6f, 19.2f, 17.2f, 17);
                q.lineTo(15.8f, 15);
                q.lineTo(8.2f, 15);
                q.lineTo(6.8f, 17);
                q.cubicTo(5.4f, 19.2f, 2.7f, 18.6f, 2.4f, 16);
                q.cubicTo(2, 12, 3.5f, 7, 7, 7);
                q.close();
                c.drawPath(q, p);
                c.drawLine(6, 11, 10, 11, p);
                c.drawLine(8, 9, 8, 13, p);
                p.setStyle(Paint.Style.FILL);
                c.drawCircle(15.5f, 10.2f, 1.1f, p);
                c.drawCircle(17.6f, 12.3f, 1.1f, p);
            }
            case "performance" -> {
                c.drawArc(3, 4, 21, 22, 160, 220, false, p);
                c.drawLine(12, 13, 16.2f, 8.6f, p);
                p.setStyle(Paint.Style.FILL);
                c.drawCircle(12, 13, 1.6f, p);
            }
            case "console" -> {
                c.drawRoundRect(2.5f, 4, 21.5f, 20, 3, 3, p);
                q.moveTo(7, 9.5f);
                q.lineTo(10, 12);
                q.lineTo(7, 14.5f);
                c.drawPath(q, p);
                c.drawLine(12.5f, 15, 17, 15, p);
            }
            case "report" -> {
                // A checklist: two ticks and an open item.
                for (int i = 0; i < 2; i++) {
                    q.moveTo(3.5f, 6.3f + i * 6);
                    q.lineTo(5.2f, 8 + i * 6);
                    q.lineTo(8.3f, 4.6f + i * 6);
                }
                c.drawPath(q, p);
                c.drawCircle(6, 18.4f, 1.6f, p);
                for (int i = 0; i < 3; i++) c.drawLine(12, 6.4f + i * 6, 20.5f, 6.4f + i * 6, p);
            }
            case "library" -> {
                c.drawRoundRect(3.5f, 3.5f, 10.5f, 10.5f, 2, 2, p);
                c.drawRoundRect(13.5f, 3.5f, 20.5f, 10.5f, 2, 2, p);
                c.drawRoundRect(3.5f, 13.5f, 10.5f, 20.5f, 2, 2, p);
                c.drawRoundRect(13.5f, 13.5f, 20.5f, 20.5f, 2, 2, p);
            }
            case "sources" -> {
                // A feed: two arcs centred on the dot they spread from. The glyph's
                // box (4.4–19.4 across, 4.6–19.6 down) sits on the grid's centre.
                p.setStyle(Paint.Style.FILL);
                c.drawCircle(6.5f, 17.5f, 2.1f, p);
                p.setStyle(Paint.Style.STROKE);
                c.drawArc(0, 11, 13, 24, 270, 90, false, p);
                c.drawArc(-5.5f, 5.5f, 18.5f, 29.5f, 270, 90, false, p);
            }
            case "settings" -> {
                c.drawLine(4, 7, 20, 7, p);
                c.drawLine(4, 12, 20, 12, p);
                c.drawLine(4, 17, 20, 17, p);
                p.setStyle(Paint.Style.FILL);
                c.drawCircle(9, 7, 2.3f, p);
                c.drawCircle(15.5f, 12, 2.3f, p);
                c.drawCircle(7.5f, 17, 2.3f, p);
            }
            case "pause" -> {
                p.setStyle(Paint.Style.FILL);
                c.drawRoundRect(6.5f, 5, 10, 19, 1.2f, 1.2f, p);
                c.drawRoundRect(14, 5, 17.5f, 19, 1.2f, 1.2f, p);
            }
            case "play" -> {
                p.setStyle(Paint.Style.FILL);
                q.moveTo(8, 5);
                q.lineTo(19, 12);
                q.lineTo(8, 19);
                q.close();
                c.drawPath(q, p);
            }
            case "restart" -> {
                // A clockwise turn, one stroke from the right round to the
                // upper right, with its head at the end of the stroke.
                q.addArc(5, 5, 19, 19, 0, 315);
                q.lineTo(19, 8.9f);
                q.moveTo(19, 5);
                q.lineTo(19, 8.9f);
                q.lineTo(15.1f, 8.9f);
                c.drawPath(q, p);
            }
            case "close" -> {
                c.drawLine(6.5f, 6.5f, 17.5f, 17.5f, p);
                c.drawLine(17.5f, 6.5f, 6.5f, 17.5f, p);
            }
            case "device" -> {
                c.drawRoundRect(3, 5, 21, 17, 2.5f, 2.5f, p);
                c.drawLine(9, 20, 15, 20, p);
            }
            case "add" -> {
                c.drawLine(12, 5, 12, 19, p);
                c.drawLine(5, 12, 19, 12, p);
            }
            case "info" -> {
                c.drawCircle(12, 12, 9, p);
                c.drawLine(12, 11, 12, 16.5f, p);
                p.setStyle(Paint.Style.FILL);
                c.drawCircle(12, 7.6f, 1.2f, p);
            }
            case "lock" -> {
                c.drawRoundRect(5.5f, 10.5f, 18.5f, 20, 2.2f, 2.2f, p);
                q.moveTo(8.5f, 10.5f);
                q.lineTo(8.5f, 8);
                q.cubicTo(8.5f, 3.4f, 15.5f, 3.4f, 15.5f, 8);
                q.lineTo(15.5f, 10.5f);
                c.drawPath(q, p);
            }
            default -> {}
        }
        c.restore();
        p.setStyle(Paint.Style.FILL);
    }

    /** A title's tint in the feed. Warm tones for play, green for learning, ivory for samples. */
    public static int genreColor(String genre) {
        String g = genre == null ? "" : genre.toLowerCase(java.util.Locale.ROOT);
        if (g.contains("creative") || g.contains("casual") || g.contains("puzzle")) return ACCENT;
        if (g.contains("racing") || g.contains("sport")) return WARN;
        if (g.contains("action") || g.contains("shoot") || g.contains("fight")) return BAD;
        if (g.contains("educ") || g.contains("sim") || g.contains("science")) return GOOD;
        if (g.contains("sample")) return IVORY;
        return MUTED;
    }

    /**
     * A cover print filling a rounded rectangle. While a title has none yet, a
     * quiet wash in its tint holds the place, so rows never jump.
     */
    public static void cover(Canvas c, Paint p, Bitmap art, int tint, float x, float y, float w, float h, float r) {
        if (art == null) {
            p.setColor(mix(RAISED, tint, .22f));
            c.drawRoundRect(x, y, x + w, y + h, r, r, p);
            return;
        }
        BitmapShader shader = new BitmapShader(art, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
        Matrix m = new Matrix();
        m.setScale(w / art.getWidth(), h / art.getHeight());
        m.postTranslate(x, y);
        shader.setLocalMatrix(m);
        p.setColor(0xff000000);
        p.setFilterBitmap(true);
        p.setShader(shader);
        c.drawRoundRect(x, y, x + w, y + h, r, r, p);
        p.setShader(null);
    }
}

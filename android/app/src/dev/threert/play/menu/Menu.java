package dev.threert.play.menu;

import android.app.Activity;
import android.app.ActivityOptions;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import java.util.*;
import org.json.*;

/**
 * The game menu: one native menu for every handheld, hosted where it fits.
 *
 * <ul>
 * <li>On a dual-screen handheld (Retroid Pocket Duo, AYN Thor) it lives on the
 * second screen: always visible, always touchable. In the library it holds
 * the list of titles and the main screen shows the selected one, so the
 * D-pad means one thing on both screens ({@link #libraryStep}).</li>
 * <li>On a single screen it is a side sheet over the game, opened by Back,
 * L3, the menu button or the handle in the corner. In the library, L3, the
 * menu button or the ThreeRT mark opens it on Sources and Settings.</li>
 * </ul>
 *
 * Either way the same pages appear (touchpad or keys, controls, performance,
 * console; in-app creation tools join them later) and the controller can
 * drive them: Back, L3 or the menu button hands the controller to the menu,
 * B gives it back to the game. Nothing here requires a game change: input
 * reaches the game as ordinary DOM events (android/runtime/companion.ts).
 *
 * Threading: every method runs on the UI thread except {@link #frame} and
 * {@link #source}, which are safe from any thread and never block.
 */
public final class Menu implements DisplayManager.DisplayListener {
    static final String TAG = "ThreeRT.menu";

    /** What the shell offers the menu. Implemented by the Activity. */
    public interface Host {
        /** Delivers an event to the running guest realm (library or game). */
        void send(JSONObject event);
        /** "library", "restart", "pause" or "resume". */
        void command(String action);
        /** The menu took the controller: release whatever the game holds. */
        void grab();
        /** Asks the person where to keep a compatibility report as a text file. */
        void saveReport(String name, String text);
    }

    final Activity activity;
    final Host host;
    final Handler ui = new Handler(Looper.getMainLooper());
    final DisplayManager displays;
    final Cursor cursor;
    final Sheet sheet;
    private SecondScreen screen;
    private boolean resumed, enabled = true, engaged;
    /** The layout the library guest was last told: true once it shows the selected title beside the second screen's list. */
    private boolean libraryDual;
    private final Set<Integer> swallow = new HashSet<>();
    private int stickX, stickY;

    // Model. Hosts are torn down and rebuilt (display unplugged, app
    // backgrounded) and always repopulated from here.
    enum Mode { NONE, LIBRARY, LOADING, PLAYING, ENDED }
    Mode mode = Mode.NONE;
    Catalog catalog = new Catalog(null);
    JSONObject focus = new JSONObject(), session;
    String stage = "", endHeading = "", endDetail = "";
    boolean endFailure, paused;
    final LinkedHashSet<String> keys = new LinkedHashSet<>();
    /** Every key found in the game's code, mapped to the controller or not: the second screen's keyboard lights them. */
    final LinkedHashSet<String> read = new LinkedHashSet<>();
    final Console console = new Console(400);
    boolean pointerLock;
    final Stats stats = new Stats();
    /** A packaged game (threert build): there is no library, and leaving quits the app. */
    final boolean app;
    /** The ray tracing switch's saved state: the preference, this GPU, the locks. */
    public final dev.threert.play.RayTracing rays;

    /** The kept compatibility reports (docs/DIAGNOSTICS.md). */
    final dev.threert.play.Reports reports;

    public Menu(Activity activity, Host host, dev.threert.play.Reports reports, boolean app) {
        // (Its views read this as they are made.)
        this.app = app;
        this.reports = reports;
        reports.changed = () -> { for (MenuView v : views()) v.reportsChanged(); };
        this.activity = activity;
        this.host = host;
        rays = new dev.threert.play.RayTracing(activity);
        displays = activity.getSystemService(DisplayManager.class);
        cursor = new Cursor(activity);
        sheet = new Sheet(this);
        enabled = activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getBoolean("secondScreen", true);
        if (displays != null) displays.registerDisplayListener(this, ui);
    }

    /** "--es dual off" keeps the menu on the main screen even with a second
     * screen attached, "--es dual on" moves it back. The choice persists. */
    public void intent(android.content.Intent intent) {
        String flag = intent == null ? null : intent.getStringExtra("dual");
        if (!"on".equals(flag) && !"off".equals(flag)) return;
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putBoolean("secondScreen", flag.equals("on")).apply();
        enabled = flag.equals("on");
        sync();
    }

    /** The main screen's pointer layer. Place it over the game viewport; it never takes input. */
    public View cursorLayer() { return cursor; }

    /** The main screen's menu layer: the side sheet, its handle and hints.
     * Place it over the whole window, above the cursor; it passes touches through. */
    public View overlayLayer() { return sheet.layer; }

    /** Width in physical pixels to leave clear at the HUD's upper right corner. */
    public int handleInset() { return sheet.handleInset(); }

    /** Whether the menu sits on a second screen right now. */
    public boolean docked() { return screen != null; }

    private Display target() {
        if (displays == null) return null;
        // A presentation display that is not the Activity's own. Retroid and
        // AYN expose the lower panel as a built-in display with FLAG_PRESENTATION.
        Display own = own();
        for (Display d : displays.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION)) {
            if ((own == null || d.getDisplayId() != own.getDisplayId()) && d.isValid() && d.getState() != Display.STATE_OFF) return d;
        }
        return null;
    }

    /** The display the Activity is on now. It follows the Activity when its task moves. */
    private Display own() {
        return android.os.Build.VERSION.SDK_INT >= 30 ? activity.getDisplay() : activity.getWindowManager().getDefaultDisplay();
    }

    private void sync() {
        Display d = resumed && enabled ? target() : null;
        if (screen != null && (d == null || screen.getDisplay().getDisplayId() != d.getDisplayId())) {
            screen.dismiss();
            screen = null;
            engage(false);
        }
        if (d != null && screen == null) {
            try {
                screen = new SecondScreen(this, d);
                screen.show();
                sheet.close(false);
                screen.view.render();
            } catch (RuntimeException e) {
                // WindowManager.InvalidDisplayException and friends: a panel
                // that went away between the query and the window.
                Log.w(TAG, "Second screen unavailable", e);
                screen = null;
            }
        }
        sheet.sync();
        // The library lays out for the screens it has. Only while resumed: pausing
        // dismisses the second screen for a moment, and the library is hidden then.
        if (resumed && mode == Mode.LIBRARY && libraryDual != (screen != null)) {
            libraryDual = screen != null;
            host.send(json("layout", "dual", libraryDual));
        }
    }

    /** Whether the menu will sit on a second screen. Asked before the library boots, while the
     * Activity is still starting; {@link #sync} tells the library when it changes. */
    public boolean dualScreen() {
        libraryDual = enabled && target() != null;
        return libraryDual;
    }

    // A dual-screen handheld's launcher can sit on the lower panel (Retroid's
    // can): opened from there, the whole app lands on the panel and the menu
    // has no second screen left. Asking for the main screen moves the task,
    // the same Activity and a game in it included. Once per landing, so a
    // device that refuses the move is left alone.
    private boolean moving;

    /** Moves the app to the main screen when it opened on a panel the menu would use. */
    private void claimMainScreen() {
        Display own = own();
        if (own == null || own.getDisplayId() == Display.DEFAULT_DISPLAY) { moving = false; return; }
        if (moving || !enabled || (own.getFlags() & Display.FLAG_PRESENTATION) == 0 || displays == null) return;
        Display main = displays.getDisplay(Display.DEFAULT_DISPLAY);
        if (main == null || main.getState() == Display.STATE_OFF) return;
        moving = true;
        Intent again = new Intent(activity.getIntent()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        try {
            activity.startActivity(again, ActivityOptions.makeBasic().setLaunchDisplayId(Display.DEFAULT_DISPLAY).toBundle());
            Log.i(TAG, "Opened on display " + own.getDisplayId() + ", moving to the main screen");
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not move to the main screen", e);
        }
    }

    /**
     * The Activity's window may be on another screen than when it resumed. Call when the
     * window attaches, gains focus or its configuration changes.
     *
     * A launcher on the lower panel can pull a running task onto it: send it back. And
     * opened from the AYN Thor's lower panel (Android 13), the move to the main screen
     * lands after onResume with no configuration or display change: the Activity resumes
     * still on the panel and is on the main screen once its window attaches. Nothing
     * else would bring the second screen up there.
     */
    public void windowMoved() { claimMainScreen(); sync(); }

    public void resume() { resumed = true; claimMainScreen(); sync(); }
    public void pause() { resumed = false; engage(false); sync(); cursor.hide(true); }
    public void destroy() {
        resumed = false;
        sync();
        if (displays != null) displays.unregisterDisplayListener(this);
    }

    @Override public void onDisplayAdded(int id) { sync(); }
    @Override public void onDisplayRemoved(int id) { sync(); }
    @Override public void onDisplayChanged(int id) { sync(); }

    /** The views that show the menu now: the second screen's, the sheet's or both. */
    List<MenuView> views() {
        List<MenuView> out = new ArrayList<>(2);
        if (screen != null && screen.view != null) out.add(screen.view);
        if (sheet.view != null) out.add(sheet.view);
        return out;
    }

    private void render() { for (MenuView v : views()) v.render(); sheet.sync(); }

    // ---- Shell state ------------------------------------------------------

    public void catalog(JSONObject json) {
        Catalog next = new Catalog(json, hiddenSources(json));
        next.retainCovers(catalog);
        next.caps = catalog.caps;
        next.mode = catalog.mode;
        catalog = next;
    }

    /** The titles changed (a GitHub project was added or its threert.json refreshed): both screens list them now. */
    public void catalogChanged(JSONObject json) {
        String slug = focus.optString("slug");
        catalog(json);
        int index = Math.max(0, catalog.indexOf(slug));
        JSONObject game = catalog.game(index);
        slug = game == null ? "" : game.optString("slug");
        try {
            focus = new JSONObject(focus.toString()).put("index", index).put("slug", slug);
        } catch (JSONException ignored) {}
        if (mode == Mode.LIBRARY) host.send(json("catalog", "catalog", catalog.shown(), "selected", slug, "covers", catalog.missingCovers()));
        for (MenuView v : views()) v.catalogChanged();
    }

    /** Moves the library's selection to a title (a threert:// link opened). */
    public void select(String slug) {
        int index = catalog.indexOf(slug);
        if (index < 0) return;
        try { focus = new JSONObject(focus.toString()).put("index", index).put("slug", slug); } catch (JSONException ignored) {}
        if (mode == Mode.LIBRARY) host.send(json("set", "selected", index));
        for (MenuView v : views()) v.focus();
    }

    // ---- Input (android/INPUT.md) ------------------------------------------------

    /** Whether the menu will sit on a second screen, without telling the library. */
    public boolean auxiliary() { return enabled && target() != null; }

    /** The input mode the user chose in Settings, or null for the device's default. */
    public String inputPreference() {
        return activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getString("inputMode", null);
    }

    /** Settings: play by controller or by touch on a device that has both. */
    void setInputPreference(String mode) {
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putString("inputMode", mode).apply();
        host.command("input");
    }

    /** The device's capabilities or input mode changed (a controller came or went, or Settings). */
    public void input(Set<String> caps, String mode) {
        catalog.caps = new LinkedHashSet<>(caps);
        catalog.mode = mode;
        for (MenuView v : views()) v.inputChanged();
        sheet.sync();
    }

    /** The modes this device offers, controller first. */
    List<String> inputModes() { return dev.threert.play.Admission.modes(catalog.caps); }

    boolean touchMode() { return dev.threert.play.Admission.TOUCH.equals(catalog.mode); }

    /** The catalog for the library guest: the titles of the sources the user shows. */
    public JSONObject libraryCatalog() { return catalog.shown(); }

    private Set<String> hiddenSources(JSONObject json) {
        android.content.SharedPreferences prefs = activity.getSharedPreferences("menu", Activity.MODE_PRIVATE);
        if (prefs.contains("hiddenSources")) return new HashSet<>(prefs.getStringSet("hiddenSources", Collections.emptySet()));
        return defaultHidden(json);
    }

    /**
     * Sources hidden until the person turns them on: Meshy Land ("handheldsOnly" in catalog/sources.json) everywhere
     * but on game handhelds (the user's rule, 2026-12-19: on a phone, unasked-for Meshy Land titles look like
     * something slipped in). EdinburghRT and GitHub projects show everywhere.
     */
    private Set<String> defaultHidden(JSONObject json) {
        Set<String> out = new HashSet<>();
        JSONArray list = json == null ? null : json.optJSONArray("sources");
        if (list == null || dev.threert.play.Capabilities.handheld(activity)) return out;
        for (int i = 0; i < list.length(); i++) {
            JSONObject s = list.optJSONObject(i);
            if (s != null && s.optBoolean("handheldsOnly")) out.add(s.optString("id"));
        }
        return out;
    }

    /** Whether a source is hidden on this device until turned on (Sources explains it). */
    boolean offByDefault(String id) {
        return !dev.threert.play.Capabilities.handheld(activity) && catalog.handheldsOnly(id);
    }

    /** Shows or hides a source's titles on both screens. The last shown source stays. */
    void showSource(String id, boolean on) {
        Set<String> hidden = new HashSet<>(catalog.hidden);
        if (on) hidden.remove(id);
        else {
            hidden.add(id);
            boolean any = false;
            for (Catalog.Source s : catalog.sources) any |= !hidden.contains(s.id()) && catalog.count(s.id()) > 0;
            if (!any) return;
        }
        setHidden(hidden);
    }

    /** Back to the sources the app ships with: every source shown. */
    void restoreSources() { setHidden(Collections.emptySet()); }

    private void setHidden(Set<String> hidden) {
        if (hidden.equals(catalog.hidden)) return;
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putStringSet("hiddenSources", new HashSet<>(hidden)).apply();
        String slug = focus.optString("slug");
        catalog.hide(hidden);
        int index = catalog.indexOf(slug);
        if (index < 0) index = 0;
        JSONObject game = catalog.game(index);
        slug = game == null ? "" : game.optString("slug");
        try {
            focus = new JSONObject(focus.toString()).put("index", index).put("slug", slug);
        } catch (JSONException ignored) {}
        if (mode == Mode.LIBRARY) host.send(json("catalog", "catalog", catalog.shown(), "selected", slug, "covers", catalog.missingCovers()));
        for (MenuView v : views()) v.catalogChanged();
    }

    /** Titles the library guest should paint a cover for; empty once all have one. */
    public JSONArray missingCovers() { return catalog.missingCovers(); }

    /** A cover print from the library guest: a base64 image, the same art as its tile. */
    public void cover(String slug, String image) {
        Bitmap art;
        try {
            byte[] bytes = Base64.decode(image, Base64.DEFAULT);
            art = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        } catch (IllegalArgumentException e) { return; }
        if (art == null) return;
        art.prepareToDraw();
        catalog.cover(slug, art);
        for (MenuView v : views()) v.coversChanged();
    }

    public void library(JSONObject state) {
        if (state != null) focus = state;
        mode = Mode.LIBRARY;
        session = null;
        hybrid = false;
        paused = false;
        engage(false);
        sheet.close(false);
        resetSession();
        render();
        // Hold key focus on the menu's layer, as the menu does when it takes the
        // controller. With nothing focused, Android spends the first D-pad press
        // after a touch on leaving touch mode, and the library misses it.
        sheet.layer.requestFocus();
    }

    /** The library guest reports its selection and settings after each change. */
    public void focus(JSONObject state) {
        focus = state;
        if (mode == Mode.LIBRARY) for (MenuView v : views()) v.focus();
    }

    public void session(JSONObject boot) {
        session = boot;
        JSONObject game = boot == null ? null : boot.optJSONObject("game");
        hybrid = game != null && game.has("package") && "hybrid".equals(game.optString("renderer"));
        rayLocked = hybrid && boot.optBoolean("rayLocked");
        rayWanted = boot != null && boot.optBoolean("rayTracing", true);
        rayTracing = null;
        rayAvailable = false;
        // A GPU known to have no ray queries shows Raster before the page says so again.
        rayReason = Boolean.FALSE.equals(rays.hardware()) ? "hardware" : "";
        raySwitching = rayNotice = false;
        ui.removeCallbacks(raySettle);
        diagnostics = new ArrayList<>();
        sheet.close(false);
        engage(false);
        mode = Mode.LOADING;
        stage = "Starting runtime";
        paused = false;
        resetSession();
        render();
    }

    public void stage(String message) {
        if (mode != Mode.LOADING || message == null) return;
        String title = session == null ? "" : session.optString("title");
        stage = message.startsWith(title + "   ·   ") ? message.substring(title.length() + 7) : message;
        for (MenuView v : views()) v.stage();
    }

    public void started() {
        if (mode != Mode.LOADING) return;
        mode = Mode.PLAYING;
        for (MenuView v : views()) v.started();
        sheet.sync();
    }

    public void ended(String heading, String detail, boolean failure) {
        if (mode == Mode.LIBRARY || mode == Mode.NONE) return;
        mode = Mode.ENDED;
        endHeading = heading;
        endDetail = detail == null ? "" : detail;
        endFailure = failure;
        if (failure) console.add("error", heading + ": " + endDetail);
        cursor.hide(true);
        sheet.close(true);
        engage(false);
        render();
    }

    /** The Activity paused or resumed the game for the menu's Pause button. */
    public void paused(boolean value) {
        paused = value;
        for (MenuView v : views()) v.actions();
    }

    private void resetSession() {
        keys.clear();
        read.clear();
        console.clear();
        pointerLock = false;
        stats.reset();
        cursor.reset();
    }

    JSONObject game() { return session == null ? null : session.optJSONObject("game"); }

    /** Messages a game realm posts with type "companion". */
    public void guest(JSONObject msg) {
        if (mode != Mode.LOADING && mode != Mode.PLAYING) return;
        if (msg.has("console")) {
            JSONArray lines = msg.optJSONArray("console");
            for (int i = 0; lines != null && i < lines.length(); i++) {
                JSONArray l = lines.optJSONArray(i);
                if (l != null) console.add(l.optString(0, "log"), l.optString(1));
            }
            int dropped = msg.optInt("dropped");
            if (dropped > 0) console.add("info", dropped + " more lines not shown");
            for (MenuView v : views()) v.consoleChanged();
        }
        if (msg.has("pointerLock")) {
            pointerLock = msg.optBoolean("pointerLock");
            if (pointerLock) cursor.hide(false);
            for (MenuView v : views()) v.pointerLockChanged();
        }
        if (msg.has("keys")) addKeys(msg.optJSONArray("keys"));
    }

    private void addKeys(JSONArray list) {
        boolean changed = false;
        Set<String> mapped = mappedKeys();
        for (int i = 0; list != null && i < list.length(); i++) {
            String k = list.optString(i);
            if (!Theme.isKey(k)) continue;
            changed |= read.add(k);
            if (!mapped.contains(k) && keys.size() < 18) changed |= keys.add(k);
        }
        if (changed) for (MenuView v : views()) v.keysChanged();
    }

    /** Keys the controller profile already sends: no keycap needed for them. */
    Set<String> mappedKeys() {
        HashSet<String> out = new HashSet<>();
        JSONObject game = game(), controls = game == null ? null : game.optJSONObject("controls");
        if (controls == null) return out;
        for (Iterator<String> it = controls.keys(); it.hasNext(); ) {
            String button = it.next(), value = controls.optString(button);
            if (button.equals("stick") || button.equals("aim")) {
                if (value.equals("wasd")) out.addAll(List.of("KeyW", "KeyA", "KeyS", "KeyD"));
                if (value.equals("arrows")) out.addAll(List.of("ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"));
            } else out.add(value);
        }
        return out;
    }

    /** Executable source fetched for the session (any thread). Scans it for
     * keyboard codes so keys without a controller binding get a keycap. */
    public void source(String url, byte[] body) {
        if (body == null || body.length < 64) return;
        String lower = url == null ? "" : url.toLowerCase(Locale.ROOT);
        // Shared engine modules list every key of every bundled control
        // scheme. Only the app's own code tells which keys it reads.
        if (lower.contains("/three.") || lower.contains("three.module") || lower.contains("/addons/")
                || lower.contains("/jsm/") || lower.contains("node_modules")) return;
        JSONObject session = this.session;
        List<String> found = KeyScan.scan(body);
        if (found.isEmpty()) return;
        ui.post(() -> {
            if (this.session != session) return;
            addKeys(new JSONArray(found));
        });
    }

    // ---- Ray tracing (docs/RAY-TRACING-SWITCH.md) ---------------------------------------------------

    /** The switch's six cases, as every client shows them, plus PENDING: before the page's first report. */
    enum Ray { NONE, PENDING, ON, OFF, SWITCHING, NO_HARDWARE, LOCKED }

    /** A hybrid project plays: only then is there a switch. */
    boolean hybrid;
    /** The shell saw this project fail raster on this GPU: its switch stays on. */
    boolean rayLocked;
    /** What the session asked the page for, and what the page last said (null before its first report). */
    boolean rayWanted = true;
    Boolean rayTracing;
    boolean rayAvailable, raySwitching;
    String rayReason = "";
    /** The next report answers the person's switch: it gets the notice. */
    private boolean rayNotice;
    private final Runnable raySettle = () -> { if (raySwitching) { raySwitching = false; rayChanged(); } };

    Ray ray() {
        if (!hybrid || (mode != Mode.LOADING && mode != Mode.PLAYING)) return Ray.NONE;
        if (rayLocked) return Ray.LOCKED;
        if (raySwitching) return Ray.SWITCHING;
        if (rayTracing == null) return "hardware".equals(rayReason) ? Ray.NO_HARDWARE : Ray.PENDING;
        if (!rayAvailable) return Ray.NO_HARDWARE;
        return rayTracing ? Ray.ON : Ray.OFF;
    }

    /** Whether the lamp is lit: the report, or what was asked while switching and before the first report. */
    boolean rayShownOn() {
        if (rayLocked) return true;
        if (raySwitching || rayTracing == null) return rayWanted;
        return rayTracing && rayAvailable;
    }

    /** Why the switch cannot switch, in the doc's words; null when it can. */
    String rayReasonText() {
        return switch (ray()) {
            case LOCKED -> RayCard.LOCKED;
            case NO_HARDWARE -> "hardware".equals(rayReason) ? RayCard.NO_HARDWARE : RayCard.UNAVAILABLE;
            default -> null;
        };
    }

    /** The pill or a row was pressed. Where it cannot switch, it says why. */
    void toggleRayTracing(android.view.View from) {
        Ray s = ray();
        if (s != Ray.ON && s != Ray.OFF && s != Ray.PENDING) { if (s != Ray.SWITCHING) explain(from); return; }
        setRayTracing(!rayShownOn());
    }

    /** The in-player switch: writes the device's preference and switches the running project in place. */
    void setRayTracing(boolean on) {
        Ray s = ray();
        if (s != Ray.ON && s != Ray.OFF && s != Ray.PENDING) { rayChanged(); return; }
        rays.prefer(on);
        rayWanted = on;
        raySwitching = rayNotice = true;
        host.command(on ? "rayTracing:on" : "rayTracing:off");
        rayChanged();
        // A paused page answers when it draws again; the pill stops pulsing in any case.
        ui.removeCallbacks(raySettle);
        ui.postDelayed(raySettle, 5000);
    }

    /** The page's report ({type:"rayTracing", enabled, available, reason?, adapter?}). */
    public void rayTracing(boolean enabled, boolean available, String reason, String adapter) {
        rays.reported(adapter, available, reason);
        boolean answered = rayNotice;
        rayNotice = raySwitching = false;
        ui.removeCallbacks(raySettle);
        rayTracing = enabled;
        rayAvailable = available;
        rayReason = reason == null ? "" : reason;
        if (available) rayWanted = enabled;
        if (answered && available) notice(enabled ? "Ray tracing on" : "Ray tracing off  ·  drawn raster", 1500);
        rayChanged();
    }

    /** The project was reopened traced after it failed raster here. */
    public void rayLockedNotice() { notice(RayCard.LOCKED.replace(".", ", so it stays on."), 4500); }

    void rayChanged() {
        for (MenuView v : views()) v.rayTracingChanged();
        sheet.rayTracingChanged();
    }

    /** A short notice at the top centre of the main screen, over the picture. */
    void notice(String text, int ms) { sheet.toast(text, ms); }

    /** The explainer card, on the screen the press came from. */
    void explain(android.view.View from) {
        if (screen != null && screen.view != null && from != null && from.getRootView() == screen.view.getRootView()) screen.view.explain();
        else sheet.explain(from);
    }

    /** The switch's line for Settings: this device's GPU, from the last report. */
    public String rayCapability() {
        Boolean hw = rays.hardware();
        String gpu = rays.adapter();
        if (hw == null) return "Open a ray traced project once to check this GPU.";
        return hw ? "This GPU traces rays" + (gpu.isEmpty() ? "." : " (" + gpu + ").")
            : "This GPU has no ray tracing hardware: projects draw raster.";
    }

    /** The page's diagnostic report as lines (Settings → Diagnostics), newest. */
    List<String> diagnostics = new ArrayList<>();

    /** Whether the person asked for diagnostics (Settings): the next title opens with its report on the Stats page. */
    public boolean diagnosticsOn() { return activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getBoolean("diagnostics", false); }

    void setDiagnostics(boolean on) { activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putBoolean("diagnostics", on).apply(); }

    /** Whether the rendering statistics are over the game (docs/STATS.md): the row on the Stats page. */
    public boolean statsShown() { return activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getBoolean("stats", false); }

    void setStats(boolean on) {
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putBoolean("stats", on).apply();
        host.command(on ? "stats:on" : "stats:off");
    }

    /** A diagnostic report from the page (three-hybrid.ts report()). */
    public void diagnostic(JSONObject m) {
        List<String> lines = new ArrayList<>();
        if (!m.optString("gpu").isEmpty()) lines.add("GPU  " + m.optString("gpu"));
        if (m.has("rayQueries")) lines.add("Ray queries  " + (m.optBoolean("rayQueries") ? "yes" : "no"));
        JSONObject h = m.optJSONObject("hybrid");
        if (h != null) {
            if (h.has("error")) lines.add("Ray tracing  " + h.optString("error"));
            else {
                lines.add("Ray tracing  " + (h.optBoolean("active") ? "active" : "off") + (h.optString("rasterReason").isEmpty() ? "" : " · " + h.optString("rasterReason")));
                lines.add("Trace size  " + h.optString("size") + " · denoiser " + h.optString("denoiser") + " · upscaler " + h.optString("upscaler"));
                lines.add("Instances  " + h.optInt("instances") + " · lights " + h.optInt("lights") + (h.optInt("skippedMeshes") > 0 ? " · skipped " + h.optInt("skippedMeshes") : ""));
            }
        } else if (m.has("hybrid")) lines.add("Ray tracing  " + m.optString("hybrid"));
        if (lines.isEmpty()) return;
        diagnostics = lines;
        for (MenuView v : views()) v.diagnosticChanged();
    }

    /** Render-thread frame sample: never blocks, never allocates. */
    public void frame(long vsync, long[] s, int height, int thermal) {
        stats.add(vsync, s[0] != 0, s[3], s[11], height, thermal);
    }

    // ---- Compatibility reports (docs/DIAGNOSTICS.md) --------------------------------------------------

    /** A title is starting or playing: its report is still being written. */
    boolean running() { return mode == Mode.LOADING || mode == Mode.PLAYING; }

    /** The game menu's Report page opened: the page reports again, with a frame rate. */
    void askReport() { if (running()) host.send(json("compatibility")); }

    /** The failure card's Report: the menu opens on that session's report. */
    public void showReport() {
        if (reports.current() == null) return;
        if (screen != null) { screen.view.report(); engage(true); } else sheet.show("report");
    }

    /** What came of a Copy or a Save. */
    public void said(String text) { sheet.toast(text); }

    // ---- Talking to the guests ---------------------------------------------------

    void sendGuest(Object... fields) { host.send(json("companion", fields)); }

    /** Changes a library setting the main screen's library owns. */
    void librarySet(Object... fields) {
        if (mode == Mode.LIBRARY) host.send(json("set", fields));
    }

    /** Presses a library button (Play is A, Benchmark is Y), as the controller would. */
    void libraryButton(String code) {
        if (mode != Mode.LIBRARY) return;
        host.send(json("button", "code", code, "down", true));
        host.send(json("button", "code", code, "down", false));
    }

    private static JSONObject json(String type, Object... fields) {
        JSONObject e = new JSONObject();
        try {
            e.put("type", type);
            for (int i = 0; i + 1 < fields.length; i += 2) e.put((String) fields[i], fields[i + 1]);
        } catch (JSONException ignored) {}
        return e;
    }

    // ---- The controller ------------------------------------------------------------

    /** Back, L3 or the menu button in a game; L3, the menu button or the mark in the
     * library. Opens the menu, or hands the second screen the controller. False
     * when there is no menu to open. */
    public boolean summon() {
        boolean library = mode == Mode.LIBRARY;
        if (!library && mode != Mode.LOADING && mode != Mode.PLAYING) return false;
        if (screen != null) {
            engage(!engaged);
            if (engaged) sheet.toast("Controller on the lower screen  ·  B returns to " + (library ? "the library" : "the game"));
        } else if (sheet.open) sheet.close(true);
        else sheet.show();
        return true;
    }

    /**
     * A direction pressed in the library on a dual-screen handheld. The second
     * screen holds the only list of titles, so the D-pad follows its layout:
     * up and down step through the list, left and right through the source
     * filter above it. The main screen shows whatever the list selects. True
     * when the list took the direction (press and release alike).
     */
    public boolean libraryStep(String code, boolean down) {
        if (mode != Mode.LIBRARY || screen == null || screen.view == null || engaged) return false;
        int dx = code.equals("left") ? -1 : code.equals("right") ? 1 : 0;
        int dy = code.equals("up") ? -1 : code.equals("down") ? 1 : 0;
        if (dx == 0 && dy == 0) return false;
        // While a title opens, the library ignores selections; so does the list.
        if (down && !focus.optBoolean("busy")) screen.view.libraryStep(dx, dy);
        return true;
    }

    /** Closes the sheet, or gives the controller back to the game. */
    void dismiss() {
        if (sheet.open) sheet.close(true);
        else engage(false);
    }

    void engage(boolean on) {
        if (engaged == on) return;
        engaged = on;
        if (on) host.grab();
        stickX = stickY = 0;
        MenuView v = engagedView();
        for (MenuView m : views()) m.nav.activate(on && m == v);
    }

    private MenuView engagedView() { return screen != null ? screen.view : sheet.view; }

    /** Routes a key to the menu while it holds the controller. Call first from dispatchKeyEvent. */
    public boolean key(KeyEvent e) {
        int k = e.getKeyCode();
        if (e.getAction() == KeyEvent.ACTION_UP && swallow.remove(k)) return true;
        if (!engaged) return false;
        if (k == KeyEvent.KEYCODE_VOLUME_UP || k == KeyEvent.KEYCODE_VOLUME_DOWN || k == KeyEvent.KEYCODE_VOLUME_MUTE) return false;
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        swallow.add(k);
        MenuView v = engagedView();
        if (v == null) return true;
        boolean first = e.getRepeatCount() == 0;
        switch (k) {
            case KeyEvent.KEYCODE_DPAD_UP -> v.nav.move(0, -1);
            case KeyEvent.KEYCODE_DPAD_DOWN -> v.nav.move(0, 1);
            case KeyEvent.KEYCODE_DPAD_LEFT -> v.nav.move(-1, 0);
            case KeyEvent.KEYCODE_DPAD_RIGHT -> v.nav.move(1, 0);
            case KeyEvent.KEYCODE_TAB -> v.nav.move(0, e.isShiftPressed() ? -1 : 1);
            case KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER,
                 KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_SPACE -> { if (first) v.nav.press(); }
            case KeyEvent.KEYCODE_BUTTON_L1 -> { if (first) v.cycle(-1); }
            case KeyEvent.KEYCODE_BUTTON_R1 -> { if (first) v.cycle(1); }
            case KeyEvent.KEYCODE_BUTTON_B, KeyEvent.KEYCODE_ESCAPE, KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_BUTTON_MODE,
                 KeyEvent.KEYCODE_BUTTON_THUMBL, KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_BUTTON_START -> { if (first) dismiss(); }
            default -> {}
        }
        return true;
    }

    /** Sticks and hats navigate while the menu holds the controller; the game sees none of it. */
    public boolean motion(MotionEvent e) {
        if (!engaged || !e.isFromSource(InputDevice.SOURCE_JOYSTICK)) return false;
        float hx = e.getAxisValue(MotionEvent.AXIS_HAT_X), hy = e.getAxisValue(MotionEvent.AXIS_HAT_Y);
        float sx = e.getAxisValue(MotionEvent.AXIS_X), sy = e.getAxisValue(MotionEvent.AXIS_Y);
        float x = Math.abs(hx) > .5f ? hx : sx, y = Math.abs(hy) > .5f ? hy : sy;
        int dx = Math.abs(x) > .6f && Math.abs(x) >= Math.abs(y) ? (int) Math.signum(x) : 0;
        int dy = dx == 0 && Math.abs(y) > .6f ? (int) Math.signum(y) : 0;
        // Edge-triggered: one step per push, re-armed near the centre.
        if ((dx != 0 || dy != 0) && (dx != stickX || dy != stickY)) {
            MenuView v = engagedView();
            if (v != null) v.nav.move(dx, dy);
        }
        if (dx != 0 || dy != 0 || (Math.abs(x) < .3f && Math.abs(y) < .3f)) { stickX = dx; stickY = dy; }
        return true;
    }
}

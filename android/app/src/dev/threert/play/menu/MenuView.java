package dev.threert.play.menu;

import android.content.Context;
import android.content.SharedPreferences;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.*;
import dev.threert.play.GraphicsMode;
import java.text.SimpleDateFormat;
import java.util.*;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The menu itself, the same on a second screen and in the single-screen
 * sheet: a navigation rail of pages, a header with the title and its
 * actions, and the selected page. Only the set of pages differs by host and
 * mode:
 *
 * <pre>
 * library, second screen   Library · Sources · Settings
 * library, sheet           Sources · Settings (the main screen is the library)
 * game, second screen      Touchpad · Controls · Performance · Console
 * game, sheet              Keys (when the game reads keys) · Controls · Performance · Console
 * </pre>
 *
 * On a second screen the touchpad's keyboard key opens a full keyboard over
 * the top half of the screen, with the touchpad below it; the rail and the
 * header return when it closes.
 *
 * New tools, such as in-app creation, join as further rail pages.
 */
final class MenuView extends FrameLayout {
    private final Menu menu;
    final boolean docked;
    private final Context ctx;
    final Nav nav;
    private final SharedPreferences prefs;
    private final Rail rail;
    private final Widgets.Title title;
    private final Widgets.Chips chips;
    private final Widgets.IconButton pause, restart, close;
    private final Widgets.Pill leave;
    private final FrameLayout body;
    private final LinearLayout row;
    private final Map<String, View> pages = new HashMap<>();
    private boolean gameMode;

    // Library pages. The feed is on the second screen only.
    private LibraryPages.Library library;
    private LibraryPages.Sources sources;
    private LibraryPages.Settings settings;
    // Game pages.
    private Touchpad pad;
    private KeyDeck keyGrid, shortcuts;
    // The second screen's keyboard: the top half while it is open, the touchpad moved below it.
    private Keyboard keyboard;
    private LinearLayout typing;
    private FrameLayout padHome, padTyping;
    private boolean typingOpen;
    private Legend legend;
    private PerfView perf;
    private TextView diagText;
    // The ray tracing switch (docs/RAY-TRACING-SWITCH.md): a pill in the header and the first row of the first page.
    private final RayPill rayPill;
    private RayRow controlsRay, keysRay;
    private TextView consoleText;
    private Widgets.ScrollPane consoleScroll;
    private Widgets.Segmented consoleFilter;
    private ReportPage report;
    private View end;
    private int consoleRevision = -1, buttons;
    private boolean pageChosen;

    private final Runnable tick = this::tick;
    private final Runnable status = this::status;
    private final Runnable disarm = this::disarm;

    MenuView(Context c, Menu menu, boolean docked) {
        super(c);
        this.ctx = c;
        this.menu = menu;
        this.docked = docked;
        prefs = c.getSharedPreferences("menu", Context.MODE_PRIVATE);
        setBackgroundColor(Theme.BG);

        row = new LinearLayout(c);
        row.setOrientation(LinearLayout.HORIZONTAL);
        rail = new Rail(c);
        rail.onSelect = i -> { clearEnd(); pageChosen = true; show(rail.items.get(i).id(), true); };
        row.addView(rail, new LinearLayout.LayoutParams(-2, -1));

        LinearLayout column = new LinearLayout(c);
        column.setOrientation(LinearLayout.VERTICAL);
        int p = Theme.px(c, 16);
        column.setPadding(p, 0, p, Theme.px(c, 14));
        LinearLayout header = new LinearLayout(c);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        title = new Widgets.Title(c);
        header.addView(title, new LinearLayout.LayoutParams(0, -1, 1));
        chips = new Widgets.Chips(c);
        header.addView(chips, spaced(c, -2));
        rayPill = new RayPill(c, menu, false);
        header.addView(rayPill, spaced(c, -2));
        pause = new Widgets.IconButton(c, "pause", "Pause", () -> menu.host.command(menu.paused ? "resume" : "pause"));
        header.addView(pause, spaced(c, -2));
        restart = new Widgets.IconButton(c, "restart", "Restart", () -> menu.host.command("restart"));
        header.addView(restart, spaced(c, -2));
        leave = new Widgets.Pill(c, menu.app ? "Quit" : "Library", null, false, 40, this::leaveTapped);
        header.addView(leave, spaced(c, -2));
        close = new Widgets.IconButton(c, "close", "Close the menu", menu::dismiss);
        header.addView(close, spaced(c, -2));
        column.addView(header, new LinearLayout.LayoutParams(-1, Theme.px(c, 64)));
        body = new FrameLayout(c);
        column.addView(body, new LinearLayout.LayoutParams(-1, 0, 1));
        row.addView(column, new LinearLayout.LayoutParams(0, -1, 1));
        addView(row, new LayoutParams(-1, -1));

        buildLibrary();
        buildGame();
        if (docked) buildTyping();
        // Last, so the ring draws above everything.
        nav = new Nav(this);
        nav.fallback = () -> typingOpen ? keyboard : rail;
        rail.onPress = () -> nav.move(1, 0);
    }

    private static LinearLayout.LayoutParams spaced(Context c, int width) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(width, -2);
        lp.leftMargin = Theme.px(c, 8);
        return lp;
    }

    private void page(String id, View v) {
        v.setVisibility(GONE);
        body.addView(v, new LayoutParams(-1, -1));
        pages.put(id, v);
    }

    private void buildLibrary() {
        if (docked) {
            library = new LibraryPages.Library(ctx, menu, this);
            page("library", library);
        }
        sources = new LibraryPages.Sources(ctx, menu, this);
        page("sources", sources);
        settings = new LibraryPages.Settings(ctx, menu, this, docked);
        page("settings", settings);
        report = new ReportPage(ctx, menu, () -> show("settings"));
        page("report", report);
    }

    private void buildGame() {
        if (docked) {
            // The touchpad fills the page; its keyboard key opens the keyboard (buildTyping).
            padHome = new FrameLayout(ctx);
            pad = new Touchpad(ctx, new Touchpad.Sink() {
                @Override public void move(float dx, float dy, boolean locked) { pointerMove(dx, dy, locked); }
                @Override public void button(int b, boolean down) { pointerButton(b, down); }
                @Override public void wheel(float dx, float dy, boolean zoom) { pointerWheel(dx, dy, zoom); }
                @Override public void escape() {
                    // Browsers release pointer lock on Escape; the page sees the key too.
                    menu.sendGuest("op", "key", "code", "Escape", "down", true);
                    menu.sendGuest("op", "key", "code", "Escape", "down", false);
                }
                @Override public void keyboard() { typing(!typingOpen, true); }
            });
            padHome.addView(pad, new LayoutParams(-1, -1));
            page("touchpad", padHome);
        } else {
            Widgets.ScrollPane keys = new Widgets.ScrollPane(ctx);
            LinearLayout list = new LinearLayout(ctx);
            list.setOrientation(LinearLayout.VERTICAL);
            keysRay = new RayRow(ctx, menu);
            list.addView(keysRay, rayParams());
            list.addView(new Widgets.Caption(ctx, "Keys this game reads"));
            keyGrid = new KeyDeck(ctx, 4, this::key);
            list.addView(keyGrid, new LinearLayout.LayoutParams(-1, -2));
            TextView note = Widgets.text(ctx, "Touch a key to hold it; several keys can be held at once. "
                + "With the controller, A taps the focused key.", 13, Theme.REGULAR, Theme.FAINT);
            note.setPadding(Theme.px(ctx, 2), Theme.px(ctx, 8), 0, 0);
            list.addView(note);
            keys.addView(list);
            page("keys", keys);
        }

        Widgets.ScrollPane controls = new Widgets.ScrollPane(ctx);
        LinearLayout bindings = new LinearLayout(ctx);
        bindings.setOrientation(LinearLayout.VERTICAL);
        controlsRay = new RayRow(ctx, menu);
        bindings.addView(controlsRay, rayParams());
        shortcuts = new KeyDeck(ctx, 4, (index, down) ->
            menu.sendGuest("op", "deck", "index", Integer.parseInt(index), "down", down));
        bindings.addView(shortcuts, new LinearLayout.LayoutParams(-1, -2));
        legend = new Legend(ctx);
        bindings.addView(legend, new LinearLayout.LayoutParams(-1, -2));
        controls.addView(bindings);
        page("controls", controls);

        perf = new PerfView(ctx, menu.stats);
        // With Settings → Diagnostics, the page's report above the readings.
        LinearLayout stats = new LinearLayout(ctx);
        stats.setOrientation(LinearLayout.VERTICAL);
        diagText = Widgets.text(ctx, "", 12, Theme.REGULAR, Theme.MUTED);
        diagText.setTypeface(Theme.MONO);
        diagText.setPadding(Theme.px(ctx, 4), 0, Theme.px(ctx, 4), Theme.px(ctx, 8));
        diagText.setVisibility(GONE);
        LinearLayout row = new LinearLayout(ctx);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(Theme.px(ctx, 4), 0, Theme.px(ctx, 4), Theme.px(ctx, 10));
        row.addView(Widgets.text(ctx, "Statistics over the game", 15, Theme.MEDIUM, Theme.IVORY), new LinearLayout.LayoutParams(0, -2, 1));
        Widgets.Toggle over = new Widgets.Toggle(ctx, "Statistics over the game");
        over.onChange = menu::setStats;
        over.set(menu.statsShown(), true, false);
        row.addView(over, new LinearLayout.LayoutParams(-2, -2));
        stats.addView(row, new LinearLayout.LayoutParams(-1, -2));
        stats.addView(diagText, new LinearLayout.LayoutParams(-1, -2));
        stats.addView(perf, new LinearLayout.LayoutParams(-1, 0, 1));
        page("performance", stats);

        LinearLayout console = new LinearLayout(ctx);
        console.setOrientation(LinearLayout.VERTICAL);
        LinearLayout bar = new LinearLayout(ctx);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        consoleFilter = new Widgets.Segmented(ctx, "All", "Warnings", "Errors");
        consoleFilter.onSelect = i -> refreshConsole(true);
        bar.addView(consoleFilter, new LinearLayout.LayoutParams(0, -2, 1));
        bar.addView(new Widgets.Pill(ctx, "Clear", null, false, 40, () -> {
            menu.console.clear();
            refreshConsole(true);
        }), spaced(ctx, -2));
        console.addView(bar, new LinearLayout.LayoutParams(-1, -2));
        consoleScroll = new Widgets.ScrollPane(ctx);
        consoleScroll.setBackground(Theme.panel(ctx, Theme.WELL, 0, 14));
        consoleText = new TextView(ctx);
        consoleText.setTypeface(Theme.MONO);
        consoleText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        consoleText.setTextColor(Theme.IVORY);
        consoleText.setLineSpacing(Theme.dp(ctx, 3), 1);
        int cpd = Theme.px(ctx, 14);
        consoleText.setPadding(cpd, cpd, cpd, cpd);
        consoleScroll.addView(consoleText);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-1, 0, 1);
        sp.topMargin = Theme.px(ctx, 10);
        console.addView(consoleScroll, sp);
        page("console", console);
    }

    private LinearLayout.LayoutParams rayParams() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = Theme.px(ctx, 12);
        return lp;
    }

    /** The explainer, at the top right of this menu, under its header. */
    void explain() { RayCard.show(this, menu, 60); }

    private void key(String code, boolean down) { menu.sendGuest("op", "key", "code", code, "down", down); }

    /** The keyboard layer: a full keyboard over the top half of the second screen, the touchpad below. */
    private void buildTyping() {
        typing = new LinearLayout(ctx);
        typing.setOrientation(LinearLayout.VERTICAL);
        typing.setBackgroundColor(Theme.BG);
        int p = Theme.px(ctx, 8);
        typing.setPadding(p, p, p, p);
        typing.setClickable(true);
        keyboard = new Keyboard(ctx, this::key);
        typing.addView(keyboard, new LinearLayout.LayoutParams(-1, 0, 1));
        padTyping = new FrameLayout(ctx);
        LinearLayout.LayoutParams pp = new LinearLayout.LayoutParams(-1, 0, 1);
        pp.topMargin = Theme.px(ctx, 6);
        typing.addView(padTyping, pp);
        typing.setVisibility(GONE);
        addView(typing, new LayoutParams(-1, -1));
    }

    /** Opens or closes the keyboard. Every held key and button is let go either way. */
    private void typing(boolean open, boolean animate) {
        if (typing == null || open == typingOpen) return;
        typingOpen = open;
        pad.releaseAll();
        keyboard.releaseAll();
        ((ViewGroup) pad.getParent()).removeView(pad);
        (open ? padTyping : padHome).addView(pad, new LayoutParams(-1, -1));
        pad.typing = open;
        typing.setVisibility(open ? VISIBLE : GONE);
        row.setVisibility(open ? INVISIBLE : VISIBLE);
        if (open && animate) {
            keyboard.setTranslationY(-Theme.dp(ctx, 24));
            keyboard.setAlpha(0);
            keyboard.animate().translationY(0).alpha(1).setDuration(220).setInterpolator(Theme.EMPHASIZED).start();
        }
        JSONObject game = menu.game();
        if (game != null && rememberTyping) prefs.edit().putBoolean("keyboard:" + game.optString("slug"), open).apply();
        if (open && nav.active) nav.focus(keyboard, 0, 0, null);
        post(nav::validate);
    }

    /** The keyboard comes back with the touchpad for a title it was open in. */
    private void restoreTyping() {
        JSONObject game = menu.game();
        boolean open = game != null && typing != null && pages.get("touchpad").getVisibility() == VISIBLE
            && menu.mode == Menu.Mode.PLAYING && prefs.getBoolean("keyboard:" + game.optString("slug"), false);
        rememberTyping = false;
        typing(open, false);
        rememberTyping = true;
    }

    /** Whether opening or closing the keyboard is the user's choice, kept per title. */
    private boolean rememberTyping = true;

    // ---- Pages -------------------------------------------------------------------

    private List<Rail.Item> items() {
        List<Rail.Item> out = new ArrayList<>();
        if (!gameMode) {
            if (docked) out.add(new Rail.Item("library", "library", "Library"));
            out.add(new Rail.Item("sources", "sources", "Sources"));
            out.add(new Rail.Item("settings", "settings", "Settings"));
            return out;
        }
        if (docked) out.add(new Rail.Item("touchpad", "touchpad", "Touchpad"));
        else if (!menu.keys.isEmpty()) out.add(new Rail.Item("keys", "keys", "Keys"));
        out.add(new Rail.Item("controls", "controls", "Controls"));
        out.add(new Rail.Item("performance", "performance", "Stats"));
        out.add(new Rail.Item("console", "console", "Console"));
        if (menu.reports.current() != null) out.add(new Rail.Item("report", "report", "Report"));
        return out;
    }

    private void rebuildRail(String select) {
        List<Rail.Item> list = items();
        int at = 0;
        for (int i = 0; i < list.size(); i++) if (list.get(i).id().equals(select)) at = i;
        rail.set(list, at);
        if (gameMode) rail.badge("console", consoleBadge());
    }

    /** Shows a page by id: "library", "sources", "settings", "touchpad", "keys", "controls", "performance", "console", "report". */
    void show(String id, boolean animate) {
        if (!pages.containsKey(id)) return;
        int at = rail.indexOf(id);
        if (at >= 0 && rail.selected != at) rail.select(at, animate);
        for (Map.Entry<String, View> e : pages.entrySet()) {
            View p = e.getValue();
            boolean on = e.getKey().equals(id);
            if (on && p.getVisibility() != VISIBLE) {
                p.setVisibility(VISIBLE);
                if (animate) {
                    p.setAlpha(0);
                    p.setTranslationY(Theme.dp(ctx, 8));
                    p.animate().alpha(1).translationY(0).setDuration(200).setInterpolator(Theme.EASE).start();
                }
            } else if (!on) p.setVisibility(GONE);
        }
        if (id.equals("console")) refreshConsole(true);
        if (id.equals("report") && gameMode) { report.open(menu.reports.current(), false); menu.askReport(); }
        if (!id.equals("touchpad") && pad != null) { pad.releaseAll(); closeTyping(); }
        else if (pad != null) restoreTyping();
        if (!id.equals("keys") && keyGrid != null) keyGrid.releaseAll();
        if (!id.equals("controls") && shortcuts != null) shortcuts.releaseAll();
        if (gameMode && pageChosen) remember(id);
        if (!gameMode) libraryTitle(id);
        if (id.equals("performance")) { removeCallbacks(tick); tick(); }
        post(nav::validate);
    }

    void show(String id) { pageChosen = true; show(id, true); }

    /** The failure card's Report, on either screen: the card makes way for the running title's report. */
    void report() {
        clearEnd();
        show("report");
    }

    /** The end card makes way for a page; the header has its buttons from then on. */
    private void clearEnd() {
        if (end == null) return;
        ((ViewGroup) end.getParent()).removeView(end);
        end = null;
        actions();
    }

    /** A line of Settings › Reports. */
    void report(dev.threert.play.Reports.Report r) {
        report.open(r, true);
        show("report");
    }

    /** A kept report changed, or the list did. */
    void reportsChanged() {
        if (report.getVisibility() == VISIBLE) report.refresh();
        settings.reports();
    }

    /** Closes the keyboard without forgetting that the title had it open. */
    private void closeTyping() {
        rememberTyping = false;
        typing(false, false);
        rememberTyping = true;
    }

    /** L1 and R1: the previous or next page. */
    void cycle(int dir) {
        if (rail.items.isEmpty()) return;
        closeTyping();
        int next = Math.floorMod(rail.selected + dir, rail.items.size());
        pageChosen = true;
        show(rail.items.get(next).id(), true);
        nav.focus(rail, 0, 0, null);
    }

    /** The Sources page opens the library on one source. */
    void showSource(String id) {
        if (library == null) return;
        library.showSource(id, true);
        show("library");
    }

    /** A D-pad direction from the main screen's library (Menu.libraryStep): the list follows it. */
    void libraryStep(int dx, int dy) {
        if (library == null) return;
        if (pages.get("library").getVisibility() != VISIBLE) show("library");
        library.step(dx, dy);
    }

    /** The user showed or hid a source. */
    void catalogChanged() {
        if (library != null) { library.catalog(menu.catalog); library.focus(menu.focus); }
        sources.refresh();
        if (!gameMode) libraryTitle(rail.selectedId());
    }

    private void remember(String id) {
        // A look at the report is not where the title's menu opens from now on.
        if (id.equals("report")) return;
        JSONObject game = menu.game();
        if (game != null) prefs.edit().putString((docked ? "page:" : "sheet:") + game.optString("slug"), id).apply();
    }

    private String saved() {
        JSONObject game = menu.game();
        return game == null ? "" : prefs.getString((docked ? "page:" : "sheet:") + game.optString("slug"), "");
    }

    // Shortcuts and the controller legend share a page. Saved choices
    // for the lower screen and the single-screen sheet still take priority.
    private String firstGamePage() {
        JSONObject game = menu.game();
        JSONObject spec = game == null ? null : game.optJSONObject("companion");
        if (spec != null) {
            switch (spec.optString("defaultTab")) {
                case "controls", "deck": return "controls";
                case "perf": return "performance";
            }
        }
        return docked ? "touchpad" : !menu.keys.isEmpty() ? "keys" : "controls";
    }

    // ---- Model → views ---------------------------------------------------------

    void render() {
        if (end != null) { ((ViewGroup) end.getParent()).removeView(end); end = null; }
        removeCallbacks(tick);
        removeCallbacks(status);
        disarm();
        release();
        gameMode = menu.mode != Menu.Mode.NONE && menu.mode != Menu.Mode.LIBRARY;
        pageChosen = false;
        closeTyping();
        if (!gameMode) {
            String first = docked ? "library" : "sources";
            rebuildRail(first);
            title.busy = false;
            libraryTitle(first);
            if (library != null) library.catalog(menu.catalog);
            sources.catalog(menu.catalog);
            focus();
            show(first, false);
            actions();
            menu.cursor.hide(true);
            status();
        } else {
            JSONObject game = menu.game();
            String slug = game == null ? "" : game.optString("slug");
            String sub = slug.equals("open") ? "Local project" : slug.equals("app") ? "Version " + game.optString("version") : menu.catalog.byline(game);
            title.set(menu.session == null ? "ThreeRT" : menu.session.optString("title"), sub);
            JSONObject spec = game == null ? null : game.optJSONObject("companion");
            JSONArray deck = spec == null ? null : spec.optJSONArray("deck");
            List<String> labels = new ArrayList<>();
            for (int i = 0; deck != null && i < deck.length() && i < 32; i++) {
                JSONObject button = deck.optJSONObject(i);
                labels.add(button == null ? "" : button.optString("label"));
            }
            shortcuts.setLabels(labels);
            shortcuts.setVisibility(labels.isEmpty() ? GONE : VISIBLE);
            legend.set(game);
            perf.preset = preset(menu.session);
            rayTracingChanged();
            diagnosticChanged();
            keysChanged();
            pointerLockChanged();
            consoleRevision = -1;
            String first = firstGamePage();
            String page = menu.mode == Menu.Mode.LOADING ? "controls" : saved().isEmpty() ? first : saved();
            rebuildRail(page);
            show(rail.selectedId(), false);
            restoreTyping();
            stage();
            if (menu.mode == Menu.Mode.ENDED && docked) showEnd();
            actions();
            removeCallbacks(tick);
            tick();
        }
        nav.validate();
    }

    private void libraryTitle(String page) {
        int n = menu.catalog.size(), s = menu.catalog.active().size();
        switch (page) {
            case "sources" -> title.set("Sources", "Where the library's titles come from");
            case "settings" -> title.set("Settings", "Controls and how titles launch");
            case "report" -> title.set("Compatibility report", "How a title and this client matched");
            default -> title.set("Library", n + (n == 1 ? " title" : " titles") + "  ·  " + s + (s == 1 ? " source" : " sources"));
        }
    }

    private static String preset(JSONObject session) {
        return session != null && session.optBoolean("adaptive")
            ? GraphicsMode.restore(session.optString("quality")).label : "—";
    }

    /** The header's buttons for the current mode. */
    void actions() {
        // After the end, too, once the card made way for the report: Restart and Library are its buttons.
        boolean playing = gameMode && end == null;
        boolean bench = menu.session != null && menu.session.optBoolean("benchmark");
        pause.setVisibility(playing && menu.mode == Menu.Mode.PLAYING && !bench ? VISIBLE : GONE);
        pause.set(menu.paused ? "play" : "pause", menu.paused ? "Resume" : "Pause");
        restart.setVisibility(playing ? VISIBLE : GONE);
        leave.setVisibility(playing ? VISIBLE : GONE);
        close.setVisibility((playing || !gameMode) && !docked ? VISIBLE : GONE);
        // The sheet is narrow and the game or library stays in view beside it: its title keeps the room.
        chips.setVisibility(docked ? VISIBLE : GONE);
    }

    /** The switch changed (a report, the person, the session): the pill and the rows follow. */
    void rayTracingChanged() {
        rayPill.sync();
        if (controlsRay != null) controlsRay.sync();
        if (keysRay != null) keysRay.sync();
        if (gameMode && menu.mode == Menu.Mode.PLAYING) { removeCallbacks(tick); tick(); }
        if (nav != null) nav.validate();
    }

    /** A controller came or went, or the input mode changed: badges and Settings follow. */

    void diagnosticChanged() {
        boolean shown = gameMode && !menu.diagnostics.isEmpty();
        diagText.setVisibility(shown ? VISIBLE : GONE);
        if (shown) diagText.setText(String.join("\n", menu.diagnostics));
    }

    void inputChanged() {
        if (library != null) { library.feed.invalidate(); library.focus(menu.focus); }
        settings.input();
    }

    void coversChanged() {
        if (library != null) library.feed.invalidate();
        sources.refresh();
    }

    void focus() {
        if (library != null) library.focus(menu.focus);
        settings.focus(menu.focus);
    }

    void stage() {
        title.busy = menu.mode == Menu.Mode.LOADING;
        if (title.busy) chips.set(new String[]{menu.stage}, new int[]{0});
        title.invalidate();
    }

    void started() {
        title.busy = false;
        title.invalidate();
        if (!pageChosen) {
            String first = firstGamePage();
            show(saved().isEmpty() ? first : saved(), true);
        }
        restoreTyping();
        actions();
        removeCallbacks(tick);
        tick();
    }

    void keysChanged() {
        List<String> keys = new ArrayList<>(menu.keys);
        if (keyboard != null) {
            // Every key the game reads, including those the controller already sends.
            Set<String> lit = new HashSet<>(menu.read);
            for (String k : menu.mappedKeys()) if (Theme.isKey(k)) lit.add(k);
            keyboard.lit(lit);
        }
        if (keyGrid != null) {
            keyGrid.set(keys);
            // The Keys page appears once the first key is found.
            if (gameMode && rail.indexOf("keys") < 0 && !keys.isEmpty()) rebuildRail(rail.selectedId());
        }
    }

    void pointerLockChanged() {
        if (pad == null) return;
        pad.locked = menu.pointerLock;
        pad.invalidate();
    }

    private int consoleBadge() {
        return menu.console.errors > 0 ? Theme.BAD : menu.console.warnings > 0 ? Theme.WARN : 0;
    }

    void consoleChanged() {
        rail.badge("console", consoleBadge());
        if (pages.get("console").getVisibility() == VISIBLE) refreshConsole(false);
    }

    private final SimpleDateFormat clock = new SimpleDateFormat("HH:mm:ss", Locale.ROOT);

    private void refreshConsole(boolean force) {
        if (!force && consoleRevision == menu.console.revision) return;
        consoleRevision = menu.console.revision;
        boolean atEnd = consoleScroll.getScrollY() + consoleScroll.getHeight() >= consoleText.getHeight() - Theme.dp(ctx, 24);
        int filter = consoleFilter.selected;
        SpannableStringBuilder b = new SpannableStringBuilder();
        int shown = 0;
        for (Console.Line l : menu.console.all()) {
            if (filter == 1 && !(l.level.equals("warn") || l.level.equals("error"))) continue;
            if (filter == 2 && !l.level.equals("error")) continue;
            int start = b.length();
            b.append(clock.format(new Date(l.time))).append("  ");
            b.setSpan(new ForegroundColorSpan(Theme.GHOST), start, b.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            int at = b.length();
            b.append(l.text).append('\n');
            int color = switch (l.level) {
                case "error" -> Theme.BAD;
                case "warn" -> Theme.WARN;
                case "info", "debug" -> Theme.MUTED;
                default -> Theme.IVORY;
            };
            b.setSpan(new ForegroundColorSpan(color), at, b.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            shown++;
        }
        if (shown == 0) {
            b.append(filter == 0 ? "Nothing logged yet. console.log, warnings and errors from the page appear here."
                : "No " + (filter == 1 ? "warnings" : "errors") + ".");
            b.setSpan(new ForegroundColorSpan(Theme.FAINT), 0, b.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        consoleText.setText(b);
        if (atEnd || force) consoleScroll.post(() -> consoleScroll.fullScroll(View.FOCUS_DOWN));
    }

    private final java.text.DateFormat time = android.text.format.DateFormat.getTimeFormat(getContext());

    /** Library header: the clock and battery, as a handheld's own shell shows them. */
    private void status() {
        if (gameMode) return;
        android.os.BatteryManager battery = ctx.getSystemService(android.os.BatteryManager.class);
        int level = battery == null ? -1 : battery.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY);
        boolean charging = battery != null && battery.isCharging();
        String power = level < 0 ? null : (charging ? "⚡ " : "") + level + "%";
        int dot = level < 0 ? 0 : charging ? Theme.GOOD : level <= 15 ? Theme.BAD : level <= 30 ? Theme.WARN : 0;
        chips.set(new String[]{time.format(new Date()), power}, new int[]{0, dot});
        removeCallbacks(status);
        postDelayed(status, 15_000);
    }

    private void tick() {
        if (!gameMode || !isShown()) return;
        if (menu.mode == Menu.Mode.PLAYING) {
            float[] s = menu.stats.summary();
            int fps = Math.round(s[0]);
            int h = menu.stats.height;
            boolean room = rayPill.getVisibility() != VISIBLE;
            chips.set(new String[]{menu.paused ? "Paused" : fps > 0 ? fps + " fps" : "—", h > 0 && room ? h + "p" : null},
                new int[]{menu.paused ? Theme.MUTED : Theme.ACCENT, 0});
            if (pages.get("performance").getVisibility() == VISIBLE) perf.invalidate();
        }
        if (menu.mode != Menu.Mode.ENDED) postDelayed(tick, pages.get("performance").getVisibility() == VISIBLE ? 250 : 500);
    }

    @Override protected void onVisibilityChanged(View changed, int visibility) {
        super.onVisibilityChanged(changed, visibility);
        if (visibility == VISIBLE && gameMode) { removeCallbacks(tick); post(tick); }
    }

    // ---- Leaving the game ----------------------------------------------------------

    /** Two steps, so a stray tap never ends a session. */
    private void leaveTapped() {
        if (!leave.armed) {
            leave.armed = true;
            leave.set(menu.app ? "Quit game?" : "Leave game?", true);
            removeCallbacks(disarm);
            postDelayed(disarm, 2800);
            return;
        }
        disarm();
        menu.host.command("library");
    }

    private void disarm() {
        if (leave == null || !leave.armed) return;
        leave.armed = false;
        leave.set(menu.app ? "Quit" : "Library", true);
    }

    /** The host is going away or the sheet closed: let go of every key and button. */
    void stop() {
        removeCallbacks(tick);
        removeCallbacks(status);
        release();
    }

    private void release() {
        if (pad != null) pad.releaseAll();
        if (keyboard != null) keyboard.releaseAll();
        if (keyGrid != null) keyGrid.releaseAll();
        if (shortcuts != null) shortcuts.releaseAll();
    }

    // ---- Pointer ----------------------------------------------------------------

    private void pointerMove(float dx, float dy, boolean locked) {
        Cursor c = menu.cursor;
        if (!locked) c.move(dx, dy);
        menu.sendGuest("op", "pointer", "phase", "move", "x", (double) c.x, "y", (double) c.y,
            "dx", (double) dx, "dy", (double) dy, "buttons", buttons, "locked", locked);
    }

    private void pointerButton(int b, boolean down) {
        int bit = b == 0 ? 1 : b == 2 ? 2 : 4;
        buttons = down ? buttons | bit : buttons & ~bit;
        Cursor c = menu.cursor;
        if (!menu.pointerLock) c.press(buttons != 0);
        menu.sendGuest("op", "pointer", "phase", down ? "down" : "up", "x", (double) c.x, "y", (double) c.y,
            "button", b, "buttons", buttons, "locked", menu.pointerLock);
    }

    private void pointerWheel(float dx, float dy, boolean zoom) {
        Cursor c = menu.cursor;
        if (!menu.pointerLock) c.show();
        menu.sendGuest("op", "wheel", "x", (double) c.x, "y", (double) c.y, "dx", (double) dx, "dy", (double) dy, "ctrl", zoom);
    }

    // ---- End of a session --------------------------------------------------------

    private void showEnd() {
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        int p = Theme.px(ctx, 22);
        card.setPadding(p, p, p, p);
        card.setBackground(Theme.panel(ctx, Theme.SURFACE, Theme.LINE_STRONG, 20));
        TextView kicker = Widgets.text(ctx, menu.endHeading.toUpperCase(Locale.ROOT), 12, Theme.BOLD, menu.endFailure ? Theme.BAD : Theme.ACCENT);
        kicker.setLetterSpacing(.1f);
        card.addView(kicker);
        TextView name = Widgets.text(ctx, menu.session == null ? "" : menu.session.optString("title"), 22, Theme.BOLD, Theme.IVORY);
        name.setPadding(0, Theme.px(ctx, 6), 0, Theme.px(ctx, 8));
        card.addView(name);
        TextView detail = Widgets.text(ctx, menu.endDetail, 15, Theme.REGULAR, Theme.MUTED);
        detail.setMaxLines(4);
        detail.setEllipsize(TextUtils.TruncateAt.END);
        card.addView(detail);
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.addView(new Widgets.Pill(ctx, menu.app ? "Quit" : "Library", "A", true, 52, () -> menu.host.command("library")),
            new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams ap = new LinearLayout.LayoutParams(0, -2, 1);
        ap.leftMargin = Theme.px(ctx, 10);
        row.addView(new Widgets.Pill(ctx, "Play again", null, false, 52, () -> menu.host.command("restart")), ap);
        if (menu.endFailure && menu.reports.current() != null) {
            LinearLayout.LayoutParams xp = new LinearLayout.LayoutParams(0, -2, 1);
            xp.leftMargin = Theme.px(ctx, 10);
            row.addView(new Widgets.Pill(ctx, "Report", "X", false, 52, this::report), xp);
        }
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-1, -2);
        rp.topMargin = Theme.px(ctx, 18);
        card.addView(row, rp);

        FrameLayout scrim = new FrameLayout(ctx);
        scrim.setBackgroundColor(Theme.alpha(Theme.BG, .82f));
        scrim.setClickable(true);
        LayoutParams lp = new LayoutParams(-1, -2, Gravity.CENTER);
        int m = Theme.px(ctx, 20);
        lp.setMargins(m, 0, m, 0);
        scrim.addView(card, lp);
        body.addView(scrim, new LayoutParams(-1, -1));
        scrim.setAlpha(0);
        scrim.animate().alpha(1).setDuration(180).start();
        card.setTranslationY(Theme.dp(ctx, 16));
        card.animate().translationY(0).setDuration(260).setInterpolator(Theme.EMPHASIZED).start();
        end = scrim;
    }
}

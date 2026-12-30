package dev.threert.play;

import android.content.res.AssetFileDescriptor;
import android.content.res.AssetManager;
import java.io.*;
import java.net.URI;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;
import static dev.threert.play.Support.*;

/**
 * What a GitHub project's page reads (docs/PROJECTS.md): anything on its package's own origin. Every file its
 * files.json lists comes from the verified copy {@link Projects} keeps by digest; the package's folder is the page's
 * site root, so "/scene/a.bin" reads &lt;package&gt;/scene/a.bin. Large files reach the page as a path the native
 * side reads (NativeHost.eventFile), never as a Java array. Anything else on the origin is fetched as is.
 *
 * A packaged game (`threert build android`, renderer "hybrid") brings its package in the APK instead, under
 * assets/app/ and uncompressed. What it asks of other origins does not come here (android/runtime/files.ts).
 */
final class PackageFiles {
    /** Bodies up to this size travel as arrays (the game menu reads scripts for their keys); larger ones as paths. */
    private static final long INLINE = 8L << 20;
    private static final int UNPINNED_MAX = 32 << 20;
    /** Where a packaged game's address leads: its folder in the APK. */
    static final String BUNDLED = Bundled.ORIGIN + "/files.json";
    private final File blobs;
    private final AssetManager assets;
    private final String apk;
    private final URI base;
    private final String host, basePath;
    private final Map<String, String> pins = new HashMap<>();
    private final ExecutorService pool = Executors.newFixedThreadPool(3, r -> {
        Thread t = new Thread(r, "ThreeRT package files"); t.setDaemon(true); return t;
    });
    private final ConcurrentHashMap<Integer, Future<?>> jobs = new ConcurrentHashMap<>();

    PackageFiles(File blobs, JSONObject game) { this(blobs, null, null, game); }

    PackageFiles(AssetManager assets, String apk, JSONObject game) { this(null, assets, apk, game); }

    private PackageFiles(File blobs, AssetManager assets, String apk, JSONObject game) {
        this.blobs = blobs;
        this.assets = assets;
        this.apk = apk;
        JSONObject pkg = game.optJSONObject("package");
        base = URI.create(pkg.optString("files")).resolve(".");
        host = base.getHost();
        basePath = base.getPath().endsWith("/") ? base.getPath() : base.getPath() + "/";
        JSONObject list = pkg.optJSONObject("pins");
        for (Iterator<String> it = list.keys(); it.hasNext(); ) {
            String path = it.next();
            pins.put(base.resolve(path).normalize().getPath(), assets == null ? list.optString(path) : "app/" + path);
        }
    }

    boolean allowed(URI u) {
        if (!"https".equals(u.getScheme()) || u.getRawUserInfo() != null || u.getPort() != -1 || !host.equals(u.getHost()) || u.getRawPath() == null) return false;
        return !u.getRawPath().matches("(?i).*(%2e|%2f|%5c|\\\\).*");
    }

    /** The bytes of a listed file: a file of their own, or a part of the APK. */
    private final class Part {
        final String path;
        final long offset, length;
        private final String asset;
        Part(File file) { path = file.getPath(); offset = 0; length = file.length(); asset = null; }
        Part(String asset) throws IOException {
            try (AssetFileDescriptor f = assets.openFd(asset)) { offset = f.getStartOffset(); length = f.getLength(); }
            path = apk;
            this.asset = asset;
        }
        InputStream open() throws IOException { return asset == null ? new FileInputStream(path) : assets.open(asset); }
    }

    /** The verified file for an address, or null when the package does not list it. */
    private Part file(URI u) throws IOException {
        String path = u.normalize().getPath();
        String place = pins.get(path);
        if (place == null && !path.startsWith(basePath)) place = pins.get(basePath + path.replaceFirst("^/+", ""));
        if (place == null) return null;
        if (assets != null) return new Part(place);
        File f = new File(blobs, place);
        return f.isFile() ? new Part(f) : null;
    }

    void request(JSONObject message, Resources.Reply reply) {
        int id = message.optInt("id");
        String url = message.optString("url"), method = message.optString("method", "GET");
        URI uri;
        try { uri = URI.create(url); } catch (IllegalArgumentException e) { uri = null; }
        if (uri == null || !allowed(uri) || !(method.equals("GET") || method.equals("HEAD"))) {
            reply.complete(json("type", "net", "id", id, "error", "Outside this project: " + url), null);
            return;
        }
        URI target = uri;
        // Registered before it runs: a job that finishes first would otherwise find no entry and never reply.
        FutureTask<Void> job = new FutureTask<>(() -> {
            try {
                Part f = file(target);
                String mime = Bundled.mime(target.getPath());
                JSONObject info = json("type", "net", "id", id, "url", url, "status", 200, "mime", mime);
                byte[] body;
                if (f != null) {
                    if (method.equals("HEAD")) body = new byte[0];
                    else if (f.length > INLINE) { put(info, "file", f.path); put(info, "offset", f.offset); put(info, "length", f.length); body = null; }
                    else body = bytes(f.open(), (int) INLINE);
                } else if (assets != null) {
                    put(info, "status", 404);
                    body = ("Not in the app: " + target.getPath()).getBytes();
                } else {
                    // Not in files.json: the origin's own copy, as a browser would read it.
                    HttpsURLConnection c = ResourceClient.openHttps(target);
                    try {
                        c.setInstanceFollowRedirects(false);
                        c.setConnectTimeout(8000);
                        c.setReadTimeout(20000);
                        c.setRequestMethod(method);
                        c.setRequestProperty("Accept", "*/*");
                        int status = c.getResponseCode();
                        put(info, "status", status);
                        String type = c.getContentType();
                        if (type != null) put(info, "mime", type.split(";")[0].trim());
                        InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                        body = method.equals("HEAD") || in == null ? new byte[0] : bytes(in, UNPINNED_MAX);
                    } finally { c.disconnect(); }
                }
                if (jobs.remove(id) == null) return;
                reply.complete(info, body);
            } catch (Exception e) {
                trace("Package file " + e);
                if (jobs.remove(id) != null) reply.complete(json("type", "net", "id", id, "error", String.valueOf(e.getMessage())), null);
            }
        }, null);
        jobs.put(id, job);
        pool.execute(job);
    }

    /** The HUD web view's requests (images and fonts its CSS names). */
    android.webkit.WebResourceResponse webResponse(String url) {
        try {
            Part f = file(URI.create(url));
            if (f == null) return null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            String mime = Bundled.mime(URI.create(url).getPath());
            return new android.webkit.WebResourceResponse(mime, mime.startsWith("text/") ? "utf-8" : null, 200, "OK", headers, f.open());
        } catch (Exception e) { return null; }
    }

    void abort(int id) { Future<?> job = jobs.remove(id); if (job != null) job.cancel(true); }
    void close() { jobs.clear(); pool.shutdownNow(); }
}

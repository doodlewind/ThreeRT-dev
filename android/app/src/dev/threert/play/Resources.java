package dev.threert.play;

import android.content.Context;
import java.io.File;
import java.net.URI;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import org.json.JSONObject;
import static dev.threert.play.Support.*;

/** Bridge for the public, version-scoped resource client. */
final class Resources {
    interface Reply { void complete(JSONObject info, byte[] body); }
    private final ResourceClient client;
    // A packaged game (threert build) reads its own folder instead of a publisher.
    private final BundledFiles files;
    // A GitHub project (docs/PROJECTS.md) reads its verified package.
    private final PackageFiles pkg;
    private final AtomicInteger refs = new AtomicInteger(1);

    Resources(BundledFiles files) {
        client=null;
        pkg=null;
        this.files=files;
    }

    Resources(PackageFiles pkg) {
        client=null;
        files=null;
        this.pkg=pkg;
    }

    Resources(File cacheDir,JSONObject game) {
        this(null,cacheDir,game);
    }

    Resources(Context context,File cacheDir,JSONObject game) {
        files=null;
        pkg=null;
        String playUrl=game.optString("playUrl","https://threert.invalid/index.html");
        URI base=URI.create(playUrl).resolve(".");
        Map<String,String> pins=new HashMap<>();
        List<String> earlyUrls=new ArrayList<>();
        if (!"threert.invalid".equals(base.getHost())) earlyUrls.add(playUrl);
        JSONObject revision=game.optJSONObject("revision");
        JSONObject modules=revision==null ? null : revision.optJSONObject("modules");
        // The document can vary by region. Pin every executable module including
        // lazy chunks, independent of URL fragments and query parameters.
        if (modules!=null) {
            String entry=game.optString("entry","");
            if (!entry.isEmpty() && modules.has(entry) && !"threert.invalid".equals(base.getHost())) {
                earlyUrls.add(base.resolve(entry).toString());
            }
            Iterator<String> names=modules.keys();
            while (names.hasNext()) {
                String path=names.next();
                URI resolved=base.resolve(path);
                pins.put(resolved.getPath(),modules.optJSONObject(path).optString("sha256"));
                if (earlyUrls.size()<8 && !"threert.invalid".equals(base.getHost()) && !path.equals(entry)) {
                    earlyUrls.add(resolved.toString());
                }
            }
        }
        JSONObject pageFiles=revision==null?null:revision.optJSONObject("files");
        if(pageFiles!=null){
            for(Iterator<String> it=pageFiles.keys();it.hasNext();){
                String name=it.next();
                URI resolved=base.resolve(name);
                if(resolved.toString().startsWith(base.toString())){
                    pins.put(resolved.getPath(),pageFiles.optJSONObject(name).optString("sha256"));
                }
            }
        }
        JSONObject metadata=revision==null?null:revision.optJSONObject("metadata");
        if(metadata!=null){
            for(Iterator<String> it=metadata.keys();it.hasNext();){
                String name=it.next();
                URI path=base.resolve(name);
                if(path.toString().startsWith(base.toString()) && name.endsWith(".json")) {
                    pins.put(path.getPath(),metadata.optString(name));
                }
            }
        }
        client=new ResourceClient(cacheDir,base,pins,AndroidTransport.open(context,cacheDir),16);
        client.setBrotliDecoder(NativeHost::brotli);
        // Existing installations may already have a fresh copy under the
        // platform HTTP cache. Its cache-only path never populates the old
        // cache with new requests or falls through to a network download.
        if (android.net.http.HttpResponseCache.getInstalled()!=null) {
            String[] legacy=new File(cacheDir,"http").list();
            if (legacy!=null && legacy.length>1)
                client.setPlatformCache(uri->(javax.net.ssl.HttpsURLConnection)uri.toURL().openConnection());
        }
        if (verbose) client.setDiagnostic(Support::trace);
        // Start fetching/reading the HTML document and entry script immediately in parallel
        // with Vulkan swapchain and JSC realm creation; pre-warm TLS sockets only on a miss.
        AtomicBoolean prewarmed=new AtomicBoolean(false);
        Runnable onMiss=()->{
            if (prewarmed.compareAndSet(false,true)) AndroidTransport.prewarm(context,cacheDir,base,6);
        };
        for (String early : earlyUrls) client.prefetch(early,onMiss);
    }

    Resources retain() {
        refs.incrementAndGet();
        return this;
    }
    private final java.util.concurrent.atomic.AtomicInteger webIds=new java.util.concurrent.atomic.AtomicInteger(1_000_000);
    boolean allowed(URI u) { return files!=null ? Bundled.path(u.toString())!=null : pkg!=null ? pkg.allowed(u) : client.allowed(u); }
    android.webkit.WebResourceResponse webResponse(String url) {
        if(files!=null)return files.webResponse(url);
        if(pkg!=null)return pkg.webResponse(url);
        java.util.concurrent.CountDownLatch latch=new java.util.concurrent.CountDownLatch(1);
        int[] code={0};
        String[] contentType={null};
        byte[][] payload={null};
        String[] err={null};
        client.request(webIds.incrementAndGet(),"GET",url,(status,mime,data,error)->{
            code[0]=status; contentType[0]=mime; payload[0]=data; err[0]=error;
            latch.countDown();
        });
        try {
            if (!latch.await(20,java.util.concurrent.TimeUnit.SECONDS) || err[0]!=null || payload[0]==null) return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
        String rawMime=contentType[0]==null?"application/octet-stream":contentType[0];
        int semi=rawMime.indexOf(';');
        String pureMime=(semi>=0?rawMime.substring(0,semi):rawMime).trim();
        if (pureMime.isEmpty()) pureMime="application/octet-stream";
        String encoding=pureMime.startsWith("text/")||pureMime.contains("javascript")||pureMime.contains("json")||pureMime.contains("svg")?"utf-8":null;
        Map<String,String> headers=new HashMap<>();
        headers.put("Access-Control-Allow-Origin","*");
        headers.put("Cache-Control","public, max-age=86400");
        int sc=code[0]>=200&&code[0]<600?code[0]:200;
        return new android.webkit.WebResourceResponse(pureMime,encoding,sc,"OK",headers,new java.io.ByteArrayInputStream(payload[0]));
    }
    void setProgress(Consumer<String> sink) { if(client!=null)client.setProgress(sink); }
    void setFailure(Consumer<String> sink) { if(client!=null)client.setFailure(sink); }
    void request(JSONObject message,Reply reply) {
        if(files!=null){files.request(message,reply);return;}
        if(pkg!=null){pkg.request(message,reply);return;}
        int id=message.optInt("id");
        String url=message.optString("url");
        client.request(id,message.optString("method","GET"),url,(status,mime,data,error)->{
            if (error!=null) {
                trace("Resource "+id+" "+error);
                reply.complete(json("type","net","id",id,"error",error),null);
            } else {
                reply.complete(json("type","net","id",id,"url",url,"status",status,"mime",mime),data);
            }
        });
    }
    void abort(int id) { if(files!=null)files.abort(id); else if(pkg!=null)pkg.abort(id); else client.abort(id); }
    void close() {
        if (refs.decrementAndGet()>0) return;
        if(files!=null)files.close(); else if(pkg!=null)pkg.close(); else client.close();
    }
}

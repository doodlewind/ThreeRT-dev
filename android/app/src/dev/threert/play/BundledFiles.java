package dev.threert.play;

import android.content.res.AssetManager;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.*;
import org.json.JSONObject;
import static dev.threert.play.Support.*;

/** Serves a packaged game's fetches from the APK, or from the CLI's dev server
 * in a development build. What goes to other addresses does not come here (android/runtime/files.ts).
 * A game with a page has its package in the APK (PackageFiles). Its dev server is this one. */
final class BundledFiles {
    private final AssetManager assets;
    private final String dev;
    private final ExecutorService pool=Executors.newFixedThreadPool(3,r->{
        Thread t=new Thread(r,"ThreeRT files");t.setDaemon(true);return t;
    });
    private final ConcurrentHashMap<Integer,Future<?>> jobs=new ConcurrentHashMap<>();

    BundledFiles(AssetManager assets,String dev){this.assets=assets;this.dev=dev;}

    /** What is read before the page starts: the game's script, or a package's files.json. */
    static byte[] first(AssetManager assets,String dev,String path) throws IOException {
        return read(assets,dev,path,16<<20);
    }
    private static byte[] read(AssetManager assets,String dev,String path,int max) throws IOException {
        return dev==null?bytes(assets.open("app/"+path),max):download(Bundled.devUrl(dev,path),max);
    }

    void request(JSONObject message,Resources.Reply reply) {
        int id=message.optInt("id");
        String url=message.optString("url"),method=message.optString("method","GET");
        String path=Bundled.path(url);
        if(path==null||!(method.equals("GET")||method.equals("HEAD"))){
            reply.complete(json("type","net","id",id,"error","A packaged game reads only its own files: "+url),null);
            return;
        }
        // Registered before it runs: a job that finishes first would otherwise find no entry and never reply.
        FutureTask<Void> job=new FutureTask<>(()->{
            try{
                byte[] body=read(assets,dev,path,Bundled.MAX_FILE);
                if(jobs.remove(id)==null)return;
                reply.complete(json("type","net","id",id,"url",url,"status",200,"mime",Bundled.mime(path)),method.equals("HEAD")?new byte[0]:body);
            }catch(FileNotFoundException e){
                if(jobs.remove(id)!=null)reply.complete(json("type","net","id",id,"url",url,"status",404,"mime","text/plain"),("Not in the app: "+path).getBytes());
            }catch(Exception e){
                trace("Bundled "+path+" "+e);
                if(jobs.remove(id)!=null)reply.complete(json("type","net","id",id,"error",String.valueOf(e.getMessage())),null);
            }
        },null);
        jobs.put(id,job);
        pool.execute(job);
    }
    /** The HUD web view's requests (images and fonts its CSS names). */
    android.webkit.WebResourceResponse webResponse(String url){
        String path=Bundled.path(url);
        if(path==null)return null;
        try{
            byte[] body=read(assets,dev,path,Bundled.MAX_FILE);
            String mime=Bundled.mime(path);
            return new android.webkit.WebResourceResponse(mime,mime.startsWith("text/")?"utf-8":null,200,"OK",
                java.util.Collections.singletonMap("Access-Control-Allow-Origin","*"),new ByteArrayInputStream(body));
        }catch(IOException e){trace("Bundled "+path+" "+e);return null;}
    }
    void abort(int id){Future<?> job=jobs.remove(id);if(job!=null)job.cancel(true);}
    void close(){jobs.clear();pool.shutdownNow();}

    private static byte[] download(String url,int max) throws IOException {
        if(url==null)throw new IOException("The dev server must be on this device's loopback (adb reverse)");
        HttpURLConnection c=(HttpURLConnection)new URL(url).openConnection();
        c.setConnectTimeout(4000);c.setReadTimeout(20000);c.setUseCaches(false);
        try{
            int status=c.getResponseCode();
            if(status==404)throw new FileNotFoundException(url);
            if(status!=200)throw new IOException("Dev server "+status+" for "+url);
            return bytes(c.getInputStream(),max);
        }finally{c.disconnect();}
    }
}

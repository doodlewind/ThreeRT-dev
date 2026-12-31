package dev.threert.play;

import android.app.Activity;
import android.content.*;
import android.hardware.input.InputManager;
import android.net.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import android.util.Log;
import java.io.*;
import java.util.LinkedHashSet;
import java.util.Set;
import org.json.*;
import dev.threert.play.menu.Menu;
import static dev.threert.play.Support.*;

public final class MainActivity extends Activity implements Menu.Host {
    private FrameLayout root;
    private SessionNotice notice;
    private RuntimeSurface runtime;
    private WebLayer web;
    private HandlerThread thread;
    private Handler owner;
    SharedPreferences store;
    private final Pad pad=new Pad(this::input);
    private InputManager devices;
    // What this device gives a game and the input mode in effect (android/INPUT.md).
    private Set<String> caps=new LinkedHashSet<>();
    private String inputMode=Admission.GAMEPAD;
    private final InputManager.InputDeviceListener inputWatch=new InputManager.InputDeviceListener(){
        @Override public void onInputDeviceAdded(int id){refreshInput();}
        @Override public void onInputDeviceRemoved(int id){refreshInput();}
        @Override public void onInputDeviceChanged(int id){refreshInput();}
    };
    private JSONObject catalog,boot;
    // The bundled catalog; `catalog` adds the GitHub projects' current manifests (Projects.merge).
    private JSONObject baseCatalog;
    // GitHub projects (docs/PROJECTS.md): EdinburghRT and those added by threert:// links.
    Projects projects;
    // The project download under way, if any: Back in the library stops it.
    private java.util.concurrent.atomic.AtomicBoolean opening;
    private boolean library;
    private String pendingLink;
    private int linkGeneration;
    private String selected="",target="native",quality="auto";
    private boolean direct;
    private static final int DEFAULT_HEIGHT=720;
    private int height=DEFAULT_HEIGHT;
    private DeviceProfile deviceProfile;
    private boolean stopped;
    // The game menu: on a second screen when there is one, otherwise a side sheet.
    Menu menu;
    // How each session's project and this client matched, kept on the device (docs/DIAGNOSTICS.md).
    Reports reports;
    private String savedReport;
    private boolean userPaused;
    private boolean coversAsked;
    private View cursor;
    private JSONObject lastGame;
    private boolean lastBench;
    private byte[] lastCode;
    private static final int OPEN=71, SAVE_REPORT=72;
    // A packaged game (threert build, cli/README.md): no library, the game
    // starts at launch and leaving it quits. devServer is the CLI's dev server
    // in a development build (--es dev http://127.0.0.1:PORT).
    private boolean appMode;
    private String devServer;
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Support.verbose=development();
        // Development: `--es hwrt 0` creates the GPU device without ray queries (THREERT_HWRT=0), before
        // the first surface opens it.
        if(development()&&"0".equals(getIntent().getStringExtra("hwrt"))){
            try{android.system.Os.setenv("THREERT_HWRT","0",true);}
            catch(android.system.ErrnoException e){Log.w(TAG,"THREERT_HWRT not set",e);}
        }
        devices=getSystemService(InputManager.class);
        devices.registerInputDeviceListener(pad,null);
        devices.registerInputDeviceListener(inputWatch,null);
        thread=new HandlerThread("ThreeRT-render", android.os.Process.THREAD_PRIORITY_DISPLAY);
        thread.start();
        owner=new Handler(thread.getLooper());
        store=getSharedPreferences("player",MODE_PRIVATE);
        try{android.net.http.HttpResponseCache.install(new File(getCacheDir(),"http"),256L<<20);}
        catch(IOException e){Log.w(TAG,"No persistent HTTP cache",e);}
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        deviceProfile=DeviceProfile.detect(this);
        height=deviceProfile.resolutionCeiling();
        displayRate(0);
        immersive();
        // The web HUD, native surface and reference renderer share one measured
        // viewport. Letterbox the game once, without stretching any of its layers.
        root=new FrameLayout(this);
        FrameLayout window=new FrameLayout(this) {
            @Override protected void onMeasure(int widthSpec,int heightSpec) {
                int w=MeasureSpec.getSize(widthSpec),h=MeasureSpec.getSize(heightSpec);
                FrameLayout.LayoutParams bounds=(FrameLayout.LayoutParams)root.getLayoutParams();
                bounds.width=library ? w : Math.min(w,Math.round(h*16f/9f));
                bounds.height=library ? h : Math.min(h,Math.round(w*9f/16f));
                if(cursor!=null){
                    FrameLayout.LayoutParams c=(FrameLayout.LayoutParams)cursor.getLayoutParams();
                    c.width=bounds.width;c.height=bounds.height;
                }
                super.onMeasure(widthSpec,heightSpec);
            }
        };
        window.setBackgroundColor(0xff101218);
        window.addView(root,new FrameLayout.LayoutParams(-1,-1,Gravity.CENTER));
        baseCatalog=parse(text(this,"catalog.json"));
        appMode=baseCatalog.optBoolean("app");
        reports=new Reports(this);
        menu=new Menu(this,this,reports,appMode);
        menu.intent(getIntent());
        cursor=menu.cursorLayer();
        window.addView(cursor,new FrameLayout.LayoutParams(-1,-1,Gravity.CENTER));
        window.addView(menu.overlayLayer(),new FrameLayout.LayoutParams(-1,-1));
        setContentView(window);
        projects=new Projects(this);
        catalog=appMode?baseCatalog:projects.merge(baseCatalog);
        // A packaged game's window is its splash colour from launch (build.ts --app).
        if(appMode)window.setBackgroundColor(Splash.background(find("app")));
        menu.catalog(catalog);
        refreshInput();
        selected=store.getString("selected","");
        quality=GraphicsMode.restore(store.getString("quality","auto")).key;
        String id=getIntent().getStringExtra("game");
        JSONObject game=find(id);
        if(appMode)startApp();
        else if(Projects.is(game)){
            // A project opens from the library, which shows its download.
            selected=game.optString("slug");
            library();
            openProject(game);
        }
        else if(game!=null && !game.optString("slug").equals("open") && !game.optBoolean("roomRequired")){
            direct=true;
            height=resolution(option("resolution",height,540,1080));
            target=development() && "web".equals(getIntent().getStringExtra("renderer"))?"web":"native";
            launch(game,"web".equals(target)||"true".equals(getIntent().getStringExtra("benchmark")),null);
        } else library();
        if(!appMode){
            wake();
            link(getIntent());
        }
    }
    /** Asks the projects' publishers what changed, when the library shows and it did not just ask (Projects.wake). */
    private void wake(){
        if(library&&!appMode&&!stopped)projects.wake(baseCatalog,()->runOnUiThread(this::catalogChanged));
    }
    @Override protected void onNewIntent(Intent intent){
        super.onNewIntent(intent);
        setIntent(intent);
        link(intent);
    }
    /** A threert://github.com/<owner>/<repo> link (docs/PROJECTS.md), from LinkActivity: add the project and select it. */
    private void link(Intent intent){
        String uri=intent==null?null:intent.getStringExtra("link");
        if(uri==null&&intent!=null&&intent.getData()!=null&&"threert".equals(intent.getData().getScheme()))uri=intent.getData().toString();
        String repo=Projects.repo(uri);
        if(repo==null||appMode)return;
        intent.removeExtra("link");
        String slug="github.com/"+repo;
        int generation=++linkGeneration;
        pendingLink=uri;
        if(library)input(json("type","status","busy",false,"message","Adding github.com/"+repo+"…"));
        projects.add(repo,error->runOnUiThread(()->{
            if(stopped||generation!=linkGeneration)return;
            if(error!=null){if(library)input(json("type","status","busy",false,"message",error));return;}
            catalogChanged();
            JSONObject game=find(slug);
            if(game!=null)selected=game.optString("slug");
            if(library){menu.select(selected);input(json("type","status","busy",false,"message",""));}
        }));
    }
    /** The projects' manifests changed: both screens list the titles as they are now. */
    private void catalogChanged(){
        if(stopped)return;
        catalog=projects.merge(baseCatalog);
        menu.catalogChanged(catalog);
    }
    /** Brings a GitHub project's package up to date (the library shows the download), then opens it. */
    private void openProject(JSONObject game){
        Admission admission=Capabilities.admit(game,caps,inputMode);
        if(!admission.ok){input(json("type","status","busy",false,"message",admission.detail()));return;}
        if(opening!=null)opening.set(true);
        java.util.concurrent.atomic.AtomicBoolean cancelled=new java.util.concurrent.atomic.AtomicBoolean();
        opening=cancelled;
        selected=game.optString("slug");
        store.edit().putString("selected",selected).apply();
        JSONObject origin=boot;
        String title=game.optString("title");
        input(json("type","status","busy",true,"message","Opening "+title+"…"));
        projects.offline=development()&&Development.offline(getIntent());
        projects.open(game,cancelled,new Projects.Listener(){
            @Override public void progress(String message){
                runOnUiThread(()->{if(!cancelled.get()&&!stopped&&boot==origin)input(json("type","status","busy",true,"message",message));});
            }
            @Override public void ready(JSONObject prepared){
                runOnUiThread(()->{
                    if(cancelled.get()||stopped||boot!=origin)return;
                    opening=null;
                    launch(prepared,false,null);
                });
            }
            @Override public void failed(String reason){
                runOnUiThread(()->{
                    if(cancelled.get()||stopped||boot!=origin)return;
                    opening=null;
                    reports.refused(title,Reports.about(game,null),reason);
                    input(json("type","status","busy",false,"message",title+" · "+reason));
                });
            }
        });
    }
    boolean hasRuntime(){return runtime!=null;}
    boolean development(){return Development.ENABLED&&(getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0;}
    void immersive() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN|View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            |View.SYSTEM_UI_FLAG_HIDE_NAVIGATION|View.SYSTEM_UI_FLAG_LAYOUT_STABLE|View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN|View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }
    @Override public void onWindowFocusChanged(boolean focus){
        super.onWindowFocusChanged(focus);
        if(focus){immersive();menu.windowMoved();}
        else pad.release();
    }
    private int resolution(int n) {return n==540||n==720||n==900||n==1080?n:(deviceProfile!=null?deviceProfile.resolutionCeiling():DEFAULT_HEIGHT);}
    private int option(String key,int fallback,int min,int max) {
        try{return Math.max(min,Math.min(max,Integer.parseInt(getIntent().getStringExtra(key))));}
        catch(Exception e){return fallback;}
    }
    private static boolean hasAlias(JSONObject game,String key){
        JSONArray list=game.optJSONArray("aliases");
        if(list==null)return false;
        for(int i=0;i<list.length();i++)if(key.equals(list.optString(i)))return true;
        return false;
    }
    private JSONObject find(String slug){
        if(slug==null||slug.isEmpty())return null;
        JSONArray games=catalog.optJSONArray("games");
        for(int i=0;i<games.length();i++){
            JSONObject game=games.optJSONObject(i);
            if(game.optString("slug").equals(slug)||game.optString("id").equals(slug)||hasAlias(game,slug))return game;
        }
        return null;
    }
    private void clean() {
        if(opening!=null){opening.set(true);opening=null;}
        pad.clear();
        userPaused=false;
        reports.end();
        if(runtime!=null){runtime.dispose();runtime=null;}
        if(web!=null){web.close();web=null;}
        root.removeAllViews();
        notice=null;
    }
    /** Reads the packaged game's script, or its package's plan, from the APK or the dev server, and starts it. */
    private void startApp(){
        JSONObject game=find("app");
        selected="app";
        height=resolution(game.optInt("resolution",720));
        String dev=development()?getIntent().getStringExtra("dev"):null;
        devServer=dev;
        clean();
        // A game with a page brings its package, and starts like a project's.
        boolean packaged=game.optBoolean("packaged");
        new Thread(()->{
            try{
                byte[] raw=BundledFiles.first(getAssets(),dev,packaged?"files.json":"game.js");
                JSONObject opened=!packaged?game:Projects.opened(game,parse(new String(raw,java.nio.charset.StandardCharsets.UTF_8)),raw,java.net.URI.create(PackageFiles.BUNDLED));
                runOnUiThread(()->{if(!stopped)launch(opened,false,packaged?null:raw);});
            }catch(Exception e){
                runOnUiThread(()->problem(dev==null?"This app has no game: "+e.getMessage():"No game from the dev server at "+dev+": "+e.getMessage()));
            }
        },"ThreeRT-app").start();
    }
    /** Leaves the game: to the library, or out of a packaged game's app. */
    private void leave(){if(appMode)finish();else library();}
    /** After an end card: the library, or the packaged game again. */
    private void again(){if(appMode)startApp();else library();}
    private void library(){
        clean();
        pad.standard=false;
        library=true;
        target="native";
        displayRate(0);
        direct=false;
        height=deviceProfile!=null?deviceProfile.resolutionCeiling():DEFAULT_HEIGHT;
        // The library lists the titles of the sources the user shows. With a second
        // screen, the list is there and this screen shows the selected title.
        JSONObject shown=menu.libraryCatalog();
        boot=json("catalog",shown,"selected",selected,"quality",quality,"resolution",height,"covers",menu.missingCovers(),
            "dual",menu.dualScreen(),"input",inputState());
        coversAsked=false;
        nativeSurface(null);
        int index=0;
        JSONArray games=shown.optJSONArray("games");
        for(int i=0;games!=null&&i<games.length();i++)if(games.optJSONObject(i).optString("slug").equals(selected))index=i;
        menu.library(json("index",index,"slug",selected,"quality",quality,"busy",false,"message",""));
        wake();
    }
    /** Asks for a screen at this rate. Zero is the fastest one, on a device that keeps up with it. */
    private void displayRate(int hz) {
        int fast=deviceProfile.isHigh()?deviceProfile.preferredModeId:0, mode=hz>0?DeviceProfile.modeAt(getDisplay(),hz):fast;
        if(mode==0)mode=fast;
        WindowManager.LayoutParams lp=getWindow().getAttributes();
        if(lp.preferredDisplayModeId==mode)return;
        lp.preferredDisplayModeId=mode;
        getWindow().setAttributes(lp);
    }
    private void nativeSurface(byte[] local) {
        runtime=new RuntimeSurface(this,owner,boot,local);
        root.addView(runtime);
    }
    private void launch(JSONObject game,boolean bench,byte[] code) {
        selected=game.optString("slug");
        // A title this device cannot play never starts: the library already says why.
        Admission admission=Capabilities.admit(game,caps,inputMode);
        if(!admission.ok){
            if(library)input(json("type","status","busy",false,"message",admission.detail()));
            else problem(admission.detail());
            return;
        }
        if(game.optBoolean("roomRequired")){
            // Only the official lobby issues tickets. Never create or join a room during a benchmark.
            if(!bench) {
                try { startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(game.optString("pageUrl")))); }
                catch(ActivityNotFoundException e){problem("No browser installed");}
            }
            input(json("type","status","busy",false,"message","Two signed-in friends required · Opens the official Meshy Land lobby"));
            return;
        }
        clean();library=false;
        // A packaged game is its publisher's app: it keeps no reports.
        JSONObject about=appMode?null:Reports.about(game,code);
        if(about!=null)reports.begin(game.optString("title"),about);
        JSONObject controls=game.optJSONObject("controlSpec");
        pad.standard=controls!=null && "standard".equals(controls.optString("gamepad"));
        lastGame=game;lastBench=bench;lastCode=code;
        String url=game.optString("playUrl","https://threert.invalid/"+selected+"/index.html");
        if(code!=null)url=appMode?Bundled.PAGE:"https://threert.invalid/local/"+sha256(code)+"/index.html";
        if(!direct)store.edit().putString("selected",selected).apply();
        String backend=bench&&development()?target:"native";
        if(game.has("rendererRequirements") && !"native".equals(backend)){
            problem("This version requires the native renderer check"); return;
        }
        String requested=direct&&development()?getIntent().getStringExtra("tune"):null;
        String tune="stock".equals(requested)||"bridge".equals(requested)?requested:"handheld";
        // A GitHub project's package (Projects): its plan came with it. A hybrid project runs three.js's own
        // renderer with ray tracing on it (three-hybrid.ts), untouched by the handheld pipeline, as on the Mac.
        boolean pkg=game.has("package");
        boolean hybrid=pkg&&"hybrid".equals(game.optString("renderer"));
        // The ray tracing switch (docs/RAY-TRACING-SWITCH.md): the device's preference, unless this GPU failed to draw
        // the project raster before (the lock).
        boolean rayLocked=hybrid&&menu.rays.locked(selected);
        boolean rayOn=!hybrid||rayTracingWanted(rayLocked);
        rayRaster=hybrid&&!rayOn;
        if(hybrid){tune="stock";game=HybridProfile.apply(game,deviceProfile,development()?getIntent():null);}
        if(game.has("entry")&&!pkg){
            JSONObject revision=parse(text(this,"plans/"+game.optString("entrySha256")+".json"));
            JSONObject modules=revision==null?null:revision.optJSONObject("modules");
            JSONObject entry=modules==null?null:modules.optJSONObject(game.optString("entry"));
            if(entry==null||!entry.optString("sha256").equals(game.optString("entrySha256"))){
                problem("Missing verified game revision");return;
            }
            game=parse(game.toString());
            put(game,"revision",revision);
        }
        String baseline=direct&&development()?getIntent().getStringExtra("baseline"):null;
        String preset=direct&&development()?getIntent().getStringExtra("trial"):null;
        GraphicsMode mode=GraphicsMode.baseline(baseline);
        if(!direct||(!bench&&baseline==null&&preset==null))mode=GraphicsMode.restore(quality);
        boolean adaptive=mode!=null&&backend.equals("native")&&(game.has("entry")||appMode||code!=null)&&tune.equals("handheld");
        boolean generic="generic".equals(baseline);
        if(adaptive){
            JSONObject graphics=generic?null:game.optJSONObject("graphics");
            String configured=graphics==null?null:graphics.optString(mode.key,null);
            preset=deviceProfile!=null?deviceProfile.presetFor(mode,configured):GraphicsMode.preset(configured);
        }else if(!java.util.Arrays.asList("original","ultra","high","lod","mobile","rapid").contains(preset)){
            preset="original";
        }
        int targetFps=adaptive?mode.target:0;
        boolean fixed=!adaptive&&(bench?!"adaptive".equals(baseline):game.has("entry"));
        // The portable comparison has one opt-in, only on fixed development
        // runs. Keep it separate from adaptive presets and project packages.
        boolean optimize=direct&&development()&&bench&&!appMode&&fixed&&game.has("entry")
            &&"original".equals(preset)&&getIntent().getBooleanExtra("optimize",false);
        // A manifest can lower the launcher's ceiling. A direct development
        // run may deliberately override it for a paired resolution trial.
        boolean forceSize=direct&&development()&&getIntent().hasExtra("resolution");
        int ceiling=forceSize?height:Math.min(height,resolution(game.optInt("resolution",height)));
        if(hybrid&&!forceSize){
            int rt=HybridProfile.forcedHeight(development()?getIntent():null);
            // The project's own limit is for tracing at the size of its window. The device's profile decides here.
            ceiling=rt>=270&&rt<=1080?rt:Math.min(height,HybridProfile.height(deviceProfile,rayOn));
        }
        int initial=ceiling;
        int minNormal=324;
        String debug=direct&&development()?getIntent().getStringExtra("debug"):null;
        JSONObject calibration=null;
        if(adaptive&&deviceProfile!=null){
            initial=deviceProfile.initialHeight(mode,ceiling);
            minNormal=deviceProfile.minNormalHeight(mode,initial);
            if(!bench&&!"cold".equals(debug)){
                calibration=loadCalibration(game,mode);
                if(calibration!=null){
                    int savedH=calibration.optInt("height",initial);
                    if(savedH>=minNormal&&savedH<=ceiling&&savedH%18==0)initial=savedH;
                }
            }
        }
        boolean fastDisplay=!"stock".equals(tune)&&"native".equals(backend);
        int defaultLatency="queue2".equals(debug)?2:fastDisplay?3:2;
        boolean useWorker=!"sync".equals(debug)&&!"direct".equals(debug)&&(fastDisplay||"async".equals(debug)||"prefetch".equals(debug));
        boolean usePrefetch=!"sync".equals(debug)&&!"direct".equals(debug)&&!"async".equals(debug)&&((fastDisplay&&game.has("entry"))||"prefetch".equals(debug));
        boot=json("game",game,"url",url,"title",game.optString("title"),"resolution",ceiling,"benchmark",bench,"renderer",backend,
            "runId",development()?getIntent().getStringExtra("runId"):null,
            "adaptive",adaptive,"initialHeight",initial,"minNormalHeight",minNormal,"targetFps",targetFps,
            "deviceProfile",deviceProfile!=null?deviceProfile.toJson():null,
            "calibration",calibration,
            "quality",adaptive?mode.key:"","generic",generic,
            "optimize",optimize,"fixed",fixed,"preset",preset,"profile",development()&&bench&&"passes".equals(debug),
            "diagnostic",development()&&"true".equals(getIntent().getStringExtra("log"))||menu.diagnosticsOn(),
            "warmup",option("warmup",3000,0,30000),"duration",option("duration",12000,1000,120000),
            "frameLatency",direct&&development()?option("frameLatency",defaultLatency,1,4):defaultLatency,
            "presentWorker",useWorker,
            "prefetch",usePrefetch,
            "presentation",debug,
            "tune",tune,"seed",option("seed",71523,1,2147483647),
            "companion",true,"rumble",Rumble.available(this),"input",json("capabilities",Capabilities.json(caps),"mode",inputMode,"scheme",admission.scheme));
        if(pendingLink!=null){put(boot,"openLink",pendingLink);pendingLink=null;}
        if(appMode)put(boot,"contentApp",true);
        // A game keeps its saves by the name the library knows it by, whatever its version and address. A script opened
        // from the device has none, so its own text tells it apart. A benchmark starts the same every time.
        if(!bench)put(boot,"saves",json("folder",new File(getFilesDir(),"saves").getAbsolutePath(),
            "game",code!=null&&!appMode?"local/"+sha256(code):selected));
        // The rendering statistics over the game (docs/STATS.md).
        put(boot,"stats",json("shown",menu.statsShown(),"device",android.os.Build.MODEL,
            "touch",caps.contains("input.touch")&&!caps.contains("input.buttons")));
        if(hybrid){
            put(boot,"rayTracing",rayOn);put(boot,"rayLocked",rayLocked);
            HybridProfile.launch(boot,deviceProfile,rayOn);
        }
        if(appMode&&devServer!=null)put(boot,"devServer",devServer);
        if(about!=null){put(boot,"client",reports.client());put(boot,"package",about);}
        if(development())Development.configure(this,boot);
        displayRate(boot.optInt("displayRate"));
        menu.session(boot);
        if(code!=null)menu.source("project.js",code);
        trace("Launch "+selected+" "+backend+" "+ceiling+"p"+(bench?" test":""));
        if(Development.ENABLED&&backend.equals("web")) {
            put(boot,"probe",getIntent().getStringExtra("debug"));
            web=Development.reference(this,boot);
            root.addView(web);
        } else nativeSurface(code);
        notice=SessionNotice.loading(this,boot,appMode).input(Admission.TOUCH.equals(inputMode),menu.docked()||menu.auxiliary(),appMode);
        root.addView(notice);
    }
    private boolean terminal(){return notice!=null && notice.terminal();}
    private void end(SessionNotice card) {
        if(stopped||terminal())return;
        drew();
        notice=card.input(Admission.TOUCH.equals(inputMode),menu.docked(),appMode);
        pad.clear();
        // Keep the final presented buffer behind the card. Stop the owner now
        // and leave Surface destruction to the ordinary library/cleanup path.
        if(runtime!=null)runtime.pause(true);
        if(web!=null){
            WebLayer layer=web;
            // A failure can originate in WebChromeClient or suspend itself.
            // Let that callback unwind, and never pause a replacement session.
            root.post(()->{if(!stopped && notice==card && web==layer)layer.suspend();});
        }
        boolean[] onReport={false};
        card.setOnTouchListener((v,e)->{onReport[0]=card.onReport(e.getX(),e.getY());return false;});
        card.setOnClickListener(v->{
            if(notice!=card||stopped)return;
            if(onReport[0])menu.showReport();else again();
        });
        root.addView(card);
    }
    void pageGone(WebLayer layer,boolean crashed) {
        if(web!=layer||stopped)return;
        web=null;
        if(runtime!=null){runtime.dispose();runtime=null;}
        problem(crashed?"HUD process crashed":"HUD process stopped by Android");
    }
    void problem(String problem) {
        if(stopped||terminal())return;
        Log.e(TAG,"Page error "+problem);
        if(!library)reports.failed(problem);
        // The lock (docs/RAY-TRACING-SWITCH.md): a hybrid project that loses the device while drawn raster is reopened
        // traced, and stays traced on this GPU until another build of the app.
        if(rayRaster&&lastGame!=null&&problem.contains("device lost")){
            Log.e(TAG,"Raster failed on "+menu.rays.adapter()+": "+selected+" stays ray traced");
            menu.rays.lock(selected,rayAdapter);
            launch(lastGame,lastBench,lastCode);
            menu.rayLockedNotice();
            return;
        }
        menu.ended("Session error",problem,true);
        JSONObject game=find(selected);
        end(SessionNotice.failure(this,game==null?"ThreeRT":game.optString("title"),problem).report(!library&&reports.current()!=null));
    }
    void drew() {
        if(notice==null||terminal())return;
        if(!library)menu.started();
        // A hybrid project: the state it started in, once more after the first frame, so the page reports (dom.ts).
        if(!library&&boot!=null&&boot.has("rayTracing"))input(json("type","rayTracing","enabled",!rayRaster));
        root.removeView(notice);
        notice=null;
    }
    private void graphicsPreference(JSONObject state) {
        String next=GraphicsMode.restore(state.optString("quality",quality)).key;
        if(next.equals(quality))return;
        quality=next;
        put(boot,"quality",quality);
        store.edit().putString("quality",quality).apply();
    }
    void message(JSONObject msg,boolean fromLibrary) {
        if(stopped||fromLibrary!=library||terminal())return;
        String type=msg.optString("type");
        if(type.equals("companion")){menu.guest(msg);return;}
        if(type.equals("compatibility")){reports.page(msg);return;}
        if(library) {
            if(type.equals("focus")){
                put(boot,"selected",msg.optString("slug"));
                graphicsPreference(msg);
                menu.focus(msg);
                // The first report follows the library's first draw: ask for the menu's covers then.
                if(!coversAsked&&menu.missingCovers().length()>0){coversAsked=true;input(json("type","cover"));}
                return;
            }
            if(type.equals("cover")){menu.cover(msg.optString("slug"),msg.optString("image"));input(json("type","cover"));return;}
            if(type.equals("exit")) {finish();return;}
            if(type.equals("menu")) {menu.summon();return;}
            if(!type.equals("launch"))return;
            JSONObject game=find(msg.optString("slug"));
            if(game==null)return;
            target="native";
            graphicsPreference(msg);
            if(game.optString("slug").equals("open")){
                Intent picker=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                try{startActivityForResult(picker,OPEN);}catch(ActivityNotFoundException e){input(json("type","status","message","Files unavailable","busy",false));}
            }else if(Projects.is(game))openProject(game);
            else launch(game,msg.optBoolean("benchmark"),null);
        } else if(type.equals("overlay")){
            if(web==null){
                web=new WebLayer(this,boot,runtime!=null?runtime.resources():null);
                root.addView(web);
                web.startHud();
            }
            web.overlay(msg);
        } else if(type.equals("rayTracing")) {
            boolean available=msg.optBoolean("available");
            if(!msg.optString("adapter").isEmpty())rayAdapter=msg.optString("adapter");
            // Raster by choice: the case the lock watches. A GPU without ray queries draws raster whatever is chosen.
            rayRaster=available&&!msg.optBoolean("enabled");
            menu.rayTracing(msg.optBoolean("enabled"),available,msg.optString("reason"),msg.optString("adapter"));
        } else if(type.equals("status")) {
            trace("Status "+msg.optString("message"));
            if(notice!=null)notice.stage(msg.optString("message"));
            menu.stage(msg.optString("message"));
        }
    }
    @Override protected void onActivityResult(int request,int result,Intent data){
        super.onActivityResult(request,result,data);
        if(request==SAVE_REPORT){
            String text=savedReport;
            savedReport=null;
            if(result==RESULT_OK&&data!=null&&data.getData()!=null&&text!=null)new Thread(()->{
                String said;
                try(OutputStream out=getContentResolver().openOutputStream(data.getData(),"wt")){
                    out.write(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    said="Report saved";
                }catch(Exception e){said="Report not saved: "+e.getMessage();}
                String line=said;
                runOnUiThread(()->{if(!stopped)menu.said(line);});
            },"ThreeRT-report").start();
            return;
        }
        if(request!=OPEN || !library)return;
        if(result!=RESULT_OK||data==null||data.getData()==null){
            input(json("type","status","busy",false,"message",""));return;
        }
        Uri file=data.getData();
        if(!"content".equals(file.getScheme())){problem("Select a document from Files.");return;}
        JSONObject origin=boot;
        new Thread(()->{
            try{
                byte[] source=bytes(getContentResolver().openInputStream(file),16<<20);
                runOnUiThread(()->{if(!stopped&&boot==origin&&!terminal())launch(find("open"),false,source);});
            }catch(Exception e){runOnUiThread(()->{if(boot==origin)problem(e.toString());});}
        },"ThreeRT-open").start();
    }
    void interrupted(JSONObject session) {
        if(stopped||session!=boot||terminal())return;
        menu.ended("Benchmark interrupted","No complete measurement is available for this run.",false);
        end(SessionNotice.interrupted(this,session));
    }
    void result(JSONObject session,JSONObject msg) {
        if(stopped||session!=boot||terminal())return;
        menu.ended("Benchmark complete",String.format(java.util.Locale.ROOT,"%.1f fps average  ·  P95 %.1f ms  ·  %d frames  ·  %d × %d",
            msg.optDouble("fps"),msg.optDouble("p95"),msg.optInt("count"),msg.optInt("backingWidth"),msg.optInt("backingHeight")),false);
        end(SessionNotice.result(this,session,msg));
    }
    void input(JSONObject m) {
        if(terminal()){
            if("button".equals(m.optString("type")) && m.optBoolean("down")){
                String key=m.optString("code");
                if(appMode&&key.equals("b"))finish();
                else if(key.equals("x")&&notice.hasReport())menu.showReport();
                else if(key.equals("a")||key.equals("b")||key.equals("start"))again();
            }
            return;
        }
        // A publisher can present its own splash or menu before the first
        // WebGPU frame. Its first CSS layout also retires our loading view.
        if(!library&&notice!=null&&"layout".equals(m.optString("type")))drew();
        // A second screen holds the library's list: the D-pad moves through it there.
        if(library&&"button".equals(m.optString("type"))&&menu.libraryStep(m.optString("code"),m.optBoolean("down")))return;
        if(runtime!=null)runtime.deliver(m,null);
        else if(web!=null)web.control(m);
    }
    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        // While the game menu holds the controller, it gets every key first.
        if(menu.key(event))return true;
        int k=event.getKeyCode();
        // In the library, L3 and the menu buttons open the menu: Sources and Settings.
        if(library&&!terminal()&&(k==KeyEvent.KEYCODE_BUTTON_THUMBL||k==KeyEvent.KEYCODE_MENU||k==KeyEvent.KEYCODE_BUTTON_MODE)){
            if(event.getAction()==KeyEvent.ACTION_UP)menu.summon();
            return true;
        }
        if(k==KeyEvent.KEYCODE_BACK || k==KeyEvent.KEYCODE_BUTTON_MODE || (!library && k==KeyEvent.KEYCODE_MENU) ||
                ((!library||terminal()) && k==KeyEvent.KEYCODE_BUTTON_THUMBL)) {
            if(event.getAction()==KeyEvent.ACTION_UP)onBackPressed();
            return true;
        }
        if(event.getKeyCode()==KeyEvent.KEYCODE_BUTTON_SELECT&&!library&&!appMode&&event.getAction()==KeyEvent.ACTION_DOWN&&event.getRepeatCount()==10){
            library();return true;
        }
        return pad.key(event)||super.dispatchKeyEvent(event);
    }
    @Override public boolean dispatchGenericMotionEvent(MotionEvent event) {
        return menu.motion(event)||pad.move(event,library)||super.dispatchGenericMotionEvent(event);
    }
    @Override public void onBackPressed(){
        if(terminal()){leave();return;}
        // In a game, Back opens the game menu; leaving is one of its actions.
        if(!library){if(!menu.summon())leave();return;}
        if(opening!=null){
            opening.set(true);opening=null;
            input(json("type","status","busy",false,"message","Download stopped · Play continues it"));
            return;
        }
        if(runtime==null || !runtime.ready()){finish();return;}
        input(json("type","button","code","back","down",true));
    }
    @Override public void onTrimMemory(int level){
        super.onTrimMemory(level);
        // Running low or critical. Above those the app is no longer in front.
        if(level>=TRIM_MEMORY_RUNNING_LOW&&level<TRIM_MEMORY_UI_HIDDEN&&runtime!=null&&runtime.ready())NativeHost.shortage();
    }
    @Override protected void onPause(){
        menu.pause();
        pad.clear();
        reports.shown(false);
        if(runtime!=null)runtime.pause(true);
        if(web!=null)web.suspend();
        super.onPause();
    }
    @Override protected void onResume(){
        super.onResume();
        menu.resume();
        if(terminal())return;
        reports.shown(true);
        // The app stays in memory for days: the library asks again when someone comes back to it.
        wake();
        if(runtime!=null&&!userPaused)runtime.pause(false);
        if(web!=null)web.onResume();
    }
    // On a dual-screen handheld the window can change screens without the Activity
    // restarting (Menu.windowMoved).
    @Override public void onConfigurationChanged(android.content.res.Configuration config){
        super.onConfigurationChanged(config);
        if(menu!=null)menu.windowMoved();
    }
    @Override public void onAttachedToWindow(){
        super.onAttachedToWindow();
        if(menu!=null)menu.windowMoved();
    }
    @Override protected void onDestroy(){
        stopped=true;
        menu.destroy();
        devices.unregisterInputDeviceListener(pad);
        devices.unregisterInputDeviceListener(inputWatch);
        clean();
        thread.quitSafely();
        super.onDestroy();
    }
    // ---- Game menu ------------------------------------------------------------
    @Override public void send(JSONObject event){
        if(stopped||terminal())return;
        // The library restarts from boot when its surface comes back: keep boot current.
        if(library&&boot!=null){
            String type=event.optString("type");
            if(type.equals("catalog")){put(boot,"catalog",event.opt("catalog"));put(boot,"selected",event.optString("selected"));put(boot,"covers",event.opt("covers"));}
            else if(type.equals("layout")){put(boot,"dual",event.optBoolean("dual"));refreshInput();}
        }
        if(runtime!=null)runtime.deliver(event,null);
    }
    /** Asks where to keep a report, as a text file; onActivityResult writes it. */
    @Override public void saveReport(String name,String text){
        savedReport=text;
        try{startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("text/plain").putExtra(Intent.EXTRA_TITLE,name),SAVE_REPORT);}
        catch(ActivityNotFoundException e){savedReport=null;menu.said("No app here can save files: use Copy or Share");}
    }
    /** Whether the running hybrid project is drawn raster by choice (asked or reported), and the GPU it reported. */
    private boolean rayRaster;
    private String rayAdapter="";
    /** A development launch can force it: --es rayTracing on|off. */
    private boolean rayTracingWanted(boolean locked){
        String forced=development()?getIntent().getStringExtra("rayTracing"):null;
        return forced!=null?!"off".equals(forced):locked||menu.rays.preferred();
    }
    @Override public void command(String action){
        if(stopped)return;
        switch(action){
            case "rayTracing:on","rayTracing:off"->{
                // The menu wrote the preference. Raster (or not) from now: pipelines rebuild before the page reports.
                boolean on=action.endsWith(":on");
                getIntent().removeExtra("rayTracing");
                if(!library&&runtime!=null){
                    rayRaster=!on;
                    runtime.deliver(json("type","rayTracing","enabled",on),null);
                }
            }
            case "stats:on","stats:off"->{
                if(!library&&runtime!=null)runtime.deliver(json("type","stats","shown",action.endsWith(":on")),null);
            }
            case "library"->leave();
            case "input"->refreshInput();
            case "restart"->{if(!library&&lastGame!=null)launch(lastGame,lastBench,lastCode);}
            case "pause","resume"->{
                // Never during a measurement: pausing would interrupt it.
                if(library||runtime==null||terminal()||boot.optBoolean("benchmark"))return;
                userPaused=action.equals("pause");
                runtime.pause(userPaused);
                menu.paused(userPaused);
            }
            default->{}
        }
    }
    @Override public void grab(){
        pad.release();
        // Leave touch mode now, or Android spends the first D-pad press doing
        // it. Focus the menu's own layer: a focused HUD WebView would draw its
        // focus box over the page.
        View layer=menu.overlayLayer();
        if(layer.isInTouchMode())layer.requestFocusFromTouch();else layer.requestFocus();
    }
    /** Reads the device's capabilities and the input mode again, and tells whoever shows them. */
    private void refreshInput(){
        String forced=development()?getIntent().getStringExtra("capabilities"):null;
        Set<String> next=forced!=null?Capabilities.parse(forced):Capabilities.detect(this,menu.auxiliary());
        String mode=Admission.mode(next,menu.inputPreference());
        if(next.equals(caps)&&mode.equals(inputMode))return;
        caps=next;inputMode=mode;
        trace("Input "+mode+" "+caps);
        menu.input(caps,mode);
        // The library marks what this device cannot play; a game keeps the mode it started with.
        if(library&&boot!=null){
            put(boot,"input",inputState());
            if(runtime!=null)runtime.deliver(json("type","input","capabilities",Capabilities.json(caps),"mode",mode),null);
        }
    }
    private String calibrationKey(JSONObject game,String modeKey){
        String rev=game==null?"":game.optString("entrySha256",game.optString("slug",""));
        if(rev.isEmpty())return null;
        // A rung number only has meaning for this ladder and hardware tier.
        String tier=deviceProfile==null?"":deviceProfile.spec.tier;
        String policy=tier+":"+game.optInt("resolution",0)+":"+game.optString("quality","");
        String digest=sha256(policy.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        return "cal:"+rev+":"+Build.VERSION.INCREMENTAL+":"+modeKey+":"+digest;
    }
    private JSONObject loadCalibration(JSONObject game,GraphicsMode mode){
        String key=calibrationKey(game,mode.key);
        if(key==null)return null;
        String raw=store.getString(key,null);
        return raw==null||raw.isEmpty()?null:parse(raw);
    }
    void saveCalibration(JSONObject session,int h,int fps,int gpuLevel,int cpuLevel,boolean hasProfile){
        if(stopped||session==null||!session.optBoolean("adaptive")||session.optBoolean("benchmark"))return;
        String key=calibrationKey(session.optJSONObject("game"),session.optString("quality","auto"));
        if(key==null)return;
        JSONObject next=json("height",h,"targetFps",fps);
        if(hasProfile){put(next,"gpuLevel",gpuLevel);put(next,"cpuLevel",cpuLevel);}
        String encoded=next.toString();
        if(!encoded.equals(store.getString(key,null)))store.edit().putString(key,encoded).apply();
    }
    private JSONObject inputState(){return json("capabilities",Capabilities.json(caps),"mode",inputMode);}
    void frameSample(long vsync,long[] stats,int height,int thermal){menu.frame(vsync,stats,height,thermal);}
    void source(JSONObject info,byte[] body){
        if(body==null)return;
        String mime=info.optString("mime"),url=info.optString("url");
        if(mime.contains("javascript")||url.endsWith(".js")||url.endsWith(".mjs"))menu.source(url,body);
    }
}

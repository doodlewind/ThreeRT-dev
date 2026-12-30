package dev.threert.play;

import android.view.*;
import android.os.*;
import android.util.Log;
import org.json.*;
import static dev.threert.play.Support.*;

/** One dedicated owner thread for JSC, UI and Vulkan. A surface change doesn't reload the game. */
final class RuntimeSurface extends SurfaceView implements SurfaceHolder.Callback, Choreographer.FrameCallback {
    final MainActivity activity;
    final Handler owner;
    final JSONObject boot;
    final boolean library;
    private final byte[] local;
    private final Resources resources;
    private final java.util.concurrent.atomic.AtomicBoolean wakeQueued=new java.util.concurrent.atomic.AtomicBoolean();
    private final Runnable wakeSignal=this::onNativeWake;
    private final long[] stats=new long[21];
    private volatile boolean disposed, started, failed, paused, interrupted;
    private boolean attached, queued, active, measured;
    private int logicalWidth=960, logicalHeight=540;
    private int pending;
    private long lastTick;
    private final Metrics metrics;
    private final boolean pipeline;
    private final FrameBudget budget;
    private SteadyPace steady;
    private int pace;
    private long told;
    private int toldHeat=-1;
    private float toldRate;
    private final GameHints hints;
    private GpuClock.Client clock;
    private final Rumble rumble;
    private final int presentation;
    private boolean timestamps;
    // Surface callbacks on the UI thread carry the actual negotiated size.
    // Keep the cap in boot, distinct from the current swapchain extent.
    private int lastHeight;
    private int lastGpuLevel=-1, lastCpuLevel=-1, lastTargetFps=-1;
    private boolean hasGuestProfile;
    RuntimeSurface(MainActivity a, Handler owner, JSONObject boot, byte[] local) {
        super(a);
        activity=a;
        this.owner=owner;
        this.boot=boot;
        this.local=local;
        this.library=!boot.has("game");
        pipeline=!library&&!"stock".equals(boot.optString("tune"));
        JSONObject game=boot.optJSONObject("game");
        boolean app=!library&&"app".equals(game.optString("slug"));
        String server=boot.optString("devServer",null);
        resources=library ? null
            : app&&(server!=null||!game.has("package")) ? new Resources(new BundledFiles(a.getAssets(),server))
            : app ? new Resources(new PackageFiles(a.getAssets(),a.getApplicationInfo().sourceDir,game))
            : game.has("package") ? new Resources(new PackageFiles(a.projects.blobs,game))
            : new Resources(a,a.getCacheDir(),game);
        if(resources!=null) {
            resources.setProgress(stage->a.runOnUiThread(()->{
                if(!disposed&&!failed)activity.message(json("type","status","message",stage),false);
            }));
            resources.setFailure(reason->a.runOnUiThread(()->{
                if(!disposed&&!failed){failed=true;activity.problem(reason);}
            }));
        }
        metrics=new Metrics(a,boot);
        rumble=boot.optBoolean("rumble")?new Rumble(a):null;
        lastHeight=boot.optInt("initialHeight",720);
        JSONObject dev=boot.optJSONObject("deviceProfile");
        boolean highTier=dev!=null&&DeviceProfile.HIGH.equals(dev.optString("tier"));
        budget=boot.optBoolean("adaptive")?new FrameBudget(
            boot.optInt("resolution"),lastHeight,boot.optInt("targetFps"),
            boot.optInt("minNormalHeight",324),highTier):null;
        pace=boot.optInt("frameRate");
        steady=pace>0?new SteadyPace(pace):null;
        presentation=switch(boot.optString("presentation")){
            case "timed"->4;
            case "late"->5;
            case "manual","vote"->0;
            default->-1;
        };
        hints=library?null:new GameHints(a,budget!=null&&!"manual".equals(boot.optString("presentation")));
        if(library)getHolder().setSizeFromLayout();
        else {
            int height=budget==null?boot.optInt("resolution",720):lastHeight;
            getHolder().setFixedSize(Math.round(height*16f/9f),height);
        }
        getHolder().addCallback(this);
    }

    Resources resources(){return resources;}
    private void onNativeWake() {
        if(!disposed && wakeQueued.compareAndSet(false,true)){
            owner.post(()->{
                wakeQueued.set(false);
                guard(()->{
                    if(!started||disposed)return;
                    check(NativeHost.drain());
                    pending=Math.max(pending,2);
                    request();
                });
            });
        }
    }
    boolean ready(){return started && !disposed && !failed && !interrupted;}
    @Override public boolean onTouchEvent(MotionEvent e){
        if(!ready() || paused || getWidth()==0 || getHeight()==0)return false;
        String phase=switch(e.getActionMasked()){
            case MotionEvent.ACTION_DOWN,MotionEvent.ACTION_POINTER_DOWN -> "down";
            case MotionEvent.ACTION_UP,MotionEvent.ACTION_POINTER_UP -> "up";
            case MotionEvent.ACTION_MOVE -> "move";
            case MotionEvent.ACTION_CANCEL -> "cancel";
            default -> null;
        };
        if(phase==null)return false;
        // ACTION_MOVE has no distinguished pointer. Each index has a stable
        // Android id, even when another finger lifts and the indices reorder.
        boolean all=e.getActionMasked()==MotionEvent.ACTION_MOVE || e.getActionMasked()==MotionEvent.ACTION_CANCEL;
        int first=all ? 0 : e.getActionIndex();
        int last=all ? e.getPointerCount() : first+1;
        for(int i=first;i<last;i++){
            deliver(json("type","touch","phase",phase,"x",e.getX(i)*logicalWidth/getWidth(),
                         "y",e.getY(i)*logicalHeight/getHeight(),"id",e.getPointerId(i)+1),null);
        }
        return true;
    }
    private void check(String error) {
        if (error!=null) throw new IllegalStateException(error);
    }
    private void guard(Runnable f) {
        if(disposed||failed||interrupted) return;
        try { f.run(); } catch (Throwable ex) {
            failed=true;
            Log.e(TAG,"Render thread",ex);
            activity.runOnUiThread(()->{if(!disposed)activity.problem(ex.toString());});
        }
    }
    @Override public void surfaceCreated(SurfaceHolder holder) {}
    @Override public void surfaceChanged(SurfaceHolder holder,int format,int w,int h) {
        if(w<=0 || h<=0)return;
        Surface surface=holder.getSurface();
        // Match Viewport::logical in the Rust host. The PocketJS shelf adapts
        // to the full display. Game and HUD coordinates remain 960 by 540.
        float scale=library ? Math.max(.125f,Math.min(w/640f,h/540f)) : h/540f;
        logicalWidth=Math.round(w/scale);
        logicalHeight=Math.round(h/scale);
        Display display=getDisplay();
        owner.post(()->guard(()->{
            if (!surface.isValid()) return;
            boolean live=budget!=null && started && attached;
            if(hints!=null){
                if(budget!=null){
                    if(!live)budget.reset();
                    hints.target(budget.target());
                }else{
                    // Told that the page may take most of its period, Android lowers the clocks until it does, and
                    // the next busy frame is late. A traced page asks for the highest ones.
                    if(steady!=null)hints.target(pace,SteadyPace.work(pace));
                    else if(pipeline)hints.target(60);
                }
            }
            if (!started){
                NativeHost.sink.set(this::receive);
                NativeHost.waker.set(wakeSignal);
                JSONObject config=parse(boot.toString());
                put(config,"languages",new JSONArray(java.util.Arrays.asList(LocaleList.getDefault().toLanguageTags().split(","))));
                put(config,"cacheDir",activity.getCodeCacheDir().getAbsolutePath());
                if(!library && !boot.optBoolean("benchmark"))
                    put(config,"databaseDir",activity.getNoBackupFilesDir().getAbsolutePath());
                put(config,"gpuTiming",boot.optBoolean("benchmark")||budget!=null||boot.optBoolean("gpuTiming"));
                put(config,"renderWorker",boot.optBoolean("renderWorker"));
                put(config,"gpuPasses",boot.optBoolean("profile")||boot.optBoolean("gpuPasses"));
                check(NativeHost.start(activity.getApplicationContext(),surface,w,h,scale,config.toString(),asset(activity,"runtime.js"),
                    library?asset(activity,"ui.js"):null,null,null));
                started=true;
                if(boot.optBoolean("gpuClock"))clock=new GpuClock.Client(activity).start();
                if(!library) {
                    if(boot.optBoolean("optimize"))check(NativeHost.eval(asset(activity,"portable.js"),"portable.js"));
                    JSONObject game=boot.optJSONObject("game");
                    String id=game.optString("slug");
                    String renderer=game.optString("renderer");
                    // A GitHub project's package gets three.js from the app (docs/PROJECTS.md): with ThreeRT's
                    // ray-traced lighting for "hybrid" (three-hybrid.ts), as on the Mac and iPhone.
                    boolean pkg=game.has("package");
                    boolean project=!pkg&&(id.equals("open")||id.equals("app"));
                    if (Development.ENABLED && boot.optBoolean("phases")) check(NativeHost.eval(asset(activity,"phases.js"),"phases.js"));
                    if (Development.ENABLED && boot.has("script")) check(NativeHost.eval(boot.optString("script").getBytes(java.nio.charset.StandardCharsets.UTF_8),"script.js"));
                    if (pkg && renderer.equals("hybrid")) check(NativeHost.eval(asset(activity,"three-hybrid.js"),"three-hybrid.js"));
                    else if (id.equals("showcase") || project || pkg || renderer.equals("webgl") || game.has("rendererRequirements")) {
                        check(NativeHost.eval(asset(activity,"three.js"),"three.js"));
                    }
                    if (id.equals("showcase")) check(NativeHost.eval(asset(activity,"showcase.js"),"sample.js"));
                    else if (project) {
                        if(game.has("controlSpec")||game.has("trialSpec")){
                            check(NativeHost.eval(asset(activity,"pad.js"),"pad.js"));
                        }
                        check(NativeHost.eval(local,id.equals("app")?"game.js":"project.js"));
                    } else {
                        check(NativeHost.eval(asset(activity,"pad.js"),"pad.js"));
                        check(NativeHost.eval(asset(activity,"player.js"),"player.js"));
                    }
                }
            } else if(live) check(NativeHost.resize(surface,w,h,scale));
            else check(NativeHost.attach(surface,w,h,scale));
            if(hints!=null)hints.attach(surface,display);
            if(budget!=null&&lastHeight!=h && h>=(boot.optInt("targetFps")==30?288:270) && h<=boot.optInt("resolution") &&
                    w==Math.round(h*16f/9f)){
                // Reconfigure the owner and canvas in one turn. During the
                // UI traversal the old surface can still receive a full frame.
                lastHeight=h;
                lastTargetFps=budget.target();
                JSONObject ev=json("type","budget","height",h,"targetFps",lastTargetFps);
                if(hasGuestProfile){
                    lastGpuLevel=budget.gpuLevel();
                    lastCpuLevel=budget.cpuLevel();
                    put(ev,"gpuLevel",lastGpuLevel);
                    put(ev,"cpuLevel",lastCpuLevel);
                }
                check(NativeHost.event(ev.toString(),null));
            }
            attached=true;
            pending=3;
            request();
        }));
    }
    @Override public void surfaceDestroyed(SurfaceHolder holder) {
        owner.post(()->{
            if(!disposed&&attached) {attached=false;if(hints!=null)hints.detach();NativeHost.detach();}
        });
    }
    void pause(boolean value) {
        // Exclude an in-flight frame immediately. Only the owner may resume
        // after processing the queued interruption, even on a fast app switch.
        if(value)paused=true;
        if(value&&rumble!=null)rumble.stop();
            owner.post(()->guard(()->{
            if(hints!=null){
                if(budget!=null)budget.reset();
                if(value)hints.pause();else hints.resume();
            }
            paused=value;
            if(!value){
                // A page may ignore gamepads between window blur and focus.
                if(started&&!library)check(NativeHost.event("{\"type\":\"resume\"}",null));
                pending=2;
                request();
                return;
            }
            if(queued){
                Choreographer.getInstance().removeFrameCallback(this);
                queued=false;
            }
            if(metrics.interrupt()){
                interrupted=true;
                active=false;
                activity.runOnUiThread(()->{if(!disposed)activity.interrupted(boot);});
            }
            if(started)check(NativeHost.event(library
                ? "{\"type\":\"touch\",\"phase\":\"cancel\",\"x\":0,\"y\":0}"
                : "{\"type\":\"suspend\"}",null));
        }));
    }
    void dispose() {
        disposed=true;
        if(rumble!=null)rumble.stop();
        NativeHost.waker.compareAndSet(wakeSignal,null);
        getHolder().removeCallback(this);
        if(resources!=null) resources.close();
        owner.post(()->{
            if(queued) Choreographer.getInstance().removeFrameCallback(this);
            if(hints!=null)hints.close();
            if(clock!=null)clock.stop();
            if(started) { NativeHost.stop(); started=false; }
            NativeHost.sink.remove();
        });
    }
    private void request(){
        if(ready() && !queued && attached && !paused){
            queued=true;
            Choreographer.getInstance().postFrameCallback(this);
        }
    }
    void deliver(JSONObject info,byte[] data){
        if(disposed) return;
        owner.post(()->guard(()->{
            if(!started) return;
            // A large package file, or its part of the APK: the native side reads it (PackageFiles).
            String file=info.optString("file",null);
            if(file!=null){
                JSONObject event=parse(info.toString());
                event.remove("file");
                check(NativeHost.eventFile(event.toString(),file,info.optLong("offset"),info.optLong("length",-1)));
            }else check(NativeHost.event(info.toString(),data));
            pending=2;
            request();
        }));
    }
    private void receive(String raw){
        if(disposed) return;
        JSONObject msg=parse(raw);
        String type=msg.optString("type");
        switch(type){
            case "fetch":
                if(resources!=null) resources.request(msg,(info,body)->{
                    // The second screen reads the page's own code for the keys it uses.
                    if(boot.optBoolean("companion"))activity.source(info,body);
                    deliver(info,body);
                });
                break;
            case "abort": if(resources!=null) resources.abort(msg.optInt("id"));break;
            case "passes": metrics.passes(msg);if(boot.optBoolean("gpuPasses"))Development.log(activity,raw);break;
            case "rumble": if(rumble!=null&&!paused)rumble.play(msg);break;
            case "optimizer": metrics.optimizerAttached=boot.optBoolean("optimize");break;
            case "activity": metrics.activity(msg);break;
            case "frameRate":
                // The rate the page's quality controller settled on (docs/STATS.md): even, instead of anything below 60.
                if(budget==null&&!library&&msg.optInt("fps")>0)frameRate(msg.optInt("fps"));
                break;
            case "stats":
                if(msg.has("log")){Development.log(activity,msg.optString("log"));break;}
                if(msg.has("value"))Development.log(activity,msg.optString("value"));
                activity.runOnUiThread(()->{if(!disposed)activity.message(msg,library);});
                break;
            case "presentation":
                if(hints!=null && !started){
                    timestamps=msg.optBoolean("timed")&&presentation!=0;
                    hints.useTimestamps(timestamps);
                }
                break;
            case "diagnostic":
                if(boot.optBoolean("diagnostic")){
                    // Settings → Diagnostics (or a development launch with --es log true): logcat and the Stats page.
                    Log.w(TAG,"Diagnostic "+raw);
                    activity.runOnUiThread(()->{if(!disposed)activity.menu.diagnostic(msg);});
                }
                break;
            case "backing": metrics.backing(msg);break;
            case "materials": metrics.materials(msg);break;
            case "profile": {
                int maxG=Math.max(0,Math.min(16,msg.optInt("maxGpuLevel",0)));
                int maxC=Math.max(0,Math.min(16,msg.optInt("maxCpuLevel",0)));
                int initG=Math.max(0,Math.min(maxG,msg.optInt("gpuLevel",0)));
                int initC=Math.max(0,Math.min(maxC,msg.optInt("cpuLevel",0)));
                hasGuestProfile=maxG>0||maxC>0;
                lastGpuLevel=initG;
                lastCpuLevel=initC;
                metrics.profile(initG,initC,maxG,maxC);
                if(budget!=null&&hasGuestProfile){
                    JSONObject dev=boot.optJSONObject("deviceProfile");
                    boolean bw=dev!=null&&dev.optBoolean("tileBandwidthConstrained");
                    budget.configureProfile(maxG,maxC,initG,initC,bw);
                    lastTargetFps=budget.target();
                }
                break;
            }
            case "trial":
                if(!library){
                    active=msg.optString("phase").equals("active");
                    trace("Trial "+raw);
                    if(active)metrics.activate(msg);
                }
                break;
            case "error": failed=true; activity.runOnUiThread(()->{if(!disposed)activity.problem(msg.optString("message"));});break;
            default: activity.runOnUiThread(()->{if(!disposed)activity.message(msg,library);});
        }
    }
    private void frameRate(int fps){
        pace=fps;
        float hz=hints.modeHz();
        steady=fps<.9f*(hz>0?hz:60)?new SteadyPace(fps):null;
        if(steady!=null)hints.target(fps,SteadyPace.work(fps));
        else hints.target(pipeline?60:0);
    }
    /** What the statistics cannot measure from inside the page: Android's thermal state, on a scale from 0 (nominal) to
     * 3 (critical), the battery's temperature and the display's rate. */
    private void tellDevice(long now){
        if(now-told<2_000_000_000L)return;
        boolean first=told==0;
        told=now;
        int status=hints.thermalStatus();
        int heat=status<0?-1:new int[]{0,1,1,2,3,3,3}[Math.min(status,6)];
        float hz=hints.modeHz();
        if(heat!=toldHeat||hz!=toldRate||first||now/10_000_000_000L!=(now-2_000_000_000L)/10_000_000_000L){
            toldHeat=heat;toldRate=hz;
            JSONObject event=json("type","stats");
            if(heat>=0)put(event,"thermal",heat);
            if(hz>0)put(event,"refresh",hz);
            android.content.Intent battery=activity.registerReceiver(null,new android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED));
            int tenths=battery==null?0:battery.getIntExtra(android.os.BatteryManager.EXTRA_TEMPERATURE,0);
            if(tenths>0)put(event,"temperature",tenths/10f);
            check(NativeHost.event(event.toString(),null));
        }
    }
    private void pace(long timeNanos){
        hints.frame(stats[3]);
        metrics.environment(budget.target(),hints);
        // Attribute this submission to the levels that drew it. The change
        // decided below applies to the next frame, even at the end of a run.
        if(hasGuestProfile)metrics.profile(budget.gpuLevel(),budget.cpuLevel(),budget.maxGpuLevel(),budget.maxCpuLevel());
        boolean changed=budget.frame(timeNanos,stats[3],stats[11],stats[12],hints.thermalStatus(),hints.modeHz());
        if(!changed){
            if(!boot.optBoolean("benchmark")&&budget.stable())
                activity.saveCalibration(boot,budget.height(),budget.target(),budget.gpuLevel(),budget.cpuLevel(),hasGuestProfile);
            return;
        }
        int nextFps=budget.target();
        hints.target(nextFps);
        int next=budget.height();
        int nextGpu=budget.gpuLevel();
        int nextCpu=budget.cpuLevel();
        if(lastHeight!=next){
            activity.runOnUiThread(()->{
                if(ready())getHolder().setFixedSize(Math.round(next*16f/9f),next);
            });
        }
        if(hasGuestProfile&&(lastGpuLevel!=nextGpu||lastCpuLevel!=nextCpu||lastTargetFps!=nextFps)){
            lastGpuLevel=nextGpu;
            lastCpuLevel=nextCpu;
            lastTargetFps=nextFps;
            check(NativeHost.event(json("type","budget","height",lastHeight,"targetFps",nextFps,
                "gpuLevel",nextGpu,"cpuLevel",nextCpu,"reason",budget.decision).toString(),null));
        }
        if(!boot.optBoolean("benchmark")&&budget.stable())
            activity.saveCalibration(boot,next,nextFps,nextGpu,nextCpu,hasGuestProfile);
        if(boot.optBoolean("diagnostic"))trace("Budget "+nextFps+"Hz "+next+"p "+budget.decision+
            " cpu="+budget.cpu75/1000000+" gpu="+budget.gpu75/1000000+
            (hasGuestProfile?" profile="+nextGpu+"/"+nextCpu:"")+
            " thermal="+hints.thermalStatus()+" adpf="+hints.active());
    }

    @Override public void doFrame(long timeNanos){
        queued=false;
        if(!attached||paused||disposed||failed)return;
        guard(()->{
            // Arm the next vsync before entering the guest. If a frame takes
            // longer than one refresh, the owner can immediately consume the
            // most recent tick instead of waiting for another whole period.
            // Choreographer and the guest share one Looper, never a backlog.
            if(measured)return;
            if(pipeline)request();
            // A delayed Choreographer callback may refer to the same physical
            // refresh as the previous one. Never simulate or count it twice.
            if(timeNanos<=lastTick || budget!=null&&!budget.due(timeNanos) || steady!=null&&!steady.due(timeNanos,hints.modeHz())){request();return;}
            lastTick=timeNanos;
            long deadline=!timestamps?0:steady!=null?boot.optInt("frameRate")>0?steady.shown(hints.modeHz()):0:budget==null||budget.target()!=30?0:
                FrameBudget.presentationTime(budget.displaySlot(timeNanos),hints.modeHz(),presentation<0?budget.lead():presentation);
            check(NativeHost.frame(steady!=null?steady.slot():timeNanos,deadline,stats));
            if(boot.optBoolean("frameLog"))Development.log(activity,"{\"type\":\"frame\",\"t\":"+timeNanos+",\"stats\":"+java.util.Arrays.toString(stats)+"}");
            if(budget!=null&&stats[0]==0)budget.idle(timeNanos);
            if(!library && boot.optBoolean("companion"))
                activity.frameSample(timeNanos,stats,lastHeight,hints==null?-1:hints.thermalStatus());
            if(!library && !paused && stats[0]!=0){
                if(metrics.first())activity.runOnUiThread(()->{if(!disposed)activity.drew();});
                if(budget!=null)pace(timeNanos);
                else if(hints!=null)hints.frame(stats[3]);
                metrics.nativeFrame(timeNanos,stats,active);
                tellDevice(timeNanos);
                if(!measured && metrics.finished()){
                    measured=true;
                    active=false;
                    check(NativeHost.event("{\"type\":\"measured\"}",null));
                }
            }
            if(!pipeline&&(!library||--pending>0))request();
        });
    }
}

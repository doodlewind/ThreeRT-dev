package dev.threert.play;

import static dev.threert.play.Support.*;
import android.annotation.SuppressLint;
import android.graphics.Color;
import android.util.Log;
import android.webkit.*;
import java.util.UUID;
import org.json.*;

/**
 * Inert CSS presentation only. No game JS, JavascriptInterface, local files or navigation.
 * Only trusted HUD code receives DOM data and relays input and layout.
 */
@SuppressLint("SetJavaScriptEnabled")
class WebLayer extends WebView {
    final MainActivity parent;
    final JSONObject boot,game;
    final Resources resources;
    boolean closed;
    private boolean ready, hud;
    WebLayer(MainActivity a,JSONObject boot){
        this(a,boot,null);
    }
    WebLayer(MainActivity a,JSONObject boot,Resources shared){
        super(a);
        parent=a;this.boot=boot;this.game=boot.optJSONObject("game");
        resources=shared!=null ? shared.retain() : new Resources(a,a.getCacheDir(),game);
        setBackgroundColor(Color.TRANSPARENT);
        setVerticalScrollBarEnabled(false); setHorizontalScrollBarEnabled(false);
        WebSettings settings=getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);settings.setUseWideViewPort(true);settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        setWebViewClient(new WebViewClient(){
            @Override public boolean onRenderProcessGone(WebView v,RenderProcessGoneDetail detail){
                if(!closed){
                    close();
                    parent.pageGone(WebLayer.this,detail.didCrash());
                }
                return true;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req){return true;}

            @Override public void onPageFinished(WebView v,String url){
                if(!closed && parent.hasRuntime()){
                    ready=true;
                    updateMenuInset();
                    parent.input(json("type","hud-ready"));
                }
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req){
                String scheme=req.getUrl().getScheme();
                // Android may intercept its own loadDataWithBaseURL bootstrap.
                if("data".equals(scheme)||"blob".equals(scheme))return null;
                String url=req.getUrl().toString();
                WebResourceResponse custom=intercept(url);
                if(custom!=null)return custom;
                try {
                    if(req.getMethod().equals("GET") && resources.allowed(java.net.URI.create(url))){
                        WebResourceResponse cached=resources.webResponse(url);
                        if(cached!=null)return cached;
                        return null;
                    }
                } catch (RuntimeException ignored) {}
                return new WebResourceResponse("text/plain","utf-8",403,"Denied",java.util.Collections.emptyMap(),new java.io.ByteArrayInputStream(new byte[0]));
            }
        });
        setWebChromeClient(new WebChromeClient(){
            @Override public boolean onConsoleMessage(ConsoleMessage c) {
                if(closed)return true;
                String raw=c.message();
                if(raw.startsWith("TRT:")){
                    try{bridge(parse(raw.substring(4)));}catch(Exception e){Log.w(TAG,"HUD message",e);}
                } else if(c.messageLevel()==ConsoleMessage.MessageLevel.ERROR||c.messageLevel()==ConsoleMessage.MessageLevel.WARNING)
                    {if(boot.optBoolean("diagnostic"))trace("Web "+raw.substring(0,Math.min(raw.length(),450)));}
                return true;
            }
        });
    }
    // The CSS stage is 960 units wide. Give opt-in HUDs the menu's actual
    // touch extent in those units, including the margin, independent of DPR.
    private void updateMenuInset(){
        if(!hud||!ready||closed||getWidth()<=0)return;
        int inset=(int)Math.ceil(parent.menu.handleInset()*960.0/getWidth());
        evaluateJavascript("document.getElementById('trt-menu-space').textContent=':root{--threert-menu-inset:"+inset+"px}'",null);
    }
    @Override protected void onSizeChanged(int w,int h,int oldw,int oldh){
        super.onSizeChanged(w,h,oldw,oldh);
        if(w!=oldw)updateMenuInset();
    }
    void startHud(){
        hud=true;
        String nonce=UUID.randomUUID().toString().replace("-","");
        String html="<html><head><meta name='viewport' content='width=960,user-scalable=no'>"
            +"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src https: data: blob:; style-src 'unsafe-inline' https:; font-src https: data:; script-src 'nonce-"+nonce+"'; base-uri 'none'\">"
            +"<style id='trt-menu-space'></style></head><body><script nonce='"+nonce+"'>"+text(parent,"hud.js")+"</script></body></html>";
        loadDataWithBaseURL(boot.optString("url"),html,"text/html","utf-8",null);
    }
    WebResourceResponse intercept(String url){return null;}
    void bridge(JSONObject msg)throws JSONException{
        String type=msg.optString("type");
        if(type.equals("layout")||type.equals("touch")||type.equals("form")||type.equals("hud-ready"))
            parent.input(msg);
    }
    void overlay(JSONObject message) {
        // Ask the page for a fresh snapshot at onPageFinished. A late patch
        // or radar image must never replace the initial body during startup.
        if(ready&&!closed)evaluateJavascript("window.applyHUD("+message+")",null);
    }
    void control(JSONObject message){}
    void suspend(){onPause();}
    void close(){
        if(closed)return;
        closed=true;resources.close();stopLoading();
        if(getParent() instanceof android.view.ViewGroup p)p.removeView(this);
        destroy();
    }
}

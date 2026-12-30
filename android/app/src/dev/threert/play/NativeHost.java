package dev.threert.play;

import android.view.Surface;

/** Called only by the thread which owns the JSC context. */
final class NativeHost {
    static {
        // JavaScriptCore reads these once, with its first context. It lets a heap double before it collects, which
        // for a street and its effects is a gigabyte of a memory shared with the GPU.
        try { android.system.Os.setenv("JSC_smallHeapGrowthFactor", "1.25", false); }
        catch (android.system.ErrnoException e) { android.util.Log.w("ThreeRT", "Script heap", e); }
        System.loadLibrary("c++_shared");
        System.loadLibrary("jsc");
        System.loadLibrary("threert_android");
    }

    interface Sink { void receive(String json); }
    static final ThreadLocal<Sink> sink = new ThreadLocal<>();
    static final java.util.concurrent.atomic.AtomicReference<Runnable> waker =
        new java.util.concurrent.atomic.AtomicReference<>();
    static void post(String json) {
        Sink current = sink.get();
        if (current != null) current.receive(json);
    }
    static void wake() {
        Runnable run = waker.get();
        if (run != null) run.run();
    }

    static native String start(android.content.Context app, Surface surface, int w, int h, float scale, String boot,
                               byte[] runtime, byte[] ui, byte[] pak, byte[] game);
    static native String attach(Surface surface, int w, int h, float scale);
    static native String resize(Surface surface, int w, int h, float scale);
    static native void detach();
    static native void stop();
    static native String event(String json, byte[] data);
    static native String eval(byte[] script, String url);
    static native String frame(long timeNs, long desiredNs, long[] stats);
    static native String drain();
    /** Android is short of memory: the page tidies up after its next frame. Any thread. */
    static native void shortage();
    /** Every frame sends a byte here from now on; negative: no more (GpuClock). Any thread. */
    static native void clock(int socket);
    /** Holds the GPU's clock while bytes arrive. Returns once the other end is closed. */
    static native void holdClock(int socket);
    static native byte[] brotli(byte[] input, int maxBytes);
    /** A fetch reply whose body is a file (a verified package file): native reads it, the Java heap never holds it. */
    static native String eventFile(String json, String path, long offset, long length);
    /** Decodes a Brotli file into dst, streaming. Null, or the reason it failed. */
    static native String brotliFile(String src, String dst, long maxBytes);
}

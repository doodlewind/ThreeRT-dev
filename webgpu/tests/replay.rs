//! Run with THREERT_WEBGPU_SUBMIT=threaded, batch and each. Exercise the real
//! JSC bridge and the GPU with no browser, swapchain, or JS bundler required.
use threert_webgpu as webgpu;
use webgpu::cmd::{NONE, op};

#[test]
fn ordered_page_submissions() {
    if let Err(e) = webgpu::init(&Default::default()) {
        eprintln!("skipping: {e}");
        return;
    }
    let cx = jsc::Context::new("ordered-submit");
    let c = cx.ctx();
    rt::begin_page(c);
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            rt::reset_page();
        }
    }
    let _reset = Reset;
    let native = c.object();
    c.global().set(c, "__native", native);
    webgpu::install(c, native);
    let js = |source: &str| c.eval(source, "ordered-submit.js").unwrap();
    js(&format!(
        "const COPY={}, BEGIN={}, END={}, NONE={NONE};",
        op::COPY_B2B,
        op::BEGIN_RENDER_PASS,
        op::END_PASS
    ));
    js(r#"
        const n = __native.gpu;
        function check(b, why) { if (!b) throw Error(why); }
        function commands(words) { return n.finish(new Uint32Array(words), words.length); }
        function submit(...ids) { n.submit(new Uint32Array(ids), ids.length); }
        const dst = n.createBuffer(128, 9, false, "readback");
        const make = () => n.createBuffer(4, 12, false, "source");
        let src = make();
        const data = new Uint32Array(1);
        function copy(i) {
            data[0] = i + 11;
            n.writeBuffer(src, 0, data, 0, 4);
            data[0] = 0;
            return commands([COPY, src, 0, dst, i*4, 4]);
        }
        // More packets than fit in the bounded queue, including a slot
        // reused before the first batch is flushed.
        for (let i=0; i<32; ++i) {
            submit(copy(i));
            if (i===7) {
                const old=src;
                n.release(new Uint32Array([old]),1);
                src=make();
                check(old!==src && (old&0x3fffff)===(src&0x3fffff), "generation");
            }
        }
        const sample = JSON.parse(n.stats());
        check(sample.uploadOps===32 && sample.uploadBytes===128, "upload counters");
        const token = n.mapAsync(dst, 1, 0, 128);
        check(token>0, "map pending");
    "#);
    // An idle page can wake for a completed map without joining later work.
    assert!(webgpu::idle_until_callback(std::time::Duration::from_secs(5)));
    assert!(!webgpu::idle_until_callback(std::time::Duration::ZERO));
    js(r#"
        const result = n.poll();
        check(result && result[0]===token && result[1]===0, "map completion");
        const bytes = n.getMappedRange(dst,0,128);
        const values = new Uint32Array(bytes.buffer,bytes.byteOffset,32);
        for(let i=0;i<32;++i) check(values[i]===11+i, "copy "+i+": "+values[i]);
        n.unmap(dst,[]);
        check(!n.takeErrors(), "unexpected copy errors");
    "#);
    let stats = webgpu::take_stats();
    assert_eq!((stats.upload_ops, stats.upload_bytes), (32, 128));
    match std::env::var("THREERT_WEBGPU_SUBMIT")
        .or_else(|_| std::env::var("POCKET_WEBGPU_SUBMIT"))
        .as_deref()
    {
        Ok("each") => assert_eq!((stats.async_submits, stats.submits), (0, 32)),
        Ok("batch") => assert_eq!((stats.async_submits, stats.submits), (0, 1)),
        Ok("threaded") => assert_eq!((stats.async_submits, stats.submits), (32, 1)),
        Err(_) if cfg!(any(windows, target_os = "macos")) => assert_eq!((stats.async_submits, stats.submits), (32, 1)),
        _ => assert_eq!((stats.async_submits, stats.submits), (0, 1)),
    }

    let threaded = stats.async_submits != 0;
    assert_eq!(stats.async_callbacks, u64::from(threaded));
    js(r#"
        // The map must see the first write. A subsequent submit still owns
        // its own upload, even while the first completion is pending.
        submit(copy(0));
        const firstDone = n.workDone();
        const firstMap = n.mapAsync(dst, 1, 0, 4);
        const secondDone = n.workDone();
        data[0] = 71;
        n.writeBuffer(src, 0, data, 0, 4);
        submit(commands([]));
        const lastDone = n.workDone();
    "#);
    webgpu::wait_idle();
    js(r#"
        const completed = n.poll();
        check(completed.length===8 && completed.every((v,i)=>i%2===0 || !v), "callback status");
        check(completed.indexOf(firstDone)<completed.indexOf(secondDone), "fence order");
        check(completed.indexOf(firstMap)<completed.indexOf(secondDone), "map before fence");
        check(completed.indexOf(secondDone)<completed.indexOf(lastDone), "later fence");
        function readWord(){
            const v = n.getMappedRange(dst,0,4);
            return new Uint32Array(v.buffer,v.byteOffset,1)[0];
        }
        check(readWord()===11, "earlier copy");
        n.unmap(dst,[]);
        submit(commands([COPY, src, 0, dst, 0, 4]));
        const canceled = n.mapAsync(dst, 1, 0, 4);
        n.unmap(dst,[]);
        const remap = n.mapAsync(dst, 1, 0, 4);
    "#);
    webgpu::wait_idle();
    js(r#"
        const again = n.poll();
        check(again.includes(remap) && again[again.indexOf(remap)+1]===0, "remap");
        check(readWord()===71, "write after fence");
        n.unmap(dst,[]);
        check(!n.takeErrors(), "unexpected cancellation error");
    "#);
    let callbacks = webgpu::take_stats();
    assert_eq!(callbacks.async_callbacks, if threaded { 5 } else { 0 });

    // Register while the copy can still be on the replay worker. A callback
    // attached to the raw queue would miss the deferred submission boundary.
    js("submit(copy(0));");
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    webgpu::on_submitted_work_done(move || tx.send(()).unwrap());
    webgpu::wait_idle();
    rx.try_recv().expect("host completion after the copy");
    let host = webgpu::take_stats();
    assert_eq!(host.async_callbacks, u64::from(threaded));
    assert_eq!(host.submits, 1);

    js(&format!("const T2B={};", op::COPY_T2B));
    js(r#"
        // Too large to be queued between the page's commands.
        const W=256, H=64, size=W*H*4;
        const texture = () => n.createTexture(JSON.stringify({ size: [W,H,1], format: "rgba8unorm", usage: 3 }));
        const store = n.createBuffer(3*size, 9, false, "texels");
        const fill = (tex, value, fresh) => n.writeTexture(tex,0,0,0,0,0,new Uint8Array(size).fill(value),0,W*4,H,W,H,1,fresh);
        const read = (tex, at) => commands([T2B, tex,0,0,0,0,0, store,at*size,W*4,H, W,H,1]);
        const image = texture();
        fill(image, 1, true);
        submit(read(image, 0));
        // The copy before must not see this, and the one after must.
        fill(image, 2, false);
        submit(read(image, 1));
        n.copyExternal(2, new Uint8ClampedArray(size).fill(255), W, H, 0, 0, false, image, 0, 0, 0, 0, false, W, H, false);
        submit(read(image, 2));
        // Destroyed after its last use, which the worker may not have reached.
        n.textureDestroy(image);
        const spent = make();
        n.writeBuffer(spent, 0, new Uint32Array([5]), 0, 4);
        submit(commands([COPY, spent, 0, dst, 4, 4]));
        n.writeBuffer(spent, 0, new Uint32Array([6]), 0, 4);
        submit(commands([COPY, spent, 0, dst, 8, 4]));
        n.bufferDestroy(spent);
    "#);
    js(r#"
        const texels = n.mapAsync(store, 1, 0, 3*size), words = n.mapAsync(dst, 1, 0, 12);
    "#);
    webgpu::wait_idle();
    js(r#"
        n.poll();
        {
            const v = n.getMappedRange(store,0,3*size), b = new Uint8Array(v.buffer,v.byteOffset,3*size);
            for (const [i,value] of [1,2,255].entries())
                check(b[i*size]===value && b[(i+1)*size-1]===value, "upload "+i+": "+b[i*size]);
            const w = n.getMappedRange(dst,0,12), u = new Uint32Array(w.buffer,w.byteOffset,3);
            check(u[1]===5 && u[2]===6, "copies before a destroy: "+u);
        }
        n.unmap(store,[]); n.unmap(dst,[]);
        check(!n.takeErrors(), "in-flight resource destroyed before submission");
        // Whatever uses it afterwards fails.
        submit(commands([COPY, spent, 0, dst, 4, 4]));
        n.workDone();
    "#);
    webgpu::wait_idle();
    js(r#"
        n.poll();
        check(n.takeErrors()?.length===2, "use after destroy");
    "#);
    webgpu::take_stats();

    let target = webgpu::Offscreen::new(4, 4, wgpu::TextureFormat::Rgba8Unorm);
    webgpu::set_window_target(target.texture(), 4., 4.);
    js(r#"
        const canvas = n.windowCanvas();
        n.canvasConfigure(canvas,"rgba8unorm",16,true,"[]");
        function draw(clear,ctx=canvas) {
            const tex=n.canvasTexture(ctx), view=n.createView(tex,"{}");
            return commands([BEGIN,1, view,NONE,0,clear,0,0x3f800000,0,0,0x3f800000, 0,0,0,NONE,NONE,END]);
        }
        function paint(clear) { submit(draw(clear)); }
        // An error outside a page scope must never leak into it. One
        // malformed command buffer rejects its submit alone.
        paint(1);
        submit(commands([0xffffffff]));
        n.pushErrorScope("validation");
        check(n.popErrorScope()===null, "earlier submit captured by later scope");
        n.stats(); // joins the worker, which may still have to find the error
        check(n.takeErrors()?.length===2, "missing uncaptured validation error");
        n.pushErrorScope("validation");
        submit(commands([0xffffffff]));
        check(n.popErrorScope()?.length===2, "missing scoped validation error");
        paint(0);
    "#);
    assert!(webgpu::end_window_frame().drew);
    let pixels = target.read_rgba(false).unwrap();
    assert!(pixels.chunks_exact(4).all(|p| p == [255, 0, 0, 255]));
    webgpu::set_window_target(target.texture(), 4., 4.);
    js(r#"
        // The invalid submit never drew, and an unrelated flush must
        // preserve the still-pending clear before the first load.
        submit(draw(1), commands([0xffffffff]));
        const rejected = n.workDone();
    "#);
    webgpu::wait_idle();
    js(r#"
        check(n.poll()?.includes(rejected), "missing work completion");
        check(n.takeErrors()?.length===2, "invalid multi-buffer submit");
        paint(0);
    "#);
    assert!(webgpu::end_window_frame().drew);
    assert!(target.read_rgba(false).unwrap().iter().all(|&b| b == 0));
    js("check(!n.takeErrors(), 'unexpected canvas error');");
    js(r#"
        // Resize and reconfiguration can destroy owned textures. The
        // commands referencing each old texture must reach the queue first.
        const other = n.canvasCreate(3, 3);
        n.canvasConfigure(other,"rgba8unorm",16,true,"[]");
        submit(draw(1,other));
        n.canvasResize(other,2,2);
        submit(draw(1,other));
        const [w,h,rgba] = n.canvasRead(other);
        check(w === 2 && h === 2 && rgba[0]===255 && rgba[3]===255, "resized canvas");
        submit(draw(0,other));
        n.canvasUnconfigure(other);
        n.canvasRelease(other);
        const released = n.workDone();
    "#);
    webgpu::wait_idle();
    js(r#"
        check(n.poll()?.includes(released), "canvas work completion");
        check(!n.takeErrors(), "in-flight canvas destroyed before submission");
    "#);
    // Reset with a partially filled queue must join the worker before
    // clearing the error sink or allowing a new page to recycle ids.
    js("for(let i=0;i<12;++i) { submit(commands([])); n.workDone(); }");
}

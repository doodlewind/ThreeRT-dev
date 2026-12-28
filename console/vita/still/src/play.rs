//! The loop: the pad, the script's numbers, a picture, and what the display says of its time.
use crate::{
    dev,
    meter::{Meter, RefreshCounter, WINDOW},
    scene::{Scene, COVERAGE},
    usb::{self, Control},
};
use pocketjs_vita::{
    frame_timing::{self, now_us},
    graphics, input, overlay,
};
use serde_json::json;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use threert_still::script::{Calls, Config, Pad, Script};
use vita2d_sys as g;
use vitasdk_sys as v;

extern "C" {
    fn aot_boot(config: *const Config) -> *const c_char;
    fn aot_frame(args: *const f64, count: c_int) -> *const c_char;
    fn aot_idle();
}
#[no_mangle]
extern "C" fn aot_log(line: *const c_char) {
    usb::log(&unsafe { CStr::from_ptr(line) }.to_string_lossy());
}

static DISPLAY_US: AtomicU64 = AtomicU64::new(0);
static DISPLAY_REFRESH: AtomicU32 = AtomicU32::new(0);
// The display callback runs beside the loop, and has at most one entry. QueueFinish joins it before the next.
#[no_mangle]
unsafe extern "C" fn __wrap_sceDisplayWaitVblankStart() -> i32 {
    extern "C" {
        fn __real_sceDisplayWaitVblankStart() -> i32;
    }
    let rc = __real_sceDisplayWaitVblankStart();
    if rc == 0 {
        DISPLAY_REFRESH.store(v::sceDisplayGetVcount() as u32, Ordering::Relaxed);
        DISPLAY_US.store(now_us(), Ordering::Release);
    }
    rc
}
// The triangles of a dense scene need more room than libvita2d asks for. Where there is none, its own request does.
#[no_mangle]
unsafe extern "C" fn __wrap_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32 {
    extern "C" {
        fn __real_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32;
    }
    if !p.is_null() && (*p).flags == 0 && (*p).parameterBufferSize <= 16 << 20 {
        let mut more = *p;
        more.parameterBufferSize += 3 << 20;
        let rc = __real_sceGxmInitialize(&more);
        if rc >= 0 {
            return rc;
        }
    }
    __real_sceGxmInitialize(p)
}
#[no_mangle]
unsafe extern "C" fn __wrap_vita2d_init_advanced(bytes: u32) -> i32 {
    g::vita2d_init_advanced_with_msaa(bytes, COVERAGE.gxm() as _)
}

/// The colours of a picture on the panel at a few places, each frame at others: the processor reads that memory slowly.
unsafe fn glance(picture: *const u32, frame: u32) -> impl Iterator<Item = [u8; 3]> {
    threert_still::Meter::places([960, 544], frame as usize).map(move |[x, y]| {
        let [r, g, b, _] = picture.add(y * 960 + x).read_volatile().to_le_bytes();
        [r, g, b]
    })
}

unsafe fn clocks() -> [i32; 4] {
    v::scePowerSetArmClockFrequency(444);
    v::scePowerSetBusClockFrequency(222);
    v::scePowerSetGpuClockFrequency(222);
    v::scePowerSetGpuXbarClockFrequency(166);
    [v::scePowerGetArmClockFrequency(), v::scePowerGetBusClockFrequency(), v::scePowerGetGpuClockFrequency(), v::scePowerGetGpuXbarClockFrequency()]
}
unsafe fn notice(text: &str) {
    graphics::begin_frame(0xff201a12);
    overlay::notice(text);
    graphics::present();
}
fn pad() -> Pad {
    let raw = input::read();
    // Around its middle a stick is never quite still.
    let axis = |n: u8| Some((n as f32 - 127.5) / 127.5).filter(|v| v.abs() > 0.2).unwrap_or(0.);
    Pad { buttons: raw.buttons, sticks: [axis(raw.lx), axis(raw.ly), axis(raw.rx), axis(raw.ry)] }
}

pub unsafe fn run() {
    let mut host = dev::Host::new();
    let mut stack = 0u64;
    host.active_hash = usb::APP.into();
    host.engine = json!({"renderer": "sceGxm", "resolution": [960, 544], "clocks": clocks()});
    let start = |host: &mut dev::Host, stack: *mut c_void| -> Result<(Script, Scene), String> {
        graphics::init()?;
        input::init();
        usb::phase(host, "script");
        let calls = Calls { boot: aot_boot, frame: aot_frame, idle: aot_idle };
        let script = Script::start(calls, crate::data::FILES, stack, Vec::new()).map_err(|e| e.to_string())?;
        let scene = Scene::load(|stage, done| {
            usb::phase(host, stage);
            notice(&format!("{stage}   {:.0} %", done * 100.));
        })?;
        Ok((script, scene))
    };
    let mut control = Control::default();
    let mut frame = 0u32;
    let (script, mut scene) = match start(&mut host, std::ptr::addr_of_mut!(stack).cast()) {
        Ok(all) => all,
        Err(e) => {
            host.error = e.clone();
            host.engine["stage"] = json!("failed");
            loop {
                notice(&e);
                frame = frame.wrapping_add(1);
                host.publish(frame, usb::APP);
                usb::service(&mut host, frame, crate::devmenu::Action::None, &mut control);
            }
        }
    };
    host.engine["stage"] = json!("walking");
    host.engine["totalTriangles"] = json!(scene.still.triangles());
    let (mut meter, mut refreshes, mut last_picture) = (Meter::new(), RefreshCounter::default(), std::ptr::null_mut());
    let mut before = now_us();
    let mut busy = [0; 2];
    // Of the picture that the panel shows once the queue is empty. The menu is no part of the scene.
    let mut number = None;
    loop {
        let start = now_us();
        let mut dt = ((start - before) as f32 * 1e-6).clamp(0.001, 0.085);
        before = start;
        let mut pad = pad();
        let (buttons, action) = host.menu.input(pad.buttons);
        pad.buttons = buttons;
        if host.menu.visible {
            pad = Pad::default();
        }
        // A picture of a moment: the script goes there in steps of the same length, and stays.
        let still = control.skip.is_some() || control.hold;
        let mut told = Ok(());
        if let Some(seconds) = control.skip.take() {
            for _ in 0..(seconds * 30.).round() as u32 {
                told = told.and_then(|()| script.frame(1. / 30., Pad::default()));
                script.rest();
            }
            dt = 0.;
        } else if control.hold {
            dt = 0.;
        } else {
            pad = control.input(dt, pad);
        }
        let app = script.app.clone();
        let ready = told.and_then(|()| script.frame(dt, pad)).map_err(|e| e.to_string());
        let scripted = now_us();
        let ready = ready.and_then(|()| scene.look(&app.borrow().shot, dt, still));
        let advanced = now_us();
        let menu = host.menu.visible;
        scene.without.clone_from(&control.without);
        let ready = ready.and_then(|()| scene.reflect(&app.borrow()));
        let finished = || {
            g::sceGxmFinish(g::vita2d_get_context());
            now_us()
        };
        let mirrored = if control.timed { finished() } else { 0 };
        if menu || ready.is_err() {
            graphics::begin_frame(0xff201a12);
        } else {
            g::vita2d_start_drawing();
            g::vita2d_disable_clipping();
        }
        let drawn = ready.and_then(|()| scene.draw(&app.borrow()));
        if let Err(e) = &drawn {
            host.error = e.clone();
            overlay::notice(e);
        }
        if menu {
            host.overlay();
        }
        let shell = menu || drawn.is_err();
        if !shell {
            g::vita2d_end_drawing();
        }
        let recorded = now_us();
        if control.timed {
            busy = [busy[0] + mirrored - advanced, busy[1] + finished() - recorded];
        }
        // While the GPU works, and before the wait for the panel.
        script.rest();
        let rested = now_us();
        let rc = g::sceGxmDisplayQueueFinish();
        let mut shown: v::SceDisplayFrameBuf = std::mem::zeroed();
        shown.size = std::mem::size_of_val(&shown) as u32;
        let known = v::sceDisplayGetFrameBuf(&mut shown, v::SCE_DISPLAY_SETBUF_IMMEDIATE) == 0;
        let stamp = DISPLAY_US.swap(0, Ordering::AcqRel);
        let flipped = stamp != 0 && rc == 0 && known && shown.base != last_picture;
        last_picture = shown.base;
        if let Some(number) = number.filter(|_| flipped) {
            app.borrow_mut().see(number, glance(shown.base.cast(), frame));
        }
        number = (!shell).then(|| app.borrow().number);
        let refresh = refreshes.observe(DISPLAY_REFRESH.load(Ordering::Relaxed) as u16);
        let end = if stamp != 0 { stamp } else { now_us() };
        frame = frame.wrapping_add(1);
        let paced = now_us();
        if shell {
            graphics::present();
        } else {
            g::vita2d_swap_buffers();
        }
        let submitted = now_us();
        frame_timing::add(0, advanced - start);
        frame_timing::add(1, submitted - paced);
        frame_timing::add(2, recorded - advanced);
        frame_timing::end_frame();
        let stages = [advanced - start, recorded - advanced, submitted - paced, paced - rested, rested - recorded, scripted - start];
        if let Some(r) = meter.swap(flipped, refresh, end, stages) {
            let [cpu, record, present, wait, gc, script] = r.stages.map(|v| v / WINDOW as u64);
            host.engine["window"] = json!({
                "frame": frame, "frames": WINDOW, "us": r.us, "fps": r.fps(), "flips": r.flips, "vblanks": r.blanks, "intervals": r.intervals,
                "over2": r.over, "early": r.early, "p50": r.p50, "p95": r.p95, "max": r.max, "workMaxUs": r.busiest,
                "cpuUs": cpu, "scriptUs": script, "recordUs": record, "presentUs": present, "waitUs": wait, "gcUs": gc,
            });
        }
        if frame < 4 || frame % 10 == 0 {
            if control.timed {
                host.engine["gpuUs"] = json!(std::mem::take(&mut busy).map(|us| us / 10));
            }
            let shot = app.borrow().shot;
            host.engine["pose"] = json!({"eye": shot.eye, "forward": shot.forward, "fov": shot.fov});
            host.engine["batch"] = json!({"calls": scene.paint.work[0], "triangles": scene.paint.work[1], "listed": scene.listed(), "mirrored": scene.mirrored(), "missed": scene.missed});
            host.engine["tag"] = json!(control.tag);
            host.engine["timeUs"] = json!(end);
            host.engine["inputSeconds"] = json!(control.elapsed);
            host.engine["vcount"] = json!(refresh);
            host.publish(frame, usb::APP);
        }
        if usb::service(&mut host, frame, action, &mut control) {
            host.engine["window"] = serde_json::Value::Null;
            meter = Meter::new();
        }
    }
}

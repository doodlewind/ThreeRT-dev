//! The loop: the pad, the app, a picture every second refresh of the panel, and what all of it took.
use crate::{dev, script, scene::Scene, usb::{self, Control}, voices};
use pocketjs_vita::{frame_timing::now_us, graphics, input, overlay};
use serde_json::json;
use std::sync::atomic::{AtomicU32, Ordering};
use vita2d_sys as g;
use vitasdk_sys as v;

/// Refreshes that a picture stays on for at least.
const HOLD: u32 = 2;
static SHOWN: AtomicU32 = AtomicU32::new(0);
/// Pictures that the panel has got.
static DONE: AtomicU32 = AtomicU32::new(0);
// libvita2d's display callback calls these two when the GPU has finished a picture: the first gives it to the panel with the
// next refresh, the second waits for that. The one before has to have had its time, so the wait comes first.
#[no_mangle]
unsafe extern "C" fn __wrap_sceDisplaySetFrameBuf(p: *const v::SceDisplayFrameBuf, sync: u32) -> i32 {
    extern "C" {
        fn __real_sceDisplaySetFrameBuf(p: *const v::SceDisplayFrameBuf, sync: u32) -> i32;
        fn __real_sceDisplayWaitVblankStart() -> i32;
    }
    while (v::sceDisplayGetVcount() as u32).wrapping_sub(SHOWN.load(Ordering::Acquire)) < HOLD - 1 {
        __real_sceDisplayWaitVblankStart();
    }
    __real_sceDisplaySetFrameBuf(p, sync)
}
#[no_mangle]
unsafe extern "C" fn __wrap_sceDisplayWaitVblankStart() -> i32 {
    extern "C" {
        fn __real_sceDisplayWaitVblankStart() -> i32;
    }
    let rc = __real_sceDisplayWaitVblankStart();
    SHOWN.store(v::sceDisplayGetVcount() as u32, Ordering::Release);
    DONE.fetch_add(1, Ordering::Release);
    rc
}
// The triangles of a wide view need more room than libvita2d asks for.
#[no_mangle]
unsafe extern "C" fn __wrap_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32 {
    extern "C" {
        fn __real_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32;
    }
    if !p.is_null() {
        let mut more = *p;
        more.parameterBufferSize += 8 << 20;
        let rc = __real_sceGxmInitialize(&more);
        if rc >= 0 {
            return rc;
        }
    }
    __real_sceGxmInitialize(p)
}
#[no_mangle]
unsafe extern "C" fn __wrap_vita2d_init_advanced(bytes: u32) -> i32 {
    // The view has its own samples: the panel's pass only shows it.
    g::vita2d_init_advanced_with_msaa(bytes, 0 as _)
}

unsafe fn clocks() -> [i32; 4] {
    v::scePowerSetArmClockFrequency(444);
    v::scePowerSetBusClockFrequency(222);
    v::scePowerSetGpuClockFrequency(222);
    v::scePowerSetGpuXbarClockFrequency(166);
    [v::scePowerGetArmClockFrequency(), v::scePowerGetBusClockFrequency(), v::scePowerGetGpuClockFrequency(), v::scePowerGetGpuXbarClockFrequency()]
}
unsafe fn notice(text: &str) {
    graphics::begin_frame(0xff18_140f);
    overlay::notice(text);
    graphics::present();
}
/// The four buttons that a Vita has not are on its screen: the upper corners are L1 and R1, the lower ones L3 and R3.
fn pad() -> (u32, [f32; 4]) {
    let raw = input::read();
    let axis = |n: u8| (n as f32 - 127.5) / 127.5;
    let mut buttons = raw.buttons;
    for t in input::read_touches([480, 272]).packed() {
        let (x, y) = (t & 511, t >> 9 & 511);
        let (left, right, top) = (x < 120, x > 360, y < 136);
        buttons |= match (left, right, top) {
            (true, _, true) => 1024,
            (_, true, true) => 2048,
            (true, _, false) => 2,
            (_, true, false) => 4,
            _ => 0,
        };
    }
    (buttons, [axis(raw.lx), axis(raw.ly), axis(raw.rx), axis(raw.ry)])
}

/// What the last frames took: microseconds of the parts of a frame, and how many refreshes each picture stayed.
#[derive(Default)]
struct Window {
    frames: u32,
    sum: [u64; 6],
    most: [u64; 6],
    stayed: [u32; 8],
}

pub unsafe fn run() {
    let before = usb::before();
    usb::guard();
    usb::watch();
    let mut host = dev::Host::new();
    let mut stack = 0u64;
    host.active_hash = usb::APP.into();
    host.engine = json!({"renderer": "sceGxm", "resolution": [960, 544], "clocks": clocks(), "stage": "starting", "before": before.as_str()});
    host.publish(0, usb::APP);
    if !before.is_empty() && !before.starts_with("walking") {
        host.engine["dump"] = json!(usb::dump());
        host.publish(0, usb::APP);
    }
    // What a build leaves out until the computer says otherwise.
    let mut control = Control::default();
    control.without = option_env!("AREAS_WITHOUT").map_or(vec![], |w| w.split(',').map(String::from).collect());
    let start = |host: &mut dev::Host, stack: *mut std::ffi::c_void| -> Result<Scene, String> {
        graphics::init()?;
        input::init();
        let mut told = |stage: &'static str| {
            usb::mark(stage);
            host.engine["stage"] = json!(stage);
            host.publish(0, usb::APP);
            usb::log(stage);
            notice(stage);
        };
        told("app");
        match voices::open() {
            Ok(n) => usb::log(&format!("voices: {n} recordings")),
            Err(e) => usb::log(&format!("voices: {e}")),
        }
        usb::log("boot");
        script::boot(stack)?;
        Scene::load(told)
    };
    let mut frame = 0u32;
    let mut scene = match start(&mut host, std::ptr::addr_of_mut!(stack).cast()) {
        Ok(scene) => scene,
        Err(e) => {
            // Files can still come, over USB.
            host.error = e.clone();
            host.engine["stage"] = json!("failed");
            loop {
                usb::mark("failed");
                notice(&e);
                frame = frame.wrapping_add(1);
                fetched(&mut host);
                host.publish(frame, usb::APP);
                usb::service(&mut host, frame, crate::devmenu::Action::None, &mut control);
            }
        }
    };
    host.engine["stage"] = json!("walking");
    usb::log("walking");
    host.engine["memory"] = json!(scene.memory());
    g::sceGxmDisplayQueueFinish();
    let mut given = DONE.load(Ordering::Acquire);
    let (mut window, mut last) = (Window::default(), SHOWN.load(Ordering::Acquire));
    loop {
        let start = now_us();
        let shown = SHOWN.load(Ordering::Acquire);
        let stayed = shown.wrapping_sub(last);
        last = shown;
        // Time goes on by what the panel shows, however the clock jittered.
        let dt = if control.step > 0. { control.step } else if (1..9).contains(&stayed) { stayed as f32 / 59.94 } else { HOLD as f32 / 59.94 };
        let (buttons, mut sticks) = pad();
        let (mut buttons, action) = host.menu.input(buttons);
        if host.menu.visible {
            (buttons, sticks) = (0, [0.; 4]);
        }
        if let Some(asked) = control.input(dt) {
            (buttons, sticks) = asked;
        }
        usb::mark("app");
        let said = script::said();
        if let Some(told) = control.told {
            said.told = told;
        }
        let ready = script::frame(dt, buttons, sticks);
        let played = now_us();
        usb::mark("hear");
        scene.without.clone_from(&control.without);
        scene.scale = control.scale;
        scene.timed = control.timed.then(|| scene.timed.unwrap_or_default());
        scene.hear(said);
        let menu = host.menu.visible;
        let drawn = ready.and_then(|()| scene.draw(said));
        let recorded = now_us();
        usb::mark("gc");
        script::aot_idle();
        let rested = now_us();
        usb::mark("wait");
        // The GPU may draw one while the next is worked out. More would only be late.
        for _ in 0..1000 {
            if given.wrapping_sub(DONE.load(Ordering::Acquire)) as i32 <= 1 {
                break;
            }
            v::sceKernelDelayThread(200);
        }
        let waited = now_us();
        usb::mark("present");
        if menu || drawn.is_err() {
            graphics::begin_frame(0xff18_140f);
            if let Err(e) = &drawn {
                host.error = e.clone();
                overlay::notice(e);
            }
            if menu {
                host.overlay();
            }
            graphics::present();
        } else {
            g::vita2d_start_drawing();
            g::vita2d_disable_clipping();
            if let Err(e) = scene.show(said) {
                host.error = e;
            }
            g::vita2d_end_drawing();
            g::vita2d_swap_buffers();
        }
        given = given.wrapping_add(1);
        let end = now_us();
        usb::mark("service");
        frame = frame.wrapping_add(1);
        for (n, us) in [played - start, recorded - played, rested - recorded, waited - rested, end - waited, end - start].into_iter().enumerate() {
            window.sum[n] += us;
            window.most[n] = window.most[n].max(us);
        }
        window.stayed[stayed.min(7) as usize] += 1;
        window.frames += 1;
        if window.frames == 60 {
            let names = ["app", "record", "gc", "wait", "present", "frame"];
            let part = |us: &dyn Fn(usize) -> f64| names.iter().enumerate().map(|(n, name)| (name.to_string(), json!((us(n) / 10.).round() / 100.))).collect::<serde_json::Map<_, _>>();
            host.engine["ms"] = part(&|n| window.sum[n] as f64 / 60.).into();
            host.engine["most"] = part(&|n| window.most[n] as f64).into();
            host.engine["stayed"] = json!(window.stayed);
            window = Window::default();
        }
        if frame % 15 == 0 || frame < 4 {
            let s = &scene.store;
            host.engine["areas"] = json!({"missing": s.missing, "lost": s.lost, "rooms": s.rooms(), "wanted": s.wanted.len(), "held": s.held.iter().flatten().count(), "fetchMs": s.fetch_ms, "readMiB": s.read_mib, "error": s.error});
            host.engine["draws"] = json!({"calls": scene.drawn[0], "triangles": scene.drawn[1], "panes": scene.panes_drawn, "files": scene.by_file});
            host.engine["gpu"] = json!(scene.timed);
            host.engine["pace"] = json!({"ms": scene.pace.took(), "size": scene.size});
            host.engine["voicesUs"] = json!(voices::BUSY.load(Ordering::Relaxed));
            host.engine["eye"] = json!(said.view.map(|v| (v.eye, v.forward, v.fov)));
            host.engine["tag"] = json!(control.tag);
            host.engine["elapsed"] = json!(control.elapsed);
            fetched(&mut host);
            host.publish(frame, usb::APP);
        }
        if usb::service(&mut host, frame, action, &mut control) {
            window = Window::default();
        }
    }
}
fn fetched(host: &mut dev::Host) {
    let f = usb::FETCHED.lock().unwrap();
    if f.all > 0 {
        host.engine["fetch"] = json!({"id": f.id, "done": f.done, "all": f.all, "mib": f.bytes >> 20, "mibPerS": f.bytes as f64 / 1.048576 / f.us.max(1) as f64, "error": f.error});
    }
}

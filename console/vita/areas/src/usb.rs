//! What the computer asks for, through the unmodified host of Pocket Devkit; and files, which the kernel's half of it writes
//! to the card by itself, for a world has far more of them than fits into memory.
use crate::{
    data::FILES,
    dev,
    dev_protocol::{self, Op},
    devmenu::Action,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    ffi::{c_char, c_void, CString},
    sync::Mutex,
};

pub const APP: &str = "ThreeRTAreas";
/// The stage command writes here, and `FILES` begins with it.
const CONTROL: &str = "area-test.json";

/// Seconds, buttons and sticks.
#[derive(Deserialize)]
struct Segment(f32, u32, [f32; 4]);
/// area-test.json.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Control {
    /// Four numbers that the app can read.
    pub told: Option<[f32; 4]>,
    /// Every frame lasts as long, whatever the clock says.
    pub step: f32,
    /// Vertex programs whose draws are left out, or `areas`, `nodes`, `glow`, `quads`, `panes`: to see what they cost. Without `areas` none are read either.
    pub without: Vec<String>,
    /// Waits for the GPU after every pass, and says how long each took.
    pub timed: bool,
    sequence: Vec<Segment>,
    /// Of each edge of the picture, instead of what the GPU has time for.
    pub scale: f32,
    pub tag: String,
    log: bool,
    /// Folder of the share, and names in it: they come to the card one by one. The number is told back.
    fetch: Option<(String, Vec<String>, u32)>,
    #[serde(skip)]
    pub elapsed: f32,
}
impl Control {
    pub fn input(&mut self, dt: f32) -> Option<(u32, [f32; 4])> {
        self.elapsed += dt;
        let mut end = 0.;
        self.sequence.iter().find(|s| {
            end += s.0;
            self.elapsed < end
        }).map(|s| (s.1, s.2))
    }
}

/// The last lines of the run before, in case it ended by itself.
const NOTES: &str = "ux0:/data/pocket-runtime/area-log.txt";
pub fn before() -> String {
    let text = std::fs::read_to_string(NOTES).unwrap_or_default();
    let _ = std::fs::write(NOTES, "");
    text.lines().rev().take(6).collect::<Vec<_>>().join(" | ")
}
/// USB can end a program and start none. Whatever ends this one starts the container, which takes the next.
pub fn guard() {
    extern "C" fn back() {
        let _ = unsafe { dev::exec_native("app0:/eboot.bin") };
    }
    extern "C" {
        fn atexit(f: extern "C" fn()) -> i32;
        fn signal(n: i32, f: extern "C" fn(i32)) -> usize;
    }
    // `abort`, as when the heap is full.
    extern "C" fn aborted(_: i32) {
        log("aborted");
        back();
    }
    unsafe {
        atexit(back);
        signal(6, aborted);
    }
    std::panic::set_hook(Box::new(|p| {
        log(&format!("{p}"));
        back();
    }));
}

/// Where the main thread is, and how often it said so.
static AT: Mutex<(&str, u64)> = Mutex::new(("", 0));
pub fn mark(at: &'static str) {
    let mut m = AT.lock().unwrap();
    *m = (at, m.1 + 1);
}
/// A player that hangs says where, and gives the machine back. Counted in naps: the system may put all of it to sleep.
pub fn watch() {
    let _ = std::thread::Builder::new().name("watch".into()).stack_size(64 << 10).spawn(|| {
        let (mut last, mut naps) = (0, 0);
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            let Ok((at, count)) = AT.try_lock().map(|m| *m) else { continue };
            naps = if count == last { naps + 1 } else { 0 };
            last = count;
            if naps == 20 {
                log(&format!("hung in {at}, mark {count}"));
                let _ = unsafe { dev::exec_native("app0:/eboot.bin") };
            }
        }
    });
}

const LOG: usize = 256 << 10;
static SAID: Mutex<String> = Mutex::new(String::new());
pub fn log(line: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(NOTES) {
        let _ = std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes());
    }
    let Ok(mut said) = SAID.lock() else { return };
    if said.len() + line.len() > LOG {
        let half = said.len() / 2;
        let from = said.as_bytes()[half..].iter().position(|&b| b == b'\n').map_or(said.len(), |n| half + n + 1);
        said.drain(..from);
    }
    said.push_str(line);
    said.push('\n');
}

#[repr(C)]
struct Exchange {
    op: u32,
    path: *const c_char,
    path_bytes: u32,
    write: *const c_void,
    write_bytes: u32,
    read: *mut c_void,
    read_bytes: u32,
    to: *const c_char,
    to_bytes: u32,
    timeout_ms: u32,
}
extern "C" {
    fn pocketUsbProxyExchange(call: *const Exchange, bytes: *mut u32) -> i32;
}
/// Sends a file of the card into the share, in parts that the driver takes at once.
fn send(from: &std::path::Path, to: &str) -> Result<(), String> {
    for (n, part) in std::fs::read(from).map_err(|e| e.to_string())?.chunks(14000).enumerate() {
        let (path, mut bytes) = (CString::new(format!("{to}.{n:03}")).unwrap(), 0);
        let call = Exchange {
            op: 2, path: path.as_ptr(), path_bytes: path.as_bytes().len() as u32, write: part.as_ptr().cast(), write_bytes: part.len() as u32, read: std::ptr::null_mut(), read_bytes: 0,
            to: std::ptr::null(), to_bytes: 0, timeout_ms: 3000,
        };
        if !(0..6).any(|k| {
            std::thread::sleep(std::time::Duration::from_millis(300 * k.min(1)));
            unsafe { pocketUsbProxyExchange(&call, &mut bytes) >= 0 }
        }) {
            return Err(format!("part {n} of {to}"));
        }
    }
    Ok(())
}
/// What the system wrote down when the run before crashed: the newest of its dumps goes to the computer.
pub fn dump() -> String {
    let newest = std::fs::read_dir("ux0:/data").ok().and_then(|d| d.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("psp2core-")).max_by_key(|e| e.file_name()));
    let Some(file) = newest else { return "none".into() };
    let name = file.file_name().to_string_lossy().into_owned();
    match send(&file.path(), &format!("areas-crash/{name}")) {
        Ok(()) => name,
        Err(e) => e,
    }
}
/// Files done, files asked for, bytes, microseconds, and what went wrong.
#[derive(Default)]
pub struct Fetched {
    pub done: usize,
    pub all: usize,
    pub bytes: u64,
    pub us: u64,
    pub error: String,
    pub id: u32,
    busy: bool,
}
pub static FETCHED: Mutex<Fetched> = Mutex::new(Fetched { done: 0, all: 0, bytes: 0, us: 0, error: String::new(), id: 0, busy: false });
fn fetch(folder: String, names: Vec<String>, id: u32) {
    {
        let mut f = FETCHED.lock().unwrap();
        if f.busy {
            f.error = "still at the files before".into();
            return;
        }
        *f = Fetched { all: names.len(), id, busy: true, ..Default::default() };
    }
    let run = move || {
        for name in names {
            let (path, to) = (CString::new(format!("{folder}/{name}")).unwrap(), CString::new(format!("{FILES}{name}")).unwrap());
            let start = pocketjs_vita::frame_timing::now_us();
            let mut bytes = 0;
            let call = Exchange {
                op: 1, path: path.as_ptr(), path_bytes: path.as_bytes().len() as u32, write: std::ptr::null(), write_bytes: 0, read: std::ptr::null_mut(), read_bytes: 0,
                to: to.as_ptr(), to_bytes: to.as_bytes().len() as u32, timeout_ms: 12000,
            };
            // After a large file the driver thinks for a moment that the computer has gone.
            let mut rc = -1;
            for _ in 0..8 {
                rc = unsafe { pocketUsbProxyExchange(&call, &mut bytes) };
                if rc >= 0 {
                    break;
                }
                log(&format!("files: {name} {rc}"));
                std::thread::sleep(std::time::Duration::from_millis(700));
            }
            let mut f = FETCHED.lock().unwrap();
            f.us += pocketjs_vita::frame_timing::now_us() - start;
            f.bytes += bytes as u64;
            if rc < 0 {
                f.error = format!("{name}: {rc}");
                break;
            }
            f.done += 1;
        }
        FETCHED.lock().unwrap().busy = false;
    };
    let _ = std::thread::Builder::new().name("files".into()).stack_size(64 << 10).spawn(run);
}

/// Answers one request. True when the measured time has to start again.
pub unsafe fn service(host: &mut dev::Host, frame: u32, action: Action, control: &mut Control) -> bool {
    let Some(req) = host.poll() else {
        match action {
            Action::Capture => host.capture_from_menu(frame),
            Action::Reset => {
                vita2d_sys::sceGxmDisplayQueueFinish();
                drop(dev::exec_native("app0:/eboot.bin"))
            }
            Action::Reload | Action::None => {}
        }
        return false;
    };
    match req.command.op {
        Op::Status => req.finish(Ok(host.status(frame, APP))),
        Op::Menu => {
            host.menu.visible = !host.menu.visible;
            req.finish(Ok(json!({"menu": host.menu.visible})));
        }
        Op::Capture if std::mem::take(&mut control.log) => {
            let said = SAID.lock().map(|s| s.clone().into_bytes()).unwrap_or_default();
            let _ = req.reply.try_send(dev::Reply { result: Ok(json!({"bytes": said.len()})), pixels: Some(said) });
        }
        Op::Capture => {
            vita2d_sys::sceGxmDisplayQueueFinish();
            let _ = req.reply.try_send(host.capture(frame));
        }
        Op::Stage => {
            let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
            if req.command.name != CONTROL {
                req.finish(Ok(json!({"path": path, "frame": frame})));
                return false;
            }
            let new = std::fs::read(&path).map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice::<Control>(&b).map_err(|e| e.to_string()));
            match new {
                Ok(mut c) => {
                    if let Some((folder, names, id)) = c.fetch.take() {
                        fetch(folder, names, id);
                        // They may be pieces, which nobody may read by halves. The next test or start has them back.
                        c.without = vec!["areas".into()];
                    }
                    *control = c;
                    req.finish(Ok(json!({"path": path, "frame": frame})));
                    return true;
                }
                Err(e) => req.finish(Err(e)),
            }
        }
        Op::Native | Op::Reset => {
            // The system does not start the next while the GPU still draws for this one.
            vita2d_sys::sceGxmDisplayQueueFinish();
            vita2d_sys::sceGxmFinish(vita2d_sys::vita2d_get_context());
            let result = dev::exec_native(req.native_path.as_deref().unwrap_or("app0:/eboot.bin"));
            req.finish(result.map(|_| json!({})));
        }
        Op::Reload => {
            *control = Control::default();
            req.finish(Ok(json!({"frame": frame, "nativeBuild": dev::NATIVE_BUILD})));
            return true;
        }
        Op::Push => req.finish(Err("This player takes native updates".into())),
    }
    false
}

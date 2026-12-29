//! The compiled app (console/ps3/aot/aot.h) and what it submits: the channels of console/ps3/native/scene.h.
use crate::data::{part, pod, words, FILES};
use std::{
    ffi::{c_char, c_int, c_void, CStr, CString},
    ptr::addr_of_mut,
};

#[repr(C)]
pub struct Config {
    root: *const c_char,
    submit: extern "C" fn(*mut c_void, c_int, *const c_void, usize, c_int),
    receive: extern "C" fn(*mut c_void, c_int, *mut c_void, usize) -> usize,
    user: *mut c_void,
    nursery_kib: u32,
    stack: *mut c_void,
}
extern "C" {
    fn aot_boot(config: *const Config) -> *const c_char;
    fn aot_frame(args: *const f64, count: c_int) -> *const c_char;
    pub fn aot_idle();
}
#[no_mangle]
extern "C" fn aot_log(line: *const c_char) {
    crate::usb::log(&unsafe { CStr::from_ptr(line) }.to_string_lossy());
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct View {
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub forward: [f32; 3],
    pub eye: [f32; 3],
    pub fov: f32,
    pub near: f32,
    pub far: f32,
    pub detail: f32,
    sun: [f32; 4],
    shadow: [f32; 4],
    plane: [f32; 4],
    world: f32,
    mirror: f32,
    pub budget: f32,
    pub number: f32,
    pub lens: [f32; 4],
    zenith: [f32; 4],
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Node {
    pub model: f32,
    pub pose: f32,
    pub flags: f32,
    pub high: f32,
    pub matrix: [[f32; 4]; 3],
    pub value: [[f32; 4]; 4],
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Quad {
    pub at: [f32; 4],
    pub uv: [f32; 4],
    pub rgba: [f32; 4],
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Window {
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub forward: [f32; 3],
    pub eye: [f32; 3],
    pub fov: f32,
    pub near: f32,
    pub width: f32,
    pub height: f32,
    pub unit: f32,
    pub fresh: f32,
    pad: [f32; 2],
}
/// What the app said of the next picture.
#[derive(Default)]
pub struct Said {
    pub names: Option<Vec<u8>>,
    pub models: Option<Vec<String>>,
    pub view: Option<View>,
    pub params: Vec<u8>,
    pub nodes: Vec<Node>,
    pub quads: Vec<Quad>,
    pub areas: Option<Vec<u8>>,
    pub windows: Vec<Window>,
    /// What it can read: how many pieces are missing, and four numbers from a test.
    pub missing: f32,
    pub told: [f32; 4],
}

extern "C" fn submit(user: *mut c_void, channel: c_int, data: *const c_void, bytes: usize, count: c_int) {
    let (said, all) = unsafe { (&mut *user.cast::<Said>(), std::slice::from_raw_parts(data.cast::<u8>(), if data.is_null() { 0 } else { bytes })) };
    let first = |size: usize| &all[..all.len().min(count.max(0) as usize * size)];
    match channel {
        0 => said.names = Some(all.to_vec()),
        1 if all.len() >= std::mem::size_of::<View>() => said.view = Some(pod(all)),
        2 => {
            said.params.clear();
            said.params.extend_from_slice(all);
        }
        4 => {
            said.nodes.clear();
            said.nodes.extend(words::<Node>(first(128)));
        }
        5 => {
            said.quads.clear();
            said.quads.extend(words::<Quad>(first(48)));
        }
        6 => said.models = Some(all.split(|&b| b == 0).take_while(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect()),
        9 => said.areas = Some(first(32).to_vec()),
        10 => said.windows = part(first(80)),
        32 => crate::voices::frame(all),
        34 => crate::voices::record(all, count),
        33 => crate::voices::play(first(48)),
        _ => {}
    }
}
extern "C" fn receive(user: *mut c_void, channel: c_int, into: *mut c_void, bytes: usize) -> usize {
    let said = unsafe { &*user.cast::<Said>() };
    let from: &[f32] = match channel {
        2 => std::slice::from_ref(&said.missing),
        3 => &said.told,
        _ => return 0,
    };
    let n = bytes.min(from.len() * 4);
    unsafe { std::ptr::copy_nonoverlapping(from.as_ptr().cast::<u8>(), into.cast(), n) };
    n
}
fn told(error: *const c_char) -> Result<(), String> {
    if error.is_null() { Ok(()) } else { Err(format!("the app: {}", unsafe { CStr::from_ptr(error) }.to_string_lossy())) }
}

static mut SAID: Option<Said> = None;
/// The one app of the process, which only the main thread calls. `stack` is an address above every later call.
pub unsafe fn boot(stack: *mut c_void) -> Result<(), String> {
    let root = CString::new(FILES).unwrap().into_raw();
    let user = (*addr_of_mut!(SAID)).insert(Said::default()) as *mut Said;
    told(aot_boot(&Config { root, submit, receive, user: user.cast(), nursery_kib: 512, stack }))
}
pub unsafe fn said() -> &'static mut Said {
    (*addr_of_mut!(SAID)).as_mut().expect("boot comes first")
}
pub unsafe fn frame(dt: f32, buttons: u32, sticks: [f32; 4]) -> Result<(), String> {
    let [lx, ly, rx, ry] = sticks.map(f64::from);
    told(aot_frame([dt as f64, buttons as f64, lx, ly, rx, ry].as_ptr(), 6))
}

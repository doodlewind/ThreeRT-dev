//! The compiled script (console/ps3/aot/aot.h): it runs in this process, gets the numbers of each frame and submits
//! records. The program links it (app/library.py) and gives it `aot_log`.
use crate::App;
use std::{
    cell::RefCell,
    ffi::{c_char, c_int, c_void, CStr, CString},
    io,
    rc::Rc,
};

/// `aot_config`.
#[repr(C)]
pub struct Config {
    root: *const c_char,
    submit: extern "C" fn(*mut c_void, c_int, *const c_void, usize, c_int),
    receive: extern "C" fn(*mut c_void, c_int, *mut c_void, usize) -> usize,
    user: *mut c_void,
    nursery_kib: u32,
    stack: *mut c_void,
}
/// The three functions of aot.h.
pub struct Calls {
    pub boot: unsafe extern "C" fn(*const Config) -> *const c_char,
    pub frame: unsafe extern "C" fn(*const f64, c_int) -> *const c_char,
    pub idle: unsafe extern "C" fn(),
}

extern "C" fn submit(user: *mut c_void, channel: c_int, data: *const c_void, bytes: usize, _: c_int) {
    let app = unsafe { &*user.cast::<RefCell<App>>() };
    app.borrow_mut().submit(channel, unsafe { std::slice::from_raw_parts(data.cast(), bytes) });
}
extern "C" fn receive(user: *mut c_void, channel: c_int, into: *mut c_void, bytes: usize) -> usize {
    let app = unsafe { &*user.cast::<RefCell<App>>() };
    app.borrow().receive(channel, unsafe { std::slice::from_raw_parts_mut(into.cast(), bytes) })
}
fn told(error: *const c_char) -> io::Result<()> {
    if error.is_null() {
        return Ok(());
    }
    Err(io::Error::other(format!("the script: {}", unsafe { CStr::from_ptr(error) }.to_string_lossy())))
}

/// The pad as the script knows it: buttons by their bits, and two sticks from -1 to 1.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Pad {
    pub buttons: u32,
    pub sticks: [f32; 4],
}
/// The one script of the process.
pub struct Script {
    pub app: Rc<RefCell<App>>,
    calls: Calls,
    _files: CString,
}
impl Script {
    /// `files` is what the names of its files begin with. `stack` is an address above every later call to it. `far` is the first
    /// picture of a game that runs apart from it (`App::far`), and empty without one.
    ///
    /// # Safety
    /// `calls` are those of aot.h, and no other script runs in this process.
    pub unsafe fn start(calls: Calls, files: &str, stack: *mut c_void, far: Vec<u8>) -> io::Result<Self> {
        let (app, root) = (Rc::<RefCell<App>>::default(), CString::new(files).map_err(io::Error::other)?);
        app.borrow_mut().far = far;
        // It keeps the address for as long as the process runs.
        let user = Rc::into_raw(app.clone()).cast_mut().cast();
        told((calls.boot)(&Config { root: root.as_ptr(), submit, receive, user, nursery_kib: 512, stack }))?;
        Ok(Self { app, calls, _files: root })
    }
    pub fn frame(&self, dt: f32, pad: Pad) -> io::Result<()> {
        let [lx, ly, rx, ry] = pad.sticks.map(f64::from);
        let args = [dt as f64, pad.buttons as f64, lx, ly, rx, ry];
        told(unsafe { (self.calls.frame)(args.as_ptr(), args.len() as c_int) })
    }
    /// Between two frames, for the script's memory.
    pub fn rest(&self) {
        unsafe { (self.calls.idle)() }
    }
}

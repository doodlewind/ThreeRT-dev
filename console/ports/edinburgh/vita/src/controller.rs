//! Host calls for the tsn-compiled walk. The only mutable state shared with
//! C is the copied frame packet. No pointers into the TS heap survive a tick.
use crate::walk::{Pad, Pose, Walk};
use std::ffi::{c_char, c_void, CStr};

const NURSERY_KIB: u32 = 512;

extern "C" {
    pub fn tsn2_gc_turn();
    fn ed_nursery(kib: u32);
    #[cfg(feature = "usb")]
    fn ed_gc_counters(out_gc: *mut u32);
    fn ed_boot(walk: *const c_void, stack: *mut c_void) -> *const c_char;
    fn ed_drive(
        walk: *const c_void,
        state: *mut f32,
        axes: *const f32,
        buttons: u32,
        dt: f32,
        jump: u32,
    ) -> *const c_char;
}

#[no_mangle]
unsafe extern "C" fn ed_ground(w: *const Walk, x: f32, y: f32) -> f32 {
    (*w).floor(x, y)
}

#[no_mangle]
unsafe extern "C" fn ed_inside(w: *const Walk, x: f32, y: f32, r: f32) -> i32 {
    let w = &*w;
    (w.clear(x, y)
        && w.clear(x - r, y)
        && w.clear(x + r, y)
        && w.clear(x, y - r)
        && w.clear(x, y + r)) as i32
}

unsafe fn check(error: *const c_char) -> Result<(), String> {
    if error.is_null() {
        Ok(())
    } else {
        Err(format!("Walk: {}", CStr::from_ptr(error).to_string_lossy()))
    }
}

pub unsafe fn set_nursery(kib: Option<u32>) {
    ed_nursery(kib.unwrap_or(NURSERY_KIB));
}

#[cfg(feature = "usb")]
pub unsafe fn gc_counters() -> [u32; 7] {
    let mut data = [0; 7];
    ed_gc_counters(data.as_mut_ptr());
    data
}

impl Walk {
    pub unsafe fn start(&mut self, stack: *mut c_void) -> Result<(), String> {
        check(ed_boot(std::ptr::from_ref(self).cast(), stack))?;
        set_nursery(None);
        self.classic = false;
        self.drive(Pad::default(), 0.)
    }

    pub unsafe fn drive(&mut self, mut pad: Pad, dt: f32) -> Result<(), String> {
        let Some(buttons) = self.route_buttons(pad.buttons) else {
            return Ok(());
        };
        pad.buttons = buttons;
        if self.classic {
            self.step(pad, dt);
            return Ok(());
        }
        let mut state = [0.; crate::walk::PACKET];
        let jump = std::mem::take(&mut self.stop);
        check(ed_drive(
            std::ptr::from_ref(self).cast(),
            state.as_mut_ptr(),
            pad.axes.as_ptr(),
            pad.buttons,
            dt,
            jump,
        ))?;
        if !(30.0..=80.0).contains(&state[5]) || !(70.0..=110.0).contains(&state[8]) {
            return Err(format!(
                "Bad walk pose {:?} {:?}",
                &state[..10],
                &state[16..24]
            ));
        }
        self.pose = Pose {
            eye: [state[0], state[1], state[2]],
            yaw: state[3],
            pitch: state[4],
            fov: state[5],
        };
        self.clearance.update(&mut self.pose, &state, dt, jump != 0);
        self.view = state[24] as usize;
        self.level = state[8];
        self.flying = false;
        self.collision = true;
        self.state = state;
        Ok(())
    }
}

// Messages from the portable runtime are diagnostic only. Do not access the
// filesystem or allocate a Rust string in a failure path inside tsn.
#[no_mangle]
unsafe extern "C" fn rust_vita_log(msg: *const c_char) {
    if !msg.is_null() {
        extern "C" {
            fn puts(s: *const c_char) -> i32;
        }
        puts(msg);
    }
}

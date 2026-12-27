//! Plays any scene that ThreeRT prepared, as console/still/app cooked it: programs, vertices, lists of what shows, the
//! compiled script. Nothing here knows which scene it is. `tools/still.py` and `tools/still.ts` make the files, build the
//! guest and send both to the console.
#[cfg(target_os = "vita")]
include!(concat!(env!("OUT_DIR"), "/host.rs"));
#[cfg(target_os = "vita")]
use pocketjs_vita::profile;

#[cfg(all(target_os = "vita", feature = "compiler"))]
mod compile;
#[cfg(target_os = "vita")]
#[cfg_attr(feature = "compiler", allow(dead_code))]
mod usb;
#[cfg(not(feature = "compiler"))]
#[cfg_attr(not(target_os = "vita"), allow(dead_code))]
mod bundle;
#[cfg(not(feature = "compiler"))]
#[cfg_attr(not(target_os = "vita"), allow(dead_code))]
mod data;
#[cfg(not(feature = "compiler"))]
#[cfg_attr(not(target_os = "vita"), allow(dead_code))]
mod meter;
#[cfg(all(target_os = "vita", not(feature = "compiler")))]
mod maps;
#[cfg(all(target_os = "vita", not(feature = "compiler")))]
mod paint;
#[cfg(all(target_os = "vita", not(feature = "compiler")))]
mod play;
#[cfg(all(target_os = "vita", not(feature = "compiler")))]
mod scene;

#[no_mangle]
#[used]
pub static sceUserMainThreadStackSize: u32 = 4 * 1024 * 1024;
#[no_mangle]
#[used]
pub static _newlib_heap_size_user: u32 = 136 * 1024 * 1024;

#[cfg(target_os = "vita")]
fn main() {
    #[cfg(feature = "compiler")]
    unsafe {
        compile::run()
    }
    #[cfg(not(feature = "compiler"))]
    unsafe {
        play::run()
    }
}
#[cfg(not(target_os = "vita"))]
fn main() {}

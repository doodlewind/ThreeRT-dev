#[cfg(all(target_os = "vita", feature = "usb"))]
include!(concat!(env!("OUT_DIR"), "/host.rs"));
#[cfg(all(target_os = "vita", feature = "usb"))]
use pocketjs_vita::profile;
#[cfg(any(test, target_os = "vita"))]
mod bundle;
mod canopy;
mod city;
mod data;
mod detail;
mod lighting;
mod meter;
mod state;
mod walk;

#[no_mangle]
#[used]
pub static sceUserMainThreadStackSize: u32 = 4 * 1024 * 1024;

#[no_mangle]
#[used]
pub static _newlib_heap_size_user: u32 = 136 * 1024 * 1024;

#[cfg(all(target_os = "vita", feature = "compiler"))]
mod compile;
#[cfg(target_os = "vita")]
mod controller;
#[cfg(target_os = "vita")]
mod hud;
#[cfg(any(test, all(target_os = "vita", feature = "usb")))]
mod install;
#[cfg(target_os = "vita")]
mod maps;
#[cfg(target_os = "vita")]
mod paint;
#[cfg(target_os = "vita")]
mod play;
#[cfg(all(target_os = "vita", feature = "usb"))]
#[cfg_attr(feature = "film", path = "movie.rs")]
mod record;
#[cfg(target_os = "vita")]
mod render;
#[cfg(all(target_os = "vita", feature = "usb"))]
mod usb;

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
#[cfg(test)]
mod tests;

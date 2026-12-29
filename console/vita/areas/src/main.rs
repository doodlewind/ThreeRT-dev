//! Plays a world that is fetched in pieces while the game runs: the app of console/ps3's kind, compiled, and its files on the
//! card. tools/still.ts builds it with PLAYER=areas.
#[cfg(not(target_os = "vita"))]
fn main() {}
#[cfg(target_os = "vita")]
include!(concat!(env!("OUT_DIR"), "/host.rs"));
#[cfg(target_os = "vita")]
use pocketjs_vita::profile;
#[cfg(target_os = "vita")]
mod data;
#[cfg(target_os = "vita")]
mod pace;
mod play;
#[cfg(target_os = "vita")]
mod programs;
#[cfg(target_os = "vita")]
mod scene;
#[cfg(target_os = "vita")]
mod script;
#[cfg(target_os = "vita")]
mod store;
#[cfg(target_os = "vita")]
mod usb;
#[cfg(target_os = "vita")]
mod voices;

#[no_mangle]
#[used]
pub static sceUserMainThreadStackSize: u32 = 4 * 1024 * 1024;
#[no_mangle]
#[used]
pub static _newlib_heap_size_user: u32 = 72 * 1024 * 1024;
#[cfg(target_os = "vita")]
fn main() {
    unsafe { play::run() }
}

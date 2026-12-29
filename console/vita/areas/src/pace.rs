//! As many pixels as the GPU has time for. It says when it is done with a picture's last pass but the panel's; what it took is
//! from when it could begin, which is when the first pass came or when the picture before was done.
use pocketjs_vita::frame_timing::now_us;
use std::sync::{
    atomic::{AtomicU32, Ordering},
    mpsc::{channel, Sender},
};
use vita2d_sys::*;

/// Words of the notification region that nothing else here uses.
const FIRST: usize = 64;
const SLOTS: u32 = 4;
/// Of each edge. Below that the picture is too soft, and lateness is the smaller evil.
const LEAST: f32 = 0.72;
static TOOK: AtomicU32 = AtomicU32::new(0);

/// Its address is a word that lives as long as the GPU's context.
struct Told(SceGxmNotification, u64);
unsafe impl Send for Told {}

pub struct Pace {
    to: Sender<Told>,
    count: u32,
    began: u64,
    /// Of each edge.
    pub scale: f32,
}
impl Pace {
    /// `panel`: microseconds of the pass that comes after.
    pub fn new(panel: u64) -> Result<Self, String> {
        let (to, from) = channel::<Told>();
        let wait = move || {
            let mut free = 0;
            for Told(n, began) in from {
                if unsafe { sceGxmNotificationWait(&n) } < 0 {
                    continue;
                }
                let now = now_us();
                TOOK.store((now.saturating_sub(began.max(free)) + panel) as u32, Ordering::Relaxed);
                free = now + panel;
            }
        };
        std::thread::Builder::new().name("pace".into()).stack_size(64 << 10).spawn(wait).map_err(|e| e.to_string())?;
        Ok(Self { to, count: 0, began: 0, scale: 1. })
    }
    /// Before the first pass.
    pub fn begin(&mut self) {
        self.began = 0;
    }
    /// The first pass went to the GPU.
    pub fn sent(&mut self) {
        if self.began == 0 {
            self.began = now_us();
        }
    }
    /// For the end of the last pass.
    pub unsafe fn last(&mut self) -> SceGxmNotification {
        self.count = self.count.wrapping_add(1).max(1);
        let n = SceGxmNotification { address: sceGxmGetNotificationRegion().add(FIRST + (self.count % SLOTS) as usize), value: self.count };
        let _ = self.to.send(Told(SceGxmNotification { ..n }, if self.began == 0 { now_us() } else { self.began }));
        n
    }
    pub fn took(&self) -> f32 {
        TOOK.load(Ordering::Relaxed) as f32 * 1e-3
    }
    /// About two thirds of the time go with the pixels. Down at once, up slowly.
    pub fn step(&mut self, budget: f32) {
        let took = self.took();
        if budget <= 0. || took <= 0. {
            self.scale = 1.;
            return;
        }
        let pays = ((budget - 0.35 * took) / (0.65 * took)).clamp(0.3, 1.5);
        let to = (self.scale * pays.sqrt()).clamp(LEAST, 1.);
        self.scale += (to - self.scale) * if to < self.scale { 0.35 } else { 0.04 };
    }
    /// Pixels of an edge, in steps of eight.
    pub fn edge(&self, all: u32) -> u32 {
        ((all as f32 * self.scale / 8.).round() as u32 * 8).min(all)
    }
}

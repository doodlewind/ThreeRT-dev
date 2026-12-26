//! ThreeRT's rendering statistics (docs/STATS.md).
//!
//! Every backend fills the same [`Frame`] once a frame and leaves out what it cannot measure. From those frames come
//! the same summary, the same [`Verdict`] about what limits the frame rate, the same [`Governor`] that takes quality
//! down and up again along the axes a game declares, and the same [`Panel`], pixel for pixel. A backend brings sensors
//! (the numbers) and hands (who applies a level). It has no policy of its own.
#![cfg_attr(not(test), no_std)]
extern crate alloc;

mod font;
mod govern;
mod history;
mod json;
mod metric;
mod monitor;
mod panel;
mod verdict;

pub use govern::{Axis, Change, Decision, Governor, Kind, Relief};
pub use history::{Frame, History, Summary};
pub use metric::{Info, METRICS, Metric, Unit};
pub use monitor::{Identity, Monitor, Pass};
pub use panel::{Image, Layout, Panel};
pub use verdict::{Limit, Verdict, judge};

/// Rounds half away from zero. `core` has no `f32::round`.
pub(crate) fn round(v: f32) -> i64 {
    (if v < 0.0 { v - 0.5 } else { v + 0.5 }) as i64
}

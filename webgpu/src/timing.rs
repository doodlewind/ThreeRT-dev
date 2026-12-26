//! Asynchronous queue timestamps for profilers. Markers surround the page's
//! submitted command buffers. Sum the device intervals of each batch, excluding
//! gaps between forced submits, host compositing and presentation. There is
//! never a wait for the device or a CPU fallback.
use crate::{
    Gpu, STATE, fmt,
    res::{Slab, ViewRes},
};
use serde_json::{Value as Json, json};
use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};

const IDLE: u8 = 0;
const IN_FLIGHT: u8 = 1;
const READY: u8 = 2;
const ERROR: u8 = 3;
const RESOLVE_READY: u8 = 4;
// Material edits can force an early submit per changed binding. Keep
// ordinary queue timing small and reserve more pairs only in pass profiles.
const MAX_PASSES: usize = 512;
fn batch_limit(profile_passes: bool) -> usize {
    if profile_passes { 256 } else { 16 }
}

pub(crate) struct Timer {
    queries: wgpu::QuerySet,
    resolve: wgpu::Buffer,
    read: wgpu::Buffer,
    state: Arc<AtomicU8>,
    bits: u32,
    period: f64,
    token: i64,
    armed: bool,
    batches: Vec<u32>,
    queue_markers: bool,
    overflow: bool,
    profile_passes: bool,
    passes: Vec<RenderProfile>,
    stats: crate::Stats,
}

/// Only one synchronous draw scope owns the queue at a time. Move the
/// timer back to its scene while the readback is in flight so other views
/// can sample independently and the threaded replay path can resume.
pub(crate) struct ViewScope {
    pub timer: Box<Timer>,
    pub ending: bool,
}

#[cfg(feature = "ray-query")]
pub(crate) mod view {
    use super::{ERROR, IDLE, Ordering, Timer, ViewScope};
    use crate::{Gpu, State, flush_writes_now, replay, res::Res};

    /// Take back what the worker has finished timing.
    pub(super) fn collect(st: &mut State) {
        for (id, timer) in replay::timed_views(st) {
            if id == super::frame::ID {
                st.frame_timer = Some(timer);
                st.frame_away = false;
                continue;
            }
            if let Some(Res::RayScene(scene)) = st.slab.get_mut(id) {
                scene.view_timer = Some(timer);
                scene.view_away = false;
            }
        }
    }

    pub fn begin(st: &mut State, g: &Gpu, id: u32) -> Option<bool> {
        if st.view_scope.is_some() || st.replay.view.is_some() {
            return None; // A nested view is already included in the outer sample.
        }
        collect(st);
        let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else {
            return Some(false);
        };
        if scene.view_away {
            return None;
        }
        let mut timer = match scene.view_timer.take() {
            Some(timer) => timer,
            None => {
                let bits = threert_gpu::vulkan_timestamp_bits(&g.device);
                let Some(timer) = Timer::new(g, bits, false) else { return Some(false) };
                Box::new(timer)
            }
        };
        if timer.state.load(Ordering::Acquire) != IDLE {
            scene.view_timer = Some(timer);
            return None;
        }
        timer.armed = true;
        timer.overflow = false;
        timer.token = id.into();
        timer = match replay::begin_view(st, id, timer) {
            Ok(()) => {
                if let Some(Res::RayScene(scene)) = st.slab.get_mut(id) {
                    scene.view_away = true;
                }
                return Some(true);
            }
            Err(timer) => timer,
        };
        // Exclude previously recorded uploads, builds and draws. Actual
        // submissions inside the scope each get their own timestamp pair.
        flush_writes_now(st, g);
        st.view_scope = Some(ViewScope { timer, ending: false });
        Some(true)
    }

    pub fn end(st: &mut State, g: &Gpu, id: u32) {
        if st.replay.view == Some(id) {
            return replay::end_view(st, id);
        }
        let Some(scope) = st.view_scope.as_mut() else { return };
        if scope.timer.token != i64::from(id) {
            return;
        }
        scope.ending = true;
        flush_writes_now(st, g);
        let scope = st.view_scope.take().unwrap();
        if let Some(Res::RayScene(scene)) = st.slab.get_mut(id) {
            scene.view_timer = Some(scope.timer);
        }
    }

    /// None is pending. Zero drops empty or incomplete samples and a failed
    /// mapping disables feedback. Never turn an idle gap into a cost sample.
    pub fn read_ms(st: &mut State, id: u32) -> Option<f64> {
        collect(st);
        let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else { return Some(-1.0) };
        // During recording the timer belongs to the active queue scope.
        // A read from a nested draw must leave the outer sample pending.
        let timer = scene.view_timer.as_mut()?;
        match timer.state.load(Ordering::Acquire) {
            ERROR => Some(-1.0),
            IDLE => Some(0.0),
            _ => timer.take().map(|s| s.ns.unwrap_or(0) as f64 / 1e6),
        }
    }
}

/// The GPU's time for one of the page's frames, with its work on the replay worker as it is without a measurement.
/// [`enable`] keeps the queue to the page's thread, which is right for a profile and wrong for a game that is watched
/// while it runs.
#[cfg(feature = "ray-query")]
pub mod frame {
    use super::{IDLE, Ordering, Timer, ViewScope, view};
    use crate::{STATE, flush_writes_now, replay};

    pub(super) const ID: u32 = u32::MAX;

    /// One finished sample.
    pub struct Sample {
        pub token: i64,
        /// All of the frame. Metal has no clock for this: see [`super::busy_ns`].
        pub ns: Option<u64>,
        /// What each pass took, if it was asked for. Tiles of several passes may overlap: they need not add up.
        pub passes: Vec<serde_json::Value>,
    }

    /// Before the page's frame, and `passes` to time each of its passes too. False while the last sample is under way
    /// or where the GPU has no such clock.
    pub fn begin(token: i64, passes: bool) -> bool {
        let Some(g) = crate::gpu() else { return false };
        STATE.with(|s| {
            let st = &mut *s.borrow_mut();
            view::collect(st);
            if st.view_scope.is_some() || st.replay.view.is_some() || st.timer.is_some() || st.frame_away || st.frame_dead {
                return false;
            }
            let mut timer = match st.frame_timer.take() {
                Some(timer) => timer,
                None => {
                    // Metal's timestamps are whole numbers of 64 bits.
                    let metal = g.adapter.get_info().backend == wgpu::Backend::Metal;
                    let bits = if metal { 64 } else { threert_gpu::vulkan_timestamp_bits(&g.device) };
                    let Some(timer) = Timer::new(&g, bits, true) else {
                        st.frame_dead = true;
                        return false;
                    };
                    Box::new(timer)
                }
            };
            if timer.state.load(Ordering::Acquire) != IDLE {
                st.frame_timer = Some(timer);
                return false;
            }
            timer.armed = true;
            timer.overflow = false;
            timer.profile_passes = passes;
            timer.token = ID.into();
            st.frame_token = token;
            match replay::begin_view(st, ID, timer) {
                Ok(()) => st.frame_away = true,
                Err(timer) => {
                    flush_writes_now(st, &g);
                    st.view_scope = Some(ViewScope { timer, ending: false });
                }
            }
            true
        })
    }

    /// After the page's frame, before it is presented.
    pub fn end() {
        let Some(g) = crate::gpu() else { return };
        STATE.with(|s| {
            let st = &mut *s.borrow_mut();
            if st.replay.view == Some(ID) {
                return replay::end_view(st, ID);
            }
            let Some(scope) = st.view_scope.as_mut() else { return };
            if scope.timer.token != i64::from(ID) {
                return;
            }
            scope.ending = true;
            flush_writes_now(st, &g);
            st.frame_timer = st.view_scope.take().map(|v| v.timer);
        })
    }

    /// Call after `webgpu::poll()`.
    pub fn take() -> Option<Sample> {
        STATE.with(|s| {
            let st = &mut *s.borrow_mut();
            view::collect(st);
            let sample = st.frame_timer.as_mut()?.take()?;
            Some(Sample { token: st.frame_token, ns: sample.ns, passes: sample.passes })
        })
    }
}

/// A sampled queue interval and optional per-render-pass observations. Timestamps
/// come from the device. Never substitute the host time of a submit or a frame.
pub struct Sample {
    pub token: i64,
    /// A pass query may be available even when standalone timestamp commands
    /// are ignored by the driver (observed on Apple Metal).
    pub ns: Option<u64>,
    pub batches: usize,
    pub passes: Vec<Json>,
    pub stats: crate::Stats,
}

impl Sample {
    pub fn as_json(&self) -> Json {
        json!({ "frame": self.token, "ns": self.ns, "batches": self.batches, "passes": self.passes })
    }
}

/// Created only when detailed profiling was requested and a sample is armed.
/// Data here must not keep an acquired swapchain texture alive after present.
pub struct RenderProfile {
    queries: wgpu::QuerySet,
    begin: u32,
    pub(crate) kind: &'static str,
    pub(crate) labels: Vec<String>,
    pub(crate) colors: Vec<Json>,
    pub(crate) depth: Json,
    pub(crate) draws: u32,
    pub(crate) vertices: u64,
    pub(crate) indirect: u32,
}

impl RenderProfile {
    pub(crate) fn compute_timestamps(&self) -> wgpu::ComputePassTimestampWrites<'_> {
        wgpu::ComputePassTimestampWrites {
            query_set: &self.queries,
            beginning_of_pass_write_index: Some(self.begin),
            end_of_pass_write_index: Some(self.begin + 1),
        }
    }

    pub(crate) fn timestamps(&self) -> wgpu::RenderPassTimestampWrites<'_> {
        wgpu::RenderPassTimestampWrites {
            query_set: &self.queries,
            beginning_of_pass_write_index: Some(self.begin),
            end_of_pass_write_index: Some(self.begin + 1),
        }
    }
}

pub(crate) fn attachment<T>(
    slab: &Slab,
    view: &ViewRes,
    ops: Option<&wgpu::Operations<T>>,
    resolve: bool,
) -> Json {
    let Ok(t) = slab.texture(view.texture) else {
        return Json::Null;
    };
    let mip = view.base_mip.min(31);
    json!({
        "format": fmt::texture_format_name(view.format),
        "width": (t.size.width >> mip).max(1),
        "height": (t.size.height >> mip).max(1),
        "samples": t.samples, "canvas": t.canvas, "resolve": resolve,
        "load": ops.map(|o| if matches!(o.load, wgpu::LoadOp::Load) { "load" } else { "clear" }),
        "store": ops.map(|o| if o.store == wgpu::StoreOp::Store { "store" } else { "discard" })
    })
}

fn elapsed_ns(t0: u64, t1: u64, bits: u32, period: f64) -> Option<u64> {
    if !(1..=64).contains(&bits) || !period.is_finite() || period <= 0.0 {
        return None;
    }
    // A Vulkan queue may use only the low timestampValidBits, with wraparound.
    let ticks = t1.wrapping_sub(t0) & (u64::MAX >> (64 - bits));
    let ns = (ticks as f64 * period).round();
    (ns >= 1.0 && ns <= i64::MAX as f64).then_some(ns as u64)
}

/// Nanoseconds the GPU has worked for this process so far, where the platform counts them without queries (Metal). It
/// has the frames that are complete, so the difference between two readings belongs to frames just before.
pub fn busy_ns() -> Option<u64> {
    #[cfg(target_vendor = "apple")]
    return (crate::gpu()?.adapter.get_info().backend == wgpu::Backend::Metal).then(wgpu::hal::metal::busy::ns);
    #[cfg(not(target_vendor = "apple"))]
    None
}

/// Enable sampling on the current page. `valid_bits` must be from the actual
/// queue family. Pass 0 to disable even when the adapter advertises timestamps.
pub fn enable(valid_bits: u32) -> bool {
    enable_with_passes(valid_bits, false)
}

pub fn vulkan_timestamp_bits() -> u32 {
    crate::gpu().map_or(0, |g| threert_gpu::vulkan_timestamp_bits(&g.device))
}

/// Optional diagnostic mode. Adds a pair of timestamps to the first forty
/// render, compute or acceleration passes without page-specified timestamps.
pub fn enable_with_passes(valid_bits: u32, profile_passes: bool) -> bool {
    let timer = crate::gpu().and_then(|g| Timer::new(g.as_ref(), valid_bits, profile_passes));
    let supported = timer.is_some();
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.replay.pending() {
            crate::replay::flush(&mut st);
        }
        st.timer = timer;
    });
    supported
}

/// Start a sample if a readback is free. Never time half of a frame in which
/// work was already sent to the device before this request.
pub fn request(token: i64) {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.stats.submits != 0 {
            return;
        }
        if let Some(timer) = &mut st.timer {
            if !timer.armed && timer.state.load(Ordering::Acquire) == IDLE {
                timer.armed = true;
                timer.overflow = false;
                timer.token = token;
            }
        }
    });
}

/// A completed sample as (the original request token, device nanoseconds).
/// Call after `webgpu::poll()`. Pending and unsupported samples return None.
pub fn take() -> Option<(i64, u64)> {
    take_with_passes().and_then(|s| Some((s.token, s.ns?)))
}

pub fn take_with_passes() -> Option<Sample> {
    STATE.with(|s| s.borrow_mut().timer.as_mut()?.take())
}

impl Timer {
    fn new(g: &Gpu, bits: u32, profile_passes: bool) -> Option<Self> {
        // Standalone Metal markers have left a previous sample
        // in the result buffer. Keep pass timestamps on Metal but suppress
        // queue totals there, even when the adapter advertises the feature.
        let features = g.device.features();
        let queue_markers = features.contains(wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS)
            && g.adapter.get_info().backend != wgpu::Backend::Metal;
        if !(1..=64).contains(&bits)
            || !features.contains(wgpu::Features::TIMESTAMP_QUERY)
            || (!queue_markers && !profile_passes)
        {
            return None;
        }
        let period = g.queue.get_timestamp_period() as f64;
        if !period.is_finite() || period <= 0.0 {
            return None;
        }
        let label = Some("ThreeRT GPU timing");
        let count = 2 * (batch_limit(profile_passes) + if profile_passes { MAX_PASSES } else { 0 }) as u32;
        let (resources, error) = crate::gpu::capture(|| {
            let queries = g.device.create_query_set(&wgpu::QuerySetDescriptor {
                label,
                ty: wgpu::QueryType::Timestamp,
                count,
            });
            let buffer = |usage| {
                g.device.create_buffer(&wgpu::BufferDescriptor {
                    label,
                    size: count as u64 * 8,
                    usage,
                    mapped_at_creation: false,
                })
            };
            let resolve = buffer(wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC);
            let read = buffer(wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ);
            (queries, resolve, read)
        });
        if error.is_some() {
            return None;
        }
        let (queries, resolve, read) = resources;
        Some(Self {
            queries,
            resolve,
            read,
            state: Arc::new(AtomicU8::new(IDLE)),
            bits,
            period,
            armed: false,
            batches: Vec::new(),
            queue_markers,
            overflow: false,
            token: 0,
            profile_passes,
            passes: Vec::new(),
            stats: crate::Stats::default(),
        })
    }

    fn query_count(&self) -> u32 {
        let markers = if self.queue_markers { self.batches.len() } else { 0 };
        (2 * (markers + self.passes.len())) as u32
    }

    pub(crate) fn profile(&self) -> Option<RenderProfile> {
        (self.armed && self.profile_passes && self.passes.len() < MAX_PASSES).then(|| RenderProfile {
            queries: self.queries.clone(),
            begin: self.query_count(),
            kind: "render",
            labels: Vec::new(),
            colors: Vec::new(),
            depth: Json::Null,
            draws: 0,
            vertices: 0,
            indirect: 0,
        })
    }

    pub(crate) fn finish_profile(&mut self, pass: RenderProfile) {
        self.passes.push(pass);
    }

    #[cfg(feature = "ray-query")]
    pub(crate) fn profiling_encoder(&self) -> bool {
        self.armed && self.profile_passes && self.queue_markers && self.passes.len() + 2 <= MAX_PASSES
    }

    #[cfg(feature = "ray-query")]
    pub(crate) fn encoder_interval(&mut self, encoder: &mut wgpu::CommandEncoder, kind: &'static str,
                                   f: impl FnOnce(&mut wgpu::CommandEncoder)) {
        if let Some(mut pass) = self.profile().filter(|_| self.queue_markers) {
            pass.kind = kind;
            encoder.write_timestamp(&pass.queries, pass.begin);
            f(encoder);
            encoder.write_timestamp(&pass.queries, pass.begin + 1);
            self.finish_profile(pass);
        } else {
            f(encoder);
        }
    }

    pub(crate) fn checkpoint(&self) -> usize {
        self.passes.len()
    }

    // Never resolve a timestamp that belonged to a rejected command buffer.
    pub(crate) fn rollback(&mut self, checkpoint: usize) {
        self.passes.truncate(checkpoint);
    }

    /// Put adjacent marker pairs around each batch. The last batch may have
    /// been submitted by mapAsync or another synchronous flush. Resolve the
    /// samples at end of frame even if no other work is left.
    pub(crate) fn mark(
        &mut self,
        g: &Gpu,
        batch: &mut Vec<wgpu::CommandBuffer>,
        end_frame: bool,
        stats: &crate::Stats,
    ) -> bool {
        if !self.armed {
            return false;
        }
        let mut tail = None;
        if !batch.is_empty() {
            if self.batches.len() == batch_limit(self.profile_passes) {
                // Keep the allocation and profiler overhead bounded. Never
                // report a partial queue interval as the full frame.
                self.overflow = true;
            } else if !self.queue_markers {
                self.batches.push(0);
            } else {
                let begin = self.query_count();
                self.batches.push(begin);
                let mut first = g.device.create_command_encoder(&Default::default());
                first.write_timestamp(&self.queries, begin);
                batch.insert(0, first.finish());
                let mut last = g.device.create_command_encoder(&Default::default());
                last.write_timestamp(&self.queries, begin + 1);
                if !end_frame {
                    batch.push(last.finish());
                } else {
                    tail = Some(last);
                }
            }
        }
        if !end_frame {
            return false;
        }
        self.armed = false;
        self.stats = *stats;
        if self.batches.is_empty() || self.query_count() == 0 {
            self.batches.clear();
            return false;
        }
        if !self.queue_markers {
            // Metal can execute the counter resolve before the pass finishes.
            // Defer until the queue completion callback, without a CPU wait.
            return true;
        }
        let mut last = tail.unwrap_or_else(|| g.device.create_command_encoder(&Default::default()));
        self.resolve_into(&mut last);
        batch.push(last.finish());
        true
    }

    fn resolve_into(&self, last: &mut wgpu::CommandEncoder) {
        let count = self.query_count();
        last.resolve_query_set(&self.queries, 0..count, &self.resolve, 0);
        last.copy_buffer_to_buffer(&self.resolve, 0, &self.read, 0, count as u64 * 8);
    }

    pub(crate) fn read_async(&mut self, g: &Gpu) {
        if !self.queue_markers {
            let state = self.state.clone();
            state.store(IN_FLIGHT, Ordering::Release);
            g.queue
                .on_submitted_work_done(move || state.store(RESOLVE_READY, Ordering::Release));
            return;
        }
        self.map();
    }

    fn map(&mut self) {
        let state = self.state.clone();
        state.store(IN_FLIGHT, Ordering::Release);
        self.read.slice(..).map_async(wgpu::MapMode::Read, move |result| {
            state.store(if result.is_ok() { READY } else { ERROR }, Ordering::Release);
        });
    }

    fn take(&mut self) -> Option<Sample> {
        if self.state.load(Ordering::Acquire) == RESOLVE_READY {
            let g = crate::gpu()?;
            let mut enc = g.device.create_command_encoder(&Default::default());
            self.resolve_into(&mut enc);
            g.queue.submit([enc.finish()]);
            self.map();
        }
        if self.state.load(Ordering::Acquire) != READY {
            // A failed readback disables this timer until the page is reloaded.
            return None;
        }
        let batches = self.batches.len();
        let (ns, passes) = {
            let bytes = self.read.slice(..).get_mapped_range().ok()?;
            let tick = |i: u32| {
                let start = 8 * i as usize;
                u64::from_ne_bytes(bytes[start..start + 8].try_into().unwrap())
            };
            let elapsed = |i| elapsed_ns(tick(i), tick(i + 1), self.bits, self.period);
            let passes = self
                .passes
                .drain(..)
                .map(|p| {
                    json!({
                        "kind": p.kind, "labels": p.labels,
                        "ns": elapsed(p.begin), "draws": p.draws, "vertices": p.vertices,
                        "indirect": p.indirect, "colors": p.colors, "depth": p.depth
                    })
                })
                .collect();
            let ns = if self.overflow || !self.queue_markers {
                None
            } else {
                sum_batches(&self.batches, elapsed)
            };
            self.batches.clear();
            (ns, passes)
        };
        self.read.unmap();
        self.state.store(IDLE, Ordering::Release);
        Some(Sample {
            token: self.token,
            ns,
            batches,
            passes,
            stats: self.stats,
        })
    }
}

fn sum_batches(batches: &[u32], elapsed: impl Fn(u32) -> Option<u64>) -> Option<u64> {
    let ns = batches
        .iter()
        .try_fold(0u64, |sum, &i| sum.checked_add(elapsed(i)?))?;
    (ns > 0 && ns <= i64::MAX as u64).then_some(ns)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_submits_exclude_idle_gaps_and_fail_closed_on_incomplete_samples() {
        // Interleaved pass and queue queries. The 1.5 second host-side interval
        // between two queue submissions must not show up as GPU time.
        let ticks = [11, 14, 10, 15, 1_500_000_020, 1_500_000_030];
        let elapsed = |i: u32| elapsed_ns(ticks[i as usize], ticks[i as usize + 1], 64, 1.);
        assert_eq!(sum_batches(&[2, 4], elapsed), Some(15));
        assert_eq!(
            sum_batches(&[2, 4], |i| if i == 4 { None } else { elapsed(i) }),
            None
        );
        assert_eq!(sum_batches(&[0, 2], |_| Some(u64::MAX)), None);
    }

    #[test]
    fn partial_width_queue_timestamps_use_tick_period_and_wrap() {
        assert_eq!(elapsed_ns(71, 75, 64, 3.25), Some(13));
        assert_eq!(elapsed_ns(0xffff_fffc, 3, 32, 52.0), Some(364));
        assert_eq!(elapsed_ns(100, 100, 64, 1.), None);
        assert_eq!(elapsed_ns(1, 2, 0, 1.), None);
        assert_eq!(elapsed_ns(1, 2, 64, f64::NAN), None);
    }
}

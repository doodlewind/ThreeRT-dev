//! One ordered, bounded command stream per page. Only owned data crosses the
//! thread boundary. The worker never enters the VM or borrows a typed array.
//! Asynchronous observers register in submission order on the worker.
//! Present and synchronous observers join the CPU work without waiting for the GPU.

use crate::canvas::Canvas;
use crate::res::Change;
use crate::timing::{Timer, ViewScope};
use crate::{
    Gpu, State, Stats, SubmitMode, cmd, encode_writes_device, encode_writes_slice, flush_inline,
    frame_encoder, gpu,
};
use std::{
    mem,
    sync::mpsc::{self, Receiver, SyncSender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Default, PartialEq, Eq)]
enum Progress {
    #[default]
    Idle,
    Encoding,
    FlushQueued,
}

#[derive(Default)]
pub(crate) struct Dispatcher {
    worker: Option<Worker>,
    unavailable: bool,
    progress: Progress,
    present_in_flight: bool,
    // The page owns first-use clears until a successful flush acknowledges them.
    sent_clears: Vec<u32>,
    free_staging: Vec<Vec<u8>>,
    free_ops: Vec<Vec<(u32, u64, u32, u32)>>,
    free_words: Vec<Vec<u32>>,
    /// The scene whose view the worker is timing.
    pub(crate) view: Option<u32>,
    /// To be destroyed once everything submitted so far is on the queue.
    doomed: Vec<Doomed>,
}

impl Dispatcher {
    pub(crate) fn pending(&self) -> bool {
        self.progress != Progress::Idle || self.present_in_flight
    }

    /// Another turn of the page's host moves something on: recorded commands go out, or a present reports back. (A flush
    /// that is queued needs nobody.)
    pub(crate) fn unfinished(&self) -> bool {
        self.progress == Progress::Encoding || self.present_in_flight
    }

    fn drain_recycled(&mut self) {
        let Some(w) = &self.worker else { return };
        while let Ok(r) = w.recycled.try_recv() {
            if r.staging.capacity() > 0 && self.free_staging.len() < 64 {
                self.free_staging.push(r.staging);
            }
            if r.ops.capacity() > 0 && self.free_ops.len() < 64 {
                self.free_ops.push(r.ops);
            }
            if r.words.capacity() > 0 && self.free_words.len() < 64 {
                self.free_words.push(r.words);
            }
        }
    }

    fn ready(&mut self) -> bool {
        if self.worker.is_none() && !self.unavailable {
            self.worker = gpu::get().and_then(Worker::start);
            self.unavailable = self.worker.is_none();
        }
        self.worker.is_some()
    }

    fn failed(&mut self) {
        // An interrupted packet cannot safely be replayed twice. Report
        // the loss, join the thread and handle future submissions inline.
        self.unavailable = true;
        self.progress = Progress::Idle;
        self.present_in_flight = false;
        self.sent_clears.clear();
        self.free_staging.clear();
        self.free_ops.clear();
        self.free_words.clear();
        self.view = None;
        self.worker = None;
        gpu::report(
            gpu::ErrKind::Internal,
            "WebGPU render worker stopped before completing queued work".into(),
        );
    }

    fn send(&mut self, job: Job) -> Result<(), Box<Job>> {
        // A disconnected channel returns ownership of an unstarted job.
        // Only this case is safe to retry on the page thread.
        let rejected = match &self.worker {
            Some(w) => match w.jobs.send(job) {
                Ok(()) => return Ok(()),
                Err(err) => err.0,
            },
            None => job,
        };
        self.failed();
        Err(Box::new(rejected))
    }
}

/// A resource the page has destroyed while the worker may still have commands for it.
pub(crate) enum Doomed {
    Buffer(wgpu::Buffer, bool),
    Texture(wgpu::Texture),
}

impl Doomed {
    pub(crate) fn destroy(self) {
        match self {
            Self::Buffer(b, mapped) => {
                if mapped {
                    gpu::quietly(|| b.unmap());
                }
                b.destroy();
            }
            Self::Texture(t) => t.destroy(),
        }
    }
}

struct Recycled {
    staging: Vec<u8>,
    ops: Vec<(u32, u64, u32, u32)>,
    words: Vec<u32>,
}

struct Worker {
    jobs: SyncSender<Job>,
    done: Receiver<Reply>,
    present_done: Receiver<PresentReply>,
    recycled: Receiver<Recycled>,
    views: Receiver<(u32, Box<Timer>)>,
    thread: Option<JoinHandle<()>>,
}

type Upload = Box<dyn FnOnce(&wgpu::Queue) + Send>;
type Callback = Box<dyn FnOnce(&wgpu::Queue, Option<wgpu::SubmissionIndex>) + Send>;

enum Job {
    Submit(Packet, Vec<Vec<u32>>),
    SubmitOne(Packet, Vec<u32>),
    AfterSubmit(Packet, Callback),
    /// Something that goes straight to the queue, after all commands before it.
    Upload(Packet, Upload),
    /// Time what follows, up to the end of the view, as a sample of its own.
    BeginView(Packet, Box<Timer>),
    EndView(Packet, u32),
    Flush(Packet, Vec<u32>),
    Present(Packet, Vec<u32>, Option<wgpu::SurfaceTexture>),
    Snapshot,
    Resources(Vec<Change>, Vec<Doomed>),
    Stop,
}

/// Writes and already encoded native work (e.g. acceleration structure builds)
/// belong immediately before these command streams, not at the end of the frame.
struct Packet {
    /// Destroyed before anything else in this packet, and after everything before it.
    doomed: Vec<Doomed>,
    changes: Vec<Change>,
    staging: Vec<u8>,
    ops: Vec<(u32, u64, u32, u32)>,
    frame: Option<wgpu::CommandEncoder>,
    finished: Vec<wgpu::CommandBuffer>,
    uploads: bool,
    clears: Vec<u32>,
}

/// Native work can already reference staging memory of the page. The worker may submit that work as soon as a later job
/// destroys a resource, and a chunk that is still mapped fails the whole submission. So a packet never leaves with one.
/// The last encoder of the packet has the chunks mapped again, and the page neither reuses them early nor waits.
fn close_belt(st: &mut State) {
    if !mem::take(&mut st.writes.belt_active) {
        return;
    }
    if st.frame.is_none() {
        if let Some(g) = gpu::get() {
            frame_encoder(&mut st.frame, g.as_ref());
        }
    }
    let belt = st.writes.belt.as_mut().unwrap();
    match &st.frame {
        Some(encoder) => belt.finish_and_recall_on_submit(encoder),
        None => belt.finish(),
    }
}

impl Packet {
    fn take(st: &mut State) -> Self {
        close_belt(st);
        let mut clears = Vec::new();
        for canvas in st.canvases.iter().flatten() {
            if canvas.current != 0
                && canvas.pending_clear
                && !st.replay.sent_clears.contains(&canvas.current)
            {
                st.replay.sent_clears.push(canvas.current);
                clears.push(canvas.current);
            }
        }
        let (staging, ops) = if st.writes.ops.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            st.replay.drain_recycled();
            (
                mem::replace(
                    &mut st.writes.staging,
                    st.replay.free_staging.pop().unwrap_or_default(),
                ),
                mem::replace(
                    &mut st.writes.ops,
                    st.replay.free_ops.pop().unwrap_or_default(),
                ),
            )
        };
        Self {
            doomed: mem::take(&mut st.replay.doomed),
            changes: st.slab.changes(),
            staging,
            ops,
            frame: st.frame.take(),
            finished: mem::take(&mut st.finished),
            uploads: mem::take(&mut st.pending_uploads),
            clears,
        }
    }

    fn bury(&mut self, st: &mut State, g: &Gpu) {
        if !self.doomed.is_empty() {
            st.pending_uploads |= self.uploads;
            flush_inline(st, g, false);
            self.doomed.drain(..).for_each(Doomed::destroy);
        }
    }

    fn apply(mut self, st: &mut State, g: &Gpu, clears: &mut Vec<u32>) {
        self.bury(st, g);
        st.slab.apply(mem::take(&mut self.changes));
        clears.append(&mut self.clears);
        self.restore(st);
    }

    // The page already owns the authoritative slab and canvas state.
    fn restore(self, st: &mut State) {
        self.doomed.into_iter().for_each(Doomed::destroy);
        if !self.ops.is_empty() || !self.staging.is_empty() {
            st.writes.staging = self.staging;
            st.writes.ops = self.ops;
        }
        st.frame = self.frame;
        st.finished.extend(self.finished);
        st.pending_uploads |= self.uploads;
    }
}

struct Reply {
    stats: Stats,
    clears: Vec<u32>,
}

struct PresentReply {
    stats: Stats,
}

fn recycle_buffers(
    tx: &SyncSender<Recycled>,
    mut staging: Vec<u8>,
    mut ops: Vec<(u32, u64, u32, u32)>,
    words: Option<Vec<u32>>,
) {
    let staging = if staging.capacity() > 0 && staging.capacity() <= 16 << 20 {
        staging.clear();
        staging
    } else {
        Vec::new()
    };
    let ops = if ops.capacity() > 0 && ops.capacity() <= 65536 {
        ops.clear();
        ops
    } else {
        Vec::new()
    };
    let words = words
        .filter(|v| v.capacity() > 0 && v.capacity() <= 256 * 1024)
        .map(|mut v| {
            v.clear();
            v
        })
        .unwrap_or_default();
    if staging.capacity() > 0 || ops.capacity() > 0 || words.capacity() > 0 {
        let _ = tx.try_send(Recycled {
            staging,
            ops,
            words,
        });
    }
}

fn send_recycled(tx: &SyncSender<Recycled>, st: &mut State, words: Option<Vec<u32>>) {
    let staging = if st.writes.staging.is_empty() {
        mem::take(&mut st.writes.staging)
    } else {
        Vec::new()
    };
    let ops = if st.writes.ops.is_empty() {
        mem::take(&mut st.writes.ops)
    } else {
        Vec::new()
    };
    recycle_buffers(tx, staging, ops, words);
}

enum SavedStreams {
    One(Vec<u32>),
    Many(Vec<Vec<u32>>),
}

impl SavedStreams {
    fn as_slice(&self) -> &[Vec<u32>] {
        match self {
            Self::One(words) => std::slice::from_ref(words),
            Self::Many(list) => list,
        }
    }

    fn take_recyclable(&mut self) -> Option<Vec<u32>> {
        match self {
            Self::One(words) => Some(mem::take(words)),
            Self::Many(list) => list.pop(),
        }
    }
}

struct SavedSubmit {
    staging: Vec<u8>,
    ops: Vec<(u32, u64, u32, u32)>,
    streams: SavedStreams,
}

/// Coalesces consecutive worker-thread submits into a single wgpu `CommandEncoder`
/// and a single `Validation` error scope. Retains the owned inputs of each submit
/// in the batch so that on the rare validation or decode error, the batch is dropped
/// and each submit is replayed individually with full WebGPU per-submit error isolation.
struct BatchEncoder {
    encoder: wgpu::CommandEncoder,
    scope: wgpu::ErrorScopeGuard,
    used_canvases: Vec<u32>,
    counts: cmd::Counts,
    bundles: crate::cmd::cache::Cache,
    entries: Vec<SavedSubmit>,
    upload_ops_start: u64,
    upload_bytes_start: u64,
}

impl BatchEncoder {
    fn open(st: &mut State, device: &wgpu::Device) -> Self {
        gpu::before_commands();
        let encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let bundles = mem::take(&mut st.slab.bundles);
        Self {
            encoder,
            scope,
            used_canvases: Vec::new(),
            counts: cmd::Counts::default(),
            bundles,
            entries: Vec::new(),
            upload_ops_start: st.stats.upload_ops,
            upload_bytes_start: st.stats.upload_bytes,
        }
    }
}

fn replay_fallback(
    entries: Vec<SavedSubmit>,
    upload_ops_start: u64,
    upload_bytes_start: u64,
    st: &mut State,
    device: &wgpu::Device,
    clears: &mut Vec<u32>,
    recycle_tx: &SyncSender<Recycled>,
) {
    st.stats.upload_ops = upload_ops_start;
    st.stats.upload_bytes = upload_bytes_start;
    for mut entry in entries {
        st.writes.staging = entry.staging;
        st.writes.ops = entry.ops;
        encode(st, device, entry.streams.as_slice(), clears);
        send_recycled(recycle_tx, st, entry.streams.take_recyclable());
    }
}

fn finish_batch(
    batch: BatchEncoder,
    st: &mut State,
    device: &wgpu::Device,
    clears: &mut Vec<u32>,
    recycle_tx: &SyncSender<Recycled>,
) {
    let cb = batch.encoder.finish();
    let invalid = pollster::block_on(batch.scope.pop());
    if invalid.is_some() {
        drop(cb);
        replay_fallback(
            batch.entries,
            batch.upload_ops_start,
            batch.upload_bytes_start,
            st,
            device,
            clears,
            recycle_tx,
        );
        return;
    }
    st.slab.bundles = batch.bundles;
    if !batch.used_canvases.is_empty() {
        clears.retain(|id| !batch.used_canvases.contains(id));
    }
    #[cfg(feature = "native-raster")]
    st.stats.raster.add(batch.counts.raster);
    st.stats.passes += batch.counts.passes as u64;
    st.stats.draws += batch.counts.draws as u64;
    st.stats.vertices += batch.counts.vertices;
    st.stats.indirect += batch.counts.indirect as u64;
    st.stats.states += batch.counts.states as u64;
    st.stats.bundle_draws += batch.counts.bundle_draws as u64;
    st.stats.cached_draws += batch.counts.cached_draws as u64;
    st.stats.bundle_builds += batch.counts.bundle_builds as u64;
    st.finished.push(cb);
    for mut entry in batch.entries {
        recycle_buffers(
            recycle_tx,
            entry.staging,
            entry.ops,
            entry.streams.take_recyclable(),
        );
    }
}

fn flush_batch(
    batch: &mut Option<BatchEncoder>,
    st: &mut State,
    device: &wgpu::Device,
    clears: &mut Vec<u32>,
    recycle_tx: &SyncSender<Recycled>,
) {
    if let Some(b) = batch.take() {
        finish_batch(b, st, device, clears, recycle_tx);
    }
}

/// Flush an open coalesced batch once it accumulates enough work so `CommandEncoder::finish()`
/// pipelines concurrently with JS instead of stalling the frame's tail `Present`.
const BATCH_FLUSH_DRAWS: u32 = 160;
const BATCH_FLUSH_PASSES: u32 = 16;

fn handle_submit(
    batch: &mut Option<BatchEncoder>,
    st: &mut State,
    device: &wgpu::Device,
    mut packet: Packet,
    streams: SavedStreams,
    clears: &mut Vec<u32>,
    recycle_tx: &SyncSender<Recycled>,
) {
    // Preserve strict ordering before pre-encoded native work (e.g. ray builds or
    // reconstruction), and preserve prior slab handles for error fallback if any
    // live slot is removed or replaced.
    if batch.is_some()
        && (packet.frame.is_some()
            || !packet.finished.is_empty()
            || st.slab.changes_modify_live(&packet.changes))
    {
        flush_batch(batch, st, device, clears, recycle_tx);
    }
    st.slab.apply(mem::take(&mut packet.changes));
    clears.append(&mut packet.clears);
    st.pending_uploads |= packet.uploads;
    st.finished.extend(packet.finished);
    if let Some(enc) = packet.frame {
        st.finished.push(enc.finish());
    }
    if packet.ops.is_empty() && streams.as_slice().is_empty() {
        return;
    }
    let b = batch.get_or_insert_with(|| BatchEncoder::open(st, device));
    if !packet.ops.is_empty() {
        encode_writes_slice(
            &st.slab,
            &mut st.writes,
            &mut st.stats,
            device,
            &mut b.encoder,
            &packet.staging,
            &packet.ops,
        );
    }
    let mut hooks = CanvasHooks {
        canvases: &st.canvases,
        pending: clears,
        used: mem::take(&mut b.used_canvases),
        timer: clock(&mut st.view_scope, &mut st.timer),
        history: &mut st.history,
    };
    let mut decoded = Ok(());
    for words in streams.as_slice() {
        let cache = Some((device, &mut b.bundles));
        if let Err(e) = cmd::encode_stream(
            &mut b.encoder,
            &st.slab,
            words,
            &mut hooks,
            &mut b.counts,
            cache,
        ) {
            decoded = Err(e);
            break;
        }
    }
    b.used_canvases = hooks.used;
    b.entries.push(SavedSubmit {
        staging: packet.staging,
        ops: packet.ops,
        streams,
    });
    if decoded.is_err() {
        let b = batch.take().unwrap();
        let _ = b.encoder.finish();
        let _ = pollster::block_on(b.scope.pop());
        if let Some(scope) = &mut st.view_scope {
            scope.timer.rollback(0); // Its passes went with the encoder.
        }
        replay_fallback(
            b.entries,
            b.upload_ops_start,
            b.upload_bytes_start,
            st,
            device,
            clears,
            recycle_tx,
        );
    } else if b.counts.draws >= BATCH_FLUSH_DRAWS || b.counts.passes >= BATCH_FLUSH_PASSES {
        flush_batch(batch, st, device, clears, recycle_tx);
    }
}

impl Worker {
    fn start(g: gpu::Handle) -> Option<Self> {
        let (jobs, rx) = mpsc::sync_channel(64);
        let (tx, done) = mpsc::channel();
        let (present_tx, present_done) = mpsc::channel();
        let (recycle_tx, recycled) = mpsc::sync_channel(128);
        let (view_tx, views) = mpsc::channel();
        let thread = thread::Builder::new()
            .name("webgpu-render".into())
            .spawn(move || {
                gpu::unscoped();
                let mut st = State::default();
                let mut clears = Vec::new();
                let mut batch: Option<BatchEncoder> = None;
                while let Ok(job) = rx.recv() {
                    let start = Instant::now();
                    let remaining = match job {
                        Job::Stop => break,
                        Job::Resources(changes, doomed) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            if !doomed.is_empty() {
                                flush_inline(&mut st, g.as_ref(), false);
                                doomed.into_iter().for_each(Doomed::destroy);
                            }
                            st.slab.apply(changes);
                            continue;
                        }
                        Job::Submit(mut packet, streams) => {
                            if !packet.doomed.is_empty() {
                                flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                                packet.bury(&mut st, g.as_ref());
                            }
                            handle_submit(
                                &mut batch,
                                &mut st,
                                &g.device,
                                packet,
                                SavedStreams::Many(streams),
                                &mut clears,
                                &recycle_tx,
                            );
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::SubmitOne(mut packet, words) => {
                            if !packet.doomed.is_empty() {
                                flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                                packet.bury(&mut st, g.as_ref());
                            }
                            handle_submit(
                                &mut batch,
                                &mut st,
                                &g.device,
                                packet,
                                SavedStreams::One(words),
                                &mut clears,
                                &recycle_tx,
                            );
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::AfterSubmit(packet, register) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            let submission = flush_inline(&mut st, g.as_ref(), false);
                            register(&g.queue, submission);
                            send_recycled(&recycle_tx, &mut st, None);
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            // The page can keep recording against the same canvas.
                            // Only a synchronous flush acknowledges the pending clears.
                            continue;
                        }
                        Job::Upload(packet, upload) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            // The queue puts such a write before everything it has not been given yet.
                            flush_inline(&mut st, g.as_ref(), false);
                            upload(&g.queue);
                            st.pending_uploads = true;
                            send_recycled(&recycle_tx, &mut st, None);
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::BeginView(packet, timer) => {
                            // Whatever came before the view is not part of its cost.
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            st.view_scope = Some(ViewScope { timer, ending: false });
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::EndView(packet, id) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            if let Some(scope) = st.view_scope.as_mut() {
                                scope.ending = true;
                            }
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            if let Some(scope) = st.view_scope.take() {
                                let _ = view_tx.send((id, scope.timer));
                            }
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::Flush(packet, release) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            // Release direct swapchain references before the host can
                            // present or resize, even if the page never submits again.
                            for id in release {
                                st.slab.discard(id);
                            }
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            mem::take(&mut clears)
                        }
                        Job::Present(packet, release, frame) => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            packet.apply(&mut st, g.as_ref(), &mut clears);
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            for id in release {
                                st.slab.discard(id);
                            }
                            clears.clear();
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            if let Some(frame) = frame {
                                if !crate::gpu::is_lost() {
                                    crate::overlay::draw(&g.device, &g.queue, &frame.texture);
                                    g.queue.present(frame);
                                } else {
                                    drop(frame);
                                }
                            }
                            if present_tx
                                .send(PresentReply {
                                    stats: mem::take(&mut st.stats),
                                })
                                .is_err()
                            {
                                break;
                            }
                            continue;
                        }
                        Job::Snapshot => {
                            flush_batch(&mut batch, &mut st, &g.device, &mut clears, &recycle_tx);
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            Vec::new()
                        }
                    };
                    if tx
                        .send(Reply {
                            stats: mem::take(&mut st.stats),
                            clears: remaining,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                // Always pop an open validation scope before exiting so no dangling
                // scope remains on the shared device.
                if let Some(b) = batch.take() {
                    let _ = b.encoder.finish();
                    let _ = pollster::block_on(b.scope.pop());
                }
            })
            .ok()?;
        Some(Self {
            jobs,
            done,
            present_done,
            recycled,
            views,
            thread: Some(thread),
        })
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.jobs.send(Job::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Reuse a previously allocated command-word buffer (from inline or threaded replay).
pub(crate) fn take_command_words(st: &mut State) -> Vec<u32> {
    if st.command_words.capacity() > 0 {
        let mut v = mem::take(&mut st.command_words);
        v.clear();
        return v;
    }
    st.replay.drain_recycled();
    st.replay.free_words.pop().unwrap_or_default()
}

fn enqueue(st: &mut State, streams: &mut Vec<Vec<u32>>) -> bool {
    let job = Job::Submit(Packet::take(st), mem::take(streams));
    if let Err(job) = st.replay.send(job) {
        let Job::Submit(packet, original) = *job else {
            unreachable!()
        };
        packet.restore(st);
        *streams = original;
        return false;
    }
    st.replay.progress = Progress::Encoding;
    st.stats.async_submits += 1;
    true
}

fn enqueue_one(st: &mut State, words: Vec<u32>) -> Result<(), Vec<u32>> {
    let job = Job::SubmitOne(Packet::take(st), words);
    if let Err(job) = st.replay.send(job) {
        let Job::SubmitOne(packet, original) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(original);
    }
    st.replay.progress = Progress::Encoding;
    st.stats.async_submits += 1;
    Ok(())
}

/// Whether submissions go to the worker. Upload deduplication needs immediate buffer-write feedback, and GPU
/// timestamp queries and page error scopes are local to their owner.
fn concurrent(st: &mut State) -> bool {
    (st.threaded || crate::submit_mode() == SubmitMode::Threaded && !st.tuned)
        && st.timer.is_none()
        && st.view_scope.is_none()
        && !gpu::has_scope()
        && st.replay.ready()
}

/// Destroy a resource in order with the commands before it. False where the page has to do that itself.
pub(crate) fn doom(st: &mut State, id: u32, resource: Doomed) -> Result<(), Doomed> {
    if !st.replay.pending() || st.replay.worker.is_none() || cfg!(target_os = "macos") && matches!(resource, Doomed::Texture(_)) {
        return Err(resource);
    }
    // What the page has recorded for this resource goes first.
    if st.frame.is_some() || !st.finished.is_empty() || st.writes.ops.iter().any(|op| op.0 == id) {
        if !enqueue(st, &mut Vec::new()) {
            return Err(resource);
        }
    }
    st.replay.doomed.push(resource);
    Ok(())
}

/// Give the worker something for the queue that must follow the commands before it. Gives it back where the page has
/// to wait for those.
pub(crate) fn upload<F: FnOnce(&wgpu::Queue) + Send + 'static>(st: &mut State, g: &Gpu, make: impl FnOnce() -> F) -> bool {
    if !st.replay.pending() || !concurrent(st) {
        return false;
    }
    let job = Job::Upload(Packet::take(st), Box::new(make()));
    if let Err(job) = st.replay.send(job) {
        let Job::Upload(packet, upload) = *job else {
            unreachable!()
        };
        packet.restore(st);
        flush_inline(st, g, false);
        upload(&g.queue);
        st.pending_uploads = true;
        return true;
    }
    st.replay.progress = Progress::Encoding;
    true
}

/// Time a view on the worker. The page goes on recording it meanwhile. Gives the timer back where that isn't possible.
#[cfg(feature = "ray-query")]
pub(crate) fn begin_view(st: &mut State, id: u32, timer: Box<Timer>) -> Result<(), Box<Timer>> {
    if !concurrent(st) {
        return Err(timer);
    }
    let job = Job::BeginView(Packet::take(st), timer);
    if let Err(job) = st.replay.send(job) {
        let Job::BeginView(packet, timer) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(timer);
    }
    st.replay.view = Some(id);
    st.replay.progress = Progress::Encoding;
    Ok(())
}

#[cfg(feature = "ray-query")]
pub(crate) fn end_view(st: &mut State, id: u32) {
    st.replay.view = None;
    let job = Job::EndView(Packet::take(st), id);
    if let Err(job) = st.replay.send(job) {
        let Job::EndView(packet, _) = *job else {
            unreachable!()
        };
        return packet.restore(st);
    }
    st.replay.progress = Progress::Encoding;
}

/// Timers the worker is done with, and their scenes.
#[cfg(feature = "ray-query")]
pub(crate) fn timed_views(st: &State) -> Vec<(u32, Box<Timer>)> {
    st.replay.worker.as_ref().map_or_else(Vec::new, |w| w.views.try_iter().collect())
}

pub(crate) fn submit(st: &mut State, g: &Gpu, streams: &mut Vec<Vec<u32>>) {
    if concurrent(st)
        && enqueue(st, streams)
    {
        return;
    }
    if st.replay.pending() {
        flush(st);
    }
    encode(st, &g.device, streams, &mut Vec::new());
}

pub(crate) fn submit_one(st: &mut State, g: &Gpu, mut words: Vec<u32>) {
    if concurrent(st)
    {
        match enqueue_one(st, words) {
            Ok(()) => return,
            Err(original) => words = original,
        }
    }
    if st.replay.pending() {
        flush(st);
    }
    encode(st, &g.device, std::slice::from_ref(&words), &mut Vec::new());
    if words.capacity() > 0 && words.capacity() <= 256 * 1024 {
        words.clear();
        st.command_words = words;
    }
}

/// Flush all earlier commands and register the observer before later work.
/// Keep the worker pending until the next synchronous boundary. No reply is
/// needed to deliver a completion to the page's thread-safe event queue.
pub(crate) fn after_submit(
    st: &mut State,
    g: &Gpu,
    register: impl FnOnce(&wgpu::Queue, Option<wgpu::SubmissionIndex>) + Send + 'static,
) {
    if !st.replay.pending() {
        let submission = flush_inline(st, g, false);
        register(&g.queue, submission);
        return;
    }
    if let Err(register) = enqueue_callback(st, Box::new(register)) {
        let submission = flush_inline(st, g, false);
        register(&g.queue, submission);
    }
}

fn enqueue_callback(st: &mut State, register: Callback) -> Result<(), Callback> {
    let start = Instant::now();
    let job = Job::AfterSubmit(Packet::take(st), register);
    if let Err(job) = st.replay.send(job) {
        let Job::AfterSubmit(packet, register) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(register);
    }
    st.replay.progress = Progress::FlushQueued;
    st.stats.async_callbacks += 1;
    st.stats.submit_ns += start.elapsed().as_nanos() as u64;
    Ok(())
}

fn merge_stats(dst: &mut Stats, src: Stats) {
    dst.replay_ns += src.replay_ns;
    dst.replay_stage_ns += src.write_ns;
    dst.replay_queue_ns += src.submit_ns;
    dst.upload_bytes += src.upload_bytes;
    dst.upload_ops += src.upload_ops;
    dst.draws += src.draws;
    dst.bundle_draws += src.bundle_draws;
    dst.cached_draws += src.cached_draws;
    dst.bundle_builds += src.bundle_builds;
    dst.vertices += src.vertices;
    dst.states += src.states;
    dst.indirect += src.indirect;
    dst.passes += src.passes;
    dst.submits += src.submits;
    #[cfg(feature = "native-raster")]
    dst.raster.add(src.raster);
}

pub(crate) fn poll_present(st: &mut State) {
    wait_present_for(st, Some(Duration::ZERO));
}

pub(crate) fn wait_present(st: &mut State) {
    wait_present_for(st, None);
}

/// A timeout leaves both the reply and any following frame's commands in order.
pub(crate) fn wait_present_for(st: &mut State, budget: Option<Duration>) -> bool {
    if !st.replay.present_in_flight {
        return true;
    }
    let Some(worker) = &st.replay.worker else {
        st.replay.failed();
        return true;
    };
    let rx = &worker.present_done;
    let reply = match rx.try_recv() {
        Ok(reply) => Some(reply),
        Err(mpsc::TryRecvError::Disconnected) => None,
        Err(mpsc::TryRecvError::Empty) => {
            if budget == Some(Duration::ZERO) {
                return false;
            }
            let start = Instant::now();
            let received = match budget {
                Some(limit) => rx.recv_timeout(limit),
                None => rx.recv().map_err(Into::into),
            };
            let wait = start.elapsed().as_nanos() as u64;
            st.stats.replay_wait_ns += wait;
            st.stats.present_wait_ns += wait;
            st.stats.submit_ns += wait;
            match received {
                Ok(reply) => Some(reply),
                Err(mpsc::RecvTimeoutError::Timeout) => return false,
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
            }
        }
    };
    if let Some(reply) = reply {
        st.replay.present_in_flight = false;
        merge_stats(&mut st.stats, reply.stats);
        st.replay.drain_recycled();
    } else {
        st.replay.failed();
    }
    true
}

fn enqueue_present(
    st: &mut State,
    release: Vec<u32>,
    frame: Option<wgpu::SurfaceTexture>,
) -> Result<(), Option<wgpu::SurfaceTexture>> {
    let packet = Packet::take(st);
    st.replay.sent_clears.clear();
    st.replay.progress = Progress::Idle;
    if let Err(job) = st.replay.send(Job::Present(packet, release, frame)) {
        let Job::Present(packet, _, frame) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(frame);
    }
    st.replay.present_in_flight = true;
    Ok(())
}

pub(crate) fn present(
    st: &mut State,
    g: &Gpu,
    release: Vec<u32>,
    frame: wgpu::SurfaceTexture,
    before: impl FnOnce(),
) {
    if st.replay.present_in_flight {
        wait_present(st);
    }
    before();
    if st.replay.worker.is_none() {
        flush_inline(st, g, true);
        if !gpu::is_lost() {
            crate::overlay::draw(&g.device, &g.queue, &frame.texture);
            g.queue.present(frame);
        }
        return;
    }
    if let Err(frame) = enqueue_present(st, release, Some(frame)) {
        flush_inline(st, g, true);
        if let Some(frame) = frame {
            if !gpu::is_lost() {
                crate::overlay::draw(&g.device, &g.queue, &frame.texture);
                g.queue.present(frame);
            }
        }
    }
}

fn join(st: &mut State, job: Job) -> Option<Vec<u32>> {
    let start = Instant::now();
    if let Err(job) = st.replay.send(job) {
        if let Job::Flush(packet, _) = *job {
            packet.restore(st);
            if let Some(g) = gpu::get() {
                flush_inline(st, g.as_ref(), false);
            }
        }
        return None;
    }
    if st.replay.present_in_flight {
        let Some(PresentReply { stats }) = st
            .replay
            .worker
            .as_ref()
            .and_then(|w| w.present_done.recv().ok())
        else {
            st.replay.failed();
            return None;
        };
        st.replay.present_in_flight = false;
        merge_stats(&mut st.stats, stats);
    }
    let Some(Reply { stats, clears }) = st.replay.worker.as_ref().and_then(|w| w.done.recv().ok())
    else {
        st.replay.failed();
        return None;
    };
    let wait = start.elapsed().as_nanos() as u64;
    st.stats.replay_wait_ns += wait;
    st.stats.submit_ns += wait;
    merge_stats(&mut st.stats, stats);
    Some(clears)
}

/// A timer turn that only queued an asynchronous observer has no canvas
/// to present. Its flush is already in the FIFO. Later commands, writes,
/// uploads or an acquired canvas still require the ordinary boundary.
pub(crate) fn frame_submitted(st: &State) -> bool {
    st.replay.progress == Progress::FlushQueued
        && !st.replay.present_in_flight
        && st.replay.sent_clears.is_empty()
        && st.replay.doomed.is_empty()
        && st.writes.ops.is_empty()
        && st.frame.is_none()
        && st.finished.is_empty()
        && !st.pending_uploads
        && st.timer.is_none()
        && st.canvases.iter().flatten().all(|c| c.current == 0)
}

/// Inspect the counters without making an observable queue submission.
pub(crate) fn snapshot(st: &mut State) {
    poll_present(st);
    if st.replay.progress == Progress::Idle {
        wait_present(st);
    } else {
        join(st, Job::Snapshot);
    }
}

/// An idle page can drop the whole scene without another submit. Let the
/// mirror release the corresponding handles after the host removes its views.
pub(crate) fn idle(st: &mut State) {
    if st.replay.worker.is_some() {
        let (changes, doomed) = (st.slab.changes(), mem::take(&mut st.replay.doomed));
        if !changes.is_empty() || !doomed.is_empty() {
            let _ = st.replay.send(Job::Resources(changes, doomed));
        }
    }
}

pub(crate) fn flush(st: &mut State) {
    let packet = Packet::take(st);
    let mut release = Vec::new();
    for c in st.canvases.iter().flatten() {
        if c.current != 0 && c.owned.as_ref().map(|o| o.0) != Some(c.current) {
            release.push(c.current);
            release.extend_from_slice(&c.direct_views);
        }
    }
    // A mid-frame flush can be followed by another use of the same texture.
    for &id in &release {
        st.slab.resend(id);
    }
    let clears = join(st, Job::Flush(packet, release));
    st.replay.progress = Progress::Idle;
    st.replay.sent_clears.clear();
    st.replay.drain_recycled();
    if st.writes.staging.capacity() == 0 {
        if let Some(buf) = st.replay.free_staging.pop() {
            st.writes.staging = buf;
        }
    }
    if st.writes.ops.capacity() == 0 {
        if let Some(ops) = st.replay.free_ops.pop() {
            st.writes.ops = ops;
        }
    }
    if st.command_words.capacity() == 0 {
        if let Some(words) = st.replay.free_words.pop() {
            st.command_words = words;
        }
    }
    if let Some(clears) = clears {
        for c in st.canvases.iter_mut().flatten() {
            c.pending_clear = clears.contains(&c.current);
        }
    }
}

struct CanvasHooks<'a> {
    canvases: &'a [Option<Canvas>],
    pending: &'a [u32],
    used: Vec<u32>,
    timer: Option<&'a mut crate::timing::Timer>,
    history: &'a mut crate::uploads::History,
}

impl cmd::Hooks for CanvasHooks<'_> {
    fn buffer_written(&mut self, id: u32) {
        self.history.forget(id);
    }

    fn profile(&mut self) -> Option<crate::timing::RenderProfile> {
        self.timer.as_ref()?.profile()
    }

    fn finish_profile(&mut self, pass: crate::timing::RenderProfile) {
        if let Some(timer) = self.timer.as_mut() {
            timer.finish_profile(pass);
        }
    }

    fn canvas_use(&mut self, texture: u32, load: bool) -> bool {
        let first = self.pending.contains(&texture)
            || self
                .canvases
                .iter()
                .flatten()
                .any(|c| c.current == texture && c.pending_clear);
        if first && !self.used.contains(&texture) {
            self.used.push(texture);
            return load;
        }
        false
    }
}

/// Whose clock the passes run against: the view that is being measured, else the profiler's.
fn clock<'a>(view: &'a mut Option<ViewScope>, timer: &'a mut Option<Timer>) -> Option<&'a mut Timer> {
    match view {
        Some(view) => Some(&mut view.timer),
        None => timer.as_mut(),
    }
}

/// Single-submit path: one encoder and validation scope per WebGPU submit.
fn encode(st: &mut State, device: &wgpu::Device, streams: &[Vec<u32>], pending: &mut Vec<u32>) {
    gpu::before_commands();
    let mut writes = st.frame.take();
    if !st.writes.ops.is_empty() {
        let enc = writes.get_or_insert_with(|| {
            device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") })
        });
        encode_writes_device(st, device, enc);
    }
    if let Some(enc) = writes {
        st.finished.push(enc.finish());
    }
    // its command buffers in an encoder of their own: an invalid one is dropped (and its error
    // reported), so it cannot fail the frame's other command buffers in the batched submit
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let State {
        slab,
        canvases,
        stats,
        finished,
        timer,
        view_scope,
        history,
        ..
    } = st;
    let mut timer = clock(view_scope, timer);
    let mut counts = cmd::Counts::default();
    let checkpoint = timer.as_ref().map_or(0, |t| t.checkpoint());
    let mut hooks = CanvasHooks {
        canvases,
        pending,
        used: Vec::new(),
        timer: timer.as_deref_mut(),
        history,
    };
    let mut decoded = Ok(());
    let mut bundles = mem::take(&mut slab.bundles);
    for words in streams {
        let cache = Some((device, &mut bundles));
        if let Err(e) = cmd::encode_stream(&mut enc, slab, words, &mut hooks, &mut counts, cache) {
            decoded = Err(e);
            break;
        }
    }
    let used = hooks.used;
    let cb = enc.finish();
    let invalid = pollster::block_on(scope.pop());
    if decoded.is_err() || invalid.is_some() {
        if let Some(timer) = timer {
            timer.rollback(checkpoint);
        }
    }
    match (decoded, invalid) {
        (Ok(()), None) => {
            slab.bundles = bundles;
            // An invalid submit must not consume a canvas's first-use clear.
            if !used.is_empty() {
                pending.retain(|id| !used.contains(id));
                for c in canvases.iter_mut().flatten() {
                    if used.contains(&c.current) {
                        c.pending_clear = false;
                    }
                }
            }
            #[cfg(feature = "native-raster")]
            stats.raster.add(counts.raster);
            finished.push(cb);
        }
        (Err(e), _) => gpu::validation(format!("GPUQueue.submit: {e}")),
        (Ok(()), Some(e)) => crate::gpu::sink_wgpu(e),
    }
    stats.passes += counts.passes as u64;
    stats.draws += counts.draws as u64;
    stats.vertices += counts.vertices;
    stats.indirect += counts.indirect as u64;
    stats.states += counts.states as u64;
    stats.bundle_draws += counts.bundle_draws as u64;
    stats.cached_draws += counts.cached_draws as u64;
    stats.bundle_builds += counts.bundle_builds as u64;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Sender;
    use std::time::Duration;

    fn page() -> (State, Receiver<Job>, Sender<Reply>, Sender<PresentReply>) {
        let mut st = State::default();
        let (jobs, rx) = mpsc::sync_channel(64);
        let (tx, done) = mpsc::channel();
        let (present_tx, present_done) = mpsc::channel();
        let (_rtx, recycled) = mpsc::sync_channel(64);
        let (_views, views) = mpsc::channel();
        st.replay.worker = Some(Worker {
            jobs,
            done,
            present_done,
            recycled,
            views,
            thread: None,
        });
        let mut canvas = Canvas::new(false, 1, 1);
        canvas.current = 17;
        canvas.pending_clear = true;
        st.canvases.push(Some(canvas));
        (st, rx, tx, present_tx)
    }

    #[test]
    fn a_packet_leaves_with_its_staging_memory_closed() {
        let (mut st, rx, _tx, _ptx) = page();
        let (dev, _queue) = wgpu::Device::noop(&Default::default());
        let mut frame = dev.create_command_encoder(&Default::default());
        st.writes.staging = vec![1, 2, 3, 4];
        st.writes.ops.push((42, 0, 0, 4));
        encode_writes_device(&mut st, &dev, &mut frame);
        st.frame = Some(frame);
        assert!(st.writes.belt_active);
        assert!(enqueue_one(&mut st, vec![7]).is_ok());
        assert!(!st.writes.belt_active);
        // The chunk that the worker holds is out of reach for the next write.
        let next = st.writes.belt.as_mut().unwrap().allocate(
            wgpu::BufferSize::new(4).unwrap(),
            wgpu::BufferSize::new(4).unwrap(),
        );
        assert_eq!(next.offset(), 0);
        assert!(matches!(rx.try_recv(), Ok(Job::SubmitOne(packet, _)) if packet.frame.is_some()));
    }

    #[test]
    fn rejected_submit_returns_the_unstarted_work_for_inline_encoding() {
        let (mut st, rx, _tx, _ptx) = page();
        drop(rx);
        st.writes.staging = vec![1, 2, 3, 4];
        st.writes.ops.push((42, 0, 0, 4));
        st.pending_uploads = true;
        let mut streams = vec![vec![123]];
        let (queued, error) = gpu::capture(|| enqueue(&mut st, &mut streams));
        assert!(!queued && error.is_some());
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_submits, 0);
        assert_eq!(streams, [vec![123]]);
        assert_eq!(st.writes.staging, [1, 2, 3, 4]);
        assert_eq!(st.writes.ops, [(42, 0, 0, 4)]);
        assert!(st.pending_uploads);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_submit_one_returns_words_and_packet() {
        let (mut st, rx, _tx, _ptx) = page();
        drop(rx);
        st.writes.staging = vec![1, 2, 3, 4];
        st.writes.ops.push((42, 0, 0, 4));
        st.pending_uploads = true;
        let (result, error) = gpu::capture(|| enqueue_one(&mut st, vec![7, 8, 9]));
        assert!(error.is_some());
        assert_eq!(result, Err(vec![7, 8, 9]));
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_submits, 0);
        assert_eq!(st.writes.staging, [1, 2, 3, 4]);
        assert_eq!(st.writes.ops, [(42, 0, 0, 4)]);
        assert!(st.pending_uploads);
    }

    #[test]
    fn callbacks_queue_in_order_without_an_ack_or_a_second_clear() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut vec![vec![1]]));
        st.writes.staging = vec![4; 4];
        st.writes.ops.push((1, 0, 0, 4));
        assert!(enqueue_callback(&mut st, Box::new(|_, _| {})).is_ok());
        assert!(enqueue(&mut st, &mut vec![vec![2]]));
        assert!(st.replay.pending());
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
        assert_eq!((st.stats.async_callbacks, st.stats.replay_wait_ns), (1, 0));
        let Job::Submit(before, a) = rx.try_recv().unwrap() else {
            panic!()
        };
        let Job::AfterSubmit(packet, _) = rx.try_recv().unwrap() else {
            panic!()
        };
        let Job::Submit(after, b) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!((a, b), (vec![vec![1]], vec![vec![2]]));
        assert_eq!(before.clears, [17]);
        assert!(packet.clears.is_empty() && after.clears.is_empty());
        assert_eq!(packet.staging, [4; 4]);
        assert!(before.ops.is_empty() && after.ops.is_empty());
    }

    #[test]
    fn only_an_already_submitted_offscreen_turn_can_skip_the_join() {
        let (mut st, _rx, _tx, _ptx) = page();
        st.canvases.clear();
        assert!(enqueue(&mut st, &mut Vec::new()));
        assert!(!frame_submitted(&st));
        assert!(enqueue_callback(&mut st, Box::new(|_, _| {})).is_ok());
        assert!(frame_submitted(&st));
        st.replay.present_in_flight = true;
        assert!(!frame_submitted(&st));
        st.replay.present_in_flight = false;
        st.pending_uploads = true;
        assert!(!frame_submitted(&st));
        st.pending_uploads = false;
        st.writes.ops.push((2, 0, 0, 4));
        assert!(!frame_submitted(&st));
        st.writes.ops.clear();
        let mut canvas = Canvas::new(false, 1, 1);
        canvas.current = 8;
        st.canvases.push(Some(canvas));
        assert!(!frame_submitted(&st));
        st.canvases.clear();
        assert!(enqueue(&mut st, &mut Vec::new()));
        assert!(!frame_submitted(&st));
    }

    #[test]
    fn rejected_callback_returns_the_registration_and_its_writes() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut Vec::new()));
        drop(rx);
        st.writes.staging = vec![5; 4];
        st.writes.ops.push((2, 0, 0, 4));
        let (result, error) = gpu::capture(|| enqueue_callback(&mut st, Box::new(|_, _| {})));
        assert!(result.is_err() && error.is_some());
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_callbacks, 0);
        assert_eq!(st.writes.staging, [5; 4]);
        assert_eq!(st.writes.ops, [(2, 0, 0, 4)]);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_flush_preserves_both_old_and_new_canvas_state() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut Vec::new()));
        drop(rx);
        // Another canvas acquired its target between submit and flush.
        for (id, pending) in [(18, true), (19, false)] {
            let mut canvas = Canvas::new(false, 1, 1);
            canvas.current = id;
            canvas.pending_clear = pending;
            st.canvases.push(Some(canvas));
        }
        let (_, error) = gpu::capture(|| flush(&mut st));
        assert!(error.is_some());
        let pending: Vec<_> = st
            .canvases
            .iter()
            .flatten()
            .map(|c| c.pending_clear)
            .collect();
        assert_eq!(pending, [true, true, false]);
    }

    #[test]
    fn interrupted_flush_keeps_unconfirmed_clears() {
        let (mut st, rx, tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut vec![vec![123]]));
        // The worker accepted the commands but stopped before replying.
        drop(tx);
        let (_, error) = gpu::capture(|| flush(&mut st));
        assert!(error.is_some());
        assert!(matches!(rx.recv(), Ok(Job::Submit(..))));
        assert!(matches!(rx.recv(), Ok(Job::Flush(..))));
        assert!(!st.replay.pending());
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn only_flush_acknowledges_a_clear_once_per_batch() {
        let (mut st, rx, tx, _ptx) = page();
        for expected in [vec![17], vec![]] {
            assert!(enqueue(&mut st, &mut Vec::new()));
            let Ok(Job::Submit(packet, _)) = rx.recv() else {
                panic!()
            };
            assert_eq!(packet.clears, expected);
        }
        let acknowledge = || {
            tx.send(Reply {
                stats: Stats::default(),
                clears: vec![],
            })
            .unwrap()
        };
        acknowledge();
        snapshot(&mut st);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
        acknowledge();
        flush(&mut st);
        assert!(!st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn async_present_and_poll_present_drain_reply_and_merge_stats() {
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_one(&mut st, vec![10, 20]).is_ok());
        assert!(enqueue_present(&mut st, vec![17, 18], None).is_ok());
        assert!(st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Idle);
        assert!(st.replay.pending());
        assert!(st.replay.sent_clears.is_empty());

        let Job::SubmitOne(sub_pkt, words) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(sub_pkt.clears, [17]);
        assert_eq!(words, [10, 20]);
        let Job::Present(pres_pkt, release, frame) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert!(pres_pkt.clears.is_empty());
        assert_eq!(release, [17, 18]);
        assert!(frame.is_none());

        // Non-blocking poll leaves present_in_flight set while reply is pending.
        poll_present(&mut st);
        assert!(st.replay.present_in_flight);
        assert!(st.replay.pending());

        ptx.send(PresentReply {
            stats: Stats {
                draws: 7,
                submits: 1,
                replay_ns: 500,
                write_ns: 100,
                submit_ns: 200,
                ..Stats::default()
            },
        })
        .unwrap();
        poll_present(&mut st);
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.draws, 7);
        assert_eq!(st.stats.submits, 1);
        assert_eq!(st.stats.replay_ns, 500);
        assert_eq!(st.stats.replay_stage_ns, 100);
        assert_eq!(st.stats.replay_queue_ns, 200);
        assert_eq!(st.stats.replay_wait_ns, 0);
    }

    #[test]
    fn timed_out_present_preserves_the_reply_and_following_work() {
        let (mut st, _rx, _tx, ptx) = page();
        assert!(enqueue_present(&mut st, vec![], None).is_ok());
        assert!(enqueue_one(&mut st, vec![1]).is_ok());
        assert!(!wait_present_for(&mut st, Some(Duration::from_millis(1))));
        assert!(st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);
        ptx.send(PresentReply {
            stats: Stats { draws: 3, ..Stats::default() },
        }).unwrap();
        assert!(wait_present_for(&mut st, Some(Duration::ZERO)));
        assert!(!st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);
        wait_present(&mut st);
        assert_eq!(st.stats.draws, 3);
    }

    #[test]
    fn wait_present_with_next_frame_submit_one_queued_behind_present() {
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_one(&mut st, vec![1]).is_ok());
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        // Frame N+1 enqueues work behind Frame N's Job::Present.
        assert!(enqueue_one(&mut st, vec![2, 3]).is_ok());
        assert!(st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);

        assert!(matches!(rx.try_recv(), Ok(Job::SubmitOne(_, w)) if w == [1]));
        assert!(matches!(rx.try_recv(), Ok(Job::Present(_, r, None)) if r == [17]));
        assert!(matches!(rx.try_recv(), Ok(Job::SubmitOne(_, w)) if w == [2, 3]));

        // Fast path: reply already queued records 0 wait.
        ptx.send(PresentReply {
            stats: Stats {
                draws: 3,
                ..Stats::default()
            },
        })
        .unwrap();
        wait_present(&mut st);
        assert!(!st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);
        assert!(st.replay.pending());
        assert_eq!(st.stats.draws, 3);
        assert_eq!(st.stats.replay_wait_ns, 0);

        // Blocking path: reply arrives after try_recv sees Empty and records wait time.
        assert!(enqueue_present(&mut st, vec![19], None).is_ok());
        assert!(matches!(rx.try_recv(), Ok(Job::Present(_, r, None)) if r == [19]));
        let sender = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            ptx.send(PresentReply {
                stats: Stats {
                    draws: 5,
                    ..Stats::default()
                },
            })
            .unwrap();
        });
        wait_present(&mut st);
        sender.join().unwrap();
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.draws, 8);
        assert!(st.stats.replay_wait_ns > 0);
        assert!(st.stats.submit_ns >= st.stats.replay_wait_ns);
    }

    #[test]
    fn flush_and_snapshot_drain_present_and_done_replies_in_order() {
        // 1. snapshot() while Idle + present_in_flight drains present_done without Job::Snapshot.
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        assert!(matches!(rx.try_recv(), Ok(Job::Present(..))));
        ptx.send(PresentReply {
            stats: Stats {
                draws: 4,
                ..Stats::default()
            },
        })
        .unwrap();
        snapshot(&mut st);
        assert!(rx.try_recv().is_err());
        assert!(!st.replay.present_in_flight);
        assert_eq!(st.stats.draws, 4);

        // 2. flush() with present_in_flight + Frame N+1 SubmitOne drains present_done before done.
        let (mut st, rx, tx, ptx) = page();
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        assert!(enqueue_one(&mut st, vec![9]).is_ok());
        let worker = thread::spawn(move || {
            assert!(matches!(rx.recv(), Ok(Job::Present(..))));
            assert!(matches!(rx.recv(), Ok(Job::SubmitOne(..))));
            assert!(matches!(rx.recv(), Ok(Job::Flush(..))));
            ptx.send(PresentReply {
                stats: Stats {
                    passes: 2,
                    ..Stats::default()
                },
            })
            .unwrap();
            tx.send(Reply {
                stats: Stats {
                    passes: 5,
                    ..Stats::default()
                },
                clears: vec![],
            })
            .unwrap();
        });
        flush(&mut st);
        worker.join().unwrap();
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.passes, 7);
        assert!(!st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_present_restores_packet_and_marks_worker_failed() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue_one(&mut st, vec![1]).is_ok());
        drop(rx);
        st.writes.staging = vec![9, 8, 7, 6];
        st.writes.ops.push((3, 0, 0, 4));
        st.pending_uploads = true;
        let (result, error) = gpu::capture(|| enqueue_present(&mut st, vec![17], None));
        assert!(result.is_err() && error.is_some());
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.writes.staging, [9, 8, 7, 6]);
        assert_eq!(st.writes.ops, [(3, 0, 0, 4)]);
        assert!(st.pending_uploads);
    }

    fn make_buffer(device: &wgpu::Device, size: u64, usage: wgpu::BufferUsages) -> crate::res::Res {
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size,
            usage,
            mapped_at_creation: false,
        });
        crate::res::Res::Buffer(crate::res::BufferRes {
            buf,
            size,
            usage,
            map: crate::res::MapState::Unmapped,
            map_range: 0..0,
            map_write: false,
            map_token: 0.0,
            destroyed: false,
            arguments: None,
        })
    }

    fn make_canvas_tex_and_view(
        device: &wgpu::Device,
        slab: &mut crate::res::Slab,
    ) -> (u32, u32) {
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let size = wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        };
        let usage = wgpu::TextureUsages::RENDER_ATTACHMENT;
        let tex = device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        let tex_id = slab.insert(crate::res::Res::Texture(crate::res::TextureRes {
            tex,
            format,
            size,
            mips: 1,
            samples: 1,
            dimension: wgpu::TextureDimension::D2,
            usage,
            canvas: true,
        }));
        let view_id = slab.insert(crate::res::Res::View(crate::res::ViewRes {
            view,
            texture: tex_id,
            base_mip: 0,
            format,
        }));
        (tex_id, view_id)
    }

    fn compute_pass_stream() -> Vec<u32> {
        vec![
            cmd::op::BEGIN_COMPUTE_PASS,
            0,
            cmd::NONE,
            cmd::NONE,
            cmd::op::END_PASS,
        ]
    }

    fn render_pass_stream(view_id: u32) -> Vec<u32> {
        vec![
            cmd::op::BEGIN_RENDER_PASS,
            1, // 1 color attachment
            view_id,
            cmd::NONE, // no slice of a 3D texture
            0, // no resolve target
            0, // loadOp = load
            0, // storeOp = store
            0,
            0,
            0,
            0, // clear rgba = 0
            0, // no depthStencil
            0, // no occlusionQuerySet
            0, // no timestampWrites
            cmd::NONE,
            cmd::NONE,
            cmd::op::END_PASS,
        ]
    }

    fn empty_packet() -> Packet {
        Packet {
            doomed: Vec::new(),
            changes: Vec::new(),
            staging: Vec::new(),
            ops: Vec::new(),
            frame: None,
            finished: Vec::new(),
            uploads: false,
            clears: Vec::new(),
        }
    }

    #[test]
    fn coalesced_submits_share_one_command_buffer_and_recycle() {
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut producer = State::default();
        let buf_id = producer.slab.insert(make_buffer(
            &device,
            64,
            wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
        ));
        let (tex_id, view_id) = make_canvas_tex_and_view(&device, &mut producer.slab);

        let mut worker_st = State::default();
        let mut clears = Vec::new();
        let mut batch: Option<BatchEncoder> = None;
        let (recycle_tx, recycled) = mpsc::sync_channel(128);

        // Submit 1: carries initial slab changes, pending clear, writeBuffer, and a compute pass.
        let mut p1 = empty_packet();
        p1.changes = producer.slab.changes();
        p1.staging = vec![1, 2, 3, 4];
        p1.ops = vec![(buf_id, 0, 0, 4)];
        p1.clears = vec![tex_id];
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p1,
            SavedStreams::One(compute_pass_stream()),
            &mut clears,
            &recycle_tx,
        );
        assert!(batch.is_some());
        assert!(worker_st.finished.is_empty());
        // Clear is not consumed until the batch finishes cleanly.
        assert_eq!(clears, [tex_id]);

        // Submit 2: uses canvas texture and writes buffer; coalesced into the SAME batch encoder.
        let mut p2 = empty_packet();
        p2.staging = vec![5, 6, 7, 8];
        p2.ops = vec![(buf_id, 4, 0, 4)];
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p2,
            SavedStreams::One(render_pass_stream(view_id)),
            &mut clears,
            &recycle_tx,
        );

        // Submit 3: another render pass on the same canvas in the SAME batch.
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            empty_packet(),
            SavedStreams::One(render_pass_stream(view_id)),
            &mut clears,
            &recycle_tx,
        );
        assert!(worker_st.finished.is_empty());
        assert_eq!(clears, [tex_id]);

        // Finish batch: all 3 submits produce ONE CommandBuffer, consume clear once, recycle all 3.
        flush_batch(&mut batch, &mut worker_st, &device, &mut clears, &recycle_tx);
        assert!(batch.is_none());
        assert_eq!(worker_st.finished.len(), 1);
        assert!(clears.is_empty());
        assert_eq!(worker_st.stats.passes, 3);
        assert_eq!(worker_st.stats.upload_ops, 2);
        assert_eq!(worker_st.stats.upload_bytes, 8);

        let mut recycled_words = 0;
        let mut recycled_staging = 0;
        while let Ok(r) = recycled.try_recv() {
            if r.words.capacity() > 0 {
                assert!(r.words.is_empty());
                recycled_words += 1;
            }
            if r.staging.capacity() > 0 {
                assert!(r.staging.is_empty());
                recycled_staging += 1;
            }
        }
        assert_eq!(recycled_words, 3);
        assert_eq!(recycled_staging, 2);
    }

    #[test]
    fn intervening_frame_flushes_open_batch_in_order() {
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut worker_st = State::default();
        let mut clears = Vec::new();
        let mut batch: Option<BatchEncoder> = None;
        let (recycle_tx, _recycled) = mpsc::sync_channel(128);

        // Submits 1 & 2 coalesce into batch A.
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            empty_packet(),
            SavedStreams::One(compute_pass_stream()),
            &mut clears,
            &recycle_tx,
        );
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            empty_packet(),
            SavedStreams::One(compute_pass_stream()),
            &mut clears,
            &recycle_tx,
        );
        assert_eq!(worker_st.finished.len(), 0);

        // Submit 3 arrives with a pre-encoded `packet.frame` (e.g. ray::build):
        // batch A must finish first (1 cb), then `packet.frame` (1 cb), then submit 3 opens batch B.
        let mut p3 = empty_packet();
        p3.frame = Some(device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ray-build"),
        }));
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p3,
            SavedStreams::One(compute_pass_stream()),
            &mut clears,
            &recycle_tx,
        );
        assert_eq!(worker_st.finished.len(), 2);
        assert_eq!(worker_st.stats.passes, 2);
        assert!(batch.is_some());

        // Submit 4 coalesces into batch B; finishing adds 1 more cb (total 3, 4 passes).
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            empty_packet(),
            SavedStreams::One(compute_pass_stream()),
            &mut clears,
            &recycle_tx,
        );
        flush_batch(&mut batch, &mut worker_st, &device, &mut clears, &recycle_tx);
        assert_eq!(worker_st.finished.len(), 3);
        assert_eq!(worker_st.stats.passes, 4);
    }

    #[test]
    fn live_slab_change_flushes_open_batch_before_applying() {
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut producer = State::default();
        let b1 = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        ));
        let b2 = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        ));

        let mut worker_st = State::default();
        let mut clears = Vec::new();
        let mut batch: Option<BatchEncoder> = None;
        let (recycle_tx, _recycled) = mpsc::sync_channel(128);

        // Submit 1 uses b1 -> b2.
        let mut p1 = empty_packet();
        p1.changes = producer.slab.changes();
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p1,
            SavedStreams::One(vec![cmd::op::COPY_B2B, b1, 0, b2, 0, 16]),
            &mut clears,
            &recycle_tx,
        );
        assert_eq!(worker_st.finished.len(), 0);

        // Producer creates a brand-new buffer b3 (pure addition -> does NOT flush open batch).
        let b3 = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        ));
        let mut p2 = empty_packet();
        p2.changes = producer.slab.changes();
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p2,
            SavedStreams::One(vec![cmd::op::COPY_B2B, b2, 0, b3, 0, 16]),
            &mut clears,
            &recycle_tx,
        );
        assert_eq!(worker_st.finished.len(), 0);

        // Producer removes live buffer b1 (live modification -> MUST flush open batch first).
        producer.slab.remove(b1);
        let mut p3 = empty_packet();
        p3.changes = producer.slab.changes();
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p3,
            SavedStreams::One(vec![cmd::op::COPY_B2B, b2, 0, b3, 0, 16]),
            &mut clears,
            &recycle_tx,
        );
        assert_eq!(worker_st.finished.len(), 1);
        flush_batch(&mut batch, &mut worker_st, &device, &mut clears, &recycle_tx);
        assert_eq!(worker_st.finished.len(), 2);
    }

    #[test]
    fn decode_error_in_coalesced_batch_falls_back_per_submit() {
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut producer = State::default();
        let buf_id = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
        ));
        let (tex_id, view_id) = make_canvas_tex_and_view(&device, &mut producer.slab);

        let mut worker_st = State::default();
        let mut clears = Vec::new();
        let mut batch: Option<BatchEncoder> = None;
        let (recycle_tx, recycled) = mpsc::sync_channel(128);

        // Submit 1: valid write + canvas render pass.
        let mut p1 = empty_packet();
        p1.changes = producer.slab.changes();
        p1.staging = vec![1, 2, 3, 4];
        p1.ops = vec![(buf_id, 0, 0, 4)];
        p1.clears = vec![tex_id];
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p1,
            SavedStreams::One(render_pass_stream(view_id)),
            &mut clears,
            &recycle_tx,
        );

        // Submit 2: valid write + invalid command stream (unknown buffer id -> decode error).
        let mut p2 = empty_packet();
        p2.staging = vec![5, 6, 7, 8];
        p2.ops = vec![(buf_id, 4, 0, 4)];
        let (_, err) = gpu::capture(|| {
            handle_submit(
                &mut batch,
                &mut worker_st,
                &device,
                p2,
                SavedStreams::One(vec![cmd::op::COPY_B2B, 99999, 0, buf_id, 0, 4]),
                &mut clears,
                &recycle_tx,
            );
        });
        assert!(err.is_some(), "decode error must be reported");
        assert!(batch.is_none());
        // Fallback replayed:
        // - Submit 1 writes (1 cb) + Submit 1 valid render pass (1 cb)
        // - Submit 2 writes (1 cb) + Submit 2 invalid stream dropped (0 cb)
        assert_eq!(worker_st.finished.len(), 3);
        assert!(clears.is_empty(), "valid submit 1 must consume canvas clear");
        assert_eq!(worker_st.stats.passes, 1);
        // Upload counters must NOT be double-counted on fallback!
        assert_eq!(worker_st.stats.upload_ops, 2);
        assert_eq!(worker_st.stats.upload_bytes, 8);
        // Both submits' word buffers were recycled.
        let mut recycled_words = 0;
        while let Ok(r) = recycled.try_recv() {
            if r.words.capacity() > 0 {
                recycled_words += 1;
            }
        }
        assert_eq!(recycled_words, 2);
    }

    #[test]
    fn validation_error_in_coalesced_batch_falls_back_per_submit() {
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut producer = State::default();
        let src_ok = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        ));
        // Missing COPY_SRC usage: passes cmd::encode_stream decode, fails wgpu validation!
        let src_no_copy = producer.slab.insert(make_buffer(
            &device,
            32,
            wgpu::BufferUsages::COPY_DST,
        ));
        let (tex_id, view_id) = make_canvas_tex_and_view(&device, &mut producer.slab);

        let mut worker_st = State::default();
        let mut clears = Vec::new();
        let mut batch: Option<BatchEncoder> = None;
        let (recycle_tx, recycled) = mpsc::sync_channel(128);

        // Submit 1: INVALID (uses canvas view AND invalid copy_b2b -> must NOT consume clear).
        let mut p1 = empty_packet();
        p1.changes = producer.slab.changes();
        p1.clears = vec![tex_id];
        let mut bad_stream = render_pass_stream(view_id);
        bad_stream.extend_from_slice(&[cmd::op::COPY_B2B, src_no_copy, 0, src_ok, 0, 16]);
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p1,
            SavedStreams::One(bad_stream),
            &mut clears,
            &recycle_tx,
        );

        // Submit 2: VALID write + valid render pass on the same canvas (MUST consume clear).
        let mut p2 = empty_packet();
        p2.staging = vec![9, 10, 11, 12];
        p2.ops = vec![(src_ok, 0, 0, 4)];
        handle_submit(
            &mut batch,
            &mut worker_st,
            &device,
            p2,
            SavedStreams::One(render_pass_stream(view_id)),
            &mut clears,
            &recycle_tx,
        );

        // Finishing the batch catches wgpu validation failure and replays each submit individually.
        let (_, err) = gpu::capture(|| {
            flush_batch(&mut batch, &mut worker_st, &device, &mut clears, &recycle_tx);
        });
        assert!(err.is_some(), "validation error from submit 1 must be reported");
        // Submit 1 dropped (0 cb); Submit 2 writes (1 cb) + Submit 2 valid render pass (1 cb).
        assert_eq!(worker_st.finished.len(), 2);
        assert!(clears.is_empty(), "valid submit 2 must consume canvas clear");
        assert_eq!(worker_st.stats.upload_ops, 1);
        assert_eq!(worker_st.stats.upload_bytes, 4);
        let mut recycled_words = 0;
        while let Ok(r) = recycled.try_recv() {
            if r.words.capacity() > 0 {
                recycled_words += 1;
            }
        }
        assert_eq!(recycled_words, 2);
    }
}


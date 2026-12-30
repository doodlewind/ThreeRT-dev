//! Threads that compile the page's pipelines and the shaders of its ray scenes.
//! Only owned specifications and wgpu handles cross the thread boundary. The page resolves input IDs before.
//!
//! What the page creates at once ([`Compiler::later`]) it has at once. Whoever needs such a pipeline first waits for it,
//! or compiles it if no thread has begun. What the page asked for ahead of time ([`Compiler::enqueue`]) comes after
//! those, and it inserts the results into its own slab on the next poll.

use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use crate::desc::{ComputePipelineSpec, PipelineInputs, RenderPipelineSpec};
use crate::gpu::{self, ErrKind};
use crate::res::{ComputeRes, RenderRes, Res, ShaderRes, Slab};
use crate::shader::ShaderSpec;

/// The big programs of a ray scene take most of a start, and hundreds of megabytes each while they compile.
/// A phone has less room for that.
fn threads() -> usize {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return 2;
    }
    thread::available_parallelism().map_or(4, |n| n.get() / 2).clamp(2, 6)
}

/// Something that may still be compiling.
pub struct Later<T> {
    made: OnceLock<Result<T, String>>,
    /// Until a thread has begun.
    make: Mutex<Option<Box<dyn FnOnce() -> Result<T, String> + Send>>>,
    /// How long those that needed something of this page have waited, in nanoseconds.
    waited: Arc<AtomicU64>,
}

impl<T> Later<T> {
    pub fn ready(made: T) -> Arc<Self> {
        Arc::new(Self { made: Ok(made).into(), make: Mutex::default(), waited: Arc::default() })
    }

    fn begin(&self) {
        let make = lock(&self.make).take();
        if let Some(make) = make {
            let _ = self.made.set(make());
        }
    }

    pub fn get(&self) -> Result<&T, String> {
        if self.made.get().is_none() {
            let start = Instant::now();
            self.begin();
            self.made.wait();
            self.waited.fetch_add(start.elapsed().as_nanos() as u64, Ordering::Relaxed);
        }
        self.made.wait().as_ref().map_err(Clone::clone)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

type Job = Box<dyn FnOnce() + Send>;

#[derive(Default)]
struct Jobs {
    /// A picture may be waiting for them already.
    needed: VecDeque<Job>,
    early: VecDeque<Job>,
    closed: bool,
}

#[derive(Default)]
struct Queue {
    jobs: Mutex<Jobs>,
    changed: Condvar,
}

impl Queue {
    fn add(&self, job: Job, needed: bool) {
        let mut jobs = lock(&self.jobs);
        if needed { &mut jobs.needed } else { &mut jobs.early }.push_back(job);
        self.changed.notify_one();
    }

    /// `None` once the page is gone.
    fn next(&self) -> Option<Job> {
        let mut jobs = lock(&self.jobs);
        loop {
            if jobs.closed {
                return None;
            }
            if let Some(job) = jobs.needed.pop_front().or_else(|| jobs.early.pop_front()) {
                return Some(job);
            }
            jobs = self.changed.wait(jobs).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn close(&self) {
        let mut jobs = lock(&self.jobs);
        let left = std::mem::replace(&mut *jobs, Jobs { closed: true, ..Jobs::default() });
        drop(jobs);
        drop(left);
        self.changed.notify_all();
    }
}

struct Outcome<T> {
    made: Result<T, String>,
    error: Option<(ErrKind, String)>,
    elapsed_ns: u64,
}

fn compile<T>(device: &wgpu::Device, make: impl FnOnce() -> Result<T, String>) -> Outcome<T> {
    // wgpu 31 with std scopes native errors to this thread. The JS
    // page's error scopes may be open while a job is running.
    let start = Instant::now();
    let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
    let oom = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
    let made = catch_unwind(AssertUnwindSafe(make));
    let oom = pollster::block_on(oom.pop());
    let internal = pollster::block_on(internal.pop());
    let validation = pollster::block_on(validation.pop());
    let mut error = oom.or(internal).or(validation).map(gpu::describe);
    let made = made.unwrap_or_else(|_| {
        let message = "GPU compilation failed".to_string();
        error = Some((ErrKind::Internal, message.clone()));
        Err(message)
    });
    if let (Err(message), None) = (&made, &error) {
        error = Some((ErrKind::Validation, message.clone()));
    }
    Outcome { made, error, elapsed_ns: start.elapsed().as_nanos() as u64 }
}

pub(crate) enum Spec {
    Shader(ShaderSpec),
    Compute(ComputePipelineSpec),
    Render(RenderPipelineSpec),
}

enum Work {
    Shader(ShaderSpec),
    Compute(ComputePipelineSpec, PipelineInputs),
    Render(RenderPipelineSpec, PipelineInputs),
}

impl Work {
    fn build(self, device: &wgpu::Device, cache: Option<&wgpu::PipelineCache>) -> Result<Compiled, String> {
        match self {
            Self::Shader(spec) => {
                let (shader, error) = spec.build(device);
                match error {
                    Some((e, message)) => Err(format!("{e}\n{message}")),
                    None => Ok(Compiled::Shader(shader)),
                }
            }
            Self::Render(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Render(RenderRes {
                    pipeline: Later::ready(pipeline),
                    label: spec.label.as_deref().map(Into::into),
                })
            }),
            Self::Compute(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Compute(ComputeRes {
                    pipeline: Later::ready(pipeline),
                    label: spec.label,
                })
            }),
        }
    }
}

pub(crate) enum Compiled {
    Shader(ShaderRes),
    Render(RenderRes),
    Compute(ComputeRes),
}

impl Compiled {
    pub fn resource(self) -> Res {
        match self {
            Self::Shader(s) => Res::Shader(s),
            Self::Render(p) => Res::RenderPipeline(p),
            Self::Compute(p) => Res::ComputePipeline(p),
        }
    }
}

pub(crate) struct Finished {
    pub token: f64,
    pub shader: bool,
    pub elapsed_ns: u64,
    pub result: Result<Compiled, (String, &'static str)>,
}

/// A pipeline that the page had before it was made.
struct Made {
    scopes: gpu::Late,
    error: Option<(ErrKind, String)>,
}

pub(crate) struct Compiler {
    device: wgpu::Device,
    queue: Arc<Queue>,
    workers: Vec<JoinHandle<()>>,
    finished: (Sender<Finished>, Receiver<Finished>),
    made: (Sender<Made>, Receiver<Made>),
    waited: Arc<AtomicU64>,
}

impl Compiler {
    pub fn new(device: wgpu::Device) -> Self {
        let queue = Arc::<Queue>::default();
        let workers = (0..threads())
            .map_while(|_| {
                let queue = queue.clone();
                thread::Builder::new()
                    .name("WebGPU pipeline compiler".into())
                    .spawn(move || {
                        while let Some(job) = queue.next() {
                            job();
                        }
                    })
                    .ok()
            })
            .collect();
        Self { device, queue, workers, finished: mpsc::channel(), made: mpsc::channel(), waited: Arc::default() }
    }

    /// `make` runs on the first thread that is free or needs its result. The page hears of its errors in
    /// [`Self::settle`], in the error scopes that are open now.
    pub fn later<T: Send + Sync + 'static>(
        &self,
        make: impl FnOnce(&wgpu::Device) -> Result<T, String> + Send + 'static,
    ) -> Arc<Later<T>> {
        let (device, made, scopes) = (self.device.clone(), self.made.0.clone(), gpu::late());
        let later = Arc::new(Later {
            made: OnceLock::new(),
            make: Mutex::new(Some(Box::new(move || {
                let done = compile(&device, || make(&device));
                // Before anybody can use it.
                let _ = made.send(Made { scopes, error: done.error });
                done.made
            }))),
            waited: self.waited.clone(),
        });
        if self.workers.is_empty() {
            later.begin();
        } else {
            let queued = later.clone();
            self.queue.add(Box::new(move || queued.begin()), true);
        }
        later
    }

    pub fn enqueue(
        &self,
        token: f64,
        spec: Spec,
        slab: &Slab,
        cache: Option<&wgpu::PipelineCache>,
    ) -> Result<(), String> {
        if self.workers.is_empty() {
            return Err("Pipeline compiler is unavailable".into());
        }
        let work = match spec {
            Spec::Shader(spec) => Work::Shader(spec),
            Spec::Compute(spec) => {
                let inputs = spec.resolve(slab)?;
                Work::Compute(spec, inputs)
            }
            Spec::Render(spec) => {
                let inputs = spec.resolve(slab)?;
                Work::Render(spec, inputs)
            }
        };
        let (device, cache, finished) = (self.device.clone(), cache.cloned(), self.finished.0.clone());
        let job = move || {
            let shader = matches!(work, Work::Shader(_));
            let done = compile(&device, || work.build(&device, cache.as_ref()));
            let result = match done.error {
                Some((ErrKind::Validation, message)) => Err((message, "validation")),
                Some((_, message)) => Err((message, "internal")),
                None => done.made.map_err(|message| (message, "validation")),
            };
            // The owning page may have been released.
            let _ = finished.send(Finished { token, shader, elapsed_ns: done.elapsed_ns, result });
        };
        self.queue.add(Box::new(job), false);
        Ok(())
    }

    pub fn take(&self) -> impl Iterator<Item = Finished> + '_ {
        self.finished.1.try_iter()
    }

    /// Tells the page's error scopes and counters of what was made since the last time. `wait`: for one more at least.
    pub fn settle(&self, stats: &mut crate::Stats, wait: bool) {
        let first = if wait { self.made.1.recv().ok() } else { None };
        for made in first.into_iter().chain(self.made.1.try_iter()) {
            stats.pipelines += 1;
            // A pipeline the driver could not build is an internal error (wgpu-hal reports the Adreno 740's
            // VK_ERROR_UNKNOWN as a linkage failure). three.js watches only validation scopes around
            // createRenderPipeline and keeps drawing with a pipeline it did not see fail, which fails every later
            // command buffer: report it as a validation error, so three.js marks the pipeline failed and skips that
            // material's draws.
            let error = made.error.map(|(kind, message)| match kind {
                ErrKind::Internal => (ErrKind::Validation, message),
                _ => (kind, message),
            });
            gpu::settle(made.scopes, error);
        }
        stats.pipeline_ns += self.waited.swap(0, Ordering::Relaxed);
    }
}

impl Drop for Compiler {
    fn drop(&mut self) {
        // No job may settle in another page, even if its resource IDs happen to match. The channels end with this one.
        self.queue.close();
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Stats;
    use std::time::Duration;

    fn fixture() -> (wgpu::Device, Slab, u32) {
        let (device, _) = wgpu::Device::noop(&Default::default());
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("pipeline fixture"),
            source: wgpu::ShaderSource::Wgsl("@compute @workgroup_size(1) fn main() {}".into()),
        });
        let mut slab = Slab::default();
        let id = slab.insert(Res::Shader(ShaderRes { module }));
        (device, slab, id)
    }

    fn compute(id: u32, entry: &str) -> ComputePipelineSpec {
        let json = serde_json::json!({"layout":"auto","compute":{"module":id,"entryPoint":entry}});
        crate::desc::compute_pipeline(&json).unwrap()
    }
    fn spec(id: u32, entry: &str) -> Spec {
        Spec::Compute(compute(id, entry))
    }
    fn shader(code: &str) -> Spec {
        Spec::Shader(ShaderSpec { label: Some("test".into()), code: code.into() })
    }

    impl Compiler {
        /// The next `n`, in the order of their tokens.
        fn receive(&self, n: usize) -> Vec<Finished> {
            let mut all: Vec<_> = (0..n).map(|_| self.finished.1.recv_timeout(Duration::from_secs(10)).unwrap()).collect();
            all.sort_by(|a, b| a.token.total_cmp(&b.token));
            all
        }

        /// Keeps all its threads until the sender is dropped.
        fn occupy(&self) -> Sender<()> {
            let (free, wait) = mpsc::channel::<()>();
            let (wait, (begun, count)) = (Arc::new(Mutex::new(wait)), mpsc::channel());
            for _ in &self.workers {
                let (wait, begun) = (wait.clone(), begun.clone());
                self.queue.add(Box::new(move || { let _ = begun.send(()); let _ = lock(&wait).recv(); }), true);
            }
            for _ in &self.workers {
                count.recv_timeout(Duration::from_secs(10)).unwrap();
            }
            free
        }
    }

    #[test]
    fn async_pipelines_retain_inputs_and_isolate_error_scopes() {
        let (device, slab, id) = fixture();
        let compiler = Compiler::new(device.clone());
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        compiler.enqueue(1., spec(id, "bad"), &slab, None).unwrap();
        compiler.enqueue(2., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let done = compiler.receive(2);
        assert_eq!(done[0].token, 1.);
        assert!(matches!(done[0].result, Err((_, "validation"))));
        assert_eq!(done[1].token, 2.);
        assert!(matches!(done[1].result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
        assert!(compiler.enqueue(3., spec(id, "main"), &Slab::default(), None).is_err());
    }

    #[test]
    fn shader_jobs_report_validation_and_return_reusable_modules() {
        let (device, mut slab, _) = fixture();
        let compiler = Compiler::new(device.clone());
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        compiler.enqueue(1., shader("invalid wgsl"), &slab, None).unwrap();
        compiler.enqueue(2., shader("@compute @workgroup_size(1) fn main() {}"), &slab, None).unwrap();
        let mut done = compiler.receive(2);
        let (valid, invalid) = (done.pop().unwrap(), done.pop().unwrap());
        assert!(invalid.shader && invalid.token == 1.);
        assert!(matches!(invalid.result, Err((message, "validation")) if !message.is_empty()));
        assert!(valid.shader && valid.token == 2.);
        let id = slab.insert(valid.result.unwrap().resource());
        compiler.enqueue(3., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let pipeline = compiler.receive(1).pop().unwrap();
        assert!(!pipeline.shader && pipeline.token == 3.);
        assert!(matches!(pipeline.result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
    }

    #[test]
    fn reset_discards_queued_and_completed_pipeline_results() {
        let (device, slab, id) = fixture();
        let old = Compiler::new(device.clone());
        for token in 1..64 {
            old.enqueue(token as f64, spec(id, "main"), &slab, None).unwrap();
        }
        drop(old);
        let current = Compiler::new(device);
        assert!(current.take().next().is_none());
        current.enqueue(100., spec(id, "main"), &slab, None).unwrap();
        let done = current.receive(1).pop().unwrap();
        assert_eq!(done.token, 100.);
        assert!(done.result.is_ok());
    }

    #[test]
    fn the_page_hears_of_a_bad_pipeline_in_the_scope_that_it_was_created_in() {
        let _alone = gpu::alone();
        let (device, slab, id) = fixture();
        let (compiler, mut stats) = (Compiler::new(device), Stats::default());
        let make = |entry: &str| {
            let spec = compute(id, entry);
            let inputs = spec.resolve(&slab).unwrap();
            compiler.later(move |device| spec.build(device, &inputs, None))
        };
        let free = compiler.occupy();
        gpu::push_scope(ErrKind::Validation);
        let bad = make("bad");
        let Ok(gpu::Popped::Later(token)) = gpu::pop_scope() else { panic!("it is not made yet") };
        gpu::push_scope(ErrKind::Validation);
        let good = make("main");
        // No thread is free, and whoever needs them makes them. A bad one is one as well: what uses it fails, as in WebGPU.
        assert!(good.get().is_ok() && bad.get().is_ok());
        compiler.settle(&mut stats, false);
        assert_eq!(stats.pipelines, 2);
        assert!(stats.pipeline_ns > 0, "somebody waited");
        assert_eq!(gpu::pop_scope(), Ok(gpu::Popped::Now(None)));
        let settled = gpu::take_settled();
        assert!(matches!(&settled[..], [(t, Some((ErrKind::Validation, message)))] if *t == token && message.contains("bad")), "{settled:?}");
        drop(free);
    }

    #[test]
    fn what_a_picture_needs_comes_before_what_was_asked_for_early() {
        let _alone = gpu::alone();
        let (device, slab, id) = fixture();
        let mut compiler = Compiler::new(device);
        // One thread is enough to see an order.
        let order = Arc::new(Mutex::new(Vec::new()));
        let free = compiler.occupy();
        compiler.enqueue(1., spec(id, "main"), &slab, None).unwrap();
        for i in 0..3 {
            let order = order.clone();
            compiler.later(move |_| { lock(&order).push(i); Ok(()) });
        }
        let (needed, early) = { let jobs = lock(&compiler.queue.jobs); (jobs.needed.len(), jobs.early.len()) };
        assert_eq!((needed, early), (3, 1));
        for _ in 0..3 { compiler.queue.next().unwrap()(); }
        assert_eq!(*lock(&order), [0, 1, 2]);
        assert!(compiler.take().next().is_none());
        drop(free);
        compiler.receive(1);
        // A page that ends leaves the rest. What somebody still holds is made when it is needed.
        let free = compiler.occupy();
        let held = compiler.later(|_| Ok(7));
        let left = compiler.later(|_| -> Result<(), String> { unreachable!() });
        compiler.queue.close();
        drop(free);
        for worker in compiler.workers.drain(..) { worker.join().unwrap(); }
        assert_eq!(held.get(), Ok(&7));
        drop(left);
    }

    #[test]
    fn a_compilation_that_panics_ends_as_an_error() {
        let _alone = gpu::alone();
        let (compiler, mut stats) = (Compiler::new(fixture().0), Stats::default());
        gpu::push_scope(ErrKind::Validation);
        let broken = compiler.later(|_| -> Result<(), String> { panic!("on purpose") });
        assert!(broken.get().is_err());
        while gpu::open_in_scope() > 0 { compiler.settle(&mut stats, true); }
        assert!(matches!(gpu::pop_scope(), Ok(gpu::Popped::Now(Some((ErrKind::Validation, _))))));
        assert!(compiler.later(|_| Ok(1)).get().is_ok(), "its thread goes on");
    }
}

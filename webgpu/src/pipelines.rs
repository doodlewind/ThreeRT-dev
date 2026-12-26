//! Page-owned worker for asynchronous pipelines and ray-scene shaders.
//! Only owned specifications and wgpu handles cross the thread boundary.
//! The page resolves input IDs before enqueueing and inserts completed
//! pipelines into its own slab on the next poll.

use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use crate::desc::{ComputePipelineSpec, PipelineInputs, RenderPipelineSpec};
use crate::res::{ComputeRes, RenderRes, Res, ShaderRes, Slab};
use crate::shader::ShaderSpec;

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

struct Task {
    token: f64,
    work: Work,
    cache: Option<wgpu::PipelineCache>,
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

impl Task {
    fn compile(self, device: &wgpu::Device) -> Finished {
        // wgpu 31 with std scopes native errors to this thread. The JS
        // page's error scopes may be open while a worker job is running.
        let start = Instant::now();
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
        let oom = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let cache = self.cache.as_ref();
        let shader = matches!(self.work, Work::Shader(_));
        let compiled = match self.work {
            Work::Shader(spec) => {
                let (shader, error) = spec.build(device);
                match error {
                    Some((e, message)) => Err(format!("{e}\n{message}")),
                    None => Ok(Compiled::Shader(shader)),
                }
            }
            Work::Render(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Render(RenderRes {
                    pipeline,
                    label: spec.label.as_deref().map(Into::into),
                })
            }),
            Work::Compute(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Compute(ComputeRes {
                    pipeline,
                    label: spec.label,
                })
            }),
        };
        let oom = pollster::block_on(oom.pop());
        let internal = pollster::block_on(internal.pop());
        let validation = pollster::block_on(validation.pop());
        let result = if let Some(error) = oom.or(internal) {
            Err((error.to_string(), "internal"))
        } else if let Some(error) = validation {
            Err((error.to_string(), "validation"))
        } else {
            compiled.map_err(|message| (message, "validation"))
        };
        Finished {
            token: self.token,
            shader,
            elapsed_ns: start.elapsed().as_nanos() as u64,
            result,
        }
    }
}

pub(crate) struct Compiler {
    sender: Option<Sender<Task>>,
    results: Option<Receiver<Finished>>,
    worker: Option<JoinHandle<()>>,
}

impl Compiler {
    pub fn new(device: wgpu::Device) -> std::io::Result<Self> {
        let (sender, jobs) = mpsc::channel::<Task>();
        let (finished, results) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("WebGPU pipeline compiler".into())
            .spawn(move || {
                for task in jobs {
                    let token = task.token;
                    let shader = matches!(task.work, Work::Shader(_));
                    let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        task.compile(&device)
                    }))
                    .unwrap_or_else(|_| Finished {
                        token,
                        shader,
                        elapsed_ns: 0,
                        result: Err(("GPU compilation failed".into(), "internal")),
                    });
                    if finished.send(done).is_err() {
                        break; // The owning page was released. Discard queued tasks.
                    }
                }
            })?;
        Ok(Self {
            sender: Some(sender),
            results: Some(results),
            worker: Some(worker),
        })
    }

    pub fn enqueue(
        &self,
        token: f64,
        spec: Spec,
        slab: &Slab,
        cache: Option<&wgpu::PipelineCache>,
    ) -> Result<(), String> {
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
        self.sender
            .as_ref()
            .unwrap()
            .send(Task {
                token,
                work,
                cache: cache.cloned(),
            })
            .map_err(|_| "Pipeline compiler is unavailable".into())
    }

    pub fn take(&self) -> impl Iterator<Item = Finished> + '_ {
        self.results.as_ref().unwrap().try_iter()
    }
}

impl Drop for Compiler {
    fn drop(&mut self) {
        // Disconnect the results first. No job may settle in another page,
        // even if its resource IDs happen to match.
        self.results.take();
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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

    fn spec(id: u32, entry: &str) -> Spec {
        let json = serde_json::json!({"layout":"auto","compute":{"module":id,"entryPoint":entry}});
        Spec::Compute(crate::desc::compute_pipeline(&json).unwrap())
    }

    #[test]
    fn async_pipelines_retain_inputs_and_isolate_error_scopes() {
        let (device, slab, id) = fixture();
        let compiler = Compiler::new(device.clone()).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        compiler.enqueue(1., spec(id, "bad"), &slab, None).unwrap();
        compiler.enqueue(2., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let receive = || {
            compiler
                .results
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
        };
        let invalid = receive();
        assert_eq!(invalid.token, 1.);
        assert!(matches!(invalid.result, Err((_, "validation"))));
        let valid = receive();
        assert_eq!(valid.token, 2.);
        assert!(matches!(valid.result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
        assert!(
            compiler
                .enqueue(3., spec(id, "main"), &Slab::default(), None)
                .is_err()
        );
    }

    #[test]
    fn shader_jobs_report_validation_and_return_reusable_modules() {
        let (device, mut slab, _) = fixture();
        let compiler = Compiler::new(device.clone()).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = |code: &str| {
            Spec::Shader(ShaderSpec {
                label: Some("test".into()),
                code: code.into(),
            })
        };
        compiler
            .enqueue(1., shader("invalid wgsl"), &slab, None)
            .unwrap();
        compiler
            .enqueue(
                2.,
                shader("@compute @workgroup_size(1) fn main() {}"),
                &slab,
                None,
            )
            .unwrap();
        let receive = || {
            compiler
                .results
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
        };
        let invalid = receive();
        assert!(invalid.shader && invalid.token == 1.);
        assert!(matches!(invalid.result, Err((message, "validation")) if !message.is_empty()));
        let valid = receive();
        assert!(valid.shader && valid.token == 2.);
        let id = slab.insert(valid.result.unwrap().resource());
        compiler.enqueue(3., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let pipeline = receive();
        assert!(!pipeline.shader && pipeline.token == 3.);
        assert!(matches!(pipeline.result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
    }

    #[test]
    fn reset_discards_queued_and_completed_pipeline_results() {
        let (device, slab, id) = fixture();
        let old = Compiler::new(device.clone()).unwrap();
        for token in 1..64 {
            old.enqueue(token as f64, spec(id, "main"), &slab, None)
                .unwrap();
        }
        drop(old);
        let current = Compiler::new(device).unwrap();
        assert!(current.take().next().is_none());
        current
            .enqueue(100., spec(id, "main"), &slab, None)
            .unwrap();
        let done = current
            .results
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        assert_eq!(done.token, 100.);
        assert!(done.result.is_ok());
    }
}

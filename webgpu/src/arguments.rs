//! What the page wrote into a buffer of draw arguments. A tile based GPU decides from the size of its draws how to go
//! about a pass: whether to sort the triangles into tiles, and which of them the depth of others hides. For an indirect
//! draw it cannot know, and one in a pass is enough for it to draw everything straight to memory. An Adreno 610 took
//! 35 ms for 720 indirect draws into four samples a pixel, and 15 ms for the same draws with their numbers.
//!
//! Scripts mostly fill these buffers themselves, with what their own culling chose. The numbers are then known when the
//! commands are encoded, and the draw goes out with them. A buffer that a shader may write to stays indirect.
use std::sync::{Arc, Mutex};
use wgpu::BufferUsages as U;

/// Larger buffers are the work of a compute shader.
const LIMIT: u64 = 1024 * 1024;

/// Read and written in the order of the queue, on whichever thread encodes.
pub struct Arguments(Mutex<Words>);

#[derive(Default)]
struct Words {
    /// `None` for what the page did not write, or what the GPU wrote since.
    words: Vec<Option<u32>>,
    bound: bool,
}

impl Arguments {
    pub fn of(usage: U, size: u64) -> Option<Arc<Self>> {
        (usage.contains(U::INDIRECT) && size <= LIMIT).then(|| Arc::new(Self(Mutex::new(Words { words: vec![None; size as usize / 4], bound: false }))))
    }

    /// Bytes that the page puts at `offset`, a multiple of four like their number.
    pub fn write(&self, offset: u64, bytes: &[u8]) {
        let mut own = self.0.lock().unwrap();
        for (word, b) in own.words.iter_mut().skip(offset as usize / 4).zip(bytes.chunks_exact(4)) {
            *word = Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        }
    }

    /// The GPU copied something into the buffer.
    pub fn forget(&self) {
        self.0.lock().unwrap().words.fill(None);
    }

    /// Shaders get at the buffer, or native code. From now on its contents are anybody's guess.
    pub fn bound(&self) {
        let mut own = self.0.lock().unwrap();
        own.bound = true;
        own.words = Vec::new();
    }

    pub fn read<const N: usize>(&self, offset: u32) -> Option<[u32; N]> {
        let own = self.0.lock().unwrap();
        let at = offset as usize / 4;
        let words = own.words.get(at..at + N).filter(|_| !own.bound && offset % 4 == 0)?;
        let mut out = [0; N];
        for (o, w) in out.iter_mut().zip(words) {
            *o = (*w)?;
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_are_known_while_only_the_page_writes_them() {
        assert!(Arguments::of(U::VERTEX | U::COPY_DST, 64).is_none());
        assert!(Arguments::of(U::INDIRECT, LIMIT + 4).is_none());
        let a = Arguments::of(U::INDIRECT | U::STORAGE, 40).unwrap();
        assert_eq!(a.read::<5>(0), None);
        a.write(20, &[6u32, 1, 30, 0, 0].map(u32::to_le_bytes).concat());
        assert_eq!(a.read(20), Some([6, 1, 30, 0, 0]));
        assert_eq!(a.read::<5>(16), None, "the first word was never written");
        assert_eq!(a.read::<5>(22), None);
        assert_eq!(a.read::<5>(24), None, "beyond the end");
        a.write(28, &7u32.to_le_bytes());
        assert_eq!(a.read(20), Some([6, 1, 7, 0, 0]));
        a.forget();
        assert_eq!(a.read::<5>(20), None);
        a.write(20, &[0; 20]);
        assert_eq!(a.read(20), Some([0; 5]));
        a.bound();
        a.write(20, &[0; 20]);
        assert_eq!(a.read::<5>(20), None);
    }

    struct Quiet;
    impl crate::cmd::Hooks for Quiet {
        fn canvas_use(&mut self, _texture: u32, _loads: bool) -> bool {
            false
        }
    }

    #[test]
    fn known_draws_go_out_with_their_numbers() {
        use crate::{cmd::{self, NONE, op}, res::{BufferRes, MapState, RenderRes, Res, Slab, ViewRes}};
        let (device, _queue) = wgpu::Device::noop(&Default::default());
        let mut slab = Slab::default();
        let mut buffer = |usage: U, size: u64| {
            let buf = device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
            let arguments = Arguments::of(usage, size);
            (slab.insert(Res::Buffer(BufferRes {
                buf, size, usage, map: MapState::Unmapped, map_range: 0..0, map_write: false, map_token: 0., destroyed: false, arguments: arguments.clone(),
            })), arguments)
        };
        let (indices, none) = buffer(U::INDEX, 60);
        assert!(none.is_none());
        let (draws, known) = buffer(U::INDIRECT | U::COPY_DST, 60);
        let (other, _) = buffer(U::COPY_SRC, 60);
        let known = known.unwrap();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: None,
            source: wgpu::ShaderSource::Wgsl("@vertex fn v() -> @builtin(position) vec4f { return vec4f(); } @fragment fn f() -> @location(0) vec4f { return vec4f(); }".into()),
        });
        let layout = device.create_pipeline_layout(&Default::default());
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: None, layout: Some(&layout), primitive: Default::default(), depth_stencil: None, multisample: Default::default(), multiview_mask: None, cache: None,
            vertex: wgpu::VertexState { module: &module, entry_point: None, compilation_options: Default::default(), buffers: &[] },
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: None, compilation_options: Default::default(), targets: &[Some(format.into())] }),
        });
        let pipeline = slab.insert(Res::RenderPipeline(RenderRes { pipeline: crate::pipelines::Later::ready(pipeline), label: None }));
        let view = device.create_texture(&wgpu::TextureDescriptor {
            label: None, size: Default::default(), mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT, view_formats: &[], texture_binding_view_dimension: None,
        }).create_view(&Default::default());
        let view = slab.insert(Res::View(ViewRes { view, texture: 0, base_mip: 0, format }));
        let clear = 0f32.to_bits();
        let mut words = vec![op::BEGIN_RENDER_PASS, 1, view, NONE, 0, 1, 0, clear, clear, clear, clear, 0, 0, 0, NONE, NONE];
        words.extend([op::SET_PIPELINE, pipeline, op::SET_INDEX_BUFFER, indices, 1, 0, NONE]);
        words.extend([0, 20, 40].into_iter().flat_map(|at| [op::DRAW_INDEXED_INDIRECT, draws, at]));
        words.push(op::END_PASS);
        let mut run = |words: &[u32]| {
            let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
            let mut counts = Default::default();
            cmd::encode(&device, &slab, words, &mut Quiet, &mut counts).unwrap();
            assert!(pollster::block_on(scope.pop()).is_none());
            (counts.draws, counts.indirect, counts.vertices)
        };
        let args = |rows: [[u32; 5]; 3]| rows.concat().iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<_>>();
        assert_eq!(run(&words), (3, 3, 0), "nothing is known yet");
        known.write(0, &args([[6, 1, 9, 2, 0], [0, 1, 0, 0, 0], [3, 0, 0, 0, 0]]));
        assert_eq!(run(&words), (3, 0, 6), "two of them draw nothing");
        known.write(0, &args([[6, 1, 10, 0, 0], [6, 2, 0, 0, 0], [6, 1, 0, 0, 1]]));
        assert_eq!(run(&words), (3, 3, 0), "beyond the indices, or perhaps the instances");
        known.write(0, &args([[15, 1, 0, 0, 0]; 3]));
        let copy = [op::COPY_B2B, other, 0, draws, 20, 20];
        assert_eq!(run(&[&words[..], &copy, &words].concat()), (6, 3, 45), "only until the GPU writes there");
    }
}

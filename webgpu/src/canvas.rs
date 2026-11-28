//! `GPUCanvasContext` backing: the window canvas (renders into a texture the host supplies each
//! frame) and owned canvases (DOM / OffscreenCanvas / headless: an owned texture).
use crate::res::{Res, Slab, TextureRes};

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub format: wgpu::TextureFormat,
    pub usage: wgpu::TextureUsages,
    /// alphaMode "premultiplied" (else "opaque")
    pub premultiplied: bool,
    pub view_formats: Vec<wgpu::TextureFormat>,
}

pub struct Canvas {
    pub window: bool,
    pub width: u32,
    pub height: u32,
    pub config: Option<Config>,
    /// owned texture (owned canvases, or the window canvas when it cannot render direct)
    pub owned: Option<(u32, wgpu::Texture)>,
    /// texture id handed out since the last frame boundary (0 = none)
    pub current: u32,
    /// the current texture still needs its implicit clear (first pass loads → clears)
    pub pending_clear: bool,
}

/// What the host gave us for this frame.
pub struct Target {
    pub texture: wgpu::Texture,
    pub logical: (f64, f64),
}

impl Canvas {
    pub fn new(window: bool, width: u32, height: u32) -> Self {
        Canvas { window, width, height, config: None, owned: None, current: 0, pending_clear: false }
    }

    /// Drop textures (unconfigure / resize / reset). Removes our slab entries; JS objects for
    /// them become invalid like a destroyed texture.
    pub fn drop_textures(&mut self, slab: &mut Slab) {
        if let Some((id, tex)) = self.owned.take() {
            tex.destroy();
            slab.remove(id);
        }
        self.release_current(slab);
    }

    /// End of a frame: the current texture is "presented"; the next getCurrentTexture starts a
    /// new one (owned textures are reused but cleared again).
    pub fn release_current(&mut self, slab: &mut Slab) {
        if self.current != 0 && self.owned.as_ref().map(|o| o.0) != Some(self.current) {
            // a host target registered for this frame
            slab.remove(self.current);
        }
        self.current = 0;
        self.pending_clear = false;
    }

    /// The window canvas can render straight into the host's texture.
    pub fn direct_ok(&self, t: &Target) -> bool {
        let Some(c) = &self.config else { return false };
        c.format == t.texture.format() && self.width == t.texture.width() && self.height == t.texture.height() && t.texture.usage().contains(c.usage)
    }

    /// getCurrentTexture: `Err` = InvalidStateError (not configured / zero size).
    pub fn current_texture(&mut self, dev: &wgpu::Device, slab: &mut Slab, target: Option<&Target>) -> Result<u32, String> {
        let Some(cfg) = self.config.clone() else { return Err("the canvas context is not configured".into()) };
        if self.width == 0 || self.height == 0 {
            return Err("the canvas has a zero size".into());
        }
        if self.current != 0 && slab.get(self.current).is_some() {
            return Ok(self.current);
        }
        let usage_for = |u: wgpu::TextureUsages| u | wgpu::TextureUsages::COPY_SRC | if self.window { wgpu::TextureUsages::TEXTURE_BINDING } else { wgpu::TextureUsages::empty() };
        let id = match target.filter(|t| self.window && self.direct_ok(t)) {
            Some(t) => {
                // direct: no intermediate; drop a stale one
                if let Some((id, tex)) = self.owned.take() {
                    tex.destroy();
                    slab.remove(id);
                }
                let tex = t.texture.clone();
                slab.insert(Res::Texture(TextureRes {
                    format: tex.format(),
                    size: tex.size(),
                    mips: 1,
                    samples: 1,
                    dimension: wgpu::TextureDimension::D2,
                    usage: tex.usage(),
                    canvas: true,
                    tex,
                }))
            }
            None => {
                let ok = self.owned.as_ref().is_some_and(|(_, t)| t.width() == self.width && t.height() == self.height && t.format() == cfg.format && t.usage() == usage_for(cfg.usage));
                if !ok {
                    if let Some((id, tex)) = self.owned.take() {
                        tex.destroy();
                        slab.remove(id);
                    }
                    let usage = usage_for(cfg.usage);
                    let size = wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 };
                    let tex = dev.create_texture(&wgpu::TextureDescriptor {
                        label: Some("canvas"),
                        size,
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: cfg.format,
                        usage,
                        view_formats: &cfg.view_formats,
                    });
                    let id = slab.insert(Res::Texture(TextureRes { tex: tex.clone(), format: cfg.format, size, mips: 1, samples: 1, dimension: wgpu::TextureDimension::D2, usage, canvas: true }));
                    self.owned = Some((id, tex));
                }
                self.owned.as_ref().unwrap().0
            }
        };
        self.current = id;
        self.pending_clear = true;
        Ok(id)
    }

    /// The texture with this frame's (or the last) content.
    pub fn content(&self, slab: &Slab) -> Option<wgpu::Texture> {
        if self.current != 0 {
            if let Ok(t) = slab.texture(self.current) {
                return Some(t.tex.clone());
            }
        }
        self.owned.as_ref().map(|(_, t)| t.clone())
    }
}

/// Scales/converts the window canvas's own texture into the host target.
pub struct Blitter {
    shader: wgpu::ShaderModule,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    pipelines: Vec<((wgpu::TextureFormat, bool), wgpu::RenderPipeline)>,
}

const BLIT_WGSL: &str = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
struct VO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VO;
  o.pos = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  o.uv = uv;
  return o;
}
fn lin(c: vec3f) -> vec3f { return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
@fragment fn fs(v: VO) -> @location(0) vec4f { return textureSample(src, smp, v.uv); }
@fragment fn fs_opaque(v: VO) -> @location(0) vec4f { return vec4f(textureSample(src, smp, v.uv).rgb, 1.0); }
@fragment fn fs_srgb(v: VO) -> @location(0) vec4f { let c = textureSample(src, smp, v.uv); return vec4f(lin(c.rgb), c.a); }
@fragment fn fs_srgb_opaque(v: VO) -> @location(0) vec4f { return vec4f(lin(textureSample(src, smp, v.uv).rgb), 1.0); }
"#;

impl Blitter {
    pub fn new(dev: &wgpu::Device) -> Self {
        let shader = dev.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("canvas blit"), source: wgpu::ShaderSource::Wgsl(BLIT_WGSL.into()) });
        let layout = dev.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("canvas blit"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let sampler = dev.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        Blitter { shader, layout, sampler, pipelines: Vec::new() }
    }

    pub fn blit(&mut self, dev: &wgpu::Device, queue: &wgpu::Queue, src: &wgpu::Texture, dst: &wgpu::Texture, opaque: bool) {
        let format = dst.format();
        let key = (format, opaque);
        if !self.pipelines.iter().any(|(k, _)| *k == key) {
            let pl = dev.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&self.layout], push_constant_ranges: &[] });
            let fs = match (format.is_srgb(), opaque) {
                (false, false) => "fs",
                (false, true) => "fs_opaque",
                (true, false) => "fs_srgb",
                (true, true) => "fs_srgb_opaque",
            };
            let p = dev.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("canvas blit"),
                layout: Some(&pl),
                vertex: wgpu::VertexState { module: &self.shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &self.shader,
                    entry_point: Some(fs),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState { format, blend: None, write_mask: wgpu::ColorWrites::ALL })],
                }),
                multiview: None,
                cache: None,
            });
            self.pipelines.push((key, p));
        }
        let pipeline = &self.pipelines.iter().find(|(k, _)| *k == key).unwrap().1;
        let view = src.create_view(&Default::default());
        let bg = dev.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) }, wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) }],
        });
        let target = dst.create_view(&Default::default());
        let mut enc = dev.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("canvas blit"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &target, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &bg, &[]);
            pass.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
    }
}

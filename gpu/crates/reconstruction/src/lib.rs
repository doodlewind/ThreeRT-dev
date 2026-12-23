//! Reconstruction providers for a single shared native GPU. Keep selection,
//! display transforms and submission with the renderer that owns the view.
use anyhow::Result;
use threert_gpu::GpuContext;
use wgpu::{CommandBuffer, CommandEncoder, TextureView};

#[cfg(dlss)]
pub mod dlss;
pub mod fsr;
#[cfg(fsr_sdk)]
mod fsr_sdk;
#[cfg(feature = "hybrid")]
pub mod hybrid;
#[cfg(metalfx)]
pub mod metalfx;
#[cfg(all(feature = "oidn", not(target_arch = "wasm32")))]
pub mod offline;

#[cfg(dlss)]
type DlssSdk = std::sync::Arc<std::sync::Mutex<dlss_wgpu::DlssSdk>>;

pub struct Context {
    // Drop NGX before the device.
    #[cfg(dlss)]
    dlss_sdk: Option<DlssSdk>,
    #[cfg(dlss)]
    dlss_rr: bool,
    pub gpu: GpuContext,
}

impl std::ops::Deref for Context {
    type Target = GpuContext;
    fn deref(&self) -> &Self::Target {
        &self.gpu
    }
}

impl Context {
    /// The host knows whether any view can use DLSS before opening Vulkan.
    /// Even querying NGX extensions can launch driver update processes.
    pub async fn request_with_dlss(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        desc: wgpu::DeviceDescriptor<'_>,
        optional: wgpu::Features,
        cache_dir: Option<&std::path::Path>,
        allow_dlss: bool,
    ) -> Result<Self, wgpu::RequestDeviceError> {
        // The SDK selects its shader variant from Vulkan physical-device
        // capabilities. Enable matching FP16 arithmetic on the logical device
        // without advertising shader-f16 to application WGSL.
        #[cfg(fsr_sdk)]
        let desc = if adapter.get_info().backend == wgpu::Backend::Vulkan
            && desc.required_features.contains(threert_gpu::RAY_QUERY)
        {
            wgpu::DeviceDescriptor {
                required_features: desc.required_features
                    | (adapter.features() & wgpu::Features::SHADER_F16),
                ..desc
            }
        } else {
            desc
        };
        #[cfg(dlss)]
        {
            let info = adapter.get_info();
            if allow_dlss
                && info.backend == wgpu::Backend::Vulkan
                && info.vendor == 0x10de
                && std::env::var("THREERT_DLSS").map_or(
                    cfg!(feature = "hybrid")
                        && desc.required_features.contains(threert_gpu::RAY_QUERY),
                    |v| v == "1",
                )
            {
                match open_dlss(&info, &desc).await {
                    Ok((instance, adapter, device, queue, sdk, rr)) => {
                        return Ok(Self {
                            dlss_sdk: Some(sdk),
                            dlss_rr: rr,
                            gpu: GpuContext::new(instance, adapter, device, queue, cache_dir),
                        });
                    }
                    Err(err) => eprintln!("[gpu] DLSS unavailable: {err:#}"),
                }
            }
        }
        #[cfg(not(dlss))]
        let _ = allow_dlss;
        Ok(Self {
            gpu: GpuContext::request(instance, adapter, desc, optional, cache_dir).await?,
            #[cfg(dlss)]
            dlss_sdk: None,
            #[cfg(dlss)]
            dlss_rr: false,
        })
    }

    pub async fn request(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        desc: wgpu::DeviceDescriptor<'_>,
        optional: wgpu::Features,
        cache_dir: Option<&std::path::Path>,
    ) -> Result<Self, wgpu::RequestDeviceError> {
        Self::request_with_dlss(instance, adapter, desc, optional, cache_dir, true).await
    }

    /// A device its host already made, for a renderer that shares it. DLSS needs a device NGX opened, so it is off.
    pub fn on(gpu: GpuContext) -> Self {
        Self {
            gpu,
            #[cfg(dlss)]
            dlss_sdk: None,
            #[cfg(dlss)]
            dlss_rr: false,
        }
    }

    pub fn dlss_supported(&self) -> bool {
        #[cfg(dlss)]
        {
            self.dlss_sdk.is_some()
        }
        #[cfg(not(dlss))]
        {
            false
        }
    }

    pub fn dlss_rr_supported(&self) -> bool {
        #[cfg(dlss)]
        {
            self.dlss_rr
        }
        #[cfg(not(dlss))]
        {
            false
        }
    }
}

/// Reopen the selected Vulkan adapter with NGX's instance and device extensions. Keep the original adapter
/// available for fallback, and never replace a non-Vulkan adapter (e.g. when WGPU_BACKEND requests DX12).
#[cfg(dlss)]
async fn open_dlss(
    info: &wgpu::AdapterInfo,
    desc: &wgpu::DeviceDescriptor<'_>,
) -> Result<(
    wgpu::Instance,
    wgpu::Adapter,
    wgpu::Device,
    wgpu::Queue,
    DlssSdk,
    bool,
)> {
    const PROJECT: uuid::Uuid = uuid::uuid!("7e2053f1-3c7a-4d3c-9a60-d28593bcfdb7");
    let mut support = dlss_wgpu::FeatureSupport::default();
    let instance_desc = threert_gpu::instance_descriptor();
    let instance = dlss_wgpu::create_instance(PROJECT, &instance_desc, &mut support)?;
    anyhow::ensure!(
        support.super_resolution_supported,
        "missing NGX Vulkan instance extensions"
    );
    let adapter = instance
        .enumerate_adapters(wgpu::Backends::VULKAN)
        .await
        .into_iter()
        .find(|adapter| adapter.get_info() == *info)
        .ok_or_else(|| {
            anyhow::anyhow!("the selected Vulkan adapter is unavailable in the NGX instance")
        })?;
    // The NGX instance can enable indirect validation even if the original
    // instance did not. Its validated offsets may have a narrower range.
    let granted = adapter.limits();
    let mut desc = desc.clone();
    let limits = &mut desc.required_limits;
    limits.max_buffer_size = limits.max_buffer_size.min(granted.max_buffer_size);
    limits.max_storage_buffer_binding_size = limits
        .max_storage_buffer_binding_size
        .min(granted.max_storage_buffer_binding_size);
    limits.max_uniform_buffer_binding_size = limits
        .max_uniform_buffer_binding_size
        .min(granted.max_uniform_buffer_binding_size);
    let (device, queue) = dlss_wgpu::request_device(
        PROJECT,
        &adapter,
        &desc,
        &mut support,
        Some(desc.required_limits.clone()),
    )?;
    anyhow::ensure!(
        support.super_resolution_supported,
        "missing NGX Vulkan device extensions"
    );
    let sdk = dlss_wgpu::DlssSdk::new(PROJECT, device.clone())?;
    Ok((
        instance,
        adapter,
        device,
        queue,
        sdk,
        support.ray_reconstruction_supported,
    ))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReconstructionSize {
    /// The traced image (the render resolution).
    pub input: [u32; 2],
    /// The view.
    pub output: [u32; 2],
    /// Dynamic resolution: `input` changes from frame to frame.
    pub dynamic: bool,
}

/// What a provider's `prepare` answers.
pub enum Prepared {
    /// It runs at this size. Its input textures are `capacity` (at least `size.input`; larger for a provider that
    /// takes a varying input in fixed textures); each frame's input is their top-left `size.input`.
    Ready { capacity: [u32; 2] },
    /// It does not run here; the reason goes to the status (e.g. "input 639 x 360 is below DLSS's 640 x 360").
    Unsupported(String),
}

impl Prepared {
    /// Ready, with input textures exactly the input's size.
    pub fn ready(size: ReconstructionSize) -> Self {
        Self::Ready {
            capacity: size.input,
        }
    }
}

/// The signals both contracts share. Textures are on the live device, top-left origin, valid for this encode only.
pub struct ReconstructionFrame<'a> {
    pub gpu: &'a Context,
    pub size: ReconstructionSize,
    /// RGBA16Float, scene-linear HDR radiance in units of `radiance_unit` (nonnegative, alpha 1). An upscaler gets
    /// ThreeRT's denoised image; a joint denoiser the traced lighting, noisy, without [`JointGuides::overlay`].
    pub color: &'a TextureView,
    /// R32Float, reversed infinite Z (near = 0.01 m, sky = 0), the projection of `view_to_clip`.
    pub depth: &'a TextureView,
    /// RG16Float, current-to-previous displacement in input pixels; no jitter in it.
    pub motion: &'a TextureView,
    /// R8Unorm, 0 = stable, 1 = fully reactive (history unusable: animated shading, media).
    pub reactive: &'a TextureView,
    /// RGBA16Float storage texture of `size.output`: write the full image, in the same units as `color`.
    pub output: &'a TextureView,
    /// Nits per unit of `color`.
    pub radiance_unit: f32,
    /// Sample position minus pixel centre, in input pixels (+Y down).
    pub jitter: [f32; 2],
    /// Discard history: cuts, mode changes, recreated textures, an exposure change.
    pub reset: bool,
    /// Column-major, right-handed, the camera at the origin looking down -Z.
    pub world_to_view: [f32; 16],
    /// Column-major, reversed infinite Z with near 0.01 m (`depth`'s projection), unjittered.
    pub view_to_clip: [f32; 16],
}

/// What a joint denoiser reads besides [`ReconstructionFrame`], at the same size.
pub struct JointGuides<'a> {
    /// RGBA16Float, radiance that has no noise to remove (emitters and sky seen directly, or through a mirror or
    /// clear glass), in `radiance_unit`; alpha 1 where the pixel is entirely that. Composite over the result.
    pub overlay: &'a TextureView,
    /// R8Unorm, 1 = do not denoise this pixel (the overlay's).
    pub bypass: &'a TextureView,
    /// RGBA8Unorm, the diffuse reflectance seen at the pixel (the virtual surface's through a mirror).
    pub diffuse_albedo: &'a TextureView,
    /// RGBA8Unorm, the specular reflectance (directional albedo of the specular lobe).
    pub specular_albedo: &'a TextureView,
    /// RGBA16Float, world-space unit normal (xyz).
    pub normal: &'a TextureView,
    /// R16Float, linear roughness, 0 = mirror.
    pub roughness: &'a TextureView,
    /// R16Float, metres from the surface to what its specular ray hit (0 where unknown).
    pub specular_hit_distance: &'a TextureView,
}

/// Replaces the upscale stage; reads ThreeRT's denoised image. ThreeRT still denoises and runs its post chain.
pub trait UpscaleProvider: Send {
    /// Accept a new input extent only if the current context and its history
    /// can serve it. Leave the provider unchanged on failure.
    fn resize_input(&mut self, _size: ReconstructionSize) -> bool {
        false
    }

    /// Display name reported by the selected runtime, when available.
    fn version(&self) -> Option<&str> {
        None
    }

    /// On first use and when the size changes.
    fn prepare(&mut self, gpu: &Context, size: ReconstructionSize) -> Result<Prepared>;

    /// Record on `encoder`, or return a native command buffer ordered after it and before ThreeRT reads `output`.
    /// A native provider records its resource transitions on `encoder` and keeps its resources alive through GPU use.
    /// On error the encoder stays usable; the frame falls back to ThreeRT's own.
    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>>;

    /// The render scales (input / output, a side) it takes at the output last prepared, when it knows them (also after
    /// answering `Unsupported`): dynamic resolution stays within them while it is the method asked for.
    fn scale_range(&self) -> Option<[f32; 2]> {
        None
    }

    /// The view was resized: release size-dependent state.
    fn invalidate(&mut self) {}
}

/// Replaces both stages; reads the noisy signal and the guides. ThreeRT's denoiser does not run.
pub trait JointProvider: Send {
    fn prepare(&mut self, gpu: &Context, size: ReconstructionSize) -> Result<Prepared>;
    /// As [`UpscaleProvider::encode`].
    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        guides: JointGuides<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>>;
    /// As [`UpscaleProvider::scale_range`].
    fn scale_range(&self) -> Option<[f32; 2]> {
        None
    }
    fn invalidate(&mut self) {}
    /// Display whites a unit of `color` and of the overlay is (`radiance_unit` = this / exposure, in nits per unit):
    /// 1 = lighting near display white, the scale a denoiser is commonly trained on. Upscalers take 32.
    fn white_units(&self) -> f32 {
        1.0
    }
}

/// Why a method in the request did not run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Skip {
    /// Not in this build or on this platform, or no such provider registered.
    Unavailable,
    /// The device, the OS or this size is outside what it supports.
    Unsupported,
    /// It failed (at prepare or encode).
    ProviderError,
    /// A view mode (base colour, normals, ...) is on: those are ThreeRT's own buffers.
    DiagnosticView,
}

impl Skip {
    pub fn name(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::Unsupported => "unsupported",
            Self::ProviderError => "provider-error",
            Self::DiagnosticView => "diagnostic-view",
        }
    }
}

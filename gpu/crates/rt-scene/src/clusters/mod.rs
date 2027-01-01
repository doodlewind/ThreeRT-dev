//! Meshes for rays that are put together from clusters ("RTX Mega Geometry"). The triangles of a cluster are built once.
//! A mesh is a list of clusters, and building one costs the GPU next to nothing: another choice of detail for every mesh
//! in every frame. Vulkan on GeForce RTX alone, as of 2027.
//!
//! wgpu knows nothing of it. What is here records into an encoder of its own, which goes out between those of the host.
mod ffi;
mod pool;

use crate::RayScene;
use ash::{khr, vk};
use ffi::{CommandsInfo, Mode, Op, Region};
pub use ffi::{ClusterMesh, OPAQUE, TriangleCluster};
pub use pool::{ClusterPool, Instance, Stats, View};
use std::ffi::c_void;
use wgpu::hal::api::Vulkan;
use wgpu::{Buffer, CommandEncoder, Device};

/// What the driver asks for.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub vertices: u32,
    pub triangles: u32,
    /// Of a cluster, a mesh of clusters, and what a build writes on the way.
    pub cluster_alignment: u64,
    pub mesh_alignment: u64,
    pub scratch_alignment: u64,
    pub geometry_index: u32,
}

/// Bytes that a build takes at most.
#[derive(Clone, Copy, Debug, Default)]
pub struct Sizes {
    pub result: u64,
    pub scratch: u64,
}

/// A part of a buffer that the GPU finds by its address.
#[derive(Clone, Copy, Debug)]
pub struct Part<'a> {
    pub buffer: &'a Buffer,
    pub offset: u64,
}
impl<'a> Part<'a> {
    pub fn of(buffer: &'a Buffer) -> Self {
        Self { buffer, offset: 0 }
    }
    pub fn at(buffer: &'a Buffer, offset: u64) -> Self {
        Self { buffer, offset }
    }
}

/// How large the clusters of a build can be.
#[derive(Clone, Copy, Debug)]
pub struct Shape {
    pub triangles: u32,
    pub vertices: u32,
    /// The highest number that a cluster has as the index of its geometry.
    pub geometry_index: u32,
    /// Bits of each coordinate that are left out.
    pub truncated: u32,
}

/// Where results go.
#[derive(Clone, Copy, Debug)]
pub enum To<'a> {
    /// One after the other. Their addresses are written to the second part, and their sizes to the third.
    Packed(Part<'a>, Part<'a>, Option<Part<'a>>),
    /// To addresses that are in this part.
    Places(Part<'a>),
}

pub struct ClusterApi {
    device: ash::Device,
    addresses: khr::buffer_device_address::Device,
    structures: khr::acceleration_structure::Device,
    get_sizes: ffi::GetSizes,
    build: ffi::CmdBuild,
    pub limits: Limits,
}

/// Buffers with both of these have room for clusters, too (wgpu-hal's PATCH.md).
pub const CLUSTER_STORAGE: wgpu::BufferUsages = wgpu::BufferUsages::BLAS_INPUT.union(wgpu::BufferUsages::TLAS_INPUT);

/// No driver asks for more for an ordinary build.
const SCRATCH_ALIGNMENT: u64 = 256;
const FAST_TRACE: vk::BuildAccelerationStructureFlagsKHR = vk::BuildAccelerationStructureFlagsKHR::PREFER_FAST_TRACE;
const FAST_BUILD: vk::BuildAccelerationStructureFlagsKHR = vk::BuildAccelerationStructureFlagsKHR::PREFER_FAST_BUILD;

impl ClusterApi {
    /// `None` where the GPU or its driver does not have it, and wherever `THREERT_RT_CLUSTERS` is 0.
    pub fn of(device: &Device) -> Option<Self> {
        if std::env::var("THREERT_RT_CLUSTERS").as_deref() == Ok("0") || device.adapter_info().backend != wgpu::Backend::Vulkan {
            return None;
        }
        // SAFETY: the device is alive for these questions, and keeps its functions as long as `self` is used with it.
        unsafe {
            let hal = device.as_hal::<Vulkan>()?;
            if !hal.enabled_device_extensions().contains(&ffi::NAME) {
                return None;
            }
            let (instance, raw) = (hal.shared_instance().raw_instance(), hal.raw_device().clone());
            let load = |name: &std::ffi::CStr| instance.get_device_proc_addr(raw.handle(), name.as_ptr());
            let get_sizes = load(c"vkGetClusterAccelerationStructureBuildSizesNV")?;
            let build = load(c"vkCmdBuildClusterAccelerationStructureIndirectNV")?;
            let mut own = ffi::Properties::default();
            let mut all = vk::PhysicalDeviceProperties2::default().push_next(&mut own);
            instance.get_physical_device_properties2(hal.raw_physical_device(), &mut all);
            Some(Self {
                addresses: khr::buffer_device_address::Device::new(instance, &raw),
                structures: khr::acceleration_structure::Device::new(instance, &raw),
                device: raw,
                get_sizes: std::mem::transmute::<unsafe extern "system" fn(), ffi::GetSizes>(get_sizes),
                build: std::mem::transmute::<unsafe extern "system" fn(), ffi::CmdBuild>(build),
                limits: Limits {
                    vertices: own.max_vertices_per_cluster,
                    triangles: own.max_triangles_per_cluster,
                    cluster_alignment: own.cluster_byte_alignment.into(),
                    mesh_alignment: own.cluster_bottom_level_byte_alignment.into(),
                    scratch_alignment: own.cluster_scratch_byte_alignment.into(),
                    geometry_index: own.max_cluster_geometry_index,
                },
            })
        }
    }

    /// The buffer has to have `BLAS_INPUT` or `TLAS_INPUT` among its usages.
    pub fn address(&self, part: Part<'_>) -> u64 {
        // SAFETY: a live buffer of this device.
        unsafe {
            let hal = part.buffer.as_hal::<Vulkan>().expect("a buffer of a Vulkan device");
            part.offset + self.addresses.get_buffer_device_address(&vk::BufferDeviceAddressInfo::default().buffer(hal.raw_handle()))
        }
    }

    /// How far behind the beginning of a part the first address is that is a multiple of `align`.
    pub fn aligned(&self, part: Part<'_>, align: u64) -> u64 {
        let address = self.address(part);
        address.next_multiple_of(align) - address
    }

    fn sizes(&self, count: u32, flags: vk::BuildAccelerationStructureFlagsKHR, op: Op, mode: Mode, input: *const c_void) -> Sizes {
        let info = ffi::input_info(count, flags, op, mode, input);
        let mut out = vk::AccelerationStructureBuildSizesInfoKHR::default();
        // SAFETY: `input` is what `op` asks for, and lives in the caller.
        unsafe { (self.get_sizes)(self.device.handle(), &info, &mut out) };
        Sizes { result: out.acceleration_structure_size, scratch: out.build_scratch_size }
    }
    /// For `count` clusters together, packed.
    pub fn cluster_sizes(&self, count: u32, shape: Shape) -> Sizes {
        let input = ffi::TriangleInput::new(count, shape.triangles, shape.vertices, shape.geometry_index, shape.truncated);
        self.sizes(count, FAST_TRACE, Op::Triangles, Mode::Implicit, (&raw const input).cast())
    }
    /// For one mesh of as many clusters as `each`, and the scratch for `count` of them that have `total` together.
    pub fn mesh_sizes(&self, count: u32, each: u32, total: u32) -> Sizes {
        let one = ffi::BottomLevelInput::new(each, each);
        let all = ffi::BottomLevelInput::new(total, each);
        Sizes {
            result: self.sizes(1, FAST_BUILD, Op::BottomLevel, Mode::Explicit, (&raw const one).cast()).result,
            scratch: self.sizes(count, FAST_BUILD, Op::BottomLevel, Mode::Explicit, (&raw const all).cast()).scratch,
        }
    }
    /// For `count` meshes of at most `each` clusters, and `total` in all, one after the other (`To::Packed`).
    pub fn packed_mesh_sizes(&self, count: u32, each: u32, total: u32) -> Sizes {
        let all = ffi::BottomLevelInput::new(total, each);
        self.sizes(count, FAST_BUILD, Op::BottomLevel, Mode::Implicit, (&raw const all).cast())
    }
    pub fn move_sizes(&self, count: u32, bytes: u64) -> Sizes {
        let input = ffi::MoveInput::clusters(bytes);
        self.sizes(count, FAST_TRACE, Op::Move, Mode::Explicit, (&raw const input).cast())
    }

    /// Everything before is done and visible to everything after. Goes before, between and after the builds of an encoder.
    pub fn wait(&self, encoder: &mut CommandEncoder) {
        // SAFETY: a barrier needs nothing.
        unsafe {
            encoder.as_hal_mut::<Vulkan, _, _>(|e| {
                let Some(e) = e else { return };
                let memory = vk::MemoryBarrier::default()
                    .src_access_mask(vk::AccessFlags::MEMORY_WRITE)
                    .dst_access_mask(vk::AccessFlags::MEMORY_READ | vk::AccessFlags::MEMORY_WRITE);
                self.device.cmd_pipeline_barrier(
                    e.raw_handle(),
                    vk::PipelineStageFlags::ALL_COMMANDS,
                    vk::PipelineStageFlags::ALL_COMMANDS,
                    vk::DependencyFlags::empty(),
                    &[memory],
                    &[],
                    &[],
                );
            });
        }
    }

    /// Builds the top of a scene once more, from what a shader has made of its instances. wgpu sends an instance again that
    /// it thinks has been lost, as where a scene is built twice in one submission, and this leaves them as they are. wgpu
    /// has built the same top before, of no fewer than the first `count` instances. `scratch` is large enough for that.
    pub fn build_top(&self, encoder: &mut CommandEncoder, top: &mut RayScene, count: u32, scratch: Part<'_>) {
        let Some(instances) = top.instances.as_ref().map(|b| self.address(Part::of(b))) else { return };
        // SAFETY: the structure and the buffers belong to this device, and wgpu keeps them as long as the top is in use.
        unsafe {
            let Some(raw) = top.top.as_hal::<Vulkan>().map(|t| t.raw_handle()) else { return };
            let data = vk::AccelerationStructureGeometryInstancesDataKHR::default().data(vk::DeviceOrHostAddressConstKHR { device_address: instances });
            let geometry = [vk::AccelerationStructureGeometryKHR::default()
                .geometry_type(vk::GeometryTypeKHR::INSTANCES)
                .geometry(vk::AccelerationStructureGeometryDataKHR { instances: data })];
            let info = vk::AccelerationStructureBuildGeometryInfoKHR::default()
                .ty(vk::AccelerationStructureTypeKHR::TOP_LEVEL)
                .flags(FAST_TRACE)
                .mode(vk::BuildAccelerationStructureModeKHR::BUILD)
                .dst_acceleration_structure(raw)
                .geometries(&geometry)
                .scratch_data(vk::DeviceOrHostAddressKHR { device_address: self.address(scratch).next_multiple_of(SCRATCH_ALIGNMENT) });
            let range = [vk::AccelerationStructureBuildRangeInfoKHR::default().primitive_count(count)];
            encoder.as_hal_mut::<Vulkan, _, _>(|e| {
                if let Some(e) = e {
                    self.structures.cmd_build_acceleration_structures(e.raw_handle(), &[info], &[&range]);
                }
            });
        }
    }

    fn region(&self, part: Part<'_>, stride: u64, count: u32) -> Region {
        Region { address: self.address(part), stride, size: stride * u64::from(count) }
    }
    fn record(&self, encoder: &mut CommandEncoder, mode: Mode, info: impl FnOnce(Mode) -> ffi::InputInfo, count: u32, source: (Part<'_>, u64), counted: Option<Part<'_>>, scratch: Part<'_>, to: To<'_>) {
        let mut c = CommandsInfo::new(info(mode));
        c.scratch_data = self.address(scratch).next_multiple_of(self.limits.scratch_alignment);
        c.src_infos = self.region(source.0, source.1, count);
        c.src_infos_count = counted.map_or(0, |part| self.address(part));
        match to {
            To::Packed(data, addresses, sizes) => {
                c.dst_implicit_data = self.address(data);
                c.dst_addresses = self.region(addresses, 8, count);
                if let Some(sizes) = sizes {
                    c.dst_sizes = self.region(sizes, 4, count);
                }
            }
            To::Places(addresses) => c.dst_addresses = self.region(addresses, 8, count),
        }
        // SAFETY: the caller's buffers are large enough, by the sizes above, and stay until the GPU is done.
        unsafe {
            encoder.as_hal_mut::<Vulkan, _, _>(|e| {
                if let Some(e) = e {
                    (self.build)(e.raw_handle(), &c);
                }
            });
        }
    }

    /// Builds `count` clusters from as many `TriangleCluster`s. `counted` has how many there are, if that is fewer.
    #[allow(clippy::too_many_arguments)]
    pub fn build_clusters(&self, encoder: &mut CommandEncoder, count: u32, shape: Shape, infos: Part<'_>, counted: Option<Part<'_>>, scratch: Part<'_>, to: To<'_>) {
        let input = ffi::TriangleInput::new(count, shape.triangles, shape.vertices, shape.geometry_index, shape.truncated);
        self.record(encoder, mode(to), |m| ffi::input_info(count, FAST_TRACE, Op::Triangles, m, (&raw const input).cast()), count, (infos, 64), counted, scratch, to);
    }
    /// Puts together `count` meshes of at most `each` clusters, and `total` in all, from as many `ClusterMesh`es.
    #[allow(clippy::too_many_arguments)]
    pub fn build_meshes(&self, encoder: &mut CommandEncoder, count: u32, each: u32, total: u32, infos: Part<'_>, scratch: Part<'_>, to: To<'_>) {
        let input = ffi::BottomLevelInput::new(total, each);
        self.record(encoder, mode(to), |m| ffi::input_info(count, FAST_BUILD, Op::BottomLevel, m, (&raw const input).cast()), count, (infos, 16), None, scratch, to);
    }
    /// Copies `count` clusters, of at most `bytes` in all, from the addresses in `from` to places that are free.
    pub fn move_clusters(&self, encoder: &mut CommandEncoder, count: u32, bytes: u64, from: Part<'_>, scratch: Part<'_>, to: Part<'_>) {
        let input = ffi::MoveInput::clusters(bytes);
        self.record(encoder, Mode::Explicit, |m| ffi::input_info(count, FAST_TRACE, Op::Move, m, (&raw const input).cast()), count, (from, 8), None, scratch, To::Places(to));
    }
}

fn mode(to: To<'_>) -> Mode {
    match to {
        To::Packed(..) => Mode::Implicit,
        To::Places(_) => Mode::Explicit,
    }
}

/// A buffer that builds write to. wgpu would fill it with zeros before the first thing that it knows to read it, which may be
/// after a build: so that is done here.
pub fn storage(device: &Device, queue: &wgpu::Queue, label: &str, size: u64, usage: wgpu::BufferUsages) -> Buffer {
    let usage = usage | wgpu::BufferUsages::COPY_DST;
    let buffer = device.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size, usage, mapped_at_creation: false });
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some(label) });
    encoder.clear_buffer(&buffer, 0, None);
    queue.submit([encoder.finish()]);
    buffer
}

/// A structure of wgpu's whose memory has room for a mesh of clusters of so many bytes. A scene refers to it by an address
/// that stays, whatever is built there (`To::Places` with `Blas::handle`). Whoever builds says so with
/// `mark_acceleration_structures_built`.
pub fn room(device: &Device, bytes: u64) -> wgpu::Blas {
    let make = |triangles: u32| {
        let size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format: wgpu::VertexFormat::Float32x3,
            vertex_count: triangles * 3,
            index_format: None,
            index_count: None,
            flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let desc = wgpu::CreateBlasDescriptor {
            label: Some("ThreeRT mesh of clusters"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        };
        device.create_blas(&desc, wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: vec![size] })
    };
    // No driver takes less than 16 bytes for a triangle that it has to have the corners of. Most need a try or two.
    let mut triangles = (bytes / 64).clamp(16, 1 << 24) as u32;
    loop {
        let blas = make(triangles);
        let have = blas.build_sizes().map_or(0, |s| s.acceleration_structure_size);
        if have >= bytes || triangles >= 1 << 27 {
            return blas;
        }
        triangles = (u64::from(triangles) * bytes / have.max(1) * 17 / 16 + 16).min(1 << 27) as u32;
    }
}

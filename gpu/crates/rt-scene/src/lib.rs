//! GPU-resident triangle BLASes and stable TLAS slots. No JS, asset loader,
//! material layout, traversal shader or queue submission policy lives here.
//! A host may bind pooled geometry with offsets or individual draw buffers.

#[cfg(any(windows, target_os = "linux"))]
pub mod clusters;

use std::cell::Cell;
use wgpu::{
    AccelerationStructureFlags as Flags, AccelerationStructureInstanceFlags as InstanceFlags,
    AccelerationStructureUpdateMode as Mode, Blas, BlasTriangleGeometrySizeDescriptor as Size,
    Buffer, Device, Tlas,
};

pub use wgpu::AccelerationStructureBuildMode as BuildMode;

/// Chosen once when a host creates a scene. A full build is always valid,
/// including the first frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UpdatePolicy {
    #[default]
    Rebuild,
    Blas,
}

impl UpdatePolicy {
    pub fn from_env() -> Self {
        match std::env::var("THREERT_RT_UPDATE").as_deref() {
            Ok("build") => Self::Rebuild,
            _ => Self::Blas,
        }
    }

    pub fn deforming(self) -> MeshUsage {
        if self == Self::Rebuild {
            MeshUsage::Dynamic
        } else {
            MeshUsage::Deforming
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
const BOTH_SIDES: InstanceFlags = wgpu::hal::INSTANCE_BOTH_SIDES;
/// A browser has no ray queries, and its build of wgpu no `hal`.
#[cfg(target_arch = "wasm32")]
const BOTH_SIDES: InstanceFlags = InstanceFlags::empty();

/// The sides of an instance's triangles that a ray meets when it culls those facing away.
/// Which side is the front follows from the mesh alone: a transform that mirrors it changes nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Faces {
    #[default]
    Both,
    Front,
    /// The triangles are turned round, so their back counts as the front, for `front_face` too.
    Back,
}

impl Faces {
    fn flags(self) -> InstanceFlags {
        match self {
            Self::Both => BOTH_SIDES,
            Self::Front => InstanceFlags::empty(),
            Self::Back => InstanceFlags::FRONT_FACE_CCW,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeshUsage {
    /// Arbitrary changes including destruction and particle respawn.
    Dynamic,
    /// Finite vertex motion with a stable triangle list, e.g. skinning.
    Deforming,
    Static,
    Compactable,
}

/// Inputs are borrowed only during encoding. A growing geometry heap can
/// rebind the current buffers without changing any per-mesh descriptors.
pub struct TriangleBuffers<'a> {
    pub vertices: &'a Buffer,
    pub first_vertex: u32,
    pub vertex_stride: u64,
    pub indices: Option<&'a Buffer>,
    pub first_index: u32,
}

pub struct TriangleMesh {
    handle: Blas,
    // Draw offsets in elements, relative to first_index for indexed
    // geometry or first_vertex for non-indexed geometry.
    parts: Vec<(u32, Size)>,
    compactable: bool,
    compacted: bool,
    position_mode: BuildMode,
}

impl TriangleMesh {
    pub fn new(device: &Device, parts: Vec<(u32, Size)>, usage: MeshUsage) -> Self {
        let flags = match usage {
            MeshUsage::Dynamic => Flags::PREFER_FAST_BUILD,
            MeshUsage::Deforming => Flags::PREFER_FAST_BUILD | Flags::ALLOW_UPDATE,
            MeshUsage::Static => Flags::PREFER_FAST_TRACE,
            MeshUsage::Compactable => Flags::PREFER_FAST_TRACE | Flags::ALLOW_COMPACTION,
        };
        let handle = device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("ThreeRT triangles"),
                flags,
                update_mode: Mode::Build,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles {
                descriptors: parts.iter().map(|(_, size)| size.clone()).collect(),
            },
        );
        Self {
            handle,
            parts,
            compactable: usage == MeshUsage::Compactable,
            compacted: false,
            position_mode: if usage == MeshUsage::Deforming {
                BuildMode::Update
            } else {
                BuildMode::Build
            },
        }
    }

    pub fn handle(&self) -> &Blas {
        &self.handle
    }

    /// For an already built mesh with only vertex positions modified.
    /// The host must ensure that indices and active triangles did not change.
    pub fn position_mode(&self) -> BuildMode {
        self.position_mode
    }

    /// Revisions are [position, index]. A change of allocation, part layout,
    /// counts or geometry flags must allocate a new mesh with no previous state.
    pub fn plan(&self, previous: Option<[u32; 2]>, next: [u32; 2]) -> Option<BuildMode> {
        match previous {
            Some(old) if old == next => None,
            Some(old) if old[1] == next[1] => Some(self.position_mode()),
            _ => Some(BuildMode::Build),
        }
    }

    pub fn triangles(&self) -> u64 {
        self.parts
            .iter()
            .map(|(_, s)| u64::from(s.index_count.unwrap_or(s.vertex_count) / 3))
            .sum()
    }

    /// Built so that a compact copy can replace it, and not replaced yet.
    pub fn compactable(&self) -> bool {
        self.compactable && !self.compacted
    }

    pub fn compacted(&self) -> bool {
        self.compacted
    }

    /// A compacted BLAS cannot be built again. After replacement the host
    /// must place every instance of the mesh again before tracing.
    pub fn prepare_edit(&mut self, device: &Device) {
        // A mesh repurposed by a generic edit loses the stable-index contract.
        self.position_mode = BuildMode::Build;
        if self.compacted {
            *self = Self::new(device, std::mem::take(&mut self.parts), MeshUsage::Dynamic);
        }
    }

    pub fn compact_if_ready(&mut self, queue: &wgpu::Queue) -> bool {
        if self.compacted || !self.handle.ready_for_compaction() {
            return false;
        }
        self.handle = queue.compact_blas(&self.handle);
        self.compacted = true;
        true
    }

    pub fn entry<'a>(&'a self, input: TriangleBuffers<'a>) -> wgpu::BlasBuildEntry<'a> {
        assert!(
            !self.compacted,
            "prepare_edit before rebuilding a compacted BLAS"
        );
        let entries = self
            .parts
            .iter()
            .map(|(start, size)| {
                debug_assert_eq!(size.index_format.is_some(), input.indices.is_some());
                wgpu::BlasTriangleGeometry {
                    size,
                    vertex_buffer: input.vertices,
                    first_vertex: input.first_vertex
                        + if input.indices.is_none() { *start } else { 0 },
                    vertex_stride: input.vertex_stride,
                    index_buffer: input.indices,
                    first_index: input.indices.map(|_| input.first_index + start),
                    transform_buffer: None,
                    transform_buffer_offset: None,
                }
            })
            .collect();
        wgpu::BlasBuildEntry {
            blas: &self.handle,
            geometry: wgpu::BlasGeometries::TriangleGeometries(entries),
        }
    }
}

/// The caller chooses stable slots and the shader's 24-bit hit record.
/// These are intentionally independent: one can sort materials or move
/// records without having to change the identity of a scene instance.
pub struct RayScene {
    top: Tlas,
    flags: Flags,
    /// What `top` holds, where shaders can place it.
    instances: Option<Buffer>,
    /// The instances from before the last growth, until their poses have come along.
    outgrown: Cell<Option<Buffer>>,
    /// The one before the last growth, empty now, until the next build has gone with it.
    old: Cell<Option<Tlas>>,
}

/// How a device keeps what is in [`RayScene::instances`]. An instance begins with its pose, twelve numbers, and the rest is
/// none of a shader's business.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InstanceLayout {
    /// The numbers of four bytes from one instance to the next.
    pub stride: u32,
    /// The pose is four columns of three numbers, and not three rows of four.
    pub columns: bool,
}

impl InstanceLayout {
    pub const ROWS: Self = Self { stride: 16, columns: false };
    pub const COLUMNS: Self = Self { stride: 18, columns: true };

    /// `None`: shaders cannot place the instances.
    pub fn of(device: &Device) -> Option<Self> {
        match device.adapter_info().backend {
            wgpu::Backend::Vulkan | wgpu::Backend::Dx12 => Some(Self::ROWS),
            wgpu::Backend::Metal => Some(Self::COLUMNS),
            _ => None,
        }
    }
}

impl RayScene {
    pub fn new(device: &Device, capacity: u32, flags: Flags) -> Self {
        Self::with(device, capacity, flags, None)
    }

    /// A shader can write the poses of its instances into [`Self::instances`], if the device has an [`InstanceLayout`].
    pub fn new_placeable(device: &Device, capacity: u32, flags: Flags) -> Self {
        Self::with(device, capacity, flags, InstanceLayout::of(device))
    }

    fn with(device: &Device, capacity: u32, flags: Flags, placeable: Option<InstanceLayout>) -> Self {
        let max_instances = capacity.max(1);
        let desc = wgpu::CreateTlasDescriptor { label: Some("ThreeRT scene"), max_instances, flags, update_mode: Mode::Build };
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(layout) = placeable {
            use wgpu::BufferUsages as U;
            let instances = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ThreeRT instances"),
                size: u64::from(max_instances) * u64::from(layout.stride) * 4,
                usage: U::TLAS_INPUT | U::COPY_DST | U::COPY_SRC | U::STORAGE,
                mapped_at_creation: false,
            });
            return Self { top: device.create_tlas_in(&desc, &instances), flags, instances: Some(instances), outgrown: Default::default(), old: Default::default() };
        }
        let _ = placeable;
        Self { top: device.create_tlas(&desc), flags, instances: None, outgrown: Default::default(), old: Default::default() }
    }

    /// Made by [`Self::new_placeable`].
    pub fn placeable(&self) -> bool {
        self.instances.is_some()
    }

    /// The instances by slot, for a pass of `encoder` that places some of them. Only of a placeable one.
    pub fn instances(&self, encoder: &mut wgpu::CommandEncoder) -> Option<&Buffer> {
        self.carry(encoder);
        self.instances.as_ref()
    }

    /// Poses that shaders have written are nowhere but in the buffer.
    fn carry(&self, encoder: &mut wgpu::CommandEncoder) {
        if let (Some(old), Some(new)) = (self.outgrown.take(), &self.instances) {
            encoder.copy_buffer_to_buffer(&old, 0, new, 0, old.size());
        }
    }

    /// From now on the instance in `slot`, which has been built once, stands where the last shader has put it. Ends with
    /// the next pose that the host gives it.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn leave_to_shader(&mut self, slot: usize) {
        self.top.leave_to_shader(slot);
    }

    pub fn handle(&self) -> &Tlas {
        &self.top
    }

    pub fn capacity(&self) -> usize {
        self.top.get().len()
    }

    /// Returns true only if bind groups referring to the old TLAS must be replaced. A page's stay until its script
    /// collects them, and a TLAS holds what it was last built from: the meshes of a city, 600 MB. So the old one is built
    /// once more, with nothing in it.
    pub fn grow(&mut self, device: &Device, capacity: u32) -> bool {
        if capacity as usize <= self.capacity() {
            return false;
        }
        let mut next = Self::with(device, capacity, self.flags, self.instances.as_ref().and_then(|_| InstanceLayout::of(device)));
        for (i, instance) in self.top.get().iter().enumerate() {
            if let Some(instance) = instance {
                next.top[i] = Some(instance.clone());
            }
        }
        next.outgrown.set(self.outgrown.take().or(self.instances.take()));
        let mut old = std::mem::replace(self, next).top;
        for i in 0..old.get().len() {
            if old.get()[i].is_some() {
                old[i] = None;
            }
        }
        self.old.set(Some(old));
        true
    }

    pub fn place(
        &mut self,
        slot: usize,
        blas: &Blas,
        transform: [f32; 12],
        record: u32,
        mask: u8,
        faces: Faces,
    ) {
        self.top[slot] = Some(wgpu::TlasInstance::new(
            blas,
            transform,
            record,
            mask,
            0,
            faces.flags(),
        ));
    }

    /// Returns true if they changed. The next build of the scene must then be a full one.
    pub fn show(&mut self, slot: usize, faces: Faces) -> bool {
        let flags = faces.flags();
        if self.top[slot].as_ref().is_none_or(|i| i.flags == flags) {
            return false;
        }
        self.top[slot].as_mut().unwrap().flags = flags;
        true
    }

    /// The instance in `slot`, if any, now refers to `blas`: its mesh was compacted or replaced.
    pub fn rebind(&mut self, slot: usize, blas: &Blas) {
        if self.top[slot].is_some() {
            self.top[slot].as_mut().unwrap().set_blas(blas);
        }
    }

    pub fn remove(&mut self, slot: usize) {
        if self.top[slot].is_some() {
            self.top[slot] = None;
        }
    }

    /// Reading via IndexMut dirties a range even when no assignment follows.
    /// Test through an immutable view before taking the mutable slot.
    pub fn update(&mut self, slot: usize, transform: [f32; 12], mask: Option<u8>) -> bool {
        let Some(current) = self.top[slot].as_ref() else {
            return false;
        };
        let mask = mask.unwrap_or(current.mask);
        if current.transform == transform && current.mask == mask && !current.placed {
            return false;
        }
        let instance = self.top[slot].as_mut().unwrap();
        instance.transform = transform;
        instance.mask = mask;
        instance.placed = false;
        true
    }

    /// New BLASes and the TLAS which first references them must be encoded
    /// together, particularly on Metal. The caller owns submit ordering.
    pub fn encode<'a>(
        &'a self,
        encoder: &mut wgpu::CommandEncoder,
        builds: &'a [wgpu::BlasBuildEntry<'a>],
    ) {
        self.carry(encoder);
        let old = self.old.take();
        encoder.build_acceleration_structures(builds, old.iter().chain([&self.top]));
    }

    /// An update of the TLAS needs one that was built with the same occupied slots.
    pub fn encode_with_modes<'a>(
        &'a self,
        encoder: &mut wgpu::CommandEncoder,
        builds: impl IntoIterator<Item = (&'a wgpu::BlasBuildEntry<'a>, BuildMode)>,
        top_mode: BuildMode,
    ) {
        self.carry(encoder);
        let old = self.old.take();
        let tops = old.iter().map(|t| (t, BuildMode::Build)).chain([(&self.top, top_mode)]);
        encoder.build_acceleration_structures_with_modes(builds.into_iter().map(shorter), tops);
    }
}

/// The encoder wants one lifetime for the builds and the scenes of a call.
fn shorter<'a: 'b, 'b>((entry, mode): (&'a wgpu::BlasBuildEntry<'a>, BuildMode)) -> (&'b wgpu::BlasBuildEntry<'b>, BuildMode) {
    (entry, mode)
}

impl std::ops::Deref for RayScene {
    type Target = Tlas;
    fn deref(&self) -> &Tlas {
        &self.top
    }
}

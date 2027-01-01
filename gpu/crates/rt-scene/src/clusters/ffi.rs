//! `VK_NV_cluster_acceleration_structure`, which `ash` 0.38 has no bindings for. Written from the Vulkan headers
//! (Khronos, Apache-2.0 OR MIT) and the extension's proposal:
//! <https://docs.vulkan.org/features/latest/features/proposals/VK_NV_cluster_acceleration_structure.html>.
#![allow(dead_code)]
use ash::vk;
use std::ffi::{CStr, c_void};
use std::ptr;

pub const NAME: &CStr = c"VK_NV_cluster_acceleration_structure";
const fn stype(n: i32) -> vk::StructureType {
    vk::StructureType::from_raw(1_000_569_000 + n)
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Properties {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub max_vertices_per_cluster: u32,
    pub max_triangles_per_cluster: u32,
    pub cluster_scratch_byte_alignment: u32,
    pub cluster_byte_alignment: u32,
    pub cluster_template_byte_alignment: u32,
    pub cluster_bottom_level_byte_alignment: u32,
    pub cluster_template_bounds_byte_alignment: u32,
    pub max_cluster_geometry_index: u32,
}
impl Default for Properties {
    fn default() -> Self {
        // SAFETY: all fields are numbers or a pointer that may be null.
        Self { s_type: stype(1), ..unsafe { std::mem::zeroed() } }
    }
}
// SAFETY: as `vk.xml` has it.
unsafe impl vk::ExtendsPhysicalDeviceProperties2 for Properties {}

#[repr(C)]
pub struct BottomLevelInput {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub max_total_cluster_count: u32,
    pub max_cluster_count_per_acceleration_structure: u32,
}
impl BottomLevelInput {
    pub fn new(total: u32, each: u32) -> Self {
        Self { s_type: stype(2), p_next: ptr::null_mut(), max_total_cluster_count: total, max_cluster_count_per_acceleration_structure: each }
    }
}

#[repr(C)]
pub struct TriangleInput {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub vertex_format: vk::Format,
    pub max_geometry_index_value: u32,
    pub max_cluster_unique_geometry_count: u32,
    pub max_cluster_triangle_count: u32,
    pub max_cluster_vertex_count: u32,
    pub max_total_triangle_count: u32,
    pub max_total_vertex_count: u32,
    pub min_position_truncate_bit_count: u32,
}
impl TriangleInput {
    pub fn new(clusters: u32, triangles: u32, vertices: u32, max_geometry: u32, truncate: u32) -> Self {
        Self {
            s_type: stype(3),
            p_next: ptr::null_mut(),
            vertex_format: vk::Format::R32G32B32_SFLOAT,
            max_geometry_index_value: max_geometry,
            max_cluster_unique_geometry_count: 1,
            max_cluster_triangle_count: triangles,
            max_cluster_vertex_count: vertices,
            max_total_triangle_count: triangles * clusters,
            max_total_vertex_count: vertices * clusters,
            min_position_truncate_bit_count: truncate,
        }
    }
}

#[repr(C)]
pub struct MoveInput {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub kind: i32,
    pub no_move_overlap: vk::Bool32,
    pub max_moved_bytes: vk::DeviceSize,
}
impl MoveInput {
    /// Clusters, from one place to another that it does not overlap.
    pub fn clusters(bytes: u64) -> Self {
        Self { s_type: stype(4), p_next: ptr::null_mut(), kind: 1, no_move_overlap: vk::TRUE, max_moved_bytes: bytes }
    }
}

#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op {
    Move = 0,
    BottomLevel = 1,
    Triangles = 2,
}
#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    /// One after the other in `dst_implicit_data`. Where they are is written to `dst_addresses`.
    Implicit = 0,
    /// Where `dst_addresses` says.
    Explicit = 1,
    Sizes = 2,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct InputInfo {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub max_acceleration_structure_count: u32,
    pub flags: vk::BuildAccelerationStructureFlagsKHR,
    pub op: Op,
    pub mode: Mode,
    pub input: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct Region {
    pub address: u64,
    pub stride: u64,
    pub size: u64,
}

#[repr(C)]
pub struct CommandsInfo {
    pub s_type: vk::StructureType,
    pub p_next: *mut c_void,
    pub input: InputInfo,
    pub dst_implicit_data: u64,
    pub scratch_data: u64,
    pub dst_addresses: Region,
    pub dst_sizes: Region,
    pub src_infos: Region,
    pub src_infos_count: u64,
    pub address_resolution_flags: u32,
}
impl CommandsInfo {
    pub fn new(input: InputInfo) -> Self {
        Self {
            s_type: stype(6),
            p_next: ptr::null_mut(),
            input,
            dst_implicit_data: 0,
            scratch_data: 0,
            dst_addresses: Region::default(),
            dst_sizes: Region::default(),
            src_infos: Region::default(),
            src_infos_count: 0,
            address_resolution_flags: 0,
        }
    }
}
pub fn input_info(count: u32, flags: vk::BuildAccelerationStructureFlagsKHR, op: Op, mode: Mode, input: *const c_void) -> InputInfo {
    InputInfo { s_type: stype(5), p_next: ptr::null_mut(), max_acceleration_structure_count: count, flags, op, mode, input }
}

pub type GetSizes = unsafe extern "system" fn(vk::Device, *const InputInfo, *mut vk::AccelerationStructureBuildSizesInfoKHR<'_>);
pub type CmdBuild = unsafe extern "system" fn(vk::CommandBuffer, *const CommandsInfo);

/// What the GPU reads of a cluster that it is to build: 64 bytes. Shaders write it (gather.wgsl).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TriangleCluster {
    pub cluster_id: u32,
    pub cluster_flags: u32,
    /// Triangles (9 bits), vertices (9), truncated bits of positions (6), format of the indices (4) and of micromaps (4).
    pub counts: u32,
    /// 24 bits of a number that a ray query reads as the index of the geometry, and its flags above.
    pub geometry: u32,
    pub index_stride: u16,
    pub vertex_stride: u16,
    pub geometry_stride: u16,
    pub micromap_stride: u16,
    pub indices: u64,
    pub vertices: u64,
    pub geometries: u64,
    pub micromaps: u64,
    pub micromap_indices: u64,
}
pub const OPAQUE: u32 = 4 << 29;

/// What it reads of a mesh of clusters.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ClusterMesh {
    pub count: u32,
    pub stride: u32,
    pub references: u64,
}

const _: () = assert!(size_of::<TriangleCluster>() == 64 && size_of::<ClusterMesh>() == 16);
const _: () = assert!(size_of::<InputInfo>() == 40 && size_of::<CommandsInfo>() == 16 + 40 + 16 + 72 + 16);

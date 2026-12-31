//! Authoritative retained scene representation (`RetainedWorld`) and unified
//! `GPUScene` instance buffers shared across native rasterization and hardware
//! ray tracing.
//!
//! Design goals:
//! - Single Source of Truth (SoA): transforms, motion deltas, bounds, masks,
//!   mesh handles, and material handles live in one flat native store instead
//!   of being independently re-parsed by JS gather, prepass, beauty, and RT.
//! - Cold vs. hot separation: structural classification and handle allocation
//!   happen on object/material edits; steady frames touch only dirty slots and
//!   native zero-copy `u32` word diffs on raw instance arrays.
//! - Fail-closed Three.js r187 compatibility: every object retains its exact
//!   visibility, painter sort order, unannounced typed-array mutation safety,
//!   and explicit `STANDARD_OPAQUE` vs. `ThreeFallback` routing flag.

use std::cmp::Ordering;
use std::sync::Arc;

pub mod placed;

// -----------------------------------------------------------------------------
// Generational handles (22-bit index, 10-bit generation; 0 = invalid/none)
// -----------------------------------------------------------------------------

const INDEX_BITS: u32 = 22;
const INDEX_MASK: u32 = (1 << INDEX_BITS) - 1;
const GEN_LIMIT: u32 = 1 << (32 - INDEX_BITS);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct MeshId(pub u32);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct MaterialId(pub u32);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct PrimitiveId(pub u32);

#[inline]
fn pack_handle(idx: usize, generation: u32) -> u32 {
    debug_assert!(idx > 0 && idx <= INDEX_MASK as usize);
    debug_assert!(generation < GEN_LIMIT);
    (generation << INDEX_BITS) | (idx as u32 & INDEX_MASK)
}

#[inline]
fn unpack_handle(raw: u32) -> Option<(usize, u32)> {
    let idx = (raw & INDEX_MASK) as usize;
    if idx == 0 {
        return None;
    }
    Some((idx, raw >> INDEX_BITS))
}

// -----------------------------------------------------------------------------
// Flags & static records
// -----------------------------------------------------------------------------

/// Bitflags describing static classification and lifecycle constraints of a
/// primitive or material. Kept as a plain `u32` newtype (no external crate).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct PrimFlags(pub u32);

impl PrimFlags {
    pub const NONE: Self = Self(0);
    pub const VISIBLE: Self = Self(1 << 0);
    pub const TRANSPARENT: Self = Self(1 << 1);
    pub const FRUSTUM_CULL: Self = Self(1 << 2);
    pub const CAST_SHADOW: Self = Self(1 << 3);
    pub const RECEIVE_SHADOW: Self = Self(1 << 4);
    pub const DOUBLE_SIDED: Self = Self(1 << 5);
    pub const DEFORMING: Self = Self(1 << 6);
    /// Eligible for native retained prepass / single-pass G-Buffer fast path.
    pub const STANDARD_OPAQUE: Self = Self(1 << 7);
    /// Has custom `onBeforeRender` / `onAfterRender` -> must route to ThreeFallback.
    pub const HAS_CALLBACKS: Self = Self(1 << 8);
    /// Uses arbitrary custom TSL `NodeMaterial` slots -> must route to ThreeFallback.
    pub const CUSTOM_TSL: Self = Self(1 << 9);

    #[inline]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    #[inline]
    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    #[inline]
    pub const fn difference(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    /// True when the primitive can safely run on the native standard opaque path.
    #[inline]
    pub const fn is_native_standard(self) -> bool {
        self.contains(Self::STANDARD_OPAQUE)
            && !self.contains(Self::TRANSPARENT)
            && !self.contains(Self::DEFORMING)
            && !self.contains(Self::HAS_CALLBACKS)
            && !self.contains(Self::CUSTOM_TSL)
    }
}

/// Canonical mesh descriptor pointing at `webgpu::res::Slab` buffer IDs.
/// Shared by native raster passes and hardware ray-tracing BLAS construction.
#[derive(Clone, Debug, PartialEq)]
pub struct MeshRecord {
    pub pos_buf: u32,
    pub pos_rev: u32,
    pub vertex_count: u32,
    /// `0` for non-indexed geometry.
    pub idx_buf: u32,
    pub idx_rev: u32,
    pub idx_count: u32,
    /// Index element width in bytes (`0`, `2`, or `4`).
    pub idx_width: u8,
    pub normal_buf: u32,
    pub uv_buf: u32,
    /// Optional sub-range / non-opaque section list `[first, count, non_opaque]`.
    pub sections: Option<Arc<[[u32; 3]]>>,
    /// Future Step 3 hook: optional low-poly BLAS proxy mesh (unused in Step 1).
    pub rt_proxy: Option<MeshId>,
    /// Local-space bounding sphere `[cx, cy, cz, radius]`.
    pub local_sphere: [f32; 4],
    /// Local-space depth sort center `[cx, cy, cz]` (matches `geometry.boundingSphere.center`).
    pub depth_center: [f32; 3],
}

/// Static material descriptor stored in `RetainedWorld`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MaterialRecord {
    pub flags: PrimFlags,
    pub version: u32,
    /// Index into the unified `GPUScene` material table (if standard PBR).
    pub table_row: u32,
    pub surface_hash: u64,
}

// -----------------------------------------------------------------------------
// Unified 128-byte GPUScene instance record
// -----------------------------------------------------------------------------

pub const IDENTITY_4X4: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0, // col 0
    0.0, 1.0, 0.0, 0.0, // col 1
    0.0, 0.0, 1.0, 0.0, // col 2
    0.0, 0.0, 0.0, 1.0, // col 3
];

pub const IDENTITY_3X4: [f32; 12] = [
    1.0, 0.0, 0.0, 0.0, // row 0
    0.0, 1.0, 0.0, 0.0, // row 1
    0.0, 0.0, 1.0, 0.0, // row 2
];

/// Stride in `u32` words of one packed dirty instance entry returned by
/// [`RetainedWorld::sync_primitive_transforms_packed`]:
/// `[instance_index: u32, dirty_flags: u32, world_3x4: 12xf32, motion_3x4: 12xf32]`.
pub const WORLD_SYNC_STRIDE: usize = 26;

/// Input flags for [`RetainedWorld::sync_primitive_transforms_packed`].
pub const SYNC_FORCE_ALL: u32 = 1 << 0;
pub const SYNC_RESET_HISTORY: u32 = 1 << 1;
pub const SYNC_WORLD_UNCHANGED: u32 = 1 << 2;
pub const SYNC_HAS_COLORS: u32 = 1 << 3;
/// Request a batch submission against the last committed slot mapping.
/// Only opted-in callers receive flags above the low 21 bits of the count.
pub const SYNC_RAY_BATCH: u32 = 1 << 4;
/// The same, with copies that the GPU places (`world/placed.rs`). The batch may have got others, or another count.
pub const SYNC_PLACE: u32 = 1 << 5;
/// Of a batch that the GPU places: there is an entry with the pose for every copy that moves.
pub const SYNC_POSES: u32 = 1 << 6;
/// Nobody has written to the matrices and colors since the last time, but to those of [`RetainedWorld::written`]. Those of
/// the other copies are not read then.
pub const SYNC_UNWRITTEN: u32 = 1 << 7;
/// Copies have come to rest that the GPU has moved.
pub const RAY_BATCH_STOPPED: u32 = 1 << 27;
/// The GPU places the copies. Entries are for those that come or go, or that look different, and none is `DIRTY_MOVED`.
pub const RAY_BATCH_PLACED: u32 = 1 << 28;
pub const RAY_BATCH_READY: u32 = 1 << 29;
pub const RAY_BATCH_MOVED: u32 = 1 << 30;

/// Per-dirty-instance output flags written into word `+1` of each packed record.
pub const DIRTY_VALID: u32 = 1 << 0;
pub const DIRTY_MOVED: u32 = 1 << 1;
pub const DIRTY_STOPPED: u32 = 1 << 2;
pub const DIRTY_COLOR: u32 = 1 << 3;
pub const DIRTY_TRANSFORM: u32 = 1 << 4;

/// Single unified GPU instance record (128 bytes, 4-byte aligned, zero padding).
///
/// Consumed directly by:
/// - Prepass / G-Buffer vertex shaders (`world_3x4`, `meta`, `tint`)
/// - Temporal reprojection (`motion_3x4` = row-major `prev_world * inv(curr_world)`)
/// - Hardware ray tracing TLAS (`world_3x4` matches `wgpu::TlasInstance::transform`)
///   and secondary hit shading (`meta`, `tint`).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GpuInstance {
    /// Row-major 3×4 affine world transform.
    pub world_3x4: [f32; 12],
    /// Row-major 3×4 motion delta (`prev_world * inv(curr_world)`), identity when static.
    pub motion_3x4: [f32; 12],
    /// `[material_id, mesh_id, flags, primitive_id]`.
    pub meta: [u32; 4],
    /// Per-instance linear RGBA tint (`[1, 1, 1, 1]` when untinted).
    pub tint: [f32; 4],
}

const _: () = assert!(std::mem::size_of::<GpuInstance>() == 128);
const _: () = assert!(std::mem::align_of::<GpuInstance>() == 4);

impl Default for GpuInstance {
    fn default() -> Self {
        Self {
            world_3x4: IDENTITY_3X4,
            motion_3x4: IDENTITY_3X4,
            meta: [0; 4],
            tint: [1.0, 1.0, 1.0, 1.0],
        }
    }
}

impl GpuInstance {
    /// View a contiguous slice of `GpuInstance` records as raw little-endian bytes.
    #[inline]
    pub fn slice_as_bytes(slice: &[Self]) -> &[u8] {
        // Sound: `GpuInstance` is `#[repr(C)]` composed solely of `f32` and `u32`
        // fields with compile-time verified size 128 and alignment 4 (zero padding).
        unsafe {
            std::slice::from_raw_parts(
                slice.as_ptr().cast::<u8>(),
                std::mem::size_of_val(slice),
            )
        }
    }
}

// -----------------------------------------------------------------------------
// Matrix math helpers (matching Three.js column-major Matrix4 & hybrid-temporal)
// -----------------------------------------------------------------------------

/// Extract row-major 3×4 affine transform from a Three.js column-major 4×4 matrix.
#[inline]
pub fn col_major_to_row_major_3x4(m: &[f32; 16]) -> [f32; 12] {
    [
        m[0], m[4], m[8], m[12], // row 0
        m[1], m[5], m[9], m[13], // row 1
        m[2], m[6], m[10], m[14], // row 2
    ]
}

/// Multiply two Three.js column-major 4×4 matrices (`a * b`).
#[inline]
pub fn mul_mat4(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    mul_mat4_f64(&a.map(f64::from), &b.map(f64::from)).map(|v| v as f32)
}

#[inline]
fn mul_mat4_f64(a: &[f64; 16], b: &[f64; 16]) -> [f64; 16] {
    let mut out = [0.0f64; 16];
    for c in 0..4 {
        let b0 = b[c * 4];
        let b1 = b[c * 4 + 1];
        let b2 = b[c * 4 + 2];
        let b3 = b[c * 4 + 3];
        out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    out
}

/// Invert a Three.js column-major 4×4 matrix (exact general 4×4 inverse matching
/// `THREE.Matrix4.invert()`). Returns `None` if singular or non-finite.
#[inline]
pub fn invert_mat4(m: &[f32; 16]) -> Option<[f32; 16]> {
    let inv = invert_mat4_f64(&m.map(f64::from))?.map(|v| v as f32);
    inv.iter().all(|x| x.is_finite()).then_some(inv)
}

#[inline]
fn invert_mat4_f64(m: &[f64; 16]) -> Option<[f64; 16]> {
    let n11 = m[0];
    let n21 = m[1];
    let n31 = m[2];
    let n41 = m[3];
    let n12 = m[4];
    let n22 = m[5];
    let n32 = m[6];
    let n42 = m[7];
    let n13 = m[8];
    let n23 = m[9];
    let n33 = m[10];
    let n43 = m[11];
    let n14 = m[12];
    let n24 = m[13];
    let n34 = m[14];
    let n44 = m[15];

    let t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43
        - n23 * n32 * n44
        + n22 * n33 * n44;
    let t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43
        + n13 * n32 * n44
        - n12 * n33 * n44;
    let t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43
        - n13 * n22 * n44
        + n12 * n23 * n44;
    let t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33
        + n13 * n22 * n34
        - n12 * n23 * n34;

    let det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
    if !det.is_finite() || det == 0.0 {
        return None;
    }
    let det_inv = 1.0 / det;
    if !det_inv.is_finite() {
        return None;
    }

    let out = [
        t11 * det_inv,
        (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44
            - n21 * n33 * n44)
            * det_inv,
        (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44
            + n21 * n32 * n44)
            * det_inv,
        (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43
            - n21 * n32 * n43)
            * det_inv,
        t12 * det_inv,
        (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44
            + n11 * n33 * n44)
            * det_inv,
        (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44
            - n11 * n32 * n44)
            * det_inv,
        (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43
            + n11 * n32 * n43)
            * det_inv,
        t13 * det_inv,
        (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44
            - n11 * n23 * n44)
            * det_inv,
        (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44
            + n11 * n22 * n44)
            * det_inv,
        (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43
            - n11 * n22 * n43)
            * det_inv,
        t14 * det_inv,
        (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34
            + n11 * n23 * n34)
            * det_inv,
        (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34
            - n11 * n22 * n34)
            * det_inv,
        (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33
            + n11 * n22 * n33)
            * det_inv,
    ];
    if out.iter().all(|v| v.is_finite()) {
        Some(out)
    } else {
        None
    }
}

// A valid high-precision transform can collapse when packed for the TLAS.
// Validate the actual 3x4 basis, independently of the inverse used for motion.
#[inline]
fn gpu_basis_valid(m: &[f32; 12]) -> bool {
    // Evaluate the packed coefficients in f64 so large and tiny finite
    // scales cannot overflow or underflow during the determinant test.
    let m = m.map(f64::from);
    let det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8])
        + m[2] * (m[4] * m[9] - m[5] * m[8]);
    m.iter().all(|v| v.is_finite()) && det != 0.0
}

/// Keep the composed pose at the parent matrix's precision through reprojection. Both are affine.
#[inline]
fn compose_instance(parent: &[f64; 16], local: &[u32]) -> [f64; 16] {
    let mut out = [0.0; 16];
    for col in (0..16).step_by(4) {
        let x = f64::from(f32::from_bits(local[col]));
        let y = f64::from(f32::from_bits(local[col + 1]));
        let z = f64::from(f32::from_bits(local[col + 2]));
        let w = if col == 12 { 1.0 } else { 0.0 };
        for row in 0..4 {
            out[col + row] =
                parent[row] * x + parent[row + 4] * y + parent[row + 8] * z + parent[row + 12] * w;
        }
    }
    out
}

/// Transform a 3D point by a column-major 4×4 matrix into 4D homogeneous f64 coordinates,
/// matching `raster/src/world.rs::transform`.
#[inline]
fn transform_point_f64(m: &[f64; 16], p: [f32; 3]) -> [f64; 4] {
    let (x, y, z) = (f64::from(p[0]), f64::from(p[1]), f64::from(p[2]));
    [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
        m[3] * x + m[7] * y + m[11] * z + m[15],
    ]
}

/// Transform a local bounding sphere `[cx, cy, cz, r]` into world space (f64),
/// matching `THREE.Sphere.applyMatrix4` and `raster/src/world.rs`.
#[inline]
fn transform_sphere_f64(m: &[f64; 16], local: [f32; 4]) -> [f64; 4] {
    let p = transform_point_f64(m, [local[0], local[1], local[2]]);
    let w = if p[3] != 0.0 { 1.0 / p[3] } else { 0.0 };
    let col_len2 = |c: usize| {
        let a = m[c];
        let b = m[c + 1];
        let d = m[c + 2];
        a * a + b * b + d * d
    };
    let scale = col_len2(0).max(col_len2(4)).max(col_len2(8)).sqrt();
    [p[0] * w, p[1] * w, p[2] * w, f64::from(local[3]) * scale]
}

// -----------------------------------------------------------------------------
// Instance shadow & pool allocator
// -----------------------------------------------------------------------------

/// Per-primitive shadow state for Strategy 2 (native zero-copy `u32` word diff
/// that catches unannounced typed-array mutations while preserving exact motion
/// history and clean moving->static resets).
#[derive(Default)]
struct InstanceShadow {
    has_world: bool,
    /// Raw bit snapshot of `instanceMatrix` (`16 * count` words) when instanced.
    local_bits: Vec<u32>,
    /// Raw bit snapshot of `instanceColor` (`3 * count` words) when tinted.
    color_bits: Vec<u32>,
    /// Whether each instance had a valid matrix on the previous frame.
    has_prev: Vec<bool>,
    /// Whether each instance emitted a non-identity `motion_3x4` on the previous
    /// frame (guarantees a 1-frame reset to `IDENTITY_3X4` when it stops moving).
    was_moving: Vec<bool>,
    /// Whether each instance's current transform is finite and invertible.
    valid: Vec<bool>,
    // Local indices survive instance pool relocation. A build can only
    // consume a selection synchronized for this scene's current epoch.
    ray_epoch: u64,
    ray_moves: Vec<u32>,
    /// The records are out of date: the GPU has placed the copies.
    away: bool,
    /// The epoch and the number of its last entry in [`placed::Placed`].
    listed: (u64, usize),
    /// The copies to look at the next time even if nobody has written to them. Of any other the same matrices have nothing
    /// to say. None: of all copies.
    again: Option<Vec<u32>>,
}

impl InstanceShadow {
    fn resize(&mut self, count: usize, instanced: bool, has_color: bool) {
        self.again = None;
        if instanced {
            self.local_bits.resize(count * 16, 0);
        } else {
            self.local_bits.clear();
        }
        if has_color {
            self.color_bits.resize(count * 3, 0);
        } else {
            self.color_bits.clear();
        }
        self.has_prev.resize(count, false);
        self.was_moving.resize(count, false);
        self.valid.resize(count, false);
    }

    fn reset_history(&mut self) {
        self.has_world = false;
        self.has_prev.fill(false);
        self.was_moving.fill(false);
        self.valid.fill(false);
    }
}

/// Contiguous pool of `GpuInstance` records with free-span reuse and
/// contiguous dirty-range tracking for staging-belt uploads.
#[derive(Default)]
struct InstancePool {
    records: Vec<GpuInstance>,
    /// Free spans `(offset, len)` kept sorted by offset and coalesced on free.
    free_spans: Vec<(u32, u32)>,
    /// Contiguous `[start..end)` dirty record range since last GPU upload.
    dirty: Option<(u32, u32)>,
}

impl InstancePool {
    fn alloc(&mut self, count: u32) -> u32 {
        if count == 0 {
            return 0;
        }
        if let Some(pos) = self.free_spans.iter().position(|&(_, len)| len >= count) {
            let (off, len) = self.free_spans[pos];
            if len == count {
                self.free_spans.remove(pos);
            } else {
                self.free_spans[pos] = (off + count, len - count);
            }
            for rec in &mut self.records[off as usize..(off + count) as usize] {
                *rec = GpuInstance::default();
            }
            self.mark_dirty_range(off, off + count);
            return off;
        }
        let off = self.records.len() as u32;
        self.records
            .resize(self.records.len() + count as usize, GpuInstance::default());
        self.mark_dirty_range(off, off + count);
        off
    }

    fn free(&mut self, offset: u32, count: u32) {
        if count == 0 {
            return;
        }
        let mut start = offset;
        let mut len = count;
        let pos = self
            .free_spans
            .partition_point(|&(off, _)| off < start);
        if pos > 0 {
            let (poff, plen) = self.free_spans[pos - 1];
            if poff + plen == start {
                start = poff;
                len += plen;
                self.free_spans.remove(pos - 1);
                let cur_pos = pos - 1;
                if cur_pos < self.free_spans.len() {
                    let (noff, nlen) = self.free_spans[cur_pos];
                    if start + len == noff {
                        len += nlen;
                        self.free_spans.remove(cur_pos);
                    }
                }
                self.free_spans.insert(cur_pos, (start, len));
                // Trim trailing free span if it reaches the end of `records`.
                if let Some(&(last_off, last_len)) = self.free_spans.last() {
                    if last_off as usize + last_len as usize == self.records.len() {
                        self.records.truncate(last_off as usize);
                        self.free_spans.pop();
                        if let Some((ds, de)) = self.dirty {
                            let new_end = de.min(last_off);
                            self.dirty = (ds < new_end).then_some((ds, new_end));
                        }
                    }
                }
                return;
            }
        }
        if pos < self.free_spans.len() {
            let (noff, nlen) = self.free_spans[pos];
            if start + len == noff {
                len += nlen;
                self.free_spans.remove(pos);
            }
        }
        self.free_spans.insert(pos, (start, len));
        if let Some(&(last_off, last_len)) = self.free_spans.last() {
            if last_off as usize + last_len as usize == self.records.len() {
                self.records.truncate(last_off as usize);
                self.free_spans.pop();
                if let Some((ds, de)) = self.dirty {
                    let new_end = de.min(last_off);
                    self.dirty = (ds < new_end).then_some((ds, new_end));
                }
            }
        }
    }

    #[inline]
    fn mark_dirty(&mut self, index: u32) {
        self.mark_dirty_range(index, index + 1);
    }

    #[inline]
    fn mark_dirty_range(&mut self, start: u32, end: u32) {
        if start >= end {
            return;
        }
        self.dirty = match self.dirty {
            Some((s, e)) => Some((s.min(start), e.max(end))),
            None => Some((start, end)),
        };
    }

    fn take_dirty(&mut self) -> Option<(u32, u32)> {
        self.dirty.take()
    }
}

// -----------------------------------------------------------------------------
// Visibility / Painter Sort output
// -----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawRoute {
    StandardOpaque,
    ThreeFallback,
}

#[derive(Clone, Copy, Debug)]
pub struct VisibleDraw {
    pub primitive: PrimitiveId,
    pub mesh: MeshId,
    pub material: MaterialId,
    pub instance_offset: u32,
    pub instance_count: u32,
    pub route: DrawRoute,
    pub transparent: bool,
    pub depth: f64,
    ordinal: u64,
    object_id: u64,
    group_order: f64,
    render_order: f64,
    sort_depth: f64,
}

impl VisibleDraw {
    #[inline]
    fn compare(&self, b: &Self) -> Ordering {
        // Matches Three.js r187 WebGPU painter sort & `raster/src/world.rs::Draw::compare`.
        self.transparent
            .cmp(&b.transparent)
            .then_with(|| self.group_order.total_cmp(&b.group_order))
            .then_with(|| self.render_order.total_cmp(&b.render_order))
            .then_with(|| self.sort_depth.total_cmp(&b.sort_depth))
            .then_with(|| self.object_id.cmp(&b.object_id))
            .then_with(|| self.ordinal.cmp(&b.ordinal))
    }
}

/// Summary of a primitive's instance update pass (consumed by `GPUScene` upload
/// and `ray::Scene` TLAS synchronization).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SyncOutcome {
    /// Number of instances whose `GpuInstance` record changed this frame.
    pub updated: u32,
    /// Number of instances with valid (finite, invertible) transforms.
    pub valid: u32,
    /// True if any instance moved (non-identity motion) or stopped moving this frame.
    pub motion_changed: bool,
}

/// Inputs for registering or updating a primitive's static metadata (cold path).
#[derive(Clone, Debug)]
pub struct PrimitiveDesc {
    pub object_id: u64,
    pub flags: PrimFlags,
    pub layers: u32,
    /// The visibility mask in the low byte, then the faces, as in a row of `buildRayScene`.
    pub rt_mask: u16,
    pub mesh: MeshId,
    pub material: MaterialId,
    pub group_order: f64,
    pub render_order: f64,
    pub instance_count: u32,
    /// Optional object-level local cull sphere (e.g. `InstancedMesh.boundingSphere`
    /// or `SkinnedMesh.boundingSphere`). Falls back to `MeshRecord.local_sphere`.
    pub local_cull_sphere: Option<[f32; 4]>,
}

// -----------------------------------------------------------------------------
// Authoritative RetainedWorld (SoA)
// -----------------------------------------------------------------------------

#[derive(Default)]
struct GenerationalPool<T> {
    slots: Vec<Option<T>>,
    generations: Vec<u32>,
    free: Vec<usize>,
}

impl<T> GenerationalPool<T> {
    fn new() -> Self {
        // Reserve index 0 as the invalid/null sentinel.
        Self {
            slots: vec![None],
            generations: vec![0],
            free: Vec::new(),
        }
    }

    fn insert(&mut self, value: T) -> Option<u32> {
        if let Some(idx) = self.free.pop() {
            let generation = self.generations[idx];
            self.slots[idx] = Some(value);
            return Some(pack_handle(idx, generation));
        }
        let idx = self.slots.len();
        if idx > INDEX_MASK as usize {
            return None;
        }
        self.slots.push(Some(value));
        self.generations.push(0);
        Some(pack_handle(idx, 0))
    }

    fn get(&self, raw: u32) -> Option<&T> {
        let (idx, generation) = unpack_handle(raw)?;
        if *self.generations.get(idx)? != generation {
            return None;
        }
        self.slots.get(idx)?.as_ref()
    }

    fn get_mut(&mut self, raw: u32) -> Option<&mut T> {
        let (idx, generation) = unpack_handle(raw)?;
        if *self.generations.get(idx)? != generation {
            return None;
        }
        self.slots.get_mut(idx)?.as_mut()
    }

    fn remove(&mut self, raw: u32) -> Option<T> {
        let (idx, generation) = unpack_handle(raw)?;
        if *self.generations.get(idx)? != generation {
            return None;
        }
        let old = self.slots.get_mut(idx)?.take()?;
        let next_gen = generation + 1;
        self.generations[idx] = next_gen;
        // Retire the slot once its generation wraps, matching `res::Slab`.
        if next_gen < GEN_LIMIT {
            self.free.push(idx);
        }
        Some(old)
    }
}

/// Flat Structure-of-Arrays store for primitives. Index 0 is reserved as sentinel.
struct PrimitiveSoA {
    alive: Vec<bool>,
    generations: Vec<u32>,
    free: Vec<usize>,
    object_id: Vec<u64>,
    flags: Vec<PrimFlags>,
    layers: Vec<u32>,
    rt_mask: Vec<u16>,
    mesh: Vec<MeshId>,
    material: Vec<MaterialId>,
    group_order: Vec<f64>,
    render_order: Vec<f64>,
    ordinal: Vec<u64>,
    has_custom_cull_sphere: Vec<bool>,
    local_cull_sphere: Vec<[f32; 4]>,
    world_matrix: Vec<[f64; 16]>,
    world_sphere: Vec<[f64; 4]>,
    depth_point: Vec<[f64; 4]>,
    instance_offset: Vec<u32>,
    instance_count: Vec<u32>,
    shadow: Vec<InstanceShadow>,
    // Indexed by primitive and local copy, never by the movable instance pool offset.
    ray_slots: Vec<Vec<u32>>,
    dirty_epoch: Vec<u64>,
}

impl PrimitiveSoA {
    fn new() -> Self {
        Self {
            alive: vec![false],
            generations: vec![0],
            free: Vec::new(),
            object_id: vec![0],
            flags: vec![PrimFlags::NONE],
            layers: vec![0],
            rt_mask: vec![0],
            mesh: vec![MeshId(0)],
            material: vec![MaterialId(0)],
            group_order: vec![0.0],
            render_order: vec![0.0],
            ordinal: vec![0],
            has_custom_cull_sphere: vec![false],
            local_cull_sphere: vec![[0.0; 4]],
            world_matrix: vec![IDENTITY_4X4.map(f64::from)],
            world_sphere: vec![[0.0; 4]],
            depth_point: vec![[0.0, 0.0, 0.0, 1.0]],
            instance_offset: vec![0],
            instance_count: vec![0],
            shadow: vec![InstanceShadow::default()],
            ray_slots: vec![Vec::new()],
            dirty_epoch: vec![0],
        }
    }

    #[inline]
    fn resolve(&self, id: PrimitiveId) -> Option<usize> {
        let (idx, generation) = unpack_handle(id.0)?;
        if idx < self.alive.len() && self.alive[idx] && self.generations[idx] == generation {
            Some(idx)
        } else {
            None
        }
    }
}

/// GPU-side backing buffer for `GPUScene` instance records (native-raster feature).
#[cfg(feature = "native-raster")]
#[derive(Default)]
struct GpuSceneBuffer {
    buffer_id: u32,
    capacity: u32,
}

#[cfg(feature = "native-raster")]
impl GpuSceneBuffer {
    fn ensure_and_upload(&mut self, device: &wgpu::Device, pool: &mut InstancePool) -> Option<u32> {
        let len = pool.records.len() as u32;
        if len == 0 {
            let _ = pool.take_dirty();
            return (self.buffer_id != 0).then_some(self.buffer_id);
        }
        let mut full_upload = false;
        if self.buffer_id == 0 || len > self.capacity {
            if self.buffer_id != 0 {
                crate::raster::release(self.buffer_id);
                self.buffer_id = 0;
            }
            let new_cap = len.next_power_of_two().max(64);
            let byte_size = u64::from(new_cap) * std::mem::size_of::<GpuInstance>() as u64;
            let buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("threert.gpu_scene.instances"),
                size: byte_size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let id = crate::raster::insert_buffer(buf);
            if id == 0 {
                return None;
            }
            self.buffer_id = id;
            self.capacity = new_cap;
            full_upload = true;
        }
        let dirty = pool.take_dirty();
        let range = if full_upload {
            Some((0u32, len))
        } else {
            dirty.filter(|&(s, e)| s < e && e <= len)
        };
        if let Some((start, end)) = range {
            let slice = &pool.records[start as usize..end as usize];
            let byte_offset = u64::from(start) * std::mem::size_of::<GpuInstance>() as u64;
            if !crate::raster::upload(self.buffer_id, byte_offset, GpuInstance::slice_as_bytes(slice))
            {
                // Preserve dirty range so a transient failure can retry on next frame.
                pool.mark_dirty_range(start, end);
                return None;
            }
        }
        Some(self.buffer_id)
    }

    fn release(&mut self) {
        if self.buffer_id != 0 {
            crate::raster::release(self.buffer_id);
            self.buffer_id = 0;
            self.capacity = 0;
        }
    }
}

/// One committed binding. The generational primitive handle and local copy
/// identify the source even if its instance buffer is repacked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RayBinding {
    pub primitive: PrimitiveId,
    pub instance: u32,
    pub slot: u32,
}

/// Membership changes are separate from transform dirtiness. Consumers
/// retire the old bindings before applying additions from the same build.
#[derive(Default)]
pub struct RayChanges {
    pub epoch: u64,
    /// Replace the consumer's entire retained mapping with the additions.
    pub snapshot: bool,
    pub removed: Vec<RayBinding>,
    pub added: Vec<RayBinding>,
}

impl RayChanges {
    fn replace(&mut self, primitive: PrimitiveId, before: &[u32], after: &[u32]) {
        for i in 0..before.len().max(after.len()) {
            let old = before.get(i).copied().unwrap_or(u32::MAX);
            let new = after.get(i).copied().unwrap_or(u32::MAX);
            self.rebind(primitive, i as u32, old, new);
        }
    }

    fn rebind(&mut self, primitive: PrimitiveId, instance: u32, old: u32, new: u32) {
        if old == new {
            return;
        }
        let binding = |slot| RayBinding { primitive, instance, slot };
        if old != u32::MAX {
            self.removed.push(binding(old));
        }
        if new != u32::MAX {
            self.added.push(binding(new));
        }
    }
}

#[cfg(feature = "ray-query")]
pub(crate) struct RayBatch<'a> {
    pub mesh: &'a MeshRecord,
    pub mask: u16,
    pub slots: &'a [u32],
    pub records: &'a [GpuInstance],
    pub moved: &'a [u32],
}

/// Unified retained scene world shared across native rasterization and HWRT.
pub struct RetainedWorld {
    meshes: GenerationalPool<MeshRecord>,
    materials: GenerationalPool<MaterialRecord>,
    prims: PrimitiveSoA,
    instances: InstancePool,
    visible: Vec<VisibleDraw>,
    dirty_instances: Vec<u32>,
    epoch: u64,
    next_ordinal: u64,
    ray_changes: Option<RayChanges>,
    placed: placed::Placed,
    #[cfg(feature = "native-raster")]
    gpu_instances: GpuSceneBuffer,
}

impl Default for RetainedWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl RetainedWorld {
    pub fn new() -> Self {
        Self {
            meshes: GenerationalPool::new(),
            materials: GenerationalPool::new(),
            prims: PrimitiveSoA::new(),
            instances: InstancePool::default(),
            visible: Vec::new(),
            dirty_instances: Vec::new(),
            epoch: 0,
            next_ordinal: 1,
            ray_changes: None,
            placed: Default::default(),
            #[cfg(feature = "native-raster")]
            gpu_instances: GpuSceneBuffer::default(),
        }
    }

    #[inline]
    pub fn begin_frame(&mut self) -> u64 {
        self.epoch += 1;
        self.dirty_instances.clear();
        self.placed.clear();
        self.epoch
    }

    #[inline]
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Called only once the corresponding TLAS build has succeeded. A new
    /// gather can overwrite transform scratch but never the published bindings.
    pub fn commit_ray_frame(&mut self) {
        let snapshot = self.ray_changes.is_none();
        let changes = self.ray_changes.get_or_insert_with(RayChanges::default);
        changes.epoch = self.epoch;
        changes.snapshot = snapshot;
        changes.removed.clear();
        changes.added.clear();
    }

    /// A rejected binding can leave a mixture of old and new slots after
    /// a successful build. Drop the whole mapping, preserving the live TLAS.
    /// The next successful gather must rebind every retained batch.
    pub fn discard_ray_bindings(&mut self) {
        self.ray_changes = None;
        for slots in &mut self.prims.ray_slots {
            slots.clear();
        }
    }

    /// None means there is no complete publication to consume.
    pub fn ray_changes(&self) -> Option<&RayChanges> {
        self.ray_changes.as_ref()
    }

    /// How many copies a primitive has, and 0 if it is gone.
    pub fn instance_count(&self, id: PrimitiveId) -> u32 {
        self.prims.resolve(id).map_or(0, |idx| self.prims.instance_count[idx])
    }

    pub fn ray_slot(&self, id: PrimitiveId, instance: usize) -> Option<u32> {
        let idx = self.prims.resolve(id)?;
        self.prims.ray_slots[idx]
            .get(instance)
            .copied()
            .filter(|&s| s != u32::MAX)
    }

    #[cfg(feature = "ray-query")]
    pub(crate) fn ray_batch(&self, id: PrimitiveId) -> Option<RayBatch<'_>> {
        let idx = self.prims.resolve(id)?;
        let shadow = &self.prims.shadow[idx];
        let slots = &self.prims.ray_slots[idx];
        if shadow.ray_epoch != self.epoch
            || shadow.ray_moves.is_empty()
            || slots.len() != self.prims.instance_count[idx] as usize
            || self.ray_changes.as_ref()?.epoch.checked_add(1)? != self.epoch
        {
            return None;
        }
        let base = self.prims.instance_offset[idx] as usize;
        Some(RayBatch {
            mesh: self.mesh(self.prims.mesh[idx])?,
            mask: self.prims.rt_mask[idx],
            slots,
            records: &self.instances.records[base..base + slots.len()],
            moved: &shadow.ray_moves,
        })
    }

    /// Only new or structurally changed batches publish a slot vector.
    /// JS Int32Array -1 represents a singular copy with no ray instance.
    pub fn bind_ray_slots(&mut self, id: PrimitiveId, slots: Vec<u32>) -> bool {
        let Some(idx) = self.prims.resolve(id) else {
            return false;
        };
        let Some(changes) = self.ray_changes.as_mut() else {
            return false;
        };
        let valid = &self.prims.shadow[idx].valid;
        if self.epoch == 0
            || changes.epoch != self.epoch
            || slots.len() != self.prims.instance_count[idx] as usize
            || slots.len() != valid.len()
            || slots
                .iter()
                .zip(valid)
                .any(|(&slot, &live)| (slot != u32::MAX) != live)
        {
            return false;
        }
        let previous = &mut self.prims.ray_slots[idx];
        changes.replace(id, previous, &slots);
        *previous = slots;
        self.prims.shadow[idx].again = None;
        true
    }

    /// The same for a batch whose slots are bound, with `(copy, slot)` for those alone that have come or gone.
    pub fn rebind_ray_slots(&mut self, id: PrimitiveId, changed: &[(u32, u32)]) -> bool {
        let Some(idx) = self.prims.resolve(id) else { return false };
        let Some(changes) = self.ray_changes.as_mut() else { return false };
        let (valid, slots) = (&self.prims.shadow[idx].valid, &mut self.prims.ray_slots[idx]);
        let fits = |&(copy, slot): &(u32, u32)| valid.get(copy as usize) == Some(&(slot != u32::MAX));
        if self.epoch == 0 || changes.epoch != self.epoch || slots.len() != valid.len() || !changed.iter().all(fits) {
            return false;
        }
        for &(copy, slot) in changed {
            changes.rebind(id, copy, std::mem::replace(&mut slots[copy as usize], slot), slot);
        }
        true
    }

    /// Someone has written to the copies from the first to before the second of each pair, since the last time or before.
    pub fn written(&mut self, id: PrimitiveId, copies: &[[u32; 2]]) {
        let Some(idx) = self.prims.resolve(id) else { return };
        let count = self.prims.instance_count[idx];
        let copies = || copies.iter().map(|&[first, end]| first..end.min(count));
        // With so many of them a look at all copies is as quick.
        let most = copies().map(|c| c.len()).sum::<usize>() > count as usize / 4;
        let again = &mut self.prims.shadow[idx].again;
        *again = again.take().filter(|_| !most).map(|mut again| {
            again.extend(copies().flatten());
            again
        });
    }

    // -- Meshes ---------------------------------------------------------------

    pub fn insert_mesh(&mut self, record: MeshRecord) -> Option<MeshId> {
        self.meshes.insert(record).map(MeshId)
    }

    pub fn update_mesh(&mut self, id: MeshId, record: MeshRecord) -> bool {
        let Some(slot) = self.meshes.get_mut(id.0) else {
            return false;
        };
        let bounds_changed =
            slot.local_sphere != record.local_sphere || slot.depth_center != record.depth_center;
        let new_local_sphere = record.local_sphere;
        let new_depth_center = record.depth_center;
        *slot = record;
        if bounds_changed {
            for idx in 1..self.prims.alive.len() {
                if self.prims.alive[idx] && self.prims.mesh[idx] == id {
                    if !self.prims.has_custom_cull_sphere[idx] {
                        self.prims.local_cull_sphere[idx] = new_local_sphere;
                        self.prims.world_sphere[idx] =
                            transform_sphere_f64(&self.prims.world_matrix[idx], new_local_sphere);
                    }
                    self.prims.depth_point[idx] =
                        transform_point_f64(&self.prims.world_matrix[idx], new_depth_center);
                }
            }
        }
        true
    }

    pub fn mesh(&self, id: MeshId) -> Option<&MeshRecord> {
        self.meshes.get(id.0)
    }

    pub fn remove_mesh(&mut self, id: MeshId) -> bool {
        self.meshes.remove(id.0).is_some()
    }

    // -- Materials ------------------------------------------------------------

    pub fn insert_material(&mut self, record: MaterialRecord) -> Option<MaterialId> {
        self.materials.insert(record).map(MaterialId)
    }

    pub fn update_material(&mut self, id: MaterialId, record: MaterialRecord) -> bool {
        let Some(slot) = self.materials.get_mut(id.0) else {
            return false;
        };
        *slot = record;
        true
    }

    pub fn material(&self, id: MaterialId) -> Option<&MaterialRecord> {
        self.materials.get(id.0)
    }

    pub fn remove_material(&mut self, id: MaterialId) -> bool {
        self.materials.remove(id.0).is_some()
    }

    // -- Primitives -----------------------------------------------------------

    pub fn insert_primitive(&mut self, desc: PrimitiveDesc) -> Option<PrimitiveId> {
        let mesh = self.meshes.get(desc.mesh.0)?;
        let _mat = self.materials.get(desc.material.0)?;
        let has_custom_cull = desc.local_cull_sphere.is_some();
        let local_sphere = desc.local_cull_sphere.unwrap_or(mesh.local_sphere);
        let depth_center = mesh.depth_center;

        let identity = IDENTITY_4X4.map(f64::from);
        let count = desc.instance_count;
        let offset = self.instances.alloc(count);
        let mut shadow = InstanceShadow::default();
        shadow.resize(count as usize, count > 1, false);
        let ordinal = self.next_ordinal;
        self.next_ordinal += 1;

        let idx = if let Some(free_idx) = self.prims.free.pop() {
            self.prims.alive[free_idx] = true;
            self.prims.object_id[free_idx] = desc.object_id;
            self.prims.flags[free_idx] = desc.flags;
            self.prims.layers[free_idx] = desc.layers;
            self.prims.rt_mask[free_idx] = desc.rt_mask;
            self.prims.mesh[free_idx] = desc.mesh;
            self.prims.material[free_idx] = desc.material;
            self.prims.group_order[free_idx] = desc.group_order;
            self.prims.render_order[free_idx] = desc.render_order;
            self.prims.ordinal[free_idx] = ordinal;
            self.prims.has_custom_cull_sphere[free_idx] = has_custom_cull;
            self.prims.local_cull_sphere[free_idx] = local_sphere;
            self.prims.world_matrix[free_idx] = identity;
            self.prims.world_sphere[free_idx] = transform_sphere_f64(&identity, local_sphere);
            self.prims.depth_point[free_idx] = transform_point_f64(&identity, depth_center);
            self.prims.instance_offset[free_idx] = offset;
            self.prims.instance_count[free_idx] = count;
            self.prims.shadow[free_idx] = shadow;
            self.prims.dirty_epoch[free_idx] = self.epoch;
            free_idx
        } else {
            let idx = self.prims.alive.len();
            if idx > INDEX_MASK as usize {
                self.instances.free(offset, count);
                return None;
            }
            self.prims.alive.push(true);
            self.prims.generations.push(0);
            self.prims.object_id.push(desc.object_id);
            self.prims.flags.push(desc.flags);
            self.prims.layers.push(desc.layers);
            self.prims.rt_mask.push(desc.rt_mask);
            self.prims.mesh.push(desc.mesh);
            self.prims.material.push(desc.material);
            self.prims.group_order.push(desc.group_order);
            self.prims.render_order.push(desc.render_order);
            self.prims.ordinal.push(ordinal);
            self.prims.has_custom_cull_sphere.push(has_custom_cull);
            self.prims.local_cull_sphere.push(local_sphere);
            self.prims.world_matrix.push(identity);
            self.prims
                .world_sphere
                .push(transform_sphere_f64(&identity, local_sphere));
            self.prims
                .depth_point
                .push(transform_point_f64(&identity, depth_center));
            self.prims.instance_offset.push(offset);
            self.prims.instance_count.push(count);
            self.prims.shadow.push(shadow);
            self.prims.ray_slots.push(Vec::new());
            self.prims.dirty_epoch.push(self.epoch);
            idx
        };

        let id = PrimitiveId(pack_handle(idx, self.prims.generations[idx]));
        let meta = [desc.material.0, desc.mesh.0, desc.flags.0, id.0];
        for i in 0..count {
            self.instances.records[(offset + i) as usize].meta = meta;
        }
        Some(id)
    }

    pub fn update_primitive(&mut self, id: PrimitiveId, desc: PrimitiveDesc) -> bool {
        let Some(idx) = self.prims.resolve(id) else {
            return false;
        };
        let Some(mesh) = self.meshes.get(desc.mesh.0) else {
            return false;
        };
        if self.materials.get(desc.material.0).is_none() {
            return false;
        }
        let has_custom_cull = desc.local_cull_sphere.is_some();
        let local_sphere = desc.local_cull_sphere.unwrap_or(mesh.local_sphere);
        let depth_center = mesh.depth_center;

        self.prims.shadow[idx].ray_epoch = 0;
        let old_count = self.prims.instance_count[idx];
        let old_offset = self.prims.instance_offset[idx];
        let mut offset = old_offset;
        if desc.instance_count != old_count {
            self.dirty_instances
                .retain(|&s| s < old_offset || s >= old_offset + old_count);
            let new_offset = self.instances.alloc(desc.instance_count);
            let keep = old_count.min(desc.instance_count) as usize;
            for i in 0..keep {
                self.instances.records[new_offset as usize + i] =
                    self.instances.records[old_offset as usize + i];
            }
            self.instances.free(old_offset, old_count);
            offset = new_offset;
            self.prims.instance_offset[idx] = offset;
            self.prims.instance_count[idx] = desc.instance_count;
            let shadow = &mut self.prims.shadow[idx];
            let was_instanced = !shadow.local_bits.is_empty();
            let had_color = !shadow.color_bits.is_empty();
            shadow.resize(desc.instance_count as usize, was_instanced, had_color);
        }
        self.prims.object_id[idx] = desc.object_id;
        self.prims.flags[idx] = desc.flags;
        self.prims.layers[idx] = desc.layers;
        self.prims.rt_mask[idx] = desc.rt_mask;
        self.prims.mesh[idx] = desc.mesh;
        self.prims.material[idx] = desc.material;
        self.prims.group_order[idx] = desc.group_order;
        self.prims.render_order[idx] = desc.render_order;
        self.prims.has_custom_cull_sphere[idx] = has_custom_cull;
        self.prims.local_cull_sphere[idx] = local_sphere;
        self.prims.world_sphere[idx] =
            transform_sphere_f64(&self.prims.world_matrix[idx], local_sphere);
        self.prims.depth_point[idx] =
            transform_point_f64(&self.prims.world_matrix[idx], depth_center);
        self.prims.dirty_epoch[idx] = self.epoch;

        let meta = [desc.material.0, desc.mesh.0, desc.flags.0, id.0];
        for i in 0..desc.instance_count {
            let slot = (offset + i) as usize;
            // A metadata update must not re-enable a zero-scale instance.
            if self.prims.shadow[idx].valid[i as usize] && self.instances.records[slot].meta != meta
            {
                self.instances.records[slot].meta = meta;
                self.instances.mark_dirty(offset + i);
            }
        }
        true
    }

    pub fn remove_primitive(&mut self, id: PrimitiveId) -> bool {
        let Some(idx) = self.prims.resolve(id) else {
            return false;
        };
        if let Some(changes) = self.ray_changes.as_mut() {
            changes.replace(id, &self.prims.ray_slots[idx], &[]);
        }
        self.prims.ray_slots[idx] = Vec::new();
        self.prims.alive[idx] = false;
        let off = self.prims.instance_offset[idx];
        let count = self.prims.instance_count[idx];
        self.dirty_instances
            .retain(|&s| s < off || s >= off + count);
        self.instances.free(off, count);
        self.prims.instance_offset[idx] = 0;
        self.prims.instance_count[idx] = 0;
        self.prims.shadow[idx] = InstanceShadow::default();

        let next_gen = self.prims.generations[idx] + 1;
        self.prims.generations[idx] = next_gen;
        if next_gen < GEN_LIMIT {
            self.prims.free.push(idx);
        }
        true
    }

    // -- Hot path: Native zero-copy diff + transform + motion computation -----

    /// Synchronize transforms (and optional per-instance matrices & colors) for
    /// one primitive.
    ///
    /// Implements Strategy 2:
    /// - When `world_ver_unchanged` is true AND `local_matrices` / `local_colors`
    ///   are `None` (a rigid mesh whose ThreeRT `__trtWorldVer` did not advance),
    ///   only resets `motion_3x4` back to identity if it moved on the previous frame
    ///   and otherwise returns in O(1) with zero matrix math.
    /// - For `InstancedMesh` (or unversioned vanilla Three.js meshes), diffs the
    ///   raw `u32` word slice directly in native Rust so unannounced typed-array
    ///   mutations are always caught at native SIMD speed.
    pub fn sync_primitive_transforms(
        &mut self,
        id: PrimitiveId,
        world_matrix: &[f32; 16],
        world_ver_unchanged: bool,
        local_matrices: Option<&[u32]>,
        local_colors: Option<&[u32]>,
    ) -> Option<SyncOutcome> {
        let flags = if world_ver_unchanged {
            SYNC_WORLD_UNCHANGED
        } else {
            0
        };
        self.sync_transforms(
            id,
            flags,
            &world_matrix.map(f64::from),
            local_matrices,
            local_colors,
            None,
        )
        .map(|(outcome, _)| outcome)
    }

    /// Synchronize transforms and optional per-instance colors for one primitive
    /// while streaming only dirty (or forced) instances directly into a caller
    /// scratch buffer (`WORLD_SYNC_STRIDE = 26` u32 words per emitted instance).
    ///
    /// Emitted indices are guaranteed strictly ascending (`0 <= idx < count`),
    /// allowing JS callers to retain contiguous unchanged runs in O(dirty_count).
    /// Returns `None` if `id` is stale or any input/output slice is too small.
    pub fn sync_primitive_transforms_packed(
        &mut self,
        id: PrimitiveId,
        sync_flags: u32,
        world_matrix: &[f64; 16],
        local_matrices: Option<&[u32]>,
        local_colors: Option<&[u32]>,
        out_words: &mut [u32],
    ) -> Option<u32> {
        self.sync_transforms(
            id,
            sync_flags,
            world_matrix,
            local_matrices,
            local_colors,
            Some(out_words),
        )
        .map(|(_, emitted)| emitted)
    }

    // Both entry points share the same history. A forced export is not itself a GPU change.
    fn sync_transforms(
        &mut self,
        id: PrimitiveId,
        sync_flags: u32,
        world_matrix: &[f64; 16],
        local_matrices: Option<&[u32]>,
        local_colors: Option<&[u32]>,
        mut output: Option<&mut [u32]>,
    ) -> Option<(SyncOutcome, u32)> {
        let idx = self.prims.resolve(id)?;
        let count = self.prims.instance_count[idx] as usize;
        let base_offset = self.prims.instance_offset[idx];
        let mesh_id = self.prims.mesh[idx];
        let mat_id = self.prims.material[idx];
        let flags = self.prims.flags[idx];
        let local_sphere = self.prims.local_cull_sphere[idx];
        let depth_center = self.meshes.get(mesh_id.0)?.depth_center;

        let is_instanced = local_matrices.is_some();
        if let Some(lm) = local_matrices {
            if lm.len() < count.checked_mul(16)? {
                return None;
            }
        }
        if let Some(lc) = local_colors {
            if lc.len() < count.checked_mul(3)? {
                return None;
            }
        }
        if let Some(out) = &output {
            if out.len() < count.checked_mul(WORLD_SYNC_STRIDE)? {
                return None;
            }
        }

        let follows = sync_flags & SYNC_RESET_HISTORY == 0
            && self
                .ray_changes
                .as_ref()
                .is_some_and(|r| r.epoch + 1 == self.epoch);
        if follows
            && sync_flags & SYNC_PLACE != 0
            && let (Some(local), Some(out)) = (local_matrices, output.as_deref_mut())
            && let Some(result) = self.place(idx, sync_flags, world_matrix, local, local_colors, out)
        {
            return Some((SyncOutcome::default(), result));
        }
        let mut batch = follows
            && sync_flags & (SYNC_RAY_BATCH | SYNC_FORCE_ALL) == SYNC_RAY_BATCH
            && self.prims.ray_slots[idx].len() == count;
        let shadow = &mut self.prims.shadow[idx];
        let slots = &self.prims.ray_slots[idx];
        let returns = std::mem::take(&mut shadow.away);
        shadow.again = None;
        shadow.ray_epoch = 0;
        shadow.ray_moves.clear();
        let was_instanced = !shadow.local_bits.is_empty();
        let had_color = !shadow.color_bits.is_empty();
        let has_color = local_colors.is_some();
        let instanced_changed = was_instanced != is_instanced;
        if shadow.has_prev.len() != count
            || (is_instanced && shadow.local_bits.len() != count * 16)
            || (has_color && shadow.color_bits.len() != count * 3)
            || (!has_color && had_color)
        {
            // A switch to a single parent still needs the previous local pose.
            shadow.resize(count, is_instanced || was_instanced, has_color);
        }

        let force_all = (sync_flags & SYNC_FORCE_ALL) != 0;
        if (sync_flags & SYNC_RESET_HISTORY) != 0 {
            shadow.reset_history();
        }

        let previous_parent = self.prims.world_matrix[idx];
        let world_unchanged = (sync_flags & SYNC_WORLD_UNCHANGED) != 0;
        let parent_changed = !shadow.has_world
            || (!world_unchanged && self.prims.world_matrix[idx] != *world_matrix);
        // An unchanged local pose L cancels in (P_old L) * inverse(P_new L).
        // Compute the shared motion once, with Three's parent precision, before
        // narrowing for the GPU. Rotating a pool must not introduce different
        // per-copy errors into the temporal filter.
        let parent_motion = if parent_changed && shadow.has_world && !instanced_changed {
            invert_mat4_f64(world_matrix).and_then(|inverse| {
                let delta = mul_mat4_f64(&previous_parent, &inverse);
                let motion = col_major_to_row_major_3x4(&delta.map(|v| v as f32));
                motion.iter().all(|v| v.is_finite()).then_some(motion)
            })
        } else {
            None
        };
        if parent_changed {
            shadow.has_world = true;
            self.prims.world_matrix[idx] = *world_matrix;
            self.prims.world_sphere[idx] = transform_sphere_f64(world_matrix, local_sphere);
            self.prims.depth_point[idx] = transform_point_f64(world_matrix, depth_center);
        }

        let meta = [mat_id.0, mesh_id.0, flags.0, id.0];
        let mut emitted: usize = 0;
        let mut outcome = SyncOutcome::default();

        #[inline(always)]
        fn write_entry(
            out: &mut [u32],
            emitted: usize,
            inst_idx: u32,
            dirty_flags: u32,
            world_3x4: &[f32; 12],
            motion_3x4: &[f32; 12],
        ) {
            let base = emitted * WORLD_SYNC_STRIDE;
            out[base] = inst_idx;
            out[base + 1] = dirty_flags;
            for k in 0..12 {
                out[base + 2 + k] = world_3x4[k].to_bits();
                out[base + 14 + k] = motion_3x4[k].to_bits();
            }
        }

        for i in 0..count {
            let slot = base_offset + i as u32;
            let rec = &mut self.instances.records[slot as usize];

            let range = i * 16..(i + 1) * 16;
            let local = local_matrices.map(|lm| &lm[range.clone()]);
            let local_changed = local
                .is_some_and(|src| !shadow.has_prev[i] || shadow.local_bits[range.clone()] != *src);

            let mut color_changed = false;
            if let Some(lc) = local_colors {
                let src = &lc[i * 3..(i + 1) * 3];
                let dst = &mut shadow.color_bits[i * 3..(i + 1) * 3];
                if !had_color || !shadow.has_prev[i] || dst != src {
                    dst.copy_from_slice(src);
                    rec.tint = [
                        f32::from_bits(src[0]),
                        f32::from_bits(src[1]),
                        f32::from_bits(src[2]),
                        1.0,
                    ];
                    color_changed = true;
                }
            } else if had_color {
                rec.tint = [1.0, 1.0, 1.0, 1.0];
                color_changed = true;
            }

            let transform_dirty =
                !shadow.has_prev[i] || parent_changed || local_changed || instanced_changed || returns && shadow.valid[i];
            let was_moving = shadow.was_moving[i];
            let mut moved = false;
            if transform_dirty {
                // Reconstruct the previous pose from the inputs already held for
                // change detection. Rounding either world before the relative
                // transform loses small translations and perturbs reprojection.
                let parent = &self.prims.world_matrix[idx];
                let current = local.map_or_else(|| *parent, |m| compose_instance(parent, m));
                let transform = col_major_to_row_major_3x4(&current.map(|v| v as f32));
                if gpu_basis_valid(&transform)
                    && let Some(inv) = invert_mat4_f64(&current)
                    && inv.iter().all(|v| (*v as f32).is_finite())
                {
                    if batch {
                        if slots[i] == u32::MAX {
                            batch = false;
                        } else if returns || rec.world_3x4 != transform {
                            shadow.ray_moves.push(i as u32);
                        }
                    }
                    rec.world_3x4 = transform;
                    rec.meta = meta;
                    if shadow.has_prev[i] && shadow.valid[i] {
                        if let Some(motion) = parent_motion.filter(|_| !local_changed) {
                            rec.motion_3x4 = motion;
                            moved = true;
                        } else {
                            let previous = if was_instanced {
                                compose_instance(
                                    &previous_parent,
                                    &shadow.local_bits[range.clone()],
                                )
                            } else {
                                previous_parent
                            };
                            if previous != current {
                                let delta = mul_mat4_f64(&previous, &inv).map(|v| v as f32);
                                if delta.iter().all(|v| v.is_finite()) {
                                    rec.motion_3x4 = col_major_to_row_major_3x4(&delta);
                                    moved = true;
                                }
                            }
                        }
                    }
                    shadow.valid[i] = true;
                } else {
                    // Any membership change takes the regular path for this whole batch.
                    if batch && slots[i] != u32::MAX {
                        batch = false;
                    }
                    // Singular instances have neither an active GPU record nor motion history.
                    rec.world_3x4 = [0.0; 12];
                    rec.meta = [0; 4];
                    shadow.valid[i] = false;
                }
                if local_changed && let Some(src) = local {
                    shadow.local_bits[range].copy_from_slice(src);
                }
                shadow.has_prev[i] = true;
            }
            let stopped = was_moving && !moved;
            outcome.valid += u32::from(shadow.valid[i]);
            if transform_dirty || stopped {
                if !moved {
                    rec.motion_3x4 = IDENTITY_3X4;
                }
                shadow.was_moving[i] = moved;
                outcome.motion_changed |= moved || stopped;
            }
            let changed = transform_dirty || color_changed || stopped;
            if !changed && !force_all {
                continue;
            }
            if let Some(out) = output.as_deref_mut() {
                let mut dirty = 0;
                if shadow.valid[i] {
                    dirty |= DIRTY_VALID;
                }
                if moved {
                    dirty |= DIRTY_MOVED;
                }
                if stopped {
                    dirty |= DIRTY_STOPPED;
                }
                if color_changed {
                    dirty |= DIRTY_COLOR;
                }
                if transform_dirty || force_all {
                    dirty |= DIRTY_TRANSFORM;
                }
                write_entry(
                    out,
                    emitted,
                    i as u32,
                    dirty,
                    &rec.world_3x4,
                    &rec.motion_3x4,
                );
                emitted += 1;
            }
            if changed {
                self.instances.mark_dirty(slot);
                self.dirty_instances.push(slot);
                outcome.updated += 1;
            }
        }

        if !is_instanced {
            shadow.local_bits.clear();
        }
        if outcome.updated > 0 {
            self.prims.dirty_epoch[idx] = self.epoch;
        }
        let mut result = emitted as u32;
        if batch {
            shadow.ray_epoch = self.epoch;
            result |= RAY_BATCH_READY;
            if !shadow.ray_moves.is_empty() {
                result |= RAY_BATCH_MOVED;
            }
        }
        Some((outcome, result))
    }

    // -- Frustum culling & deterministic r187 painter sort --------------------

    /// Cull visible primitives against `frustum_planes` and `camera_layers` and
    /// optionally sort them in exact Three.js r187 WebGPU painter order.
    pub fn project_visible(
        &mut self,
        frustum_planes: &[[f64; 4]; 6],
        proj_z_row: [f64; 4],
        camera_layers: u32,
        reversed_depth: bool,
        sort: bool,
    ) -> &[VisibleDraw] {
        self.visible.clear();
        let len = self.prims.alive.len();
        for idx in 1..len {
            if !self.prims.alive[idx] {
                continue;
            }
            let flags = self.prims.flags[idx];
            if !flags.contains(PrimFlags::VISIBLE) || (self.prims.layers[idx] & camera_layers) == 0
            {
                continue;
            }
            let count = self.prims.instance_count[idx];
            if count == 0 || !self.prims.shadow[idx].valid.iter().any(|&v| v) {
                continue;
            }
            if flags.contains(PrimFlags::FRUSTUM_CULL) {
                let [sx, sy, sz, radius] = self.prims.world_sphere[idx];
                if !sx.is_finite() || !sy.is_finite() || !sz.is_finite() || !radius.is_finite() {
                    continue;
                }
                if frustum_planes
                    .iter()
                    .any(|p| p[0] * sx + p[1] * sy + p[2] * sz + p[3] < -radius)
                {
                    continue;
                }
            }
            let [dx, dy, dz, dw] = self.prims.depth_point[idx];
            let depth =
                proj_z_row[0] * dx + proj_z_row[1] * dy + proj_z_row[2] * dz + proj_z_row[3] * dw;
            if !depth.is_finite() {
                continue;
            }
            let transparent = flags.contains(PrimFlags::TRANSPARENT);
            let flip = transparent ^ reversed_depth;
            let route = if flags.is_native_standard() {
                DrawRoute::StandardOpaque
            } else {
                DrawRoute::ThreeFallback
            };
            self.visible.push(VisibleDraw {
                primitive: PrimitiveId(pack_handle(idx, self.prims.generations[idx])),
                mesh: self.prims.mesh[idx],
                material: self.prims.material[idx],
                instance_offset: self.prims.instance_offset[idx],
                instance_count: count,
                route,
                transparent,
                depth,
                ordinal: self.prims.ordinal[idx],
                object_id: self.prims.object_id[idx],
                group_order: self.prims.group_order[idx],
                render_order: self.prims.render_order[idx],
                sort_depth: if flip { -depth } else { depth },
            });
        }
        if sort {
            self.visible.sort_unstable_by(VisibleDraw::compare);
        }
        &self.visible
    }

    // -- Read-only accessors & GPU synchronization ----------------------------

    #[inline]
    pub fn instance_records(&self) -> &[GpuInstance] {
        &self.instances.records
    }

    #[inline]
    pub fn dirty_instances(&self) -> &[u32] {
        &self.dirty_instances
    }

    /// Take and clear the contiguous `[start..end)` dirty record range in
    /// `instance_records()`.
    #[inline]
    pub fn take_dirty_instance_span(&mut self) -> Option<(u32, u32)> {
        self.instances.take_dirty()
    }

    #[inline]
    pub fn instance_valid(&self, id: PrimitiveId, instance: usize) -> bool {
        let Some(idx) = self.prims.resolve(id) else {
            return false;
        };
        self.prims.shadow[idx]
            .valid
            .get(instance)
            .copied()
            .unwrap_or(false)
    }

    /// Ensure the native `GPUScene` instance storage buffer exists and upload
    /// only the dirty record span through the shared staging belt.
    #[cfg(feature = "native-raster")]
    pub fn sync_gpu_instances(&mut self, device: &wgpu::Device) -> Option<u32> {
        self.gpu_instances
            .ensure_and_upload(device, &mut self.instances)
    }

    #[cfg(feature = "native-raster")]
    pub fn gpu_instances_buffer(&self) -> Option<u32> {
        (self.gpu_instances.buffer_id != 0).then_some(self.gpu_instances.buffer_id)
    }

    #[cfg(feature = "native-raster")]
    pub fn release_gpu(&mut self) {
        self.gpu_instances.release();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn translate(x: f32, y: f32, z: f32) -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0, // col 0
            0.0, 1.0, 0.0, 0.0, // col 1
            0.0, 0.0, 1.0, 0.0, // col 2
            x, y, z, 1.0, // col 3
        ]
    }

    pub(crate) fn unit_mesh() -> MeshRecord {
        MeshRecord {
            pos_buf: 1,
            pos_rev: 1,
            vertex_count: 3,
            idx_buf: 0,
            idx_rev: 0,
            idx_count: 0,
            idx_width: 0,
            normal_buf: 0,
            uv_buf: 0,
            sections: None,
            rt_proxy: None,
            local_sphere: [0.0, 0.0, 0.0, 1.0],
            depth_center: [0.0, 0.0, 0.0],
        }
    }

    pub(crate) fn std_material() -> MaterialRecord {
        MaterialRecord {
            flags: PrimFlags::STANDARD_OPAQUE,
            version: 1,
            table_row: 0,
            surface_hash: 42,
        }
    }

    #[test]
    fn gpu_instance_layout_is_128_bytes_and_aligned() {
        assert_eq!(std::mem::size_of::<GpuInstance>(), 128);
        assert_eq!(std::mem::align_of::<GpuInstance>(), 4);
        let rec = GpuInstance::default();
        assert_eq!(GpuInstance::slice_as_bytes(std::slice::from_ref(&rec)).len(), 128);
    }

    #[test]
    fn rigid_primitive_transform_motion_reset_and_singular_rejection() {
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();
        let prim = world
            .insert_primitive(PrimitiveDesc {
                object_id: 10,
                flags: PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE),
                layers: 1,
                rt_mask: 0x07,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 1,
                local_cull_sphere: None,
            })
            .unwrap();

        // Frame 1: initial placement -> identity motion.
        world.begin_frame();
        let m1 = translate(10.0, 0.0, 0.0);
        let out1 = world
            .sync_primitive_transforms(prim, &m1, false, None, None)
            .unwrap();
        assert_eq!(out1.updated, 1);
        assert_eq!(out1.valid, 1);
        assert!(!out1.motion_changed);
        assert_eq!(world.instance_records()[0].world_3x4[3], 10.0);
        assert_eq!(world.instance_records()[0].motion_3x4, IDENTITY_3X4);

        // Frame 2: move +5 on X -> prev * inv(curr) translates by -5 on X.
        world.begin_frame();
        let m2 = translate(15.0, 0.0, 0.0);
        let out2 = world
            .sync_primitive_transforms(prim, &m2, false, None, None)
            .unwrap();
        assert_eq!(out2.updated, 1);
        assert!(out2.motion_changed);
        assert!((world.instance_records()[0].motion_3x4[3] - (-5.0)).abs() < 1e-5);

        // Frame 3: object stops (even with world_ver_unchanged=true) -> MUST reset motion to identity once!
        world.begin_frame();
        let out3 = world
            .sync_primitive_transforms(prim, &m2, true, None, None)
            .unwrap();
        assert_eq!(out3.updated, 1);
        assert!(out3.motion_changed);
        assert_eq!(world.instance_records()[0].motion_3x4, IDENTITY_3X4);

        // Frame 4: stays stopped -> 0 updates, 0 dirty uploads.
        world.begin_frame();
        let out4 = world
            .sync_primitive_transforms(prim, &m2, true, None, None)
            .unwrap();
        assert_eq!(out4.updated, 0);
        assert!(!out4.motion_changed);
        assert!(world.dirty_instances().is_empty());

        // Frame 5: singular matrix (zero scale) -> marked invalid, no NaN written.
        world.begin_frame();
        let zero = [0.0f32; 16];
        let out5 = world
            .sync_primitive_transforms(prim, &zero, false, None, None)
            .unwrap();
        assert_eq!(out5.valid, 0);
        assert!(!world.instance_valid(prim, 0));
        assert!(world.instance_records()[0].world_3x4.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn instanced_word_diff_catches_unannounced_mutations_and_reclaims_spans() {
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();
        let count = 64u32;
        let prim = world
            .insert_primitive(PrimitiveDesc {
                object_id: 20,
                flags: PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE),
                layers: 1,
                rt_mask: 0x07,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: count,
                local_cull_sphere: None,
            })
            .unwrap();

        let mut local_f32 = vec![0.0f32; count as usize * 16];
        for i in 0..count as usize {
            local_f32[i * 16..(i + 1) * 16].copy_from_slice(&translate(i as f32, 0.0, 0.0));
        }
        let to_bits = |v: &[f32]| -> Vec<u32> { v.iter().map(|x| x.to_bits()).collect() };

        // Frame 1: upload all 64 instances.
        world.begin_frame();
        let bits1 = to_bits(&local_f32);
        let out1 = world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, false, Some(&bits1), None)
            .unwrap();
        assert_eq!(out1.updated, 64);
        assert_eq!(out1.valid, 64);

        // Frame 2: unannounced edit to ONLY instance 37 (world_ver_unchanged=true!).
        world.begin_frame();
        local_f32[37 * 16 + 13] = 9.5; // move +9.5 on Y
        let bits2 = to_bits(&local_f32);
        let out2 = world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, true, Some(&bits2), None)
            .unwrap();
        assert_eq!(out2.updated, 1, "only instance 37 should be updated");
        assert_eq!(world.dirty_instances(), &[37]);
        assert!((world.instance_records()[37].world_3x4[7] - 9.5).abs() < 1e-5);
        assert!((world.instance_records()[37].motion_3x4[7] - (-9.5)).abs() < 1e-5);

        // Frame 3: remove primitive and verify generational invalidation + span reclamation.
        assert!(world.remove_primitive(prim));
        assert!(world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, false, None, None)
            .is_none());
        assert_eq!(world.instance_records().len(), 0, "trailing free span must truncate");
    }

    #[test]
    fn frustum_cull_and_r187_painter_sort_order() {
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();

        let mk = |w: &mut RetainedWorld, id: u64, flags: PrimFlags, layers: u32, order: f64, z: f32| {
            let p = w
                .insert_primitive(PrimitiveDesc {
                    object_id: id,
                    flags,
                    layers,
                    rt_mask: 1,
                    mesh,
                    material: mat,
                    group_order: 0.0,
                    render_order: order,
                    instance_count: 1,
                    local_cull_sphere: None,
                })
                .unwrap();
            w.sync_primitive_transforms(p, &translate(0.0, 0.0, z), false, None, None);
            p
        };

        let std_flags = PrimFlags::VISIBLE
            .union(PrimFlags::FRUSTUM_CULL)
            .union(PrimFlags::STANDARD_OPAQUE);
        let custom_flags = std_flags.union(PrimFlags::CUSTOM_TSL);
        let trans_flags = PrimFlags::VISIBLE
            .union(PrimFlags::FRUSTUM_CULL)
            .union(PrimFlags::TRANSPARENT);

        let far_opaque = mk(&mut world, 1, std_flags, 1, 0.0, 20.0);
        let near_opaque = mk(&mut world, 2, custom_flags, 1, 0.0, 5.0);
        let culled_outside = mk(&mut world, 3, std_flags, 1, 0.0, 500.0);
        let wrong_layer = mk(&mut world, 4, std_flags, 2, 0.0, 5.0);
        let near_trans = mk(&mut world, 5, trans_flags, 1, 0.0, 4.0);
        let far_trans = mk(&mut world, 6, trans_flags, 1, 0.0, 15.0);
        let _ = (culled_outside, wrong_layer);

        // Simple frustum box: -100 <= x,y,z <= 100.
        let planes = [
            [1.0, 0.0, 0.0, 100.0],
            [-1.0, 0.0, 0.0, 100.0],
            [0.0, 1.0, 0.0, 100.0],
            [0.0, -1.0, 0.0, 100.0],
            [0.0, 0.0, 1.0, 100.0],
            [0.0, 0.0, -1.0, 100.0],
        ];
        // Depth = z (larger = farther).
        let proj_z = [0.0, 0.0, 1.0, 0.0];

        // Normal depth: opaque front-to-back (near -> far), then transparent back-to-front (far -> near).
        let draws = world.project_visible(&planes, proj_z, 1, false, true);
        let ids: Vec<_> = draws.iter().map(|d| d.primitive).collect();
        assert_eq!(ids, vec![near_opaque, far_opaque, far_trans, near_trans]);
        assert_eq!(draws[0].route, DrawRoute::ThreeFallback);
        assert_eq!(draws[1].route, DrawRoute::StandardOpaque);
        assert_eq!(draws[2].route, DrawRoute::ThreeFallback);

        // Reversed depth flips both opaque and transparent depth sort directions.
        let rev = world.project_visible(&planes, proj_z, 1, true, true);
        let rev_ids: Vec<_> = rev.iter().map(|d| d.primitive).collect();
        assert_eq!(rev_ids, vec![far_opaque, near_opaque, near_trans, far_trans]);
    }

    #[cfg(feature = "native-raster")]
    #[test]
    fn gpu_scene_and_raster_storage_index_uploads_use_staging_belt() {
        let (dev, _) = wgpu::Device::noop(&Default::default());
        crate::STATE.with(|s| {
            *s.borrow_mut() = crate::State::default();
        });

        // 1. Verify raster::upload now supports STORAGE and INDEX native buffers.
        let storage_buf = dev.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test storage"),
            size: 256,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let sid = crate::raster::insert_buffer(storage_buf);
        assert!(crate::raster::upload(sid, 0, &[1u8; 16]));
        assert!(!crate::raster::upload(sid, 2, &[1u8; 16]), "misaligned offset must fail");

        let index_buf = dev.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test index"),
            size: 64,
            usage: crate::raster::geometry_usage(
                &dev,
                wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            ),
            mapped_at_creation: false,
        });
        let iid = crate::raster::insert_buffer(index_buf);
        assert!(crate::raster::upload(iid, 0, &[0u8; 12]));

        // 2. Verify RetainedWorld::sync_gpu_instances uploads dirty span via staging belt.
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();
        let prim = world
            .insert_primitive(PrimitiveDesc {
                object_id: 1,
                flags: PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE),
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 2,
                local_cull_sphere: None,
            })
            .unwrap();
        world.begin_frame();
        let mut local = vec![0u32; 32];
        for k in 0..16 {
            local[k] = IDENTITY_4X4[k].to_bits();
            local[16 + k] = translate(3.0, 0.0, 0.0)[k].to_bits();
        }
        world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, false, Some(&local), None)
            .unwrap();

        let gpu_id = world.sync_gpu_instances(&dev).expect("GPUScene buffer allocated");
        assert_eq!(world.gpu_instances_buffer(), Some(gpu_id));
        crate::STATE.with(|s| {
            let st = s.borrow();
            assert!(st.writes.ops.iter().any(|&(id, off, _, len)| id == gpu_id && off == 0 && len == 256));
        });

        assert!(crate::raster::release(sid));
        assert!(crate::raster::release(iid));

        // The page owns both the world and the slab containing its GPU buffer.
        crate::STATE.with(|s| s.borrow_mut().world = world);
        crate::reset_page(false);
        crate::STATE.with(|s| {
            let st = s.borrow();
            assert!(st.world.gpu_instances_buffer().is_none());
            assert!(st.world.instance_records().is_empty());
            assert!(st.slab.raster_access(gpu_id).is_none());
        });
    }

    #[test]
    fn bugbot_edge_cases_singular_drop_local_mesh_bounds_dirty_prune_ordinal() {
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();
        let std_flags = PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE);
        let planes = [
            [1.0, 0.0, 0.0, 100.0],
            [-1.0, 0.0, 0.0, 100.0],
            [0.0, 1.0, 0.0, 100.0],
            [0.0, -1.0, 0.0, 100.0],
            [0.0, 0.0, 1.0, 100.0],
            [0.0, 0.0, -1.0, 100.0],
        ];
        let proj_z = [0.0, 0.0, 1.0, 0.0];

        // 1. Singular transform writes zero matrix and is excluded by project_visible.
        let p_sing = world
            .insert_primitive(PrimitiveDesc {
                object_id: 1,
                flags: std_flags,
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 1,
                local_cull_sphere: None,
            })
            .unwrap();
        world.begin_frame();
        world
            .sync_primitive_transforms(p_sing, &[0.0; 16], false, None, None)
            .unwrap();
        assert_eq!(world.instance_records()[0].world_3x4, [0.0; 12]);
        assert!(world.project_visible(&planes, proj_z, 1, false, true).is_empty());

        // 2. Dropping local_matrices recomputes world transform back to parent.
        let mut local = [0u32; 16];
        let offset_m = translate(7.0, 0.0, 0.0);
        for k in 0..16 {
            local[k] = offset_m[k].to_bits();
        }
        world.begin_frame();
        world
            .sync_primitive_transforms(p_sing, &IDENTITY_4X4, false, Some(&local), None)
            .unwrap();
        assert!((world.instance_records()[0].world_3x4[3] - 7.0).abs() < 1e-6);
        world.begin_frame();
        let drop_out = world
            .sync_primitive_transforms(p_sing, &IDENTITY_4X4, false, None, None)
            .unwrap();
        assert_eq!(drop_out.updated, 1);
        assert!((world.instance_records()[0].world_3x4[3] - 0.0).abs() < 1e-6);

        // 3. update_mesh updates depth_point and local_sphere on static primitives immediately.
        let mut moved_mesh = unit_mesh();
        moved_mesh.depth_center = [0.0, 0.0, 42.0];
        assert!(world.update_mesh(mesh, moved_mesh));
        let vis = world.project_visible(&planes, proj_z, 1, false, true);
        assert_eq!(vis.len(), 1);
        assert!((vis[0].depth - 42.0).abs() < 1e-6);

        // 4. Removing a primitive prunes its indices from dirty_instances.
        assert!(!world.dirty_instances().is_empty());
        assert!(world.remove_primitive(p_sing));
        assert!(world.dirty_instances().is_empty());

        // 5. Recycled SoA slot gets a strictly larger monotonic ordinal.
        let p_a = world
            .insert_primitive(PrimitiveDesc {
                object_id: 10,
                flags: std_flags,
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 1,
                local_cull_sphere: None,
            })
            .unwrap();
        let p_b = world
            .insert_primitive(PrimitiveDesc {
                object_id: 10,
                flags: std_flags,
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 1,
                local_cull_sphere: None,
            })
            .unwrap();
        world.sync_primitive_transforms(p_a, &IDENTITY_4X4, false, None, None);
        world.sync_primitive_transforms(p_b, &IDENTITY_4X4, false, None, None);
        assert!(world.remove_primitive(p_a));
        let p_c = world
            .insert_primitive(PrimitiveDesc {
                object_id: 10,
                flags: std_flags,
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 1,
                local_cull_sphere: None,
            })
            .unwrap();
        world.sync_primitive_transforms(p_c, &IDENTITY_4X4, false, None, None);
        let ordered: Vec<_> = world
            .project_visible(&planes, proj_z, 1, false, true)
            .iter()
            .map(|d| d.primitive)
            .collect();
        assert_eq!(ordered, vec![p_b, p_c]);
    }

    #[test]
    fn committed_ray_membership_survives_repacking_and_abandoned_frames() {
        let mut world = RetainedWorld::new();
        let mut desc = PrimitiveDesc {
            object_id: 73,
            flags: PrimFlags::VISIBLE,
            layers: 1,
            rt_mask: 7,
            mesh: world.insert_mesh(unit_mesh()).unwrap(),
            material: world.insert_material(std_material()).unwrap(),
            group_order: 0.0,
            render_order: 0.0,
            instance_count: 3,
            local_cull_sphere: None,
        };
        let id = world.insert_primitive(desc.clone()).unwrap();
        let binding = |instance, slot| RayBinding {
            primitive: id,
            instance,
            slot,
        };
        let sync = |world: &mut RetainedWorld, id, count, singular: Option<usize>| {
            let mut bits = IDENTITY_4X4.map(f32::to_bits).repeat(count);
            if let Some(index) = singular {
                bits[16 * index] = 0;
            }
            world
                .sync_primitive_transforms(id, &IDENTITY_4X4, false, Some(&bits), None)
                .unwrap();
        };
        let epoch = world.begin_frame();
        sync(&mut world, id, 3, Some(1));
        world.commit_ray_frame();
        assert!(!world.bind_ray_slots(id, vec![8, 1, 6]));
        assert!(world.bind_ray_slots(id, vec![8, u32::MAX, 6]));
        assert_eq!(
            world.ray_changes().unwrap().added,
            [binding(0, 8), binding(2, 6)]
        );
        assert_eq!(world.ray_slot(id, 1), None);

        // Shrink the scratch pool, then abandon the build. The committed
        // tail remains addressable even though its physical row was freed.
        world.begin_frame();
        desc.instance_count = 1;
        assert!(world.update_primitive(id, desc.clone()));
        sync(&mut world, id, 1, None);
        assert!(!world.bind_ray_slots(id, vec![8]));
        assert_eq!(world.ray_slot(id, 2), Some(6));
        assert_eq!(world.ray_changes().unwrap().epoch, epoch);
        world.begin_frame();
        desc.instance_count = 4;
        assert!(world.update_primitive(id, desc.clone()));
        sync(&mut world, id, 4, Some(2));
        world.commit_ray_frame();
        assert!(world.bind_ray_slots(id, vec![8, 2, u32::MAX, 3]));
        assert_eq!(
            world.ray_changes().unwrap().added,
            [binding(1, 2), binding(3, 3)]
        );
        assert_eq!(world.ray_changes().unwrap().removed, [binding(2, 6)]);
        assert_eq!(world.ray_slot(id, 0), Some(8));

        world.begin_frame();
        sync(&mut world, id, 4, Some(2));
        world.commit_ray_frame();
        assert!(world.ray_changes().unwrap().added.is_empty());
        assert!(world.ray_changes().unwrap().removed.is_empty());
        assert_eq!(world.ray_slot(id, 3), Some(3));

        world.begin_frame();
        world.commit_ray_frame();
        assert!(world.remove_primitive(id));
        assert_eq!(
            world.ray_changes().unwrap().removed,
            [binding(0, 8), binding(1, 2), binding(3, 3)]
        );
        let next = world.insert_primitive(desc).unwrap();
        assert_ne!(next, id);
        assert_eq!(world.ray_slot(next, 0), None);
        assert_eq!(world.ray_slot(id, 0), None);
        assert!(!world.bind_ray_slots(id, vec![8]));
    }

    #[test]
    fn rejected_rebind_discards_the_whole_delta_and_requires_a_snapshot() {
        let mut world = RetainedWorld::new();
        let desc = PrimitiveDesc {
            object_id: 1,
            flags: PrimFlags::VISIBLE,
            layers: 1,
            rt_mask: 7,
            mesh: world.insert_mesh(unit_mesh()).unwrap(),
            material: world.insert_material(std_material()).unwrap(),
            group_order: 0.0,
            render_order: 0.0,
            instance_count: 1,
            local_cull_sphere: None,
        };
        let a = world.insert_primitive(desc.clone()).unwrap();
        let b = world
            .insert_primitive(PrimitiveDesc {
                object_id: 2,
                ..desc
            })
            .unwrap();
        world.begin_frame();
        for id in [a, b] {
            world
                .sync_primitive_transforms(id, &IDENTITY_4X4, false, None, None)
                .unwrap();
        }
        world.commit_ray_frame();
        assert!(world.bind_ray_slots(a, vec![0]));
        assert!(world.bind_ray_slots(b, vec![3]));
        assert!(world.ray_changes().unwrap().snapshot);

        // The new TLAS has slots 2 and 3. Batch A has already published
        // its move when B rejects a bad slot and loses its registration.
        world.begin_frame();
        world.commit_ray_frame();
        assert!(!world.ray_changes().unwrap().snapshot);
        assert!(world.bind_ray_slots(a, vec![2]));
        assert!(!world.bind_ray_slots(b, vec![u32::MAX]));
        world.discard_ray_bindings();
        assert!(world.remove_primitive(b));
        assert!(world.ray_changes().is_none());
        assert_eq!(world.ray_slot(a, 0), None);
        assert!(!world.bind_ray_slots(a, vec![2]));

        world.begin_frame(); // An abandoned gather cannot consume the reset.
        world.begin_frame();
        world.commit_ray_frame();
        assert!(world.bind_ray_slots(a, vec![2]));
        let snapshot = world.ray_changes().unwrap();
        assert!(snapshot.snapshot);
        assert!(snapshot.removed.is_empty());
        assert_eq!(
            snapshot.added,
            [RayBinding {
                primitive: a,
                instance: 0,
                slot: 2
            }]
        );

        world.begin_frame();
        world.commit_ray_frame();
        let delta = world.ray_changes().unwrap();
        assert!(!delta.snapshot);
        assert!(delta.added.is_empty() && delta.removed.is_empty());
    }

    #[test]
    fn packed_basis_checks_do_not_lose_extreme_finite_scales() {
        for scale in [1e-16_f32, -1e16_f32] {
            let mut m = IDENTITY_3X4;
            m[0] = scale;
            m[5] = scale;
            m[10] = scale;
            assert!(gpu_basis_valid(&m));
            m[10] = 0.0;
            assert!(!gpu_basis_valid(&m));
        }
        let mut m = IDENTITY_3X4;
        m[3] = f32::INFINITY;
        assert!(!gpu_basis_valid(&m));
    }

    #[test]
    fn motion_uses_previous_parent_and_local_before_narrowing() {
        let mut world = RetainedWorld::new();
        let desc = PrimitiveDesc {
            object_id: 1,
            flags: PrimFlags::VISIBLE,
            layers: 1,
            rt_mask: 1,
            mesh: world.insert_mesh(unit_mesh()).unwrap(),
            material: world.insert_material(std_material()).unwrap(),
            group_order: 0.0,
            render_order: 0.0,
            instance_count: 1,
            local_cull_sphere: None,
        };
        let id = world.insert_primitive(desc).unwrap();
        let mut out = [0; WORLD_SYNC_STRIDE];
        let mut parent = IDENTITY_4X4.map(f64::from);
        let mut sync = |matrix: &[f64; 16], local_x: Option<f32>, flags| {
            world.begin_frame();
            let local = local_x.map(|x| translate(x, 0.0, 0.0).map(f32::to_bits));
            let bits = local.as_ref().map(|m| m.as_slice());
            assert_eq!(
                world.sync_primitive_transforms_packed(id, flags, matrix, bits, None, &mut out),
                Some(1)
            );
            (f32::from_bits(out[5]), f32::from_bits(out[17]))
        };
        // Both world translations round to the same f32. Their relative
        // translation remains representable in the motion table.
        parent[12] = 1_000_000.0;
        assert_eq!(sync(&parent, Some(1.0), 0), (1_000_001.0, 0.0));
        parent[12] += 0.015625;
        assert_eq!(sync(&parent, Some(1.0), 0), (1_000_001.0, -0.015625));
        parent[12] += 0.015625;
        assert_eq!(sync(&parent, Some(2.0), 0), (1_000_002.0, -1.015625));
        let ignored = IDENTITY_4X4.map(f64::from);
        assert_eq!(
            sync(&ignored, Some(1.0), SYNC_WORLD_UNCHANGED),
            (1_000_001.0, 1.0)
        );
        assert_eq!(sync(&parent, None, 0), (1_000_000.0, 1.0));
        assert_eq!(sync(&parent, Some(1.0), 0), (1_000_001.0, -1.0));

        // Two different columns in f64 become identical in the GPU record.
        parent[1] = 1.0;
        parent[4] = 1.0;
        parent[5] = 1.0 + f64::from(f32::EPSILON) / 4.0;
        assert!(invert_mat4_f64(&parent).is_some());
        assert_eq!(sync(&parent, None, 0), (0.0, 0.0));
        assert_eq!(world.instance_records()[0].world_3x4, [0.0; 12]);
    }

    #[test]
    fn shared_parent_motion_survives_rounding_and_excludes_local_edits() {
        let mut world = RetainedWorld::new();
        let desc = PrimitiveDesc {
            object_id: 1,
            flags: PrimFlags::VISIBLE,
            layers: 1,
            rt_mask: 1,
            mesh: world.insert_mesh(unit_mesh()).unwrap(),
            material: world.insert_material(std_material()).unwrap(),
            group_order: 0.0,
            render_order: 0.0,
            instance_count: 3,
            local_cull_sphere: None,
        };
        let prim = world.insert_primitive(desc).unwrap();
        let mut locals = IDENTITY_4X4.map(f32::to_bits).repeat(3);
        locals[12] = 1_000_000.0f32.to_bits();
        locals[28] = (-1_000_000.0f32).to_bits();
        let mut out = [0; WORLD_SYNC_STRIDE * 3];
        let mut parent = IDENTITY_4X4.map(f64::from);
        for step in 0..3 {
            world.begin_frame();
            if step == 1 {
                // Smaller than one f32 step at either distant copy.
                parent[12] = 0.0125;
                locals[44] = 0.5f32.to_bits();
            }
            let n = world.sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&locals),
                None,
                &mut out,
            );
            assert_eq!(n, Some(3));
            for (copy, row) in out.chunks_exact(WORLD_SYNC_STRIDE).enumerate() {
                let dx = if copy == 2 { -0.5125 } else { -0.0125 };
                assert_eq!(row[1] & DIRTY_MOVED != 0, step == 1);
                assert_eq!(row[1] & DIRTY_STOPPED != 0, step == 2);
                assert_eq!(f32::from_bits(row[17]), if step == 1 { dx } else { 0.0 });
            }
        }
    }

    #[test]
    fn packed_sync_composes_before_narrowing_and_tracks_sub_float_parent_changes() {
        let mut world = RetainedWorld::new();
        let desc = PrimitiveDesc {
            object_id: 1,
            flags: PrimFlags::VISIBLE,
            layers: 1,
            rt_mask: 1,
            mesh: world.insert_mesh(unit_mesh()).unwrap(),
            material: world.insert_material(std_material()).unwrap(),
            group_order: 0.0,
            render_order: 0.0,
            instance_count: 1,
            local_cull_sphere: None,
        };
        let prim = world.insert_primitive(desc.clone()).unwrap();
        let mut parent = IDENTITY_4X4.map(f64::from);
        let local = translate(-1_000_000.0, 0.0, 0.0).map(f32::to_bits);
        let mut out = [0; WORLD_SYNC_STRIDE];
        for (step, offset) in [0.025, 0.0125].into_iter().enumerate() {
            world.begin_frame();
            parent[12] = 1_000_000.0 + offset;
            assert_eq!(parent[12] as f32, 1_000_000.0);
            let n = world.sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&local),
                None,
                &mut out,
            );
            assert_eq!(n, Some(1));
            assert_eq!(f32::from_bits(out[5]), offset as f32);
            assert_eq!(out[1] & DIRTY_MOVED != 0, step != 0);
            if step != 0 {
                assert_eq!(f32::from_bits(out[17]), 0.0125);
            }
        }

        // Both APIs operate on the same history, including stopped and invalid records.
        world.begin_frame();
        let still = world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, true, Some(&local), None)
            .unwrap();
        assert!(still.motion_changed);
        assert_eq!(world.instance_records()[0].motion_3x4, IDENTITY_3X4);
        assert_eq!(world.instance_records()[0].world_3x4[3], 0.0125);
        let singular = [0; 16];
        let invalid = world
            .sync_primitive_transforms(prim, &IDENTITY_4X4, false, Some(&singular), None)
            .unwrap();
        assert_eq!(invalid.valid, 0);
        assert!(world.update_primitive(prim, desc));
        assert_eq!(world.instance_records()[0].meta, [0; 4]);
        world.begin_frame();
        let emitted = world.sync_primitive_transforms_packed(
            prim,
            SYNC_FORCE_ALL,
            &IDENTITY_4X4.map(f64::from),
            Some(&singular),
            None,
            &mut out,
        );
        assert_eq!(emitted, Some(1));
        assert_eq!(out[1], DIRTY_TRANSFORM);
        assert!(world.dirty_instances().is_empty());
    }

    #[test]
    fn packed_instanced_sync_streams_only_dirty_and_preserves_resize_prefix() {
        let parent = IDENTITY_4X4.map(f64::from);
        let mut world = RetainedWorld::new();
        let mesh = world.insert_mesh(unit_mesh()).unwrap();
        let mat = world.insert_material(std_material()).unwrap();
        let prim = world
            .insert_primitive(PrimitiveDesc {
                object_id: 77,
                flags: PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE),
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 4,
                local_cull_sphere: None,
            })
            .unwrap();

        let mut local = vec![0u32; 4 * 16];
        let mut colors = vec![0u32; 4 * 3];
        for i in 0..4 {
            let m = translate(i as f32, 0.0, 0.0);
            for k in 0..16 {
                local[i * 16 + k] = m[k].to_bits();
            }
            colors[i * 3] = 1.0f32.to_bits();
            colors[i * 3 + 1] = 0.5f32.to_bits();
            colors[i * 3 + 2] = 0.25f32.to_bits();
        }
        let mut out = vec![0u32; 4 * WORLD_SYNC_STRIDE];

        // Capacity check rejects too-small output buffer.
        assert!(
            world
                .sync_primitive_transforms_packed(
                    prim,
                    SYNC_FORCE_ALL,
                    &parent,
                    Some(&local),
                    None,
                    &mut out[..10]
                )
                .is_none()
        );

        // Frame 1: initial sync emits all 4 valid instances.
        world.begin_frame();
        let n1 = world
            .sync_primitive_transforms_packed(
                prim,
                SYNC_FORCE_ALL,
                &parent,
                Some(&local),
                Some(&colors),
                &mut out,
            )
            .unwrap();
        assert_eq!(n1, 4);
        for k in 0..4 {
            let base = k * WORLD_SYNC_STRIDE;
            assert_eq!(out[base], k as u32);
            assert_eq!(out[base + 1], DIRTY_VALID | DIRTY_TRANSFORM | DIRTY_COLOR);
            assert!((f32::from_bits(out[base + 2 + 3]) - k as f32).abs() < 1e-6);
        }

        // Frame 2: steady frame emits 0 dirty instances.
        world.begin_frame();
        let n2 = world
            .sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&local),
                Some(&colors),
                &mut out,
            )
            .unwrap();
        assert_eq!(n2, 0);

        // Frame 3: move instance 1, recolor instance 2, make instance 3 singular.
        let moved = translate(11.0, 0.0, 0.0);
        for k in 0..16 {
            local[16 + k] = moved[k].to_bits();
        }
        colors[2 * 3] = 0.75f32.to_bits();
        for k in 0..16 {
            local[3 * 16 + k] = 0.0f32.to_bits();
        }
        world.begin_frame();
        let n3 = world
            .sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&local),
                Some(&colors),
                &mut out,
            )
            .unwrap();
        assert_eq!(n3, 3);
        // Entry 0: instance 1 moved by +10 on X -> motion_3x4 tx = -10.
        assert_eq!(out[0], 1);
        assert_eq!(out[1], DIRTY_VALID | DIRTY_TRANSFORM | DIRTY_MOVED);
        assert!((f32::from_bits(out[2 + 3]) - 11.0).abs() < 1e-6);
        assert!((f32::from_bits(out[14 + 3]) - (-10.0)).abs() < 1e-5);
        // Entry 1: instance 2 color only.
        let b1 = WORLD_SYNC_STRIDE;
        assert_eq!(out[b1], 2);
        assert_eq!(out[b1 + 1], DIRTY_VALID | DIRTY_COLOR);
        // Entry 2: instance 3 singular.
        let b2 = 2 * WORLD_SYNC_STRIDE;
        assert_eq!(out[b2], 3);
        assert_eq!(out[b2 + 1], DIRTY_TRANSFORM);

        // Frame 4: nothing changes -> only instance 1 emits DIRTY_STOPPED to reset motion.
        world.begin_frame();
        let n4 = world
            .sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&local),
                Some(&colors),
                &mut out,
            )
            .unwrap();
        assert_eq!(n4, 1);
        assert_eq!(out[0], 1);
        assert_eq!(out[1], DIRTY_VALID | DIRTY_STOPPED);
        assert!((f32::from_bits(out[14 + 3]) - 0.0).abs() < 1e-6);

        // Frame 5: grow primitive 4 -> 5, verify prefix 0..4 stays static & only slot 4 emits.
        assert!(world.update_primitive(
            prim,
            PrimitiveDesc {
                object_id: 77,
                flags: PrimFlags::VISIBLE.union(PrimFlags::STANDARD_OPAQUE),
                layers: 1,
                rt_mask: 1,
                mesh,
                material: mat,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 5,
                local_cull_sphere: None,
            },
        ));
        local.resize(5 * 16, 0);
        colors.resize(5 * 3, 0);
        let m4 = translate(4.0, 0.0, 0.0);
        for k in 0..16 {
            local[4 * 16 + k] = m4[k].to_bits();
        }
        out.resize(5 * WORLD_SYNC_STRIDE, 0);
        world.begin_frame();
        let n5 = world
            .sync_primitive_transforms_packed(
                prim,
                0,
                &parent,
                Some(&local),
                Some(&colors),
                &mut out,
            )
            .unwrap();
        assert_eq!(n5, 1);
        assert_eq!(out[0], 4);
        assert_eq!(out[1], DIRTY_VALID | DIRTY_TRANSFORM | DIRTY_COLOR);
    }
}

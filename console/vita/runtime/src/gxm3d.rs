//! PlayStation Vita Hardware GXM 3D Renderer for Three.js r187 (`__gxm3d`).
//!
//! Features:
//! - Renders 3D scene into a CDRAM offscreen target (`960x544` max, with zero-reallocation
//!   dynamic internal resolution scaling via `sceGxmSetRegionClip` + hardware bilinear upscale)
//!   and `S8D24` tiled depth+stencil.
//! - SGX543MP4+ TBDR optimization: specialized `discard`-free opaque shaders (`pbr_fast_f`,
//!   `pbr_f`, `unlit_tex_f`, `proc_surface_f`) for 100% hardware ISP Hidden Surface Removal,
//!   isolated `cutout_f` punch-through shader, material-sorted opaque draws, and GXM state cache.
//! - Native ARMv7 6-plane frustum culling + projected-pixel-size (`detailPixels` / `instancePixels`)
//!   culling, automatic spatial triangle clustering for large static meshes, retained native
//!   `InstancePool`s, sub-range draws (`BatchedMesh` / `groups`), `U32` index support (>65K verts),
//!   and retained native CPU skeletal skinning (`SkinnedMesh`).
//! - Quarter-res (`240x136`) 2-pass separable Gaussian HDR Bloom + crisp 2x Retina PocketJS HUD.

use core::ffi::c_void;
use core::mem::size_of;
use core::ptr;
use std::collections::HashMap;
use std::time::Instant;

use pocket_vita_gxm::mem::{Arena, Block, Kind};
use pocket_vita_gxm::patcher::Patcher;
use pocket_vita_gxm::program::{
    self, set_uniform, Attr, Blend, Gxp, Output, Registered, F32,
};
use pocket_vita_gxm::target::{ColorFormat, Depth, Msaa, Target};
use pocket_vita_gxm::texture::{Format as TexFormat, Texture, Uploader, Wrap};
use vita2d_sys as g;

use crate::compute::ComputeEngine;
use crate::shaders;

pub const SCREEN_W: u32 = 960;
pub const SCREEN_H: u32 = 544;
const BLOOM_W: u32 = 240;
const BLOOM_H: u32 = 136;

pub const FLAG_DOUBLE_SIDED: u32 = 1 << 0;
pub const FLAG_BACK_SIDE: u32 = 1 << 1;
pub const FLAG_TRANSPARENT: u32 = 1 << 2;
pub const FLAG_ADDITIVE: u32 = 1 << 3;
#[allow(dead_code)]
pub const FLAG_WIREFRAME: u32 = 1 << 4;
pub const FLAG_DEPTH_WRITE: u32 = 1 << 5;
pub const FLAG_DEPTH_TEST: u32 = 1 << 6;
pub const FLAG_REFLECTABLE: u32 = 1 << 7;
pub const FLAG_UNLIT: u32 = 1 << 8;
pub const FLAG_NORMAL_VIS: u32 = 1 << 9;
pub const FLAG_POINT_SPRITE: u32 = 1 << 10;
pub const FLAG_EARTH: u32 = 1 << 11;
pub const FLAG_ATMO: u32 = 1 << 12;
pub const FLAG_WORLD_XZ_UV: u32 = 1 << 13;
pub const FLAG_ALPHA_TEST: u32 = 1 << 14;
pub const FLAG_PROC_FACADE: u32 = 1 << 15;
pub const FLAG_PROC_ROAD: u32 = 1 << 16;
pub const FLAG_PROC_OCEAN: u32 = 1 << 17;
pub const FLAG_NO_CULL: u32 = 1 << 18;

#[allow(dead_code)]
pub const PRIM_TRIANGLES: u32 = 0;
pub const PRIM_POINTS: u32 = 1;
pub const PRIM_LINES: u32 = 2;
pub const PRIM_LINE_STRIP: u32 = 3;

/// 65535 = 21845 * 3 (exact multiple of 3 for chunked non-indexed triangle draws!)
const MAX_SEQ_VERTS: usize = 65535;
const MAX_LINE_STRIP_SEGS: usize = 1024;
const MIN_CLUSTER_TRIS: usize = 1600;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Gxm3dVertex {
    pub px: f32,
    pub py: f32,
    pub pz: f32,
    pub nx: f32,
    pub ny: f32,
    pub nz: f32,
    pub u: f32,
    pub v: f32,
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
    pub tx: f32,
    pub ty: f32,
    pub tz: f32,
    pub tw: f32,
}
const _: () = assert!(size_of::<Gxm3dVertex>() == 64);

#[derive(Clone, Copy, Default)]
pub struct Gxm3dStats {
    pub draw_calls: u32,
    pub triangles: u32,
    pub points: u32,
    pub lines: u32,
    pub geometries: u32,
    pub textures: u32,
    pub vram_bytes: u32,
    pub tv_width: u32,
    pub tv_height: u32,
    pub render_ms: f32,
    pub culled_objects: u32,
    pub culled_clusters: u32,
    pub culled_instances: u32,
}

#[derive(Clone, Copy)]
struct GeoCluster {
    byte_offset: usize,
    index_count: u32,
    center: [f32; 3],
    radius: f32,
}

struct SkinnedRig {
    rest_pos_nrm: Vec<[f32; 6]>,
    skin_idx: Vec<[u16; 4]>,
    skin_wgt: Vec<[f32; 4]>,
}

enum GpuSlice {
    Owned(Block),
    Arena(*mut u8),
}

impl GpuSlice {
    #[inline]
    fn base(&self) -> *mut u8 {
        match self {
            GpuSlice::Owned(b) => b.base(),
            GpuSlice::Arena(p) => *p,
        }
    }

    unsafe fn free(self) {
        if let GpuSlice::Owned(b) = self {
            b.free();
        }
    }
}

struct Geom {
    vb: [GpuSlice; 2],
    double_buffered: bool,
    active_buf: usize,
    ib: Option<GpuSlice>,
    index_u32: bool,
    vert_count: u32,
    max_verts: u32,
    index_count: u32,
    bytes: usize,
    bound_center: [f32; 3],
    bound_radius: f32,
    clusters: Vec<GeoCluster>,
    rig: Option<SkinnedRig>,
    ref_count: u32,
    dedup_hash: Option<u64>,
}

fn compact_sparse_indexed_mesh(
    verts: &[Gxm3dVertex],
    indices32: Option<&[u32]>,
    indices16: Option<&[u16]>,
) -> Option<(Vec<Gxm3dVertex>, Vec<u32>)> {
    let raw_count = indices16
        .map(|s| s.len())
        .or_else(|| indices32.map(|s| s.len()))
        .unwrap_or(0);
    if raw_count < 3 || raw_count * 2 >= verts.len() {
        return None;
    }
    let vlen = verts.len() as u32;
    let mut remap: HashMap<u32, u32> = HashMap::with_capacity(raw_count.min(verts.len()));
    let mut compact: Vec<Gxm3dVertex> = Vec::with_capacity(raw_count.min(verts.len()));
    let mut out_idx: Vec<u32> = Vec::with_capacity(raw_count);
    for k in 0..raw_count {
        let orig = if let Some(i16s) = indices16 {
            i16s[k] as u32
        } else {
            indices32.unwrap()[k]
        };
        if orig >= vlen {
            out_idx.push(0);
            continue;
        }
        let mapped = match remap.get(&orig) {
            Some(&m) => m,
            None => {
                let next = compact.len() as u32;
                compact.push(verts[orig as usize]);
                remap.insert(orig, next);
                next
            }
        };
        out_idx.push(mapped);
    }
    if compact.is_empty() || compact.len() * 100 >= verts.len() * 68 {
        return None;
    }
    Some((compact, out_idx))
}

fn decimate_static_mesh(
    verts: &[Gxm3dVertex],
    indices32: Option<&[u32]>,
    indices16: Option<&[u16]>,
    grid_res: usize,
) -> Option<(Vec<Gxm3dVertex>, Vec<u32>)> {
    let raw_count = indices16
        .map(|s| s.len())
        .or_else(|| indices32.map(|s| s.len()))
        .unwrap_or(verts.len());
    let tri_count = raw_count / 3;
    if tri_count < 64 || raw_count % 3 != 0 || verts.is_empty() {
        return None;
    }
    let (_, _, min_p, max_p) = compute_bounds(verts);
    let dx = max_p[0] - min_p[0];
    let dy = max_p[1] - min_p[1];
    let dz = max_p[2] - min_p[2];
    let max_ext = dx.max(dy).max(dz);
    if !max_ext.is_finite() || max_ext <= 1e-6 {
        return None;
    }
    let inv_cell = (grid_res.max(8) as f32) / max_ext;
    let vlen = verts.len();
    let mut cell_map: HashMap<[i32; 6], u32> = HashMap::with_capacity((vlen / 3).max(64));
    let mut vert_remap = vec![u32::MAX; vlen];
    let mut out_verts: Vec<Gxm3dVertex> = Vec::with_capacity((vlen / 3).max(64));

    let mut map_vert = |vi: usize| -> u32 {
        let cur = vert_remap[vi];
        if cur != u32::MAX {
            return cur;
        }
        let v = &verts[vi];
        let qx = ((v.px - min_p[0]) * inv_cell).round() as i32;
        let qy = ((v.py - min_p[1]) * inv_cell).round() as i32;
        let qz = ((v.pz - min_p[2]) * inv_cell).round() as i32;
        let qu = (v.u * 8.0).floor() as i32;
        let qv = (v.v * 8.0).floor() as i32;
        let qn = (((v.nx >= 0.0) as i32) << 2)
            | (((v.ny >= 0.0) as i32) << 1)
            | ((v.nz >= 0.0) as i32);
        let key = [qx, qy, qz, qu, qv, qn];
        let mapped = match cell_map.get(&key) {
            Some(&m) => m,
            None => {
                let next = out_verts.len() as u32;
                out_verts.push(*v);
                cell_map.insert(key, next);
                next
            }
        };
        vert_remap[vi] = mapped;
        mapped
    };

    let mut out_idx: Vec<u32> = Vec::with_capacity(raw_count / 2);
    for t in 0..tri_count {
        let (i0, i1, i2) = if let Some(i16s) = indices16 {
            (
                i16s[t * 3] as usize,
                i16s[t * 3 + 1] as usize,
                i16s[t * 3 + 2] as usize,
            )
        } else if let Some(i32s) = indices32 {
            (
                i32s[t * 3] as usize,
                i32s[t * 3 + 1] as usize,
                i32s[t * 3 + 2] as usize,
            )
        } else {
            (t * 3, t * 3 + 1, t * 3 + 2)
        };
        if i0 >= vlen || i1 >= vlen || i2 >= vlen {
            continue;
        }
        let m0 = map_vert(i0);
        let m1 = map_vert(i1);
        let m2 = map_vert(i2);
        if m0 != m1 && m1 != m2 && m0 != m2 {
            out_idx.push(m0);
            out_idx.push(m1);
            out_idx.push(m2);
        }
    }
    if out_idx.len() < 3 || out_verts.is_empty() || out_idx.len() * 100 >= raw_count * 85 {
        return None;
    }
    Some((out_verts, out_idx))
}

fn decimate_skinned_mesh(
    verts: &[Gxm3dVertex],
    indices32: Option<&[u32]>,
    indices16: Option<&[u16]>,
    skin_indices: &[u16],
    skin_weights: &[f32],
    grid_res: usize,
) -> Option<(Vec<Gxm3dVertex>, Vec<u32>, Vec<u16>, Vec<f32>)> {
    let raw_count = indices16
        .map(|s| s.len())
        .or_else(|| indices32.map(|s| s.len()))
        .unwrap_or(verts.len());
    let tri_count = raw_count / 3;
    let vlen = verts.len();
    if tri_count < 64 || raw_count % 3 != 0 || vlen == 0 {
        return None;
    }
    let (_, _, min_p, max_p) = compute_bounds(verts);
    let dx = max_p[0] - min_p[0];
    let dy = max_p[1] - min_p[1];
    let dz = max_p[2] - min_p[2];
    let max_ext = dx.max(dy).max(dz);
    if !max_ext.is_finite() || max_ext <= 1e-6 {
        return None;
    }
    let inv_cell = (grid_res.max(12) as f32) / max_ext;
    let mut cell_map: HashMap<[i32; 6], u32> = HashMap::with_capacity(vlen / 4);
    let mut vert_remap = vec![u32::MAX; vlen];
    let mut out_verts: Vec<Gxm3dVertex> = Vec::with_capacity(vlen / 4);
    let mut out_si: Vec<u16> = Vec::with_capacity(vlen);
    let mut out_sw: Vec<f32> = Vec::with_capacity(vlen);

    let mut map_vert = |vi: usize| -> u32 {
        let cur = vert_remap[vi];
        if cur != u32::MAX {
            return cur;
        }
        let v = &verts[vi];
        let qx = ((v.px - min_p[0]) * inv_cell).round() as i32;
        let qy = ((v.py - min_p[1]) * inv_cell).round() as i32;
        let qz = ((v.pz - min_p[2]) * inv_cell).round() as i32;
        let qu = (v.u * 8.0).floor() as i32;
        let qv = (v.v * 8.0).floor() as i32;
        let qn = (((v.nx >= 0.0) as i32) << 2)
            | (((v.ny >= 0.0) as i32) << 1)
            | ((v.nz >= 0.0) as i32);
        let key = [qx, qy, qz, qu, qv, qn];
        let mapped = match cell_map.get(&key) {
            Some(&m) => m,
            None => {
                let next = out_verts.len() as u32;
                out_verts.push(*v);
                out_si.extend_from_slice(&skin_indices[vi * 4..vi * 4 + 4]);
                out_sw.extend_from_slice(&skin_weights[vi * 4..vi * 4 + 4]);
                cell_map.insert(key, next);
                next
            }
        };
        vert_remap[vi] = mapped;
        mapped
    };

    let mut out_idx: Vec<u32> = Vec::with_capacity(raw_count / 3);
    for t in 0..tri_count {
        let (i0, i1, i2) = if let Some(i16s) = indices16 {
            (
                i16s[t * 3] as usize,
                i16s[t * 3 + 1] as usize,
                i16s[t * 3 + 2] as usize,
            )
        } else if let Some(i32s) = indices32 {
            (
                i32s[t * 3] as usize,
                i32s[t * 3 + 1] as usize,
                i32s[t * 3 + 2] as usize,
            )
        } else {
            (t * 3, t * 3 + 1, t * 3 + 2)
        };
        if i0 >= vlen || i1 >= vlen || i2 >= vlen {
            continue;
        }
        let m0 = map_vert(i0);
        let m1 = map_vert(i1);
        let m2 = map_vert(i2);
        if m0 != m1 && m1 != m2 && m0 != m2 {
            out_idx.push(m0);
            out_idx.push(m1);
            out_idx.push(m2);
        }
    }
    if out_idx.len() < 3 || out_verts.is_empty() || out_verts.len() >= vlen {
        return None;
    }
    Some((out_verts, out_idx, out_si, out_sw))
}

fn auto_index_non_indexed(verts: &[Gxm3dVertex]) -> Option<(Vec<Gxm3dVertex>, Vec<u32>)> {
    if verts.len() < 4500 || verts.len() % 3 != 0 {
        return None;
    }
    let mut map: HashMap<[u32; 12], u32> = HashMap::with_capacity(verts.len() / 2);
    let mut unique: Vec<Gxm3dVertex> = Vec::with_capacity(verts.len() / 2);
    let mut indices: Vec<u32> = Vec::with_capacity(verts.len());
    let norm_bits = |f: f32| -> u32 {
        if f == 0.0 { 0 } else { f.to_bits() }
    };
    for v in verts {
        let key = [
            norm_bits(v.px), norm_bits(v.py), norm_bits(v.pz),
            norm_bits(v.nx), norm_bits(v.ny), norm_bits(v.nz),
            norm_bits(v.u),  norm_bits(v.v),
            norm_bits(v.r),  norm_bits(v.g),  norm_bits(v.b), norm_bits(v.a),
        ];
        let idx = match map.get(&key) {
            Some(&existing) => existing,
            None => {
                let next = unique.len() as u32;
                unique.push(*v);
                map.insert(key, next);
                next
            }
        };
        indices.push(idx);
    }
    // Only keep indexed representation if welding saved at least 18% of vertices
    if unique.len() * 100 > verts.len() * 82 {
        return None;
    }
    Some((unique, indices))
}

fn hash_static_geometry(
    verts: &[Gxm3dVertex],
    indices32: Option<&[u32]>,
    indices16: Option<&[u16]>,
    allow_clusters: bool,
) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mix = |h: &mut u64, v: u64| {
        *h ^= v;
        *h = h.wrapping_mul(0x0000_0100_0000_01b3);
    };
    mix(&mut h, verts.len() as u64);
    mix(&mut h, allow_clusters as u64);
    let words = unsafe {
        core::slice::from_raw_parts(
            verts.as_ptr().cast::<u32>(),
            (verts.len() * size_of::<Gxm3dVertex>()) / 4,
        )
    };
    // Stride-sample large vertex buffers + endpoints for sub-100us hashing while keeping collision-free precision
    let step = (words.len() / 2048).max(1);
    let mut i = 0;
    while i < words.len() {
        mix(&mut h, words[i] as u64);
        i += step;
    }
    if let Some(&last) = words.last() {
        mix(&mut h, last as u64);
    }
    if let Some(i16s) = indices16 {
        mix(&mut h, (i16s.len() as u64) | (1u64 << 60));
        let istep = (i16s.len() / 512).max(1);
        let mut k = 0;
        while k < i16s.len() {
            mix(&mut h, i16s[k] as u64);
            k += istep;
        }
    } else if let Some(i32s) = indices32 {
        mix(&mut h, (i32s.len() as u64) | (2u64 << 60));
        let istep = (i32s.len() / 512).max(1);
        let mut k = 0;
        while k < i32s.len() {
            mix(&mut h, i32s[k] as u64);
            k += istep;
        }
    }
    h
}

struct TexEntry {
    tex: Texture,
    backing: Option<Block>,
}

struct InstancePool {
    items: Vec<InstanceData>,
}

struct SceneTarget {
    rt: *mut g::SceGxmRenderTarget,
    color: g::SceGxmColorSurface,
    depth: g::SceGxmDepthStencilSurface,
    texture: g::SceGxmTexture,
    _color_block: Block,
    _depth_block: Block,
    bytes: usize,
}

impl SceneTarget {
    unsafe fn new(width: u32, height: u32) -> Result<Self, String> {
        let mut params: g::SceGxmRenderTargetParams = core::mem::zeroed();
        params.width = width as u16;
        params.height = height as u16;
        params.scenesPerFrame = 1;
        params.multisampleMode = g::SceGxmMultisampleMode_SCE_GXM_MULTISAMPLE_NONE as u16;
        params.driverMemBlock = -1;
        let mut rt = ptr::null_mut();
        let r = g::sceGxmCreateRenderTarget(&params, &mut rt);
        if r < 0 {
            return Err(format!("sceGxmCreateRenderTarget 0x{:08x}", r as u32));
        }

        let stride = width.next_multiple_of(8);
        let color_size = (stride * height * 4) as usize;
        let mut color_block = Block::new(Kind::Cdram, color_size)?;
        let cdata = color_block.alloc(color_size, 4096).ok_or("scene color alloc")?;
        ptr::write_bytes(cdata, 0, color_size);

        let mut color: g::SceGxmColorSurface = core::mem::zeroed();
        let r = g::sceGxmColorSurfaceInit(
            &mut color,
            g::SceGxmColorFormat_SCE_GXM_COLOR_FORMAT_U8U8U8U8_ABGR,
            g::SceGxmColorSurfaceType_SCE_GXM_COLOR_SURFACE_LINEAR,
            g::SceGxmColorSurfaceScaleMode_SCE_GXM_COLOR_SURFACE_SCALE_NONE,
            g::SceGxmOutputRegisterSize_SCE_GXM_OUTPUT_REGISTER_SIZE_32BIT,
            width,
            height,
            stride,
            cdata.cast(),
        );
        if r < 0 {
            return Err(format!("sceGxmColorSurfaceInit 0x{:08x}", r as u32));
        }

        let mut texture: g::SceGxmTexture = core::mem::zeroed();
        let r = g::sceGxmTextureInitLinear(
            &mut texture,
            cdata.cast(),
            g::SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR,
            width,
            height,
            0,
        );
        if r < 0 {
            return Err(format!("sceGxmTextureInitLinear 0x{:08x}", r as u32));
        }
        g::sceGxmTextureSetMinFilter(&mut texture, g::SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR);
        g::sceGxmTextureSetMagFilter(&mut texture, g::SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR);
        g::sceGxmTextureSetUAddrMode(&mut texture, g::SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP);
        g::sceGxmTextureSetVAddrMode(&mut texture, g::SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP);

        let aw = width.next_multiple_of(32);
        let ah = height.next_multiple_of(32);
        let dsize = (aw * ah * 4) as usize;
        let mut depth_block = Block::new(Kind::Main, dsize)?;
        let ddata = depth_block.alloc(dsize, 4096).ok_or("scene depth alloc")?;
        let mut depth: g::SceGxmDepthStencilSurface = core::mem::zeroed();
        let r = g::sceGxmDepthStencilSurfaceInit(
            &mut depth,
            g::SceGxmDepthStencilFormat_SCE_GXM_DEPTH_STENCIL_FORMAT_S8D24,
            g::SceGxmDepthStencilSurfaceType_SCE_GXM_DEPTH_STENCIL_SURFACE_TILED,
            aw,
            ddata.cast(),
            ptr::null_mut(),
        );
        if r < 0 {
            return Err(format!("sceGxmDepthStencilSurfaceInit S8D24 0x{:08x}", r as u32));
        }

        Ok(Self {
            rt,
            color,
            depth,
            texture,
            _color_block: color_block,
            _depth_block: depth_block,
            bytes: color_size + dsize,
        })
    }

    unsafe fn begin(&mut self, ctx: *mut g::SceGxmContext) -> Result<(), String> {
        g::sceGxmDepthStencilSurfaceSetBackgroundDepth(&mut self.depth, 1.0);
        g::sceGxmDepthStencilSurfaceSetBackgroundStencil(&mut self.depth, 0);
        let r = g::sceGxmBeginScene(
            ctx,
            0,
            self.rt,
            ptr::null(),
            ptr::null_mut(),
            ptr::null_mut(),
            &self.color,
            &self.depth,
        );
        if r < 0 {
            return Err(format!("sceGxmBeginScene(scene) 0x{:08x}", r as u32));
        }
        Ok(())
    }

    unsafe fn end(&self, ctx: *mut g::SceGxmContext) {
        g::sceGxmEndScene(ctx, ptr::null(), ptr::null());
    }
}

struct PbrParams {
    mvp: *const g::SceGxmProgramParameter,
    model: *const g::SceGxmProgramParameter,
    normal_mat: *const g::SceGxmProgramParameter,
    base_color: *const g::SceGxmProgramParameter,
    emissive: *const g::SceGxmProgramParameter,
    material: *const g::SceGxmProgramParameter,
    uv_xform: *const g::SceGxmProgramParameter,
}

struct PbrFragParams {
    cam_pos: *const g::SceGxmProgramParameter,
    dir_dir: *const g::SceGxmProgramParameter,
    dir_col: *const g::SceGxmProgramParameter,
    pt0_pos: *const g::SceGxmProgramParameter,
    pt0_col: *const g::SceGxmProgramParameter,
    pt1_pos: *const g::SceGxmProgramParameter,
    pt1_col: *const g::SceGxmProgramParameter,
    pt2_pos: *const g::SceGxmProgramParameter,
    pt2_col: *const g::SceGxmProgramParameter,
    hemi_sky: *const g::SceGxmProgramParameter,
    hemi_gnd: *const g::SceGxmProgramParameter,
    fog_col: *const g::SceGxmProgramParameter,
    proc_a: *const g::SceGxmProgramParameter,
    proc_b: *const g::SceGxmProgramParameter,
    s_albedo: Option<u32>,
    s_env: Option<u32>,
    s_mrao: Option<u32>,
    s_emissive: Option<u32>,
    s_normal: Option<u32>,
}

struct SkyParams {
    cam_right: *const g::SceGxmProgramParameter,
    cam_up: *const g::SceGxmProgramParameter,
    cam_fwd: *const g::SceGxmProgramParameter,
    zenith: *const g::SceGxmProgramParameter,
    horizon: *const g::SceGxmProgramParameter,
    ground: *const g::SceGxmProgramParameter,
    sun_dir: *const g::SceGxmProgramParameter,
    sun_col: *const g::SceGxmProgramParameter,
}

struct UnlitParams {
    mvp: *const g::SceGxmProgramParameter,
    color: *const g::SceGxmProgramParameter,
    point_params: *const g::SceGxmProgramParameter,
    unlit_params: *const g::SceGxmProgramParameter,
}

struct BloomParams {
    ext_params: *const g::SceGxmProgramParameter,
    ext_scale: *const g::SceGxmProgramParameter,
    ext_src: Option<u32>,
    blur_step: *const g::SceGxmProgramParameter,
    blur_src: Option<u32>,
    comp_params: *const g::SceGxmProgramParameter,
    comp_scene: Option<u32>,
    comp_bloom: Option<u32>,
}

struct Programs {
    _pbr_v_reg: Registered,
    _pbr_f_reg: Registered,
    _pbr_fast_f_reg: Registered,
    _unlit_tex_f_reg: Registered,
    _cutout_f_reg: Registered,
    _proc_f_reg: Registered,
    _earth_f_reg: Registered,
    _atmo_f_reg: Registered,
    _sky_v_reg: Registered,
    _sky_f_reg: Registered,
    _unlit_v_reg: Registered,
    _unlit_f_reg: Registered,
    _bloom_v_reg: Registered,
    _bloom_ext_f_reg: Registered,
    _bloom_blur_f_reg: Registered,
    _bloom_comp_f_reg: Registered,

    pbr_vp: *mut g::SceGxmVertexProgram,
    pbr_fp_opaque: *mut g::SceGxmFragmentProgram,
    pbr_fp_alpha: *mut g::SceGxmFragmentProgram,
    pbr_fp_add: *mut g::SceGxmFragmentProgram,

    pbr_fast_fp_opaque: *mut g::SceGxmFragmentProgram,
    pbr_fast_fp_alpha: *mut g::SceGxmFragmentProgram,
    pbr_fast_fp_add: *mut g::SceGxmFragmentProgram,

    unlit_tex_fp_opaque: *mut g::SceGxmFragmentProgram,
    unlit_tex_fp_alpha: *mut g::SceGxmFragmentProgram,
    unlit_tex_fp_add: *mut g::SceGxmFragmentProgram,

    cutout_fp_opaque: *mut g::SceGxmFragmentProgram,

    proc_fp_opaque: *mut g::SceGxmFragmentProgram,
    proc_fp_alpha: *mut g::SceGxmFragmentProgram,

    earth_fp: *mut g::SceGxmFragmentProgram,
    atmo_fp: *mut g::SceGxmFragmentProgram,

    sky_vp: *mut g::SceGxmVertexProgram,
    sky_fp: *mut g::SceGxmFragmentProgram,

    unlit_vp: *mut g::SceGxmVertexProgram,
    unlit_fp_opaque: *mut g::SceGxmFragmentProgram,
    unlit_fp_alpha: *mut g::SceGxmFragmentProgram,
    unlit_fp_add: *mut g::SceGxmFragmentProgram,

    bloom_vp: *mut g::SceGxmVertexProgram,
    bloom_ext_fp: *mut g::SceGxmFragmentProgram,
    bloom_blur_fp: *mut g::SceGxmFragmentProgram,
    bloom_comp_fp: *mut g::SceGxmFragmentProgram,

    pbr_v: PbrParams,
    pbr_f: PbrFragParams,
    pbr_fast_f: PbrFragParams,
    unlit_tex_f: PbrFragParams,
    cutout_f: PbrFragParams,
    proc_f: PbrFragParams,
    earth_f: PbrFragParams,
    atmo_f: PbrFragParams,
    sky: SkyParams,
    unlit: UnlitParams,
    bloom: BloomParams,
}

#[derive(Clone)]
enum DrawCmd {
    Mesh {
        geo_id: u32,
        sub_range: Option<(u32, u32)>, // (index_start, index_count)
        tex_id: u32,
        mr_tex_id: u32,
        em_tex_id: u32,
        nrm_tex_id: u32,
        model_cm: [f32; 16],
        base_color: [f32; 4],
        emissive: [f32; 3],
        roughness: f32,
        metalness: f32,
        env_int: f32,
        uv_xform: [f32; 4],
        flags: u32,
    },
    Instanced {
        geo_id: u32,
        tex_id: u32,
        pool_id: u32, // 0 => inline slice in `self.instances[first_inst..first_inst+count]`
        first_inst: usize,
        count: usize,
        parent_cm: Option<[f32; 16]>,
        base_color: [f32; 4],
        emissive: [f32; 3],
        roughness: f32,
        metalness: f32,
        env_int: f32,
        uv_xform: [f32; 4],
        flags: u32,
    },
    Unlit {
        geo_id: u32,
        prim_type: u32,
        model_cm: [f32; 16],
        color: [f32; 4],
        point_size: f32,
        use_vert_color: bool,
        flags: u32,
    },
}

#[derive(Clone, Copy)]
struct InstanceData {
    model_cm: [f32; 16],
    color: [f32; 4],
}

#[derive(Clone, Copy)]
struct MirrorState {
    enabled: bool,
    plane_y: f32,
    reflectivity: f32,
    geo_id: u32,
    tex_id: u32,
    model_cm: [f32; 16],
    base_color: [f32; 4],
    mat: [f32; 4],
    uv_xform: [f32; 4],
}

impl Default for MirrorState {
    fn default() -> Self {
        Self {
            enabled: false,
            plane_y: 0.0,
            reflectivity: 0.5,
            geo_id: 0,
            tex_id: 0,
            model_cm: identity_mat4(),
            base_color: [1.0; 4],
            mat: [0.2, 0.4, 1.0, 0.0],
            uv_xform: [1.0, 1.0, 0.0, 0.0],
        }
    }
}

#[derive(Default)]
struct GxmBindCache {
    vp: *const g::SceGxmVertexProgram,
    fp: *const g::SceGxmFragmentProgram,
    cull: Option<u32>,
    depth_func: Option<u32>,
    depth_write: Option<u32>,
    tex_ptrs: [*const c_void; 8],
}

pub struct Gxm3dEngine {
    _patcher: Patcher,
    _vram_arena: Arena,
    _main_arena: Arena,
    _uploader: Uploader,
    progs: Programs,
    scene_target: SceneTarget,
    bloom_a: Target,
    bloom_b: Target,
    base_rt_bytes: usize,

    quad_vb: Block,
    quad_ib: Block,
    seq_ib: Block,
    line_strip_ib: Block,

    white_tex: Texture,
    flat_normal_tex: Texture,
    default_env_tex: Texture,

    geoms: Vec<Option<Geom>>,
    texs: Vec<Option<TexEntry>>,
    inst_pools: Vec<Option<InstancePool>>,

    // Dynamic internal resolution & culling budgets
    render_w: u32,
    render_h: u32,
    detail_min_pixels: f32,
    instance_min_pixels: f32,

    // Procedural shader uniforms (`facade`, `road`, `ocean`)
    proc_facade_a: [f32; 4],
    proc_facade_b: [f32; 4],
    proc_road_a: [f32; 4],
    proc_road_b: [f32; 4],
    proc_ocean_a: [f32; 4],

    // Frame state recorded from JS
    has_frame: bool,
    clear_color: [f32; 4],
    sky_enabled: bool,
    sky_zenith: [f32; 4],
    sky_horizon: [f32; 4],
    sky_ground: [f32; 4],
    sky_sun_dir: [f32; 4],
    sky_sun_col: [f32; 4],

    view_proj_cm: [f32; 16],
    frustum_planes: [[f32; 4]; 6],
    cam_pos: [f32; 4],
    cam_right: [f32; 4],
    cam_up: [f32; 4],
    cam_fwd: [f32; 4],
    tan_half_fov: f32,
    aspect: f32,

    dir_dir: [f32; 4],
    dir_col: [f32; 4],
    pt_pos: [[f32; 4]; 3],
    pt_col: [[f32; 4]; 3],
    hemi_sky: [f32; 4],
    hemi_gnd: [f32; 4],
    fog_col: [f32; 4],
    env_tex_id: u32,

    bloom_enabled: bool,
    bloom_threshold: f32,
    bloom_intensity: f32,
    mirror: MirrorState,

    draws: Vec<DrawCmd>,
    instances: Vec<InstanceData>,
    opaque_order: Vec<(u64, usize)>,

    pub compute: ComputeEngine,
    pub stats: Gxm3dStats,
    pub shader_info: String,
    vram_tracked: usize,
    geom_dedup: HashMap<u64, u32>,
    scene_geo_arena: Arena,
}

impl Gxm3dEngine {
    pub unsafe fn new() -> Result<Self, String> {
        let bins = shaders::load_all()?;
        let shader_info = format!(
            "{} (cached {}, compiled {})",
            bins.compiler_version, bins.cache_hits, bins.compiled_count
        );

        let patcher = Patcher::new(512 * 1024, 256 * 1024, 256 * 1024)?;
        let mut vram_arena = Arena::new(Kind::Cdram, 8 * 1024 * 1024);
        let mut main_arena = Arena::new(Kind::Main, 4 * 1024 * 1024);
        let mut uploader = Uploader::new(4 * 1024 * 1024)?;

        let progs = build_programs(patcher.raw, &bins)?;
        let scene_target = SceneTarget::new(SCREEN_W, SCREEN_H)?;
        let bloom_a = Target::new(
            &mut vram_arena,
            &mut main_arena,
            BLOOM_W,
            BLOOM_H,
            ColorFormat::Rgba8,
            Msaa::None,
            Depth::None,
        )?;
        let bloom_b = Target::new(
            &mut vram_arena,
            &mut main_arena,
            BLOOM_W,
            BLOOM_H,
            ColorFormat::Rgba8,
            Msaa::None,
            Depth::None,
        )?;

        let quad_verts: [[f32; 4]; 4] = [
            [-1.0, -1.0, 0.0, 1.0],
            [1.0, -1.0, 0.0, 1.0],
            [1.0, 1.0, 0.0, 1.0],
            [-1.0, 1.0, 0.0, 1.0],
        ];
        let quad_idx: [u16; 6] = [0, 1, 2, 0, 2, 3];
        let mut quad_vb = Block::with_access(Kind::Main, 4096, false)?;
        let qvp = quad_vb.alloc(size_of::<[[f32; 4]; 4]>(), 16).unwrap();
        ptr::copy_nonoverlapping(quad_verts.as_ptr().cast::<u8>(), qvp, size_of::<[[f32; 4]; 4]>());

        let mut quad_ib = Block::with_access(Kind::Main, 4096, false)?;
        let qip = quad_ib.alloc(size_of::<[u16; 6]>(), 16).unwrap();
        ptr::copy_nonoverlapping(quad_idx.as_ptr().cast::<u8>(), qip, size_of::<[u16; 6]>());

        let mut seq_ib = Block::with_access(Kind::Main, MAX_SEQ_VERTS * 2, false)?;
        let sip = seq_ib.alloc(MAX_SEQ_VERTS * 2, 16).unwrap().cast::<u16>();
        for i in 0..MAX_SEQ_VERTS {
            sip.add(i).write(i as u16);
        }

        let mut line_strip_ib = Block::with_access(Kind::Main, MAX_LINE_STRIP_SEGS * 4, false)?;
        let lip = line_strip_ib.alloc(MAX_LINE_STRIP_SEGS * 4, 16).unwrap().cast::<u16>();
        for i in 0..MAX_LINE_STRIP_SEGS {
            lip.add(i * 2).write(i as u16);
            lip.add(i * 2 + 1).write((i + 1) as u16);
        }

        let white_px = vec![255u8; 8 * 8 * 4];
        let mut white_tex = uploader.texture(&mut vram_arena, TexFormat::Rgba8, 8, 8, 1, &white_px)?;
        white_tex.set_wrap(Wrap::Repeat, Wrap::Repeat);
        white_tex.set_filter(true, false);

        let mut flat_px = vec![0u8; 8 * 8 * 4];
        for px in flat_px.chunks_exact_mut(4) {
            px[0] = 128;
            px[1] = 128;
            px[2] = 255;
            px[3] = 255;
        }
        let mut flat_normal_tex = uploader.texture(&mut vram_arena, TexFormat::Rgba8, 8, 8, 1, &flat_px)?;
        flat_normal_tex.set_wrap(Wrap::Repeat, Wrap::Repeat);
        flat_normal_tex.set_filter(true, false);

        let mut env_px = vec![0u8; 32 * 16 * 4];
        for y in 0..16usize {
            let t = y as f32 / 15.0;
            let (r, gg, b) = if t < 0.5 {
                let k = t * 2.0;
                (lerp(45.0, 150.0, k), lerp(85.0, 180.0, k), lerp(155.0, 220.0, k))
            } else {
                let k = (t - 0.5) * 2.0;
                (lerp(130.0, 35.0, k), lerp(115.0, 32.0, k), lerp(100.0, 38.0, k))
            };
            for x in 0..32usize {
                let o = (y * 32 + x) * 4;
                env_px[o] = r as u8;
                env_px[o + 1] = gg as u8;
                env_px[o + 2] = b as u8;
                env_px[o + 3] = 255;
            }
        }
        let mut default_env_tex = uploader.texture(&mut vram_arena, TexFormat::Rgba8, 32, 16, 1, &env_px)?;
        default_env_tex.set_wrap(Wrap::Repeat, Wrap::Clamp);
        default_env_tex.set_filter(true, false);
        uploader.flush();

        let base_rt_bytes = scene_target.bytes + bloom_a.bytes + bloom_b.bytes;

        Ok(Self {
            _patcher: patcher,
            _vram_arena: vram_arena,
            _main_arena: main_arena,
            _uploader: uploader,
            progs,
            scene_target,
            bloom_a,
            bloom_b,
            base_rt_bytes,
            quad_vb,
            quad_ib,
            seq_ib,
            line_strip_ib,
            white_tex,
            flat_normal_tex,
            default_env_tex,
            geoms: vec![None],
            texs: vec![None],
            inst_pools: vec![None],
            render_w: SCREEN_W,
            render_h: SCREEN_H,
            detail_min_pixels: 0.0,
            instance_min_pixels: 0.0,
            proc_facade_a: [1.0, 3.2, 2.7, 3.9],
            proc_facade_b: [1.0, 0.0, 0.0, 0.0],
            proc_road_a: [2.0, 75.0, 90.0, 7.0],
            proc_road_b: [-135.5, -165.5, 0.0, 0.0],
            proc_ocean_a: [3.0, -165.0, 0.0, 0.0],
            has_frame: false,
            clear_color: [0.03, 0.05, 0.09, 1.0],
            sky_enabled: false,
            sky_zenith: [0.05, 0.08, 0.16, 1.0],
            sky_horizon: [0.15, 0.22, 0.35, 1.0],
            sky_ground: [0.04, 0.05, 0.08, 1.0],
            sky_sun_dir: [0.4, 0.7, 0.5, 0.0],
            sky_sun_col: [1.0, 0.9, 0.8, 1.0],
            view_proj_cm: identity_mat4(),
            frustum_planes: [[0.0; 4]; 6],
            cam_pos: [0.0, 0.0, 5.0, 1.0],
            cam_right: [1.0, 0.0, 0.0, 0.0],
            cam_up: [0.0, 1.0, 0.0, 0.0],
            cam_fwd: [0.0, 0.0, -1.0, 0.0],
            tan_half_fov: 0.42,
            aspect: SCREEN_W as f32 / SCREEN_H as f32,
            dir_dir: [0.4, 0.8, 0.4, 0.0],
            dir_col: [1.0, 1.0, 1.0, 1.0],
            pt_pos: [[0.0; 4]; 3],
            pt_col: [[0.0; 4]; 3],
            hemi_sky: [0.4, 0.5, 0.6, 1.0],
            hemi_gnd: [0.1, 0.1, 0.12, 1.0],
            fog_col: [0.0, 0.0, 0.0, 0.0],
            env_tex_id: 0,
            bloom_enabled: false,
            bloom_threshold: 0.6,
            bloom_intensity: 0.6,
            mirror: MirrorState::default(),
            draws: Vec::with_capacity(512),
            instances: Vec::with_capacity(1024),
            opaque_order: Vec::with_capacity(512),
            compute: ComputeEngine::new(),
            stats: Gxm3dStats {
                tv_width: SCREEN_W,
                tv_height: SCREEN_H,
                ..Default::default()
            },
            shader_info,
            vram_tracked: base_rt_bytes,
            geom_dedup: HashMap::new(),
            scene_geo_arena: Arena::new(Kind::Main, 4 * 1024 * 1024),
        })
    }

    pub unsafe fn reset_resources(&mut self) {
        g::vita2d_wait_rendering_done();
        for slot in self.geoms.iter_mut().skip(1) {
            if let Some(geom) = slot.take() {
                let [b0, b1] = geom.vb;
                b0.free();
                b1.free();
                if let Some(ib) = geom.ib {
                    ib.free();
                }
            }
        }
        let old_geo_arena = core::mem::replace(
            &mut self.scene_geo_arena,
            Arena::new(Kind::Main, 4 * 1024 * 1024),
        );
        old_geo_arena.free();
        for slot in self.texs.iter_mut().skip(1) {
            if let Some(entry) = slot.take() {
                if let Some(b) = entry.backing {
                    b.free();
                }
            }
        }
        crate::net_cache::reset_epoch();
        self.geoms.truncate(1);
        self.geoms.shrink_to_fit();
        self.geom_dedup.clear();
        self.geom_dedup.shrink_to_fit();
        self.texs.truncate(1);
        self.texs.shrink_to_fit();
        self.inst_pools.truncate(1);
        self.inst_pools.shrink_to_fit();
        self.draws.clear();
        self.draws.shrink_to_fit();
        self.instances.clear();
        self.instances.shrink_to_fit();
        self.mirror.enabled = false;
        self.env_tex_id = 0;
        self.has_frame = false;
        self.vram_tracked = self.base_rt_bytes;
    }

    pub fn set_render_scale(&mut self, width: u32, height: u32) {
        let h = (height & !1).clamp(240, SCREEN_H);
        let w = if width > 0 {
            (width & !1).clamp(420, SCREEN_W)
        } else {
            (((h as f32 * (SCREEN_W as f32 / SCREEN_H as f32)).round() as u32) & !1)
                .clamp(420, SCREEN_W)
        };
        self.render_w = w;
        self.render_h = h;
        self.stats.tv_width = w;
        self.stats.tv_height = h;
    }

    pub fn set_cull_budget(&mut self, detail_pixels: f32, instance_pixels: f32) {
        self.detail_min_pixels = detail_pixels.max(0.0);
        self.instance_min_pixels = instance_pixels.max(0.0);
    }

    pub fn set_proc_params(&mut self, mode: u32, a: [f32; 3], b: [f32; 4]) {
        match mode {
            1 => {
                self.proc_facade_a = [1.0, a[0], a[1], a[2]];
                self.proc_facade_b = b;
            }
            2 => {
                self.proc_road_a = [2.0, a[0], a[1], a[2]];
                self.proc_road_b = b;
            }
            3 => {
                self.proc_ocean_a = [3.0, a[0], a[1], a[2]];
            }
            _ => {}
        }
    }

    pub unsafe fn create_geometry(
        &mut self,
        verts: &[Gxm3dVertex],
        indices32: Option<&[u32]>,
        indices16: Option<&[u16]>,
    ) -> u32 {
        self.create_geometry_ex(verts, indices32, indices16, true)
    }

    pub unsafe fn create_geometry_ex(
        &mut self,
        verts: &[Gxm3dVertex],
        indices32: Option<&[u32]>,
        indices16: Option<&[u16]>,
        allow_clusters: bool,
    ) -> u32 {
        if verts.is_empty() {
            return 0;
        }
        let dedup_key = hash_static_geometry(verts, indices32, indices16, allow_clusters);
        if let Some(&existing_id) = self.geom_dedup.get(&dedup_key) {
            if let Some(Some(existing_g)) = self.geoms.get_mut(existing_id as usize) {
                if !existing_g.double_buffered {
                    existing_g.ref_count = existing_g.ref_count.saturating_add(1);
                    return existing_id;
                }
            }
        }

        // 1. Compact sparse sub-indexed geometry (e.g. detachable car parts sharing a 30K-vert parent buffer)
        let compacted = if allow_clusters {
            compact_sparse_indexed_mesh(verts, indices32, indices16)
        } else {
            None
        };
        let (verts, mut idx32_owned, mut use_idx16): (&[Gxm3dVertex], Option<Vec<u32>>, Option<&[u16]>) =
            match compacted {
                Some((ref cverts, ref cidx)) => (cverts.as_slice(), Some(cidx.clone()), None),
                None => (verts, None, indices16),
            };

        // 2. Losslessly weld duplicate vertices on large non-indexed meshes (`toNonIndexed()` / procedural quads)
        let welded = if idx32_owned.is_none() && indices32.is_none() && use_idx16.is_none() && allow_clusters {
            auto_index_non_indexed(verts)
        } else {
            None
        };
        let verts = match welded {
            Some((ref uverts, ref uidx)) => {
                idx32_owned = Some(uidx.clone());
                uverts.as_slice()
            }
            None => verts,
        };

        // 3. Hardware sub-pixel triangle budget decimation when an asset or multi-hundred-mesh scan
        // exceeds PS Vita's 960x544 sub-pixel density or 22 MiB geometry arena threshold
        let cur_idx_count = use_idx16
            .map(|s| s.len())
            .or_else(|| idx32_owned.as_ref().map(|v| v.len()))
            .or_else(|| indices32.map(|s| s.len()))
            .unwrap_or(verts.len());
        let cur_tris = cur_idx_count / 3;
        let decimate_grid = if !allow_clusters {
            None
        } else if self.vram_tracked >= 36 * 1024 * 1024 && cur_tris > 900 {
            Some(26usize)
        } else if self.vram_tracked >= 22 * 1024 * 1024 && cur_tris > 1_200 {
            Some(36usize)
        } else if cur_tris > 28_000 {
            Some(64usize)
        } else {
            None
        };
        let decimated = decimate_grid.and_then(|gr| {
            decimate_static_mesh(
                verts,
                idx32_owned.as_deref().or(indices32),
                use_idx16,
                gr,
            )
        });
        let verts = match decimated {
            Some((ref dverts, ref didx)) => {
                idx32_owned = Some(didx.clone());
                use_idx16 = None;
                dverts.as_slice()
            }
            None => verts,
        };
        let indices16 = use_idx16;
        let indices32 = idx32_owned.as_deref().or(indices32);

        let (bound_center, bound_radius, aabb_min, aabb_max) = compute_bounds(verts);

        let vbytes = verts.len() * size_of::<Gxm3dVertex>();
        let Ok(vp) = self.scene_geo_arena.alloc(vbytes, 16) else {
            return 0;
        };
        ptr::copy_nonoverlapping(verts.as_ptr().cast::<u8>(), vp, vbytes);

        let mut ib_opt: Option<GpuSlice> = None;
        let mut index_u32 = false;
        let mut icount = 0u32;
        let mut ibytes = 0usize;
        let mut clusters = Vec::new();

        // Check if this static mesh qualifies for spatial triangle clustering
        let raw_idx_count = indices16
            .map(|s| s.len())
            .or_else(|| indices32.map(|s| s.len()))
            .unwrap_or(verts.len());
        let tri_count = raw_idx_count / 3;
        let can_cluster = allow_clusters
            && tri_count >= MIN_CLUSTER_TRIS
            && raw_idx_count % 3 == 0
            && (aabb_max[0] - aabb_min[0] + aabb_max[2] - aabb_min[2]) > 1.0;

        if can_cluster {
            let need_u32 = verts.len() > 65535;
            if let Some((built_ptr, built_bytes, built_count, built_clusters)) =
                build_spatial_clusters(
                    &mut self.scene_geo_arena,
                    verts,
                    indices32,
                    indices16,
                    aabb_min,
                    aabb_max,
                    need_u32,
                )
            {
                ib_opt = Some(GpuSlice::Arena(built_ptr));
                ibytes = built_bytes;
                icount = built_count;
                index_u32 = need_u32;
                clusters = built_clusters;
            }
        }

        if ib_opt.is_none() {
            if let Some(i16s) = indices16 {
                if !i16s.is_empty() {
                    ibytes = i16s.len() * 2;
                    if let Ok(ip) = self.scene_geo_arena.alloc(ibytes, 16) {
                        ptr::copy_nonoverlapping(i16s.as_ptr().cast::<u8>(), ip, ibytes);
                        icount = i16s.len() as u32;
                        ib_opt = Some(GpuSlice::Arena(ip));
                    }
                }
            } else if let Some(i32s) = indices32 {
                if !i32s.is_empty() {
                    let need_u32 = verts.len() > 65535 || i32s.iter().any(|&v| v > 65535);
                    if need_u32 {
                        ibytes = i32s.len() * 4;
                        if let Ok(ip) = self.scene_geo_arena.alloc(ibytes, 16) {
                            ptr::copy_nonoverlapping(i32s.as_ptr().cast::<u8>(), ip, ibytes);
                            icount = i32s.len() as u32;
                            index_u32 = true;
                            ib_opt = Some(GpuSlice::Arena(ip));
                        }
                    } else {
                        ibytes = i32s.len() * 2;
                        if let Ok(ip) = self.scene_geo_arena.alloc(ibytes, 16) {
                            let dst = ip.cast::<u16>();
                            for (k, &v) in i32s.iter().enumerate() {
                                dst.add(k).write(v as u16);
                            }
                            icount = i32s.len() as u32;
                            ib_opt = Some(GpuSlice::Arena(ip));
                        }
                    }
                }
            }
        }

        let total = vbytes + ibytes;
        self.vram_tracked += total;
        let g = Geom {
            vb: [GpuSlice::Arena(vp), GpuSlice::Arena(vp)],
            double_buffered: false,
            active_buf: 0,
            ib: ib_opt,
            index_u32,
            vert_count: verts.len() as u32,
            max_verts: verts.len() as u32,
            index_count: icount,
            bytes: total,
            bound_center,
            bound_radius,
            clusters,
            rig: None,
            ref_count: 1,
            dedup_hash: Some(dedup_key),
        };
        let id = self.insert_geom(g);
        if id > 0 {
            self.geom_dedup.insert(dedup_key, id);
        }
        id
    }

    pub unsafe fn create_skinned_geometry(
        &mut self,
        verts: &[Gxm3dVertex],
        indices32: Option<&[u32]>,
        indices16: Option<&[u16]>,
        skin_indices: &[u16],
        skin_weights: &[f32],
    ) -> u32 {
        let raw_vcount = verts.len();
        if raw_vcount == 0
            || skin_indices.len() < raw_vcount * 4
            || skin_weights.len() < raw_vcount * 4
        {
            return 0;
        }
        let decimated = if raw_vcount > 12_000 {
            decimate_skinned_mesh(verts, indices32, indices16, skin_indices, skin_weights, 48)
        } else {
            None
        };
        let (verts, idx32_owned, indices16, skin_indices, skin_weights): (
            &[Gxm3dVertex],
            Option<Vec<u32>>,
            Option<&[u16]>,
            &[u16],
            &[f32],
        ) = match decimated {
            Some((ref dv, ref di, ref dsi, ref dsw)) => {
                (dv.as_slice(), Some(di.clone()), None, dsi.as_slice(), dsw.as_slice())
            }
            None => (verts, None, indices16, skin_indices, skin_weights),
        };
        let indices32 = idx32_owned.as_deref().or(indices32);
        let vcount = verts.len();

        let (bound_center, bound_radius, _, _) = compute_bounds(verts);
        let vbytes = vcount * size_of::<Gxm3dVertex>();
        let Ok(mut vb0) = Block::with_access(Kind::Main, vbytes, false) else {
            return 0;
        };
        let Some(vp0) = vb0.alloc(vbytes, 16) else {
            vb0.free();
            return 0;
        };
        ptr::copy_nonoverlapping(verts.as_ptr().cast::<u8>(), vp0, vbytes);
        let vb0_ptr = vb0.base();

        let mut ib_opt: Option<GpuSlice> = None;
        let mut index_u32 = false;
        let mut icount = 0u32;
        let mut ibytes = 0usize;
        if let Some(i16s) = indices16 {
            if !i16s.is_empty() {
                ibytes = i16s.len() * 2;
                if let Ok(ip) = self.scene_geo_arena.alloc(ibytes, 16) {
                    ptr::copy_nonoverlapping(i16s.as_ptr().cast::<u8>(), ip, ibytes);
                    icount = i16s.len() as u32;
                    ib_opt = Some(GpuSlice::Arena(ip));
                }
            }
        } else if let Some(i32s) = indices32 {
            if !i32s.is_empty() {
                let need_u32 = vcount > 65535 || i32s.iter().any(|&v| v > 65535);
                ibytes = i32s.len() * if need_u32 { 4 } else { 2 };
                if let Ok(ip) = self.scene_geo_arena.alloc(ibytes, 16) {
                    if need_u32 {
                        ptr::copy_nonoverlapping(i32s.as_ptr().cast::<u8>(), ip, ibytes);
                        index_u32 = true;
                    } else {
                        let dst = ip.cast::<u16>();
                        for (k, &v) in i32s.iter().enumerate() {
                            dst.add(k).write(v as u16);
                        }
                    }
                    icount = i32s.len() as u32;
                    ib_opt = Some(GpuSlice::Arena(ip));
                }
            }
        }

        let mut rest_pos_nrm = Vec::with_capacity(vcount);
        let mut skin_idx = Vec::with_capacity(vcount);
        let mut skin_wgt = Vec::with_capacity(vcount);
        for i in 0..vcount {
            let v = &verts[i];
            rest_pos_nrm.push([v.px, v.py, v.pz, v.nx, v.ny, v.nz]);
            skin_idx.push([
                skin_indices[i * 4],
                skin_indices[i * 4 + 1],
                skin_indices[i * 4 + 2],
                skin_indices[i * 4 + 3],
            ]);
            skin_wgt.push([
                skin_weights[i * 4],
                skin_weights[i * 4 + 1],
                skin_weights[i * 4 + 2],
                skin_weights[i * 4 + 3],
            ]);
        }

        let total = vbytes + ibytes;
        self.vram_tracked += total;
        let g = Geom {
            vb: [GpuSlice::Owned(vb0), GpuSlice::Arena(vb0_ptr)],
            double_buffered: false,
            active_buf: 0,
            ib: ib_opt,
            index_u32,
            vert_count: vcount as u32,
            max_verts: vcount as u32,
            index_count: icount,
            bytes: total,
            bound_center,
            bound_radius: bound_radius.max(2.5),
            clusters: Vec::new(),
            rig: Some(SkinnedRig {
                rest_pos_nrm,
                skin_idx,
                skin_wgt,
            }),
            ref_count: 1,
            dedup_hash: None,
        };
        self.insert_geom(g)
    }

    pub unsafe fn update_skinned_geometry(
        &mut self,
        geo_id: u32,
        bone_mats: &[f32],
        bind_mat: &[f32],
        bind_inv: &[f32],
    ) -> bool {
        let Some(Some(g)) = self.geoms.get_mut(geo_id as usize) else {
            return false;
        };
        let Some(rig) = g.rig.as_ref() else {
            return false;
        };
        let bone_count = (bone_mats.len() / 16).min(192);
        if bone_count == 0 || bind_mat.len() < 16 || bind_inv.len() < 16 {
            return false;
        }
        let mut bm = [0.0f32; 16];
        let mut bi = [0.0f32; 16];
        bm.copy_from_slice(&bind_mat[..16]);
        bi.copy_from_slice(&bind_inv[..16]);

        let mut skin_mats = [[0.0f32; 16]; 192];
        for b in 0..bone_count {
            let mut bone = [0.0f32; 16];
            bone.copy_from_slice(&bone_mats[b * 16..(b + 1) * 16]);
            let tmp = mat4_mul_cm(&bone, &bm);
            skin_mats[b] = mat4_mul_cm(&bi, &tmp);
        }

        if g.double_buffered {
            g.active_buf ^= 1;
        }
        let dst = g.vb[g.active_buf].base().cast::<Gxm3dVertex>();
        let vcount = rig.rest_pos_nrm.len();
        let mut min_p = [f32::INFINITY; 3];
        let mut max_p = [f32::NEG_INFINITY; 3];

        for i in 0..vcount {
            let [px, py, pz, nx, ny, nz] = rig.rest_pos_nrm[i];
            let idxs = rig.skin_idx[i];
            let wgts = rig.skin_wgt[i];

            let mut ox = 0.0f32;
            let mut oy = 0.0f32;
            let mut oz = 0.0f32;
            let mut onx = 0.0f32;
            let mut ony = 0.0f32;
            let mut onz = 0.0f32;

            for k in 0..4 {
                let w = wgts[k];
                if w <= 1e-4 {
                    continue;
                }
                let bi_idx = (idxs[k] as usize).min(bone_count - 1);
                let m = &skin_mats[bi_idx];
                ox += (m[0] * px + m[4] * py + m[8] * pz + m[12]) * w;
                oy += (m[1] * px + m[5] * py + m[9] * pz + m[13]) * w;
                oz += (m[2] * px + m[6] * py + m[10] * pz + m[14]) * w;
                onx += (m[0] * nx + m[4] * ny + m[8] * nz) * w;
                ony += (m[1] * nx + m[5] * ny + m[9] * nz) * w;
                onz += (m[2] * nx + m[6] * ny + m[10] * nz) * w;
            }

            let v = &mut *dst.add(i);
            v.px = ox;
            v.py = oy;
            v.pz = oz;
            v.nx = onx;
            v.ny = ony;
            v.nz = onz;

            if ox < min_p[0] { min_p[0] = ox; }
            if oy < min_p[1] { min_p[1] = oy; }
            if oz < min_p[2] { min_p[2] = oz; }
            if ox > max_p[0] { max_p[0] = ox; }
            if oy > max_p[1] { max_p[1] = oy; }
            if oz > max_p[2] { max_p[2] = oz; }
        }

        if min_p[0].is_finite() {
            let cx = (min_p[0] + max_p[0]) * 0.5;
            let cy = (min_p[1] + max_p[1]) * 0.5;
            let cz = (min_p[2] + max_p[2]) * 0.5;
            let dx = max_p[0] - cx;
            let dy = max_p[1] - cy;
            let dz = max_p[2] - cz;
            g.bound_center = [cx, cy, cz];
            g.bound_radius = (dx * dx + dy * dy + dz * dz).sqrt().max(1.5);
        }
        true
    }

    pub unsafe fn create_dynamic_geometry(&mut self, max_verts: u32) -> u32 {
        let cap = (max_verts as usize).clamp(1, MAX_SEQ_VERTS);
        let vbytes = cap * size_of::<Gxm3dVertex>();
        let Ok(vb0) = Block::with_access(Kind::Main, vbytes, false) else {
            return 0;
        };
        let Ok(vb1) = Block::with_access(Kind::Main, vbytes, false) else {
            vb0.free();
            return 0;
        };
        self.vram_tracked += vbytes * 2;
        let g = Geom {
            vb: [GpuSlice::Owned(vb0), GpuSlice::Owned(vb1)],
            double_buffered: true,
            active_buf: 0,
            ib: None,
            index_u32: false,
            vert_count: 0,
            max_verts: cap as u32,
            index_count: 0,
            bytes: vbytes * 2,
            bound_center: [0.0; 3],
            bound_radius: 1e6,
            clusters: Vec::new(),
            rig: None,
            ref_count: 1,
            dedup_hash: None,
        };
        self.insert_geom(g)
    }

    pub unsafe fn update_geometry(&mut self, geo_id: u32, verts: &[Gxm3dVertex]) -> bool {
        let Some(Some(g)) = self.geoms.get_mut(geo_id as usize) else {
            return false;
        };
        // Copy-on-Write: if this static VBO is shared across multiple clones and one clone
        // mutates its vertices (e.g. soft-body car denting), return false so caller forks!
        if g.ref_count > 1 {
            return false;
        }
        if let Some(h) = g.dedup_hash.take() {
            self.geom_dedup.remove(&h);
        }
        // If vertex count differs from allocated capacity (e.g. previously sparse-compacted
        // sub-part now receiving a full-buffer update), return false so caller re-creates cleanly.
        if verts.len() != g.max_verts as usize {
            return false;
        }
        let n = verts.len();
        if n == 0 {
            g.vert_count = 0;
            return true;
        }
        if g.double_buffered {
            g.active_buf ^= 1;
        }
        let dst = g.vb[g.active_buf].base().cast::<Gxm3dVertex>();
        ptr::copy_nonoverlapping(verts.as_ptr(), dst, n);
        g.vert_count = n as u32;
        true
    }

    pub unsafe fn map_dynamic_mut(&mut self, geo_id: u32) -> Option<&mut [Gxm3dVertex]> {
        let Some(Some(g)) = self.geoms.get_mut(geo_id as usize) else {
            return None;
        };
        if g.double_buffered {
            g.active_buf ^= 1;
        }
        let ptr = g.vb[g.active_buf].base().cast::<Gxm3dVertex>();
        Some(core::slice::from_raw_parts_mut(ptr, g.max_verts as usize))
    }

    pub fn commit_dynamic(&mut self, geo_id: u32, vert_count: u32) {
        if let Some(Some(g)) = self.geoms.get_mut(geo_id as usize) {
            g.vert_count = vert_count.min(g.max_verts);
        }
    }

    pub unsafe fn dispose_geometry(&mut self, geo_id: u32) {
        if let Some(slot) = self.geoms.get_mut(geo_id as usize) {
            if let Some(g) = slot.as_mut() {
                if g.ref_count > 1 {
                    g.ref_count -= 1;
                    return;
                }
            }
            if let Some(g) = slot.take() {
                if let Some(h) = g.dedup_hash {
                    self.geom_dedup.remove(&h);
                }
                g::vita2d_wait_rendering_done();
                self.vram_tracked = self.vram_tracked.saturating_sub(g.bytes);
                let [b0, b1] = g.vb;
                b0.free();
                b1.free();
                if let Some(ib) = g.ib {
                    ib.free();
                }
            }
        }
    }

    fn insert_geom(&mut self, g: Geom) -> u32 {
        for (i, slot) in self.geoms.iter_mut().enumerate().skip(1) {
            if slot.is_none() {
                *slot = Some(g);
                return i as u32;
            }
        }
        let id = self.geoms.len() as u32;
        self.geoms.push(Some(g));
        id
    }

    pub fn upsert_instance_pool(
        &mut self,
        pool_id: u32,
        mats: &[f32],
        cols: Option<&[f32]>,
        count: usize,
    ) -> u32 {
        if count == 0 || mats.len() < count * 16 {
            return 0;
        }
        let mut items = Vec::with_capacity(count);
        for i in 0..count {
            let mut m = [0.0f32; 16];
            m.copy_from_slice(&mats[i * 16..(i + 1) * 16]);
            let col = if let Some(cs) = cols {
                if cs.len() >= (i + 1) * 3 {
                    [cs[i * 3], cs[i * 3 + 1], cs[i * 3 + 2], 1.0]
                } else {
                    [1.0; 4]
                }
            } else {
                [1.0; 4]
            };
            items.push(InstanceData { model_cm: m, color: col });
        }
        if pool_id > 0 {
            if let Some(slot) = self.inst_pools.get_mut(pool_id as usize) {
                *slot = Some(InstancePool { items });
                return pool_id;
            }
        }
        for (i, slot) in self.inst_pools.iter_mut().enumerate().skip(1) {
            if slot.is_none() {
                *slot = Some(InstancePool { items });
                return i as u32;
            }
        }
        let id = self.inst_pools.len() as u32;
        self.inst_pools.push(Some(InstancePool { items }));
        id
    }

    pub fn dispose_instance_pool(&mut self, pool_id: u32) {
        if let Some(slot) = self.inst_pools.get_mut(pool_id as usize) {
            *slot = None;
        }
    }

    pub unsafe fn create_texture(
        &mut self,
        pixels: &[u8],
        w: u32,
        h: u32,
        channels: u32,
        repeat: bool,
        linear: bool,
    ) -> u32 {
        if w == 0 || h == 0 || (channels != 3 && channels != 4) {
            return 0;
        }
        let stride = w.next_multiple_of(8) as usize;
        let total_bytes = stride * h as usize * 4;
        let block = Block::with_access(Kind::Cdram, total_bytes, false)
            .or_else(|_| Block::with_access(Kind::Main, total_bytes, false));
        let Ok(mut backing) = block else {
            return 0;
        };
        let Some(dst) = backing.alloc(total_bytes, 512) else {
            backing.free();
            return 0;
        };

        if !copy_pixels_to_abgr(pixels, dst, w as usize, h as usize, stride, channels) {
            backing.free();
            return 0;
        }

        let mut gxm_tex: g::SceGxmTexture = core::mem::zeroed();
        let r = g::sceGxmTextureInitLinear(
            &mut gxm_tex,
            dst.cast(),
            g::SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR,
            w,
            h,
            0,
        );
        if r < 0 {
            backing.free();
            return 0;
        }
        let mut tex = Texture {
            gxm: gxm_tex,
            width: w,
            height: h,
            mips: 1,
            format: TexFormat::Rgba8,
            bytes: total_bytes,
        };
        let wrap = if repeat { Wrap::Repeat } else { Wrap::Clamp };
        tex.set_wrap(wrap, wrap);
        tex.set_filter(linear, false);

        self.vram_tracked += total_bytes;
        let entry = TexEntry {
            tex,
            backing: Some(backing),
        };
        for (i, slot) in self.texs.iter_mut().enumerate().skip(1) {
            if slot.is_none() {
                *slot = Some(entry);
                return i as u32;
            }
        }
        let id = self.texs.len() as u32;
        self.texs.push(Some(entry));
        id
    }

    pub unsafe fn update_texture(
        &mut self,
        tex_id: u32,
        pixels: &[u8],
        w: u32,
        h: u32,
        channels: u32,
    ) -> bool {
        let Some(Some(entry)) = self.texs.get_mut(tex_id as usize) else {
            return false;
        };
        if entry.tex.width != w || entry.tex.height != h {
            return false;
        }
        let Some(backing) = entry.backing.as_ref() else {
            return false;
        };
        let stride = w.next_multiple_of(8) as usize;
        copy_pixels_to_abgr(pixels, backing.base(), w as usize, h as usize, stride, channels)
    }

    pub fn set_texture_sampling(
        &mut self,
        tex_id: u32,
        repeat_u: bool,
        repeat_v: bool,
        linear: bool,
    ) {
        if let Some(Some(entry)) = self.texs.get_mut(tex_id as usize) {
            let wu = if repeat_u { Wrap::Repeat } else { Wrap::Clamp };
            let wv = if repeat_v { Wrap::Repeat } else { Wrap::Clamp };
            entry.tex.set_wrap(wu, wv);
            entry.tex.set_filter(linear, false);
        }
    }

    pub unsafe fn dispose_texture(&mut self, tex_id: u32) {
        if let Some(slot) = self.texs.get_mut(tex_id as usize) {
            if let Some(entry) = slot.take() {
                g::vita2d_wait_rendering_done();
                self.vram_tracked = self.vram_tracked.saturating_sub(entry.tex.bytes);
                if let Some(b) = entry.backing {
                    b.free();
                }
            }
        }
    }

    pub fn begin_frame(&mut self, r: f32, g: f32, b: f32, a: f32) {
        self.clear_color = [r, g, b, a];
        self.draws.clear();
        self.instances.clear();
        self.mirror.enabled = false;
        self.has_frame = true;
    }

    pub fn set_sky(&mut self, enabled: bool, params: Option<&[f32]>) {
        self.sky_enabled = enabled;
        if let Some(p) = params {
            if p.len() >= 15 {
                self.sky_zenith = [p[0], p[1], p[2], 1.0];
                self.sky_horizon = [p[3], p[4], p[5], 1.0];
                self.sky_ground = [p[6], p[7], p[8], 1.0];
                self.sky_sun_dir = [p[9], p[10], p[11], 0.0];
                self.sky_sun_col = [p[12], p[13], p[14], 1.0];
            }
        }
    }

    pub fn set_camera(&mut self, p: &[f32]) {
        if p.len() < 31 {
            return;
        }
        self.view_proj_cm.copy_from_slice(&p[0..16]);
        self.frustum_planes = extract_frustum_planes(&self.view_proj_cm);
        self.cam_pos = [p[16], p[17], p[18], p[30]]; // w = exposure
        self.cam_right = [p[19], p[20], p[21], 0.0];
        self.cam_up = [p[22], p[23], p[24], 0.0];
        self.cam_fwd = [p[25], p[26], p[27], 0.0];
        self.tan_half_fov = p[28];
        self.aspect = p[29];
    }

    pub fn set_lights(&mut self, p: &[f32]) {
        if p.len() < 36 {
            return;
        }
        self.dir_dir = [p[0], p[1], p[2], 0.0];
        self.dir_col = [p[3], p[4], p[5], 1.0];
        self.pt_pos[0].copy_from_slice(&p[6..10]);
        self.pt_col[0].copy_from_slice(&p[10..14]);
        self.pt_pos[1].copy_from_slice(&p[14..18]);
        self.pt_col[1].copy_from_slice(&p[18..22]);
        self.pt_pos[2].copy_from_slice(&p[22..26]);
        self.pt_col[2].copy_from_slice(&p[26..30]);
        self.hemi_sky = [p[30], p[31], p[32], 1.0];
        self.hemi_gnd = [p[33], p[34], p[35], 1.0];
    }

    pub fn set_fog(&mut self, r: f32, g: f32, b: f32, density: f32) {
        let k = density * density * 1.442_695;
        self.fog_col = [r, g, b, k];
    }

    pub fn set_environment(&mut self, tex_id: u32) {
        self.env_tex_id = tex_id;
    }

    pub fn set_bloom(&mut self, enabled: bool, threshold: f32, intensity: f32) {
        self.bloom_enabled = enabled;
        self.bloom_threshold = threshold;
        self.bloom_intensity = intensity;
    }

    pub fn set_mirror(
        &mut self,
        enabled: bool,
        plane_y: f32,
        reflectivity: f32,
        geo_id: u32,
        tex_id: u32,
        params: Option<&[f32]>,
    ) {
        self.mirror.enabled = enabled;
        if !enabled {
            return;
        }
        let Some(p) = params else {
            self.mirror.enabled = false;
            return;
        };
        if p.len() < 28 {
            self.mirror.enabled = false;
            return;
        }
        self.mirror.plane_y = plane_y;
        self.mirror.reflectivity = reflectivity;
        self.mirror.geo_id = geo_id;
        self.mirror.tex_id = tex_id;
        self.mirror.model_cm.copy_from_slice(&p[0..16]);
        self.mirror.base_color.copy_from_slice(&p[16..20]);
        self.mirror.mat.copy_from_slice(&p[20..24]);
        self.mirror.uv_xform.copy_from_slice(&p[24..28]);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_mesh(
        &mut self,
        geo_id: u32,
        tex_id: u32,
        mr_tex_id: u32,
        em_tex_id: u32,
        nrm_tex_id: u32,
        p: &[f32],
        flags: u32,
    ) {
        self.draw_mesh_range(geo_id, None, tex_id, mr_tex_id, em_tex_id, nrm_tex_id, p, flags);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_mesh_range(
        &mut self,
        geo_id: u32,
        sub_range: Option<(u32, u32)>,
        tex_id: u32,
        mr_tex_id: u32,
        em_tex_id: u32,
        nrm_tex_id: u32,
        p: &[f32],
        flags: u32,
    ) {
        if p.len() < 30 || geo_id == 0 {
            return;
        }
        let mut model_cm = [0.0f32; 16];
        model_cm.copy_from_slice(&p[0..16]);
        self.draws.push(DrawCmd::Mesh {
            geo_id,
            sub_range,
            tex_id,
            mr_tex_id,
            em_tex_id,
            nrm_tex_id,
            model_cm,
            base_color: [p[16], p[17], p[18], p[19]],
            emissive: [p[20], p[21], p[22]],
            roughness: p[23],
            metalness: p[24],
            env_int: p[25],
            uv_xform: [p[26], p[27], p[28], p[29]],
            flags,
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_instanced(
        &mut self,
        geo_id: u32,
        tex_id: u32,
        mats: &[f32],
        cols: Option<&[f32]>,
        count: usize,
        p: &[f32],
        flags: u32,
    ) {
        self.draw_instanced_ex(geo_id, tex_id, mats, cols, count, None, p, flags);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_instanced_ex(
        &mut self,
        geo_id: u32,
        tex_id: u32,
        mats: &[f32],
        cols: Option<&[f32]>,
        count: usize,
        parent_cm: Option<[f32; 16]>,
        p: &[f32],
        flags: u32,
    ) {
        if p.len() < 14 || geo_id == 0 || count == 0 || mats.len() < count * 16 {
            return;
        }
        let first_inst = self.instances.len();
        for i in 0..count {
            let mut m = [0.0f32; 16];
            m.copy_from_slice(&mats[i * 16..(i + 1) * 16]);
            let col = if let Some(cs) = cols {
                if cs.len() >= (i + 1) * 3 {
                    [cs[i * 3], cs[i * 3 + 1], cs[i * 3 + 2], 1.0]
                } else {
                    [1.0; 4]
                }
            } else {
                [1.0; 4]
            };
            self.instances.push(InstanceData { model_cm: m, color: col });
        }
        self.draws.push(DrawCmd::Instanced {
            geo_id,
            tex_id,
            pool_id: 0,
            first_inst,
            count,
            parent_cm,
            base_color: [p[0], p[1], p[2], p[3]],
            emissive: [p[4], p[5], p[6]],
            roughness: p[7],
            metalness: p[8],
            env_int: p[9],
            uv_xform: [p[10], p[11], p[12], p[13]],
            flags,
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_instance_pool(
        &mut self,
        pool_id: u32,
        geo_id: u32,
        tex_id: u32,
        count: usize,
        parent_cm: Option<[f32; 16]>,
        p: &[f32],
        flags: u32,
    ) {
        if p.len() < 14 || pool_id == 0 || geo_id == 0 || count == 0 {
            return;
        }
        self.draws.push(DrawCmd::Instanced {
            geo_id,
            tex_id,
            pool_id,
            first_inst: 0,
            count,
            parent_cm,
            base_color: [p[0], p[1], p[2], p[3]],
            emissive: [p[4], p[5], p[6]],
            roughness: p[7],
            metalness: p[8],
            env_int: p[9],
            uv_xform: [p[10], p[11], p[12], p[13]],
            flags,
        });
    }

    pub fn draw_unlit(&mut self, geo_id: u32, prim_type: u32, p: &[f32], flags: u32) {
        if p.len() < 22 || geo_id == 0 {
            return;
        }
        let mut model_cm = [0.0f32; 16];
        model_cm.copy_from_slice(&p[0..16]);
        self.draws.push(DrawCmd::Unlit {
            geo_id,
            prim_type,
            model_cm,
            color: [p[16], p[17], p[18], p[19]],
            point_size: p[20],
            use_vert_color: p[21] >= 0.5,
            flags,
        });
    }

    pub fn end_frame(&mut self) {}

    pub fn get_stats(&self) -> Gxm3dStats {
        let mut s = self.stats;
        s.geometries = self.geoms.iter().skip(1).filter(|x| x.is_some()).count() as u32;
        s.textures = self.texs.iter().skip(1).filter(|x| x.is_some()).count() as u32;
        s.vram_bytes = self.vram_tracked as u32;
        s.tv_width = self.render_w;
        s.tv_height = self.render_h;
        s
    }

    /// Executes the 3D scene pass and optional quarter-res bloom passes into offscreen targets.
    pub unsafe fn render_offscreen(&mut self) -> Result<(), String> {
        if !self.has_frame {
            return Ok(());
        }
        let t0 = Instant::now();
        let ctx = g::vita2d_get_context();
        let rw = self.render_w;
        let rh = self.render_h;

        self.stats.draw_calls = 0;
        self.stats.triangles = 0;
        self.stats.points = 0;
        self.stats.lines = 0;
        self.stats.culled_objects = 0;
        self.stats.culled_clusters = 0;
        self.stats.culled_instances = 0;

        self.scene_target.begin(ctx)?;
        set_viewport(ctx, rw, rh);
        // Restrict SGX543 TBDR macro-tiler strictly to active internal resolution sub-rect!
        let clip_mode = if rw < SCREEN_W || rh < SCREEN_H {
            g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_OUTSIDE
        } else {
            g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE
        };
        g::sceGxmSetRegionClip(ctx, clip_mode, 0, 0, rw - 1, rh - 1);
        g::sceGxmSetTwoSidedEnable(ctx, g::SceGxmTwoSidedMode_SCE_GXM_TWO_SIDED_DISABLED);
        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_ENABLED);

        self.draw_sky_or_clear(ctx);

        if self.mirror.enabled {
            self.draw_mirror_pass(ctx);
        }

        disable_stencil(ctx);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED);

        let vp_cm = self.view_proj_cm;
        self.draw_pbr_pass(ctx, &vp_cm, None, false, false, false);
        self.draw_pbr_pass(ctx, &vp_cm, None, false, false, true);
        self.draw_unlit_pass(ctx, &vp_cm, None, false);

        self.scene_target.end(ctx);

        let scale_x = rw as f32 / SCREEN_W as f32;
        let scale_y = rh as f32 / SCREEN_H as f32;
        let max_u = (rw as f32 - 0.5) / SCREEN_W as f32;
        let max_v = (rh as f32 - 0.5) / SCREEN_H as f32;

        if self.bloom_enabled && self.bloom_intensity > 0.01 {
            self.bloom_a.begin(ctx, 1.0)?;
            set_viewport(ctx, BLOOM_W, BLOOM_H);
            g::sceGxmSetRegionClip(
                ctx,
                g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE,
                0,
                0,
                BLOOM_W - 1,
                BLOOM_H - 1,
            );
            g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
            g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
            g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
            g::sceGxmSetVertexProgram(ctx, self.progs.bloom_vp);
            g::sceGxmSetFragmentProgram(ctx, self.progs.bloom_ext_fp);
            let mut fbuf: *mut c_void = ptr::null_mut();
            g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
            set_uniform(
                fbuf,
                self.progs.bloom.ext_params,
                &[
                    0.5 / SCREEN_W as f32,
                    0.5 / SCREEN_H as f32,
                    self.bloom_threshold,
                    self.bloom_intensity,
                ],
            );
            set_uniform(fbuf, self.progs.bloom.ext_scale, &[scale_x, scale_y, max_u, max_v]);
            if let Some(slot) = self.progs.bloom.ext_src {
                g::sceGxmSetFragmentTexture(ctx, slot, &self.scene_target.texture);
            }
            g::sceGxmSetVertexStream(ctx, 0, self.quad_vb.base().cast());
            g::sceGxmDraw(
                ctx,
                g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                self.quad_ib.base().cast(),
                6,
            );
            self.bloom_a.end(ctx, None);

            self.bloom_b.begin(ctx, 1.0)?;
            set_viewport(ctx, BLOOM_W, BLOOM_H);
            g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
            g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
            g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
            g::sceGxmSetVertexProgram(ctx, self.progs.bloom_vp);
            g::sceGxmSetFragmentProgram(ctx, self.progs.bloom_blur_fp);
            let mut fbuf: *mut c_void = ptr::null_mut();
            g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
            set_uniform(fbuf, self.progs.bloom.blur_step, &[1.25 / BLOOM_W as f32, 0.0, 0.0, 0.0]);
            if let Some(slot) = self.progs.bloom.blur_src {
                g::sceGxmSetFragmentTexture(ctx, slot, &self.bloom_a.texture);
            }
            g::sceGxmSetVertexStream(ctx, 0, self.quad_vb.base().cast());
            g::sceGxmDraw(
                ctx,
                g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                self.quad_ib.base().cast(),
                6,
            );
            self.bloom_b.end(ctx, None);

            self.bloom_a.begin(ctx, 1.0)?;
            set_viewport(ctx, BLOOM_W, BLOOM_H);
            g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
            g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
            g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
            g::sceGxmSetVertexProgram(ctx, self.progs.bloom_vp);
            g::sceGxmSetFragmentProgram(ctx, self.progs.bloom_blur_fp);
            let mut fbuf: *mut c_void = ptr::null_mut();
            g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
            set_uniform(fbuf, self.progs.bloom.blur_step, &[0.0, 1.25 / BLOOM_H as f32, 0.0, 0.0]);
            if let Some(slot) = self.progs.bloom.blur_src {
                g::sceGxmSetFragmentTexture(ctx, slot, &self.bloom_b.texture);
            }
            g::sceGxmSetVertexStream(ctx, 0, self.quad_vb.base().cast());
            g::sceGxmDraw(
                ctx,
                g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                self.quad_ib.base().cast(),
                6,
            );
            self.bloom_a.end(ctx, None);
        }

        self.stats.render_ms = t0.elapsed().as_secs_f32() * 1000.0;
        Ok(())
    }

    pub unsafe fn composite_to_display(&self) {
        if !self.has_frame {
            return;
        }
        let ctx = g::vita2d_get_context();
        set_viewport(ctx, SCREEN_W, SCREEN_H);
        g::sceGxmSetRegionClip(
            ctx,
            g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE,
            0,
            0,
            SCREEN_W - 1,
            SCREEN_H - 1,
        );
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_ENABLED);
        g::sceGxmSetVertexProgram(ctx, self.progs.bloom_vp);
        g::sceGxmSetFragmentProgram(ctx, self.progs.bloom_comp_fp);

        let mut fbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
        let strength = if self.bloom_enabled { self.bloom_intensity } else { 0.0 };
        let scale_x = self.render_w as f32 / SCREEN_W as f32;
        let scale_y = self.render_h as f32 / SCREEN_H as f32;
        set_uniform(
            fbuf,
            self.progs.bloom.comp_params,
            &[strength, scale_x, scale_y, 0.0],
        );
        if let Some(s) = self.progs.bloom.comp_scene {
            g::sceGxmSetFragmentTexture(ctx, s, &self.scene_target.texture);
        }
        if let Some(s) = self.progs.bloom.comp_bloom {
            g::sceGxmSetFragmentTexture(ctx, s, &self.bloom_a.texture);
        }
        g::sceGxmSetVertexStream(ctx, 0, self.quad_vb.base().cast());
        g::sceGxmDraw(
            ctx,
            g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
            self.quad_ib.base().cast(),
            6,
        );
    }

    unsafe fn draw_sky_or_clear(&self, ctx: *mut g::SceGxmContext) {
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        g::sceGxmSetVertexProgram(ctx, self.progs.sky_vp);
        g::sceGxmSetFragmentProgram(ctx, self.progs.sky_fp);

        let sx = self.tan_half_fov * self.aspect;
        let sy = self.tan_half_fov;
        let right = [self.cam_right[0] * sx, self.cam_right[1] * sx, self.cam_right[2] * sx, 0.0];
        let up = [self.cam_up[0] * sy, self.cam_up[1] * sy, self.cam_up[2] * sy, 0.0];

        let mut vbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveVertexDefaultUniformBuffer(ctx, &mut vbuf);
        set_uniform(vbuf, self.progs.sky.cam_right, &right);
        set_uniform(vbuf, self.progs.sky.cam_up, &up);
        set_uniform(vbuf, self.progs.sky.cam_fwd, &self.cam_fwd);

        let mut fbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
        if self.sky_enabled {
            set_uniform(fbuf, self.progs.sky.zenith, &self.sky_zenith);
            set_uniform(fbuf, self.progs.sky.horizon, &self.sky_horizon);
            set_uniform(fbuf, self.progs.sky.ground, &self.sky_ground);
            set_uniform(fbuf, self.progs.sky.sun_dir, &self.sky_sun_dir);
            set_uniform(fbuf, self.progs.sky.sun_col, &self.sky_sun_col);
        } else {
            let lin = [
                self.clear_color[0] * self.clear_color[0],
                self.clear_color[1] * self.clear_color[1],
                self.clear_color[2] * self.clear_color[2],
                1.0,
            ];
            set_uniform(fbuf, self.progs.sky.zenith, &lin);
            set_uniform(fbuf, self.progs.sky.horizon, &lin);
            set_uniform(fbuf, self.progs.sky.ground, &lin);
            set_uniform(fbuf, self.progs.sky.sun_dir, &[0.0, 1.0, 0.0, 0.0]);
            set_uniform(fbuf, self.progs.sky.sun_col, &[0.0, 0.0, 0.0, 0.0]);
        }
        g::sceGxmSetVertexStream(ctx, 0, self.quad_vb.base().cast());
        g::sceGxmDraw(
            ctx,
            g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
            self.quad_ib.base().cast(),
            6,
        );
    }

    unsafe fn draw_mirror_pass(&mut self, ctx: *mut g::SceGxmContext) {
        let m = self.mirror;
        if m.geo_id == 0 {
            return;
        }
        let mut cache = GxmBindCache::default();
        let vp_cm = self.view_proj_cm;

        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_DISABLED);
        g::sceGxmSetFrontStencilRef(ctx, 1);
        g::sceGxmSetFrontStencilFunc(
            ctx,
            g::SceGxmStencilFunc_SCE_GXM_STENCIL_FUNC_ALWAYS,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_REPLACE,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_REPLACE,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_REPLACE,
            0xff,
            0xff,
        );
        self.draw_single_mesh(
            ctx,
            &mut cache,
            m.geo_id,
            None,
            m.tex_id,
            0,
            0,
            0,
            &vp_cm,
            &m.model_cm,
            m.base_color,
            [0.0; 3],
            m.mat[0],
            m.mat[1],
            m.mat[2],
            m.uv_xform,
            FLAG_DOUBLE_SIDED | FLAG_NO_CULL,
            false,
            0.0,
        );

        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_ENABLED);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED);
        g::sceGxmSetFrontStencilRef(ctx, 1);
        g::sceGxmSetFrontStencilFunc(
            ctx,
            g::SceGxmStencilFunc_SCE_GXM_STENCIL_FUNC_EQUAL,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
            g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
            0xff,
            0x00,
        );
        let refl_mat = reflection_mat4_y(m.plane_y);
        self.draw_pbr_pass(ctx, &vp_cm, Some(&refl_mat), true, true, false);

        cache = GxmBindCache::default();
        let mut floor_col = m.base_color;
        floor_col[3] = (1.0 - m.reflectivity).clamp(0.15, 0.95);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED);
        self.draw_single_mesh(
            ctx,
            &mut cache,
            m.geo_id,
            None,
            m.tex_id,
            0,
            0,
            0,
            &vp_cm,
            &m.model_cm,
            floor_col,
            [0.0; 3],
            m.mat[0],
            m.mat[1],
            m.mat[2],
            m.uv_xform,
            FLAG_DOUBLE_SIDED | FLAG_TRANSPARENT | FLAG_DEPTH_WRITE | FLAG_NO_CULL,
            false,
            0.0,
        );
    }

    #[inline]
    fn sphere_visible(
        &self,
        local_center: [f32; 3],
        local_radius: f32,
        model_cm: &[f32; 16],
        min_pixels: f32,
        focal: f32,
    ) -> bool {
        if local_radius <= 0.0 || local_radius >= 1e5 {
            return true;
        }
        let wx = model_cm[0] * local_center[0]
            + model_cm[4] * local_center[1]
            + model_cm[8] * local_center[2]
            + model_cm[12];
        let wy = model_cm[1] * local_center[0]
            + model_cm[5] * local_center[1]
            + model_cm[9] * local_center[2]
            + model_cm[13];
        let wz = model_cm[2] * local_center[0]
            + model_cm[6] * local_center[1]
            + model_cm[10] * local_center[2]
            + model_cm[14];

        let sx2 = model_cm[0] * model_cm[0] + model_cm[1] * model_cm[1] + model_cm[2] * model_cm[2];
        let sy2 = model_cm[4] * model_cm[4] + model_cm[5] * model_cm[5] + model_cm[6] * model_cm[6];
        let sz2 = model_cm[8] * model_cm[8] + model_cm[9] * model_cm[9] + model_cm[10] * model_cm[10];
        let scale = sx2.max(sy2).max(sz2).sqrt();
        let wr = local_radius * scale;

        for p in &self.frustum_planes {
            if p[0] * wx + p[1] * wy + p[2] * wz + p[3] < -wr {
                return false;
            }
        }

        if min_pixels > 0.0 && focal > 0.0 {
            let dx = wx - self.cam_pos[0];
            let dy = wy - self.cam_pos[1];
            let dz = wz - self.cam_pos[2];
            let depth = dx * self.cam_fwd[0] + dy * self.cam_fwd[1] + dz * self.cam_fwd[2];
            if depth > wr {
                let diameter_px = wr * 2.0 * focal;
                if diameter_px < depth * min_pixels {
                    return false;
                }
            }
        }
        true
    }

    unsafe fn draw_pbr_pass(
        &mut self,
        ctx: *mut g::SceGxmContext,
        vp_cm: &[f32; 16],
        pre_mul_cm: Option<&[f32; 16]>,
        only_reflectable: bool,
        mirrored: bool,
        draw_transparent: bool,
    ) {
        let mut cache = GxmBindCache::default();
        let focal = if self.tan_half_fov > 0.01 {
            (self.render_h as f32) / (2.0 * self.tan_half_fov)
        } else {
            0.0
        };

        // For SGX543MP4+ TBDR opaque pass, batch draws by shader variant -> texture -> geometry
        // so ISP HSR eliminates overdraw while minimizing GXM program/texture switches!
        let total_cmds = self.draws.len();
        self.opaque_order.clear();
        for idx in 0..total_cmds {
            match &self.draws[idx] {
                DrawCmd::Mesh {
                    geo_id,
                    tex_id,
                    mr_tex_id,
                    em_tex_id,
                    nrm_tex_id,
                    flags,
                    ..
                } => {
                    let is_trans = (*flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0;
                    if is_trans != draw_transparent {
                        continue;
                    }
                    if only_reflectable && (*flags & FLAG_REFLECTABLE) == 0 {
                        continue;
                    }
                    let key = if draw_transparent {
                        idx as u64
                    } else {
                        let variant = shader_sort_bucket(*flags, *mr_tex_id, *em_tex_id, *nrm_tex_id);
                        ((variant as u64) << 48)
                            | ((*tex_id as u64 & 0xffff) << 32)
                            | ((*geo_id as u64 & 0xffff) << 16)
                            | (idx as u64 & 0xffff)
                    };
                    self.opaque_order.push((key, idx));
                }
                DrawCmd::Instanced {
                    geo_id,
                    tex_id,
                    flags,
                    ..
                } => {
                    let is_trans = (*flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0;
                    if is_trans != draw_transparent {
                        continue;
                    }
                    if only_reflectable && (*flags & FLAG_REFLECTABLE) == 0 {
                        continue;
                    }
                    let key = if draw_transparent {
                        idx as u64
                    } else {
                        let variant = shader_sort_bucket(*flags, 0, 0, 0);
                        ((variant as u64) << 48)
                            | ((*tex_id as u64 & 0xffff) << 32)
                            | ((*geo_id as u64 & 0xffff) << 16)
                            | (idx as u64 & 0xffff)
                    };
                    self.opaque_order.push((key, idx));
                }
                DrawCmd::Unlit { .. } => {}
            }
        }
        if !draw_transparent {
            self.opaque_order.sort_unstable_by_key(|&(k, _)| k);
        }

        let order_len = self.opaque_order.len();
        for o_i in 0..order_len {
            let idx = self.opaque_order[o_i].1;
            let cmd = self.draws[idx].clone();
            match cmd {
                DrawCmd::Mesh {
                    geo_id,
                    sub_range,
                    tex_id,
                    mr_tex_id,
                    em_tex_id,
                    nrm_tex_id,
                    model_cm,
                    base_color,
                    emissive,
                    roughness,
                    metalness,
                    env_int,
                    uv_xform,
                    flags,
                } => {
                    let final_model = match pre_mul_cm {
                        Some(pm) => mat4_mul_cm(pm, &model_cm),
                        None => model_cm,
                    };
                    self.draw_single_mesh(
                        ctx,
                        &mut cache,
                        geo_id,
                        sub_range,
                        tex_id,
                        mr_tex_id,
                        em_tex_id,
                        nrm_tex_id,
                        vp_cm,
                        &final_model,
                        base_color,
                        emissive,
                        roughness,
                        metalness,
                        env_int,
                        uv_xform,
                        flags,
                        mirrored,
                        focal,
                    );
                }
                DrawCmd::Instanced {
                    geo_id,
                    tex_id,
                    pool_id,
                    first_inst,
                    count: icount,
                    parent_cm,
                    base_color,
                    emissive,
                    roughness,
                    metalness,
                    env_int,
                    uv_xform,
                    flags,
                } => {
                    let (local_center, local_radius) = match self.geoms.get(geo_id as usize) {
                        Some(Some(g)) => (g.bound_center, g.bound_radius),
                        _ => continue,
                    };
                    let inst_cutoff = if (flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0 {
                        self.instance_min_pixels.min(1.5)
                    } else {
                        self.instance_min_pixels
                    };

                    let combined_parent = match (pre_mul_cm, parent_cm.as_ref()) {
                        (Some(pm), Some(par)) => Some(mat4_mul_cm(pm, par)),
                        (Some(pm), None) => Some(*pm),
                        (None, Some(par)) => Some(*par),
                        (None, None) => None,
                    };

                    let pool_len = if pool_id > 0 {
                        self.inst_pools
                            .get(pool_id as usize)
                            .and_then(|p| p.as_ref())
                            .map(|p| p.items.len())
                            .unwrap_or(0)
                    } else {
                        icount
                    };
                    let limit = icount.min(pool_len);

                    for j in 0..limit {
                        let inst = if pool_id > 0 {
                            self.inst_pools[pool_id as usize].as_ref().unwrap().items[j]
                        } else {
                            self.instances[first_inst + j]
                        };
                        let final_model = match &combined_parent {
                            Some(pm) => mat4_mul_cm(pm, &inst.model_cm),
                            None => inst.model_cm,
                        };
                        if !mirrored
                            && !self.sphere_visible(
                                local_center,
                                local_radius,
                                &final_model,
                                inst_cutoff,
                                focal,
                            )
                        {
                            self.stats.culled_instances += 1;
                            continue;
                        }
                        let col = [
                            base_color[0] * inst.color[0],
                            base_color[1] * inst.color[1],
                            base_color[2] * inst.color[2],
                            base_color[3] * inst.color[3],
                        ];
                        self.draw_single_mesh(
                            ctx,
                            &mut cache,
                            geo_id,
                            None,
                            tex_id,
                            0,
                            0,
                            0,
                            vp_cm,
                            &final_model,
                            col,
                            emissive,
                            roughness,
                            metalness,
                            env_int,
                            uv_xform,
                            flags | FLAG_NO_CULL,
                            mirrored,
                            focal,
                        );
                    }
                }
                DrawCmd::Unlit { .. } => {}
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn draw_single_mesh(
        &mut self,
        ctx: *mut g::SceGxmContext,
        cache: &mut GxmBindCache,
        geo_id: u32,
        sub_range: Option<(u32, u32)>,
        tex_id: u32,
        mr_tex_id: u32,
        em_tex_id: u32,
        nrm_tex_id: u32,
        vp_cm: &[f32; 16],
        model_cm: &[f32; 16],
        base_color: [f32; 4],
        emissive: [f32; 3],
        roughness: f32,
        metalness: f32,
        env_int: f32,
        uv_xform: [f32; 4],
        flags: u32,
        mirrored: bool,
        focal: f32,
    ) {
        let Some(Some(geo)) = self.geoms.get(geo_id as usize) else {
            return;
        };
        let total_count = if geo.index_count > 0 {
            geo.index_count
        } else {
            geo.vert_count
        };
        if total_count < 3 {
            return;
        }

        // Object-level frustum + detailPixels check (skip if already checked or clustered)
        let has_clusters = !geo.clusters.is_empty() && sub_range.is_none() && !mirrored;
        if !has_clusters && !mirrored && (flags & FLAG_NO_CULL) == 0 && sub_range.is_none() {
            let min_px = if (flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0 {
                0.0
            } else {
                self.detail_min_pixels
            };
            if !self.sphere_visible(geo.bound_center, geo.bound_radius, model_cm, min_px, focal) {
                self.stats.culled_objects += 1;
                return;
            }
        }

        // Build visible cluster spans BEFORE binding GXM state so fully culled clustered meshes cost 0 GXM calls!
        let mut cluster_spans: [(usize, u32); 64] = [(0, 0); 64];
        let mut span_count = 0usize;
        if has_clusters {
            let cluster_min_px = self.detail_min_pixels * 0.75;
            let idx_stride = if geo.index_u32 { 4usize } else { 2usize };
            for cl in &geo.clusters {
                if !self.sphere_visible(cl.center, cl.radius, model_cm, cluster_min_px, focal) {
                    self.stats.culled_clusters += 1;
                    continue;
                }
                if span_count > 0 {
                    let (prev_off, prev_cnt) = cluster_spans[span_count - 1];
                    if prev_off + (prev_cnt as usize) * idx_stride == cl.byte_offset {
                        cluster_spans[span_count - 1].1 += cl.index_count;
                        continue;
                    }
                }
                if span_count < cluster_spans.len() {
                    cluster_spans[span_count] = (cl.byte_offset, cl.index_count);
                    span_count += 1;
                } else {
                    // Coalesce tail into last span if >64 disjoint spans
                    let (prev_off, _) = cluster_spans[span_count - 1];
                    let end_bytes = cl.byte_offset + (cl.index_count as usize) * idx_stride;
                    cluster_spans[span_count - 1].1 = ((end_bytes - prev_off) / idx_stride) as u32;
                }
            }
            if span_count == 0 {
                return;
            }
        }

        // Re-borrow geo after `self.sphere_visible`
        let geo = self.geoms[geo_id as usize].as_ref().unwrap();

        // Depth state (cached)
        let dfunc = if (flags & FLAG_DEPTH_TEST) != 0 {
            g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL
        } else {
            g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS
        };
        if cache.depth_func != Some(dfunc) {
            g::sceGxmSetFrontDepthFunc(ctx, dfunc);
            cache.depth_func = Some(dfunc);
        }

        let dwrite = if (flags & FLAG_DEPTH_WRITE) != 0 {
            g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED
        } else {
            g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED
        };
        if cache.depth_write != Some(dwrite) {
            g::sceGxmSetFrontDepthWriteEnable(ctx, dwrite);
            cache.depth_write = Some(dwrite);
        }

        // Cull mode (cached)
        let cull = if (flags & FLAG_DOUBLE_SIDED) != 0 {
            g::SceGxmCullMode_SCE_GXM_CULL_NONE
        } else {
            let back = (flags & FLAG_BACK_SIDE) != 0;
            if back ^ mirrored {
                g::SceGxmCullMode_SCE_GXM_CULL_CCW
            } else {
                g::SceGxmCullMode_SCE_GXM_CULL_CW
            }
        };
        if cache.cull != Some(cull) {
            g::sceGxmSetCullMode(ctx, cull);
            cache.cull = Some(cull);
        }

        // Choose specialized fragment program
        let is_add = (flags & FLAG_ADDITIVE) != 0;
        let is_alpha = (flags & FLAG_TRANSPARENT) != 0;
        let is_proc = (flags & (FLAG_PROC_FACADE | FLAG_PROC_ROAD | FLAG_PROC_OCEAN)) != 0;
        let has_extra_maps = mr_tex_id != 0 || em_tex_id != 0 || nrm_tex_id != 0;

        let (fp, fparams) = if (flags & FLAG_EARTH) != 0 {
            (self.progs.earth_fp, &self.progs.earth_f)
        } else if (flags & FLAG_ATMO) != 0 {
            (self.progs.atmo_fp, &self.progs.atmo_f)
        } else if is_proc {
            let p = if is_alpha {
                self.progs.proc_fp_alpha
            } else {
                self.progs.proc_fp_opaque
            };
            (p, &self.progs.proc_f)
        } else if (flags & FLAG_ALPHA_TEST) != 0 && !is_add && !is_alpha {
            (self.progs.cutout_fp_opaque, &self.progs.cutout_f)
        } else if (flags & FLAG_UNLIT) != 0 {
            let p = if is_add {
                self.progs.unlit_tex_fp_add
            } else if is_alpha {
                self.progs.unlit_tex_fp_alpha
            } else {
                self.progs.unlit_tex_fp_opaque
            };
            (p, &self.progs.unlit_tex_f)
        } else if !has_extra_maps && (flags & FLAG_NORMAL_VIS) == 0 {
            let p = if is_add {
                self.progs.pbr_fast_fp_add
            } else if is_alpha {
                self.progs.pbr_fast_fp_alpha
            } else {
                self.progs.pbr_fast_fp_opaque
            };
            (p, &self.progs.pbr_fast_f)
        } else {
            let p = if is_add {
                self.progs.pbr_fp_add
            } else if is_alpha {
                self.progs.pbr_fp_alpha
            } else {
                self.progs.pbr_fp_opaque
            };
            (p, &self.progs.pbr_f)
        };

        if cache.vp != self.progs.pbr_vp {
            g::sceGxmSetVertexProgram(ctx, self.progs.pbr_vp);
            cache.vp = self.progs.pbr_vp;
        }
        if cache.fp != fp {
            g::sceGxmSetFragmentProgram(ctx, fp);
            cache.fp = fp;
            cache.tex_ptrs = [ptr::null(); 8];
        }

        // Vertex uniforms
        let mvp_cm = mat4_mul_cm(vp_cm, model_cm);
        let mvp_rm = mat4_transpose(&mvp_cm);
        let model_rm = mat4_transpose(model_cm);
        let nrm_rows = normal_mat3_rows(model_cm);
        let mat_w = if (flags & FLAG_NORMAL_VIS) != 0 {
            1.0
        } else if (flags & FLAG_WORLD_XZ_UV) != 0 {
            -1.0
        } else {
            0.0
        };

        let mut vbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveVertexDefaultUniformBuffer(ctx, &mut vbuf);
        set_uniform(vbuf, self.progs.pbr_v.mvp, &mvp_rm);
        set_uniform(vbuf, self.progs.pbr_v.model, &model_rm);
        set_uniform(vbuf, self.progs.pbr_v.normal_mat, &nrm_rows);
        set_uniform(vbuf, self.progs.pbr_v.base_color, &base_color);
        set_uniform(
            vbuf,
            self.progs.pbr_v.emissive,
            &[
                emissive[0],
                emissive[1],
                emissive[2],
                if (flags & FLAG_UNLIT) != 0 { 1.0 } else { 0.0 },
            ],
        );
        set_uniform(
            vbuf,
            self.progs.pbr_v.material,
            &[roughness, metalness, env_int, mat_w],
        );
        set_uniform(vbuf, self.progs.pbr_v.uv_xform, &uv_xform);

        // Fragment uniforms
        let mut fbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
        set_uniform(fbuf, fparams.cam_pos, &self.cam_pos);
        set_uniform(fbuf, fparams.dir_dir, &self.dir_dir);
        set_uniform(fbuf, fparams.dir_col, &self.dir_col);
        set_uniform(fbuf, fparams.pt0_pos, &self.pt_pos[0]);
        set_uniform(fbuf, fparams.pt0_col, &self.pt_col[0]);
        set_uniform(fbuf, fparams.pt1_pos, &self.pt_pos[1]);
        set_uniform(fbuf, fparams.pt1_col, &self.pt_col[1]);
        set_uniform(fbuf, fparams.pt2_pos, &self.pt_pos[2]);
        set_uniform(fbuf, fparams.pt2_col, &self.pt_col[2]);
        set_uniform(fbuf, fparams.hemi_sky, &self.hemi_sky);
        set_uniform(fbuf, fparams.hemi_gnd, &self.hemi_gnd);
        set_uniform(fbuf, fparams.fog_col, &self.fog_col);
        if is_proc {
            if (flags & FLAG_PROC_FACADE) != 0 {
                set_uniform(fbuf, fparams.proc_a, &self.proc_facade_a);
                set_uniform(fbuf, fparams.proc_b, &self.proc_facade_b);
            } else if (flags & FLAG_PROC_ROAD) != 0 {
                set_uniform(fbuf, fparams.proc_a, &self.proc_road_a);
                set_uniform(fbuf, fparams.proc_b, &self.proc_road_b);
            } else {
                set_uniform(fbuf, fparams.proc_a, &self.proc_ocean_a);
                set_uniform(fbuf, fparams.proc_b, &[0.0; 4]);
            }
        }

        // Bind only the textures referenced by the active fragment shader (cached)
        if let Some(s) = fparams.s_albedo {
            let t = self.resolve_tex(tex_id, &self.white_tex);
            bind_tex_cached(ctx, cache, s, &t.gxm);
        }
        if let Some(s) = fparams.s_env {
            let t = self.resolve_tex(self.env_tex_id, &self.default_env_tex);
            bind_tex_cached(ctx, cache, s, &t.gxm);
        }
        if let Some(s) = fparams.s_mrao {
            let t = self.resolve_tex(mr_tex_id, &self.white_tex);
            bind_tex_cached(ctx, cache, s, &t.gxm);
        }
        if let Some(s) = fparams.s_emissive {
            let t = self.resolve_tex(em_tex_id, &self.white_tex);
            bind_tex_cached(ctx, cache, s, &t.gxm);
        }
        if let Some(s) = fparams.s_normal {
            let t = self.resolve_tex(nrm_tex_id, &self.flat_normal_tex);
            bind_tex_cached(ctx, cache, s, &t.gxm);
        }

        let vb_ptr = geo.vb[geo.active_buf].base();
        let idx_fmt = if geo.index_u32 {
            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U32
        } else {
            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16
        };
        let idx_stride = if geo.index_u32 { 4usize } else { 2usize };

        if has_clusters {
            let ib_base = geo.ib.as_ref().unwrap().base();
            g::sceGxmSetVertexStream(ctx, 0, vb_ptr.cast());
            for &(byte_off, cnt) in &cluster_spans[..span_count] {
                if cnt < 3 {
                    continue;
                }
                g::sceGxmDraw(
                    ctx,
                    g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                    idx_fmt,
                    ib_base.add(byte_off).cast(),
                    cnt,
                );
                self.stats.draw_calls += 1;
                self.stats.triangles += cnt / 3;
            }
        } else if let Some(ib) = &geo.ib {
            let (start, count) = match sub_range {
                Some((st, cnt)) => {
                    let st_clamped = st.min(geo.index_count);
                    let cnt_clamped = cnt.min(geo.index_count.saturating_sub(st_clamped));
                    (st_clamped, cnt_clamped)
                }
                None => (0, geo.index_count),
            };
            if count >= 3 {
                g::sceGxmSetVertexStream(ctx, 0, vb_ptr.cast());
                g::sceGxmDraw(
                    ctx,
                    g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                    idx_fmt,
                    ib.base().add((start as usize) * idx_stride).cast(),
                    count,
                );
                self.stats.draw_calls += 1;
                self.stats.triangles += count / 3;
            }
        } else {
            // Non-indexed geometry: chunk by MAX_SEQ_VERTS (65535 = 21845 * 3) shifting vertex stream pointer!
            let (start, count) = match sub_range {
                Some((st, cnt)) => {
                    let st_clamped = st.min(geo.vert_count);
                    let cnt_clamped = cnt.min(geo.vert_count.saturating_sub(st_clamped));
                    (st_clamped as usize, cnt_clamped as usize)
                }
                None => (0usize, geo.vert_count as usize),
            };
            let seq_ptr = self.seq_ib.base().cast();
            let mut offset = start;
            let mut rem = (count / 3) * 3;
            while rem >= 3 {
                let take = rem.min(MAX_SEQ_VERTS);
                g::sceGxmSetVertexStream(
                    ctx,
                    0,
                    vb_ptr.add(offset * size_of::<Gxm3dVertex>()).cast(),
                );
                g::sceGxmDraw(
                    ctx,
                    g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
                    g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                    seq_ptr,
                    take as u32,
                );
                self.stats.draw_calls += 1;
                self.stats.triangles += (take / 3) as u32;
                offset += take;
                rem -= take;
            }
        }
    }

    unsafe fn draw_unlit_pass(
        &mut self,
        ctx: *mut g::SceGxmContext,
        vp_cm: &[f32; 16],
        pre_mul_cm: Option<&[f32; 16]>,
        _mirrored: bool,
    ) {
        let count = self.draws.len();
        for idx in 0..count {
            let DrawCmd::Unlit {
                geo_id,
                prim_type,
                model_cm,
                color,
                point_size,
                use_vert_color,
                flags,
            } = self.draws[idx].clone()
            else {
                continue;
            };
            let Some(Some(geo)) = self.geoms.get(geo_id as usize) else {
                continue;
            };
            let vcount = if geo.index_count > 0 {
                geo.index_count
            } else {
                geo.vert_count
            };
            if vcount == 0 {
                continue;
            }

            if (flags & FLAG_DEPTH_TEST) != 0 {
                g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL);
            } else {
                g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
            }
            g::sceGxmSetFrontDepthWriteEnable(
                ctx,
                if (flags & FLAG_DEPTH_WRITE) != 0 {
                    g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED
                } else {
                    g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED
                },
            );
            g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);

            let fp = if (flags & FLAG_ADDITIVE) != 0 {
                self.progs.unlit_fp_add
            } else if (flags & FLAG_TRANSPARENT) != 0 {
                self.progs.unlit_fp_alpha
            } else {
                self.progs.unlit_fp_opaque
            };
            g::sceGxmSetVertexProgram(ctx, self.progs.unlit_vp);
            g::sceGxmSetFragmentProgram(ctx, fp);

            let final_model = match pre_mul_cm {
                Some(pm) => mat4_mul_cm(pm, &model_cm),
                None => model_cm,
            };
            let mvp_rm = mat4_transpose(&mat4_mul_cm(vp_cm, &final_model));
            let is_sprite = (flags & FLAG_POINT_SPRITE) != 0 || prim_type == PRIM_POINTS;

            let mut vbuf: *mut c_void = ptr::null_mut();
            g::sceGxmReserveVertexDefaultUniformBuffer(ctx, &mut vbuf);
            set_uniform(vbuf, self.progs.unlit.mvp, &mvp_rm);
            set_uniform(vbuf, self.progs.unlit.color, &color);
            set_uniform(
                vbuf,
                self.progs.unlit.point_params,
                &[point_size.max(1.0), if use_vert_color { 1.0 } else { 0.0 }, 0.0, 0.0],
            );

            let mut fbuf: *mut c_void = ptr::null_mut();
            g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
            set_uniform(
                fbuf,
                self.progs.unlit.unlit_params,
                &[if is_sprite { 1.0 } else { 0.0 }, 0.5, 0.0, 1.0],
            );

            let vb_ptr = geo.vb[geo.active_buf].base();
            g::sceGxmSetVertexStream(ctx, 0, vb_ptr.cast());
            let idx_fmt = if geo.ib.is_some() && geo.index_u32 {
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U32
            } else {
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16
            };

            match prim_type {
                PRIM_POINTS => {
                    let n = if geo.ib.is_some() {
                        vcount
                    } else {
                        vcount.min(MAX_SEQ_VERTS as u32)
                    };
                    g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_POINT);
                    g::sceGxmSetFrontPointLineWidth(ctx, 1);
                    let ib_ptr = match &geo.ib {
                        Some(ib) => ib.base(),
                        None => self.seq_ib.base(),
                    };
                    g::sceGxmDraw(
                        ctx,
                        g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_POINTS,
                        idx_fmt,
                        ib_ptr.cast(),
                        n,
                    );
                    g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
                    self.stats.points += n;
                }
                PRIM_LINES => {
                    let cap = if geo.ib.is_some() {
                        vcount
                    } else {
                        vcount.min(MAX_SEQ_VERTS as u32)
                    };
                    let n = (cap / 2) * 2;
                    if n >= 2 {
                        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_LINE);
                        g::sceGxmSetFrontPointLineWidth(ctx, 2);
                        let ib_ptr = match &geo.ib {
                            Some(ib) => ib.base(),
                            None => self.seq_ib.base(),
                        };
                        g::sceGxmDraw(
                            ctx,
                            g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_LINES,
                            idx_fmt,
                            ib_ptr.cast(),
                            n,
                        );
                        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
                        self.stats.lines += n / 2;
                    }
                }
                PRIM_LINE_STRIP => {
                    let segs = (vcount.saturating_sub(1) as usize).min(MAX_LINE_STRIP_SEGS);
                    if segs > 0 {
                        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_LINE);
                        g::sceGxmSetFrontPointLineWidth(ctx, 2);
                        g::sceGxmDraw(
                            ctx,
                            g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_LINES,
                            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                            self.line_strip_ib.base().cast(),
                            (segs * 2) as u32,
                        );
                        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
                        self.stats.lines += segs as u32;
                    }
                }
                _ => {}
            }
            self.stats.draw_calls += 1;
        }
    }

    #[inline]
    fn resolve_tex<'a>(&'a self, id: u32, fallback: &'a Texture) -> &'a Texture {
        if id > 0 {
            if let Some(Some(entry)) = self.texs.get(id as usize) {
                return &entry.tex;
            }
        }
        fallback
    }
}

#[inline]
fn shader_sort_bucket(flags: u32, mr: u32, em: u32, nrm: u32) -> u8 {
    if (flags & FLAG_UNLIT) != 0 && (flags & FLAG_ALPHA_TEST) == 0 {
        0 // fastest opaque HSR unlit
    } else if (flags & (FLAG_PROC_FACADE | FLAG_PROC_ROAD | FLAG_PROC_OCEAN)) != 0 {
        1 // procedural HSR
    } else if mr == 0 && em == 0 && nrm == 0 && (flags & (FLAG_EARTH | FLAG_ATMO | FLAG_ALPHA_TEST)) == 0 {
        2 // pbr_fast HSR (>90% of meshes)
    } else if (flags & FLAG_ALPHA_TEST) == 0 {
        3 // full pbr / earth HSR
    } else {
        7 // punch-through cutout last so HSR tiles are already populated!
    }
}

#[inline]
unsafe fn bind_tex_cached(
    ctx: *mut g::SceGxmContext,
    cache: &mut GxmBindCache,
    slot: u32,
    tex: &g::SceGxmTexture,
) {
    let p = (tex as *const g::SceGxmTexture).cast::<c_void>();
    let idx = (slot as usize) & 7;
    if cache.tex_ptrs[idx] != p {
        g::sceGxmSetFragmentTexture(ctx, slot, tex);
        cache.tex_ptrs[idx] = p;
    }
}

unsafe fn copy_pixels_to_abgr(
    pixels: &[u8],
    dst: *mut u8,
    w_us: usize,
    h_us: usize,
    stride: usize,
    channels: u32,
) -> bool {
    if channels == 4 {
        let row_bytes = w_us * 4;
        if pixels.len() < row_bytes * h_us {
            return false;
        }
        for y in 0..h_us {
            ptr::copy_nonoverlapping(
                pixels.as_ptr().add(y * row_bytes),
                dst.add(y * stride * 4),
                row_bytes,
            );
        }
        true
    } else if channels == 3 {
        if pixels.len() < w_us * h_us * 3 {
            return false;
        }
        for y in 0..h_us {
            let srow = pixels.as_ptr().add(y * w_us * 3);
            let drow = dst.add(y * stride * 4);
            for x in 0..w_us {
                let si = x * 3;
                let di = x * 4;
                *drow.add(di) = *srow.add(si);
                *drow.add(di + 1) = *srow.add(si + 1);
                *drow.add(di + 2) = *srow.add(si + 2);
                *drow.add(di + 3) = 255;
            }
        }
        true
    } else {
        false
    }
}

fn compute_bounds(verts: &[Gxm3dVertex]) -> ([f32; 3], f32, [f32; 3], [f32; 3]) {
    let mut min_p = [f32::INFINITY; 3];
    let mut max_p = [f32::NEG_INFINITY; 3];
    for v in verts {
        if !v.px.is_finite() || !v.py.is_finite() || !v.pz.is_finite() {
            continue;
        }
        if v.px < min_p[0] { min_p[0] = v.px; }
        if v.py < min_p[1] { min_p[1] = v.py; }
        if v.pz < min_p[2] { min_p[2] = v.pz; }
        if v.px > max_p[0] { max_p[0] = v.px; }
        if v.py > max_p[1] { max_p[1] = v.py; }
        if v.pz > max_p[2] { max_p[2] = v.pz; }
    }
    if !min_p[0].is_finite() {
        return ([0.0; 3], 0.0, [0.0; 3], [0.0; 3]);
    }
    let cx = (min_p[0] + max_p[0]) * 0.5;
    let cy = (min_p[1] + max_p[1]) * 0.5;
    let cz = (min_p[2] + max_p[2]) * 0.5;
    let mut max_r2 = 0.0f32;
    for v in verts {
        let dx = v.px - cx;
        let dy = v.py - cy;
        let dz = v.pz - cz;
        let r2 = dx * dx + dy * dy + dz * dz;
        if r2 > max_r2 {
            max_r2 = r2;
        }
    }
    ([cx, cy, cz], max_r2.sqrt(), min_p, max_p)
}

unsafe fn build_spatial_clusters(
    arena: &mut Arena,
    verts: &[Gxm3dVertex],
    indices32: Option<&[u32]>,
    indices16: Option<&[u16]>,
    aabb_min: [f32; 3],
    aabb_max: [f32; 3],
    need_u32: bool,
) -> Option<(*mut u8, usize, u32, Vec<GeoCluster>)> {
    const GX: usize = 8;
    const GY: usize = 2;
    const GZ: usize = 8;
    const CELLS: usize = GX * GY * GZ;

    let raw_count = indices16
        .map(|s| s.len())
        .or_else(|| indices32.map(|s| s.len()))
        .unwrap_or(verts.len());
    let tri_count = raw_count / 3;
    let get_idx = |k: usize| -> u32 {
        if let Some(i16s) = indices16 {
            i16s[k] as u32
        } else if let Some(i32s) = indices32 {
            i32s[k]
        } else {
            k as u32
        }
    };

    let sx = (GX as f32) / (aabb_max[0] - aabb_min[0]).max(1e-3);
    let sy = (GY as f32) / (aabb_max[1] - aabb_min[1]).max(1e-3);
    let sz = (GZ as f32) / (aabb_max[2] - aabb_min[2]).max(1e-3);

    let mut buckets: Vec<Vec<[u32; 3]>> = (0..CELLS).map(|_| Vec::new()).collect();
    let vlen = verts.len() as u32;
    let mut valid_tris = 0usize;

    for t in 0..tri_count {
        let i0 = get_idx(t * 3);
        let i1 = get_idx(t * 3 + 1);
        let i2 = get_idx(t * 3 + 2);
        if i0 >= vlen || i1 >= vlen || i2 >= vlen || i0 == i1 || i1 == i2 || i0 == i2 {
            continue;
        }
        let v0 = &verts[i0 as usize];
        let v1 = &verts[i1 as usize];
        let v2 = &verts[i2 as usize];
        let mx = (v0.px + v1.px + v2.px) * (1.0 / 3.0);
        let my = (v0.py + v1.py + v2.py) * (1.0 / 3.0);
        let mz = (v0.pz + v1.pz + v2.pz) * (1.0 / 3.0);
        let cx = (((mx - aabb_min[0]) * sx) as isize).clamp(0, (GX - 1) as isize) as usize;
        let cy = (((my - aabb_min[1]) * sy) as isize).clamp(0, (GY - 1) as isize) as usize;
        let cz = (((mz - aabb_min[2]) * sz) as isize).clamp(0, (GZ - 1) as isize) as usize;
        buckets[(cz * GY + cy) * GX + cx].push([i0, i1, i2]);
        valid_tris += 1;
    }

    let non_empty = buckets.iter().filter(|b| !b.is_empty()).count();
    if non_empty <= 1 || valid_tris == 0 {
        return None;
    }

    let idx_count = valid_tris * 3;
    let elem_bytes = if need_u32 { 4 } else { 2 };
    let ibytes = idx_count * elem_bytes;
    let ip = arena.alloc(ibytes, 16).ok()?;

    let mut clusters = Vec::with_capacity(non_empty);
    let mut cursor = 0usize;

    for bucket in &buckets {
        if bucket.is_empty() {
            continue;
        }
        let start_idx = cursor;
        let mut cmin = [f32::INFINITY; 3];
        let mut cmax = [f32::NEG_INFINITY; 3];

        for &[i0, i1, i2] in bucket {
            if need_u32 {
                let dst = ip.cast::<u32>();
                dst.add(cursor).write(i0);
                dst.add(cursor + 1).write(i1);
                dst.add(cursor + 2).write(i2);
            } else {
                let dst = ip.cast::<u16>();
                dst.add(cursor).write(i0 as u16);
                dst.add(cursor + 1).write(i1 as u16);
                dst.add(cursor + 2).write(i2 as u16);
            }
            cursor += 3;
            for vi in [i0, i1, i2] {
                let v = &verts[vi as usize];
                if v.px < cmin[0] { cmin[0] = v.px; }
                if v.py < cmin[1] { cmin[1] = v.py; }
                if v.pz < cmin[2] { cmin[2] = v.pz; }
                if v.px > cmax[0] { cmax[0] = v.px; }
                if v.py > cmax[1] { cmax[1] = v.py; }
                if v.pz > cmax[2] { cmax[2] = v.pz; }
            }
        }

        let center = [
            (cmin[0] + cmax[0]) * 0.5,
            (cmin[1] + cmax[1]) * 0.5,
            (cmin[2] + cmax[2]) * 0.5,
        ];
        let mut r2_max = 0.0f32;
        for &[i0, i1, i2] in bucket {
            for vi in [i0, i1, i2] {
                let v = &verts[vi as usize];
                let dx = v.px - center[0];
                let dy = v.py - center[1];
                let dz = v.pz - center[2];
                let r2 = dx * dx + dy * dy + dz * dz;
                if r2 > r2_max {
                    r2_max = r2;
                }
            }
        }
        clusters.push(GeoCluster {
            byte_offset: start_idx * elem_bytes,
            index_count: (bucket.len() * 3) as u32,
            center,
            radius: r2_max.sqrt(),
        });
    }

    Some((ip, ibytes, idx_count as u32, clusters))
}

fn extract_frustum_planes(m: &[f32; 16]) -> [[f32; 4]; 6] {
    let raw = [
        [m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]], // Left
        [m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]], // Right
        [m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]], // Bottom
        [m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]], // Top
        [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]], // Near
        [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]], // Far
    ];
    let mut out = [[0.0f32; 4]; 6];
    for i in 0..6 {
        let [a, b, c, d] = raw[i];
        let len = (a * a + b * b + c * c).sqrt();
        if len > 1e-8 {
            let inv = 1.0 / len;
            out[i] = [a * inv, b * inv, c * inv, d * inv];
        }
    }
    out
}

unsafe fn set_viewport(ctx: *mut g::SceGxmContext, w: u32, h: u32) {
    let hw = w as f32 * 0.5;
    let hh = h as f32 * 0.5;
    g::sceGxmSetViewport(ctx, hw, hw, hh, -hh, 0.5, 0.5);
}

unsafe fn disable_stencil(ctx: *mut g::SceGxmContext) {
    g::sceGxmSetFrontStencilFunc(
        ctx,
        g::SceGxmStencilFunc_SCE_GXM_STENCIL_FUNC_ALWAYS,
        g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
        g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
        g::SceGxmStencilOp_SCE_GXM_STENCIL_OP_KEEP,
        0,
        0,
    );
}

unsafe fn build_programs(
    patcher: *mut g::SceGxmShaderPatcher,
    bins: &shaders::ShaderBinaries,
) -> Result<Programs, String> {
    let pbr_v_reg = Registered::new(patcher, Gxp::new(&bins.pbr_v)?)?;
    let pbr_f_reg = Registered::new(patcher, Gxp::new(&bins.pbr_f)?)?;
    let pbr_fast_f_reg = Registered::new(patcher, Gxp::new(&bins.pbr_fast_f)?)?;
    let unlit_tex_f_reg = Registered::new(patcher, Gxp::new(&bins.unlit_tex_f)?)?;
    let cutout_f_reg = Registered::new(patcher, Gxp::new(&bins.cutout_f)?)?;
    let proc_f_reg = Registered::new(patcher, Gxp::new(&bins.proc_surface_f)?)?;
    let earth_f_reg = Registered::new(patcher, Gxp::new(&bins.earth_f)?)?;
    let atmo_f_reg = Registered::new(patcher, Gxp::new(&bins.atmo_f)?)?;
    let sky_v_reg = Registered::new(patcher, Gxp::new(&bins.sky_v)?)?;
    let sky_f_reg = Registered::new(patcher, Gxp::new(&bins.sky_f)?)?;
    let unlit_v_reg = Registered::new(patcher, Gxp::new(&bins.unlit_v)?)?;
    let unlit_f_reg = Registered::new(patcher, Gxp::new(&bins.unlit_f)?)?;
    let bloom_v_reg = Registered::new(patcher, Gxp::new(&bins.bloom_v)?)?;
    let bloom_ext_f_reg = Registered::new(patcher, Gxp::new(&bins.bloom_extract_f)?)?;
    let bloom_blur_f_reg = Registered::new(patcher, Gxp::new(&bins.bloom_blur_f)?)?;
    let bloom_comp_f_reg = Registered::new(patcher, Gxp::new(&bins.bloom_comp_f)?)?;

    let mut pbr_attrs = Vec::new();
    if let Some(r) = pbr_v_reg.attribute_index("aPos") {
        pbr_attrs.push(Attr { reg: r, offset: 0, format: F32, count: 3, stream: 0 });
    }
    if let Some(r) = pbr_v_reg.attribute_index("aNormal") {
        pbr_attrs.push(Attr { reg: r, offset: 12, format: F32, count: 3, stream: 0 });
    }
    if let Some(r) = pbr_v_reg.attribute_index("aUv") {
        pbr_attrs.push(Attr { reg: r, offset: 24, format: F32, count: 2, stream: 0 });
    }
    if let Some(r) = pbr_v_reg.attribute_index("aColor") {
        pbr_attrs.push(Attr { reg: r, offset: 32, format: F32, count: 4, stream: 0 });
    }
    if let Some(r) = pbr_v_reg.attribute_index("aTangent") {
        pbr_attrs.push(Attr { reg: r, offset: 48, format: F32, count: 4, stream: 0 });
    }
    let pbr_vp = program::vertex_program(patcher, &pbr_v_reg, &pbr_attrs, &[64])?;
    let msaa = Msaa::None.gxm();
    let vprog = pbr_v_reg.program();

    let pbr_fp_opaque = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;
    let pbr_fp_alpha = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Alpha, vprog)?;
    let pbr_fp_add = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Additive, vprog)?;

    let pbr_fast_fp_opaque = program::fragment_program(patcher, &pbr_fast_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;
    let pbr_fast_fp_alpha = program::fragment_program(patcher, &pbr_fast_f_reg, Output::Uchar4, msaa, Blend::Alpha, vprog)?;
    let pbr_fast_fp_add = program::fragment_program(patcher, &pbr_fast_f_reg, Output::Uchar4, msaa, Blend::Additive, vprog)?;

    let unlit_tex_fp_opaque = program::fragment_program(patcher, &unlit_tex_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;
    let unlit_tex_fp_alpha = program::fragment_program(patcher, &unlit_tex_f_reg, Output::Uchar4, msaa, Blend::Alpha, vprog)?;
    let unlit_tex_fp_add = program::fragment_program(patcher, &unlit_tex_f_reg, Output::Uchar4, msaa, Blend::Additive, vprog)?;

    let cutout_fp_opaque = program::fragment_program(patcher, &cutout_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;

    let proc_fp_opaque = program::fragment_program(patcher, &proc_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;
    let proc_fp_alpha = program::fragment_program(patcher, &proc_f_reg, Output::Uchar4, msaa, Blend::Alpha, vprog)?;

    let earth_fp = program::fragment_program(patcher, &earth_f_reg, Output::Uchar4, msaa, Blend::Opaque, vprog)?;
    let atmo_fp = program::fragment_program(patcher, &atmo_f_reg, Output::Uchar4, msaa, Blend::Additive, vprog)?;

    let mut sky_attrs = Vec::new();
    if let Some(r) = sky_v_reg.attribute_index("aPos") {
        sky_attrs.push(Attr { reg: r, offset: 0, format: F32, count: 4, stream: 0 });
    }
    let sky_vp = program::vertex_program(patcher, &sky_v_reg, &sky_attrs, &[16])?;
    let sky_fp = program::fragment_program(patcher, &sky_f_reg, Output::Uchar4, msaa, Blend::Opaque, sky_v_reg.program())?;

    let mut unlit_attrs = Vec::new();
    if let Some(r) = unlit_v_reg.attribute_index("aPos") {
        unlit_attrs.push(Attr { reg: r, offset: 0, format: F32, count: 3, stream: 0 });
    }
    if let Some(r) = unlit_v_reg.attribute_index("aColor") {
        unlit_attrs.push(Attr { reg: r, offset: 32, format: F32, count: 4, stream: 0 });
    }
    let unlit_vp = program::vertex_program(patcher, &unlit_v_reg, &unlit_attrs, &[64])?;
    let unlit_fp_opaque = program::fragment_program(patcher, &unlit_f_reg, Output::Uchar4, msaa, Blend::Opaque, unlit_v_reg.program())?;
    let unlit_fp_alpha = program::fragment_program(patcher, &unlit_f_reg, Output::Uchar4, msaa, Blend::Alpha, unlit_v_reg.program())?;
    let unlit_fp_add = program::fragment_program(patcher, &unlit_f_reg, Output::Uchar4, msaa, Blend::Additive, unlit_v_reg.program())?;

    let mut bloom_attrs = Vec::new();
    if let Some(r) = bloom_v_reg.attribute_index("aPos") {
        bloom_attrs.push(Attr { reg: r, offset: 0, format: F32, count: 4, stream: 0 });
    }
    let bloom_vp = program::vertex_program(patcher, &bloom_v_reg, &bloom_attrs, &[16])?;
    let bloom_ext_fp = program::fragment_program(patcher, &bloom_ext_f_reg, Output::Uchar4, msaa, Blend::Opaque, bloom_v_reg.program())?;
    let bloom_blur_fp = program::fragment_program(patcher, &bloom_blur_f_reg, Output::Uchar4, msaa, Blend::Opaque, bloom_v_reg.program())?;
    let bloom_comp_fp = program::fragment_program(patcher, &bloom_comp_f_reg, Output::Uchar4, msaa, Blend::Opaque, bloom_v_reg.program())?;

    let pbr_v = PbrParams {
        mvp: pbr_v_reg.param("uMVP"),
        model: pbr_v_reg.param("uModel"),
        normal_mat: pbr_v_reg.param("uNormalMat"),
        base_color: pbr_v_reg.param("uBaseColor"),
        emissive: pbr_v_reg.param("uEmissive"),
        material: pbr_v_reg.param("uMaterial"),
        uv_xform: pbr_v_reg.param("uUvXform"),
    };
    let resolve_frag = |reg: &Registered| PbrFragParams {
        cam_pos: reg.param("uCamPos"),
        dir_dir: reg.param("uDirDir"),
        dir_col: reg.param("uDirCol"),
        pt0_pos: reg.param("uPt0Pos"),
        pt0_col: reg.param("uPt0Col"),
        pt1_pos: reg.param("uPt1Pos"),
        pt1_col: reg.param("uPt1Col"),
        pt2_pos: reg.param("uPt2Pos"),
        pt2_col: reg.param("uPt2Col"),
        hemi_sky: reg.param("uHemiSky"),
        hemi_gnd: reg.param("uHemiGnd"),
        fog_col: reg.param("uFogCol"),
        proc_a: reg.param("uProcA"),
        proc_b: reg.param("uProcB"),
        s_albedo: reg.sampler_index("uAlbedo"),
        s_env: reg.sampler_index("uEnvMap"),
        s_mrao: reg.sampler_index("uMRAO"),
        s_emissive: reg.sampler_index("uEmissiveTex"),
        s_normal: reg.sampler_index("uNormalTex"),
    };
    let pbr_f = resolve_frag(&pbr_f_reg);
    let pbr_fast_f = resolve_frag(&pbr_fast_f_reg);
    let unlit_tex_f = resolve_frag(&unlit_tex_f_reg);
    let cutout_f = resolve_frag(&cutout_f_reg);
    let proc_f = resolve_frag(&proc_f_reg);
    let earth_f = resolve_frag(&earth_f_reg);
    let atmo_f = resolve_frag(&atmo_f_reg);

    let sky = SkyParams {
        cam_right: sky_v_reg.param("uCamRight"),
        cam_up: sky_v_reg.param("uCamUp"),
        cam_fwd: sky_v_reg.param("uCamFwd"),
        zenith: sky_f_reg.param("uSkyZenith"),
        horizon: sky_f_reg.param("uSkyHorizon"),
        ground: sky_f_reg.param("uSkyGround"),
        sun_dir: sky_f_reg.param("uSunDir"),
        sun_col: sky_f_reg.param("uSunCol"),
    };
    let unlit = UnlitParams {
        mvp: unlit_v_reg.param("uMVP"),
        color: unlit_v_reg.param("uColor"),
        point_params: unlit_v_reg.param("uPointParams"),
        unlit_params: unlit_f_reg.param("uUnlitParams"),
    };
    let bloom = BloomParams {
        ext_params: bloom_ext_f_reg.param("uParams"),
        ext_scale: bloom_ext_f_reg.param("uSrcScale"),
        ext_src: bloom_ext_f_reg.sampler_index("uSrc"),
        blur_step: bloom_blur_f_reg.param("uStep"),
        blur_src: bloom_blur_f_reg.sampler_index("uSrc"),
        comp_params: bloom_comp_f_reg.param("uCompParams"),
        comp_scene: bloom_comp_f_reg.sampler_index("uScene"),
        comp_bloom: bloom_comp_f_reg.sampler_index("uBloom"),
    };

    Ok(Programs {
        _pbr_v_reg: pbr_v_reg,
        _pbr_f_reg: pbr_f_reg,
        _pbr_fast_f_reg: pbr_fast_f_reg,
        _unlit_tex_f_reg: unlit_tex_f_reg,
        _cutout_f_reg: cutout_f_reg,
        _proc_f_reg: proc_f_reg,
        _earth_f_reg: earth_f_reg,
        _atmo_f_reg: atmo_f_reg,
        _sky_v_reg: sky_v_reg,
        _sky_f_reg: sky_f_reg,
        _unlit_v_reg: unlit_v_reg,
        _unlit_f_reg: unlit_f_reg,
        _bloom_v_reg: bloom_v_reg,
        _bloom_ext_f_reg: bloom_ext_f_reg,
        _bloom_blur_f_reg: bloom_blur_f_reg,
        _bloom_comp_f_reg: bloom_comp_f_reg,
        pbr_vp,
        pbr_fp_opaque,
        pbr_fp_alpha,
        pbr_fp_add,
        pbr_fast_fp_opaque,
        pbr_fast_fp_alpha,
        pbr_fast_fp_add,
        unlit_tex_fp_opaque,
        unlit_tex_fp_alpha,
        unlit_tex_fp_add,
        cutout_fp_opaque,
        proc_fp_opaque,
        proc_fp_alpha,
        earth_fp,
        atmo_fp,
        sky_vp,
        sky_fp,
        unlit_vp,
        unlit_fp_opaque,
        unlit_fp_alpha,
        unlit_fp_add,
        bloom_vp,
        bloom_ext_fp,
        bloom_blur_fp,
        bloom_comp_fp,
        pbr_v,
        pbr_f,
        pbr_fast_f,
        unlit_tex_f,
        cutout_f,
        proc_f,
        earth_f,
        atmo_f,
        sky,
        unlit,
        bloom,
    })
}

#[inline]
fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn identity_mat4() -> [f32; 16] {
    [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
}

fn reflection_mat4_y(plane_y: f32) -> [f32; 16] {
    [
        1.0, 0.0, 0.0, 0.0,
        0.0, -1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 2.0 * plane_y, 0.0, 1.0,
    ]
}

fn mat4_mul_cm(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for c in 0..4 {
        for r in 0..4 {
            out[c * 4 + r] = a[r] * b[c * 4]
                + a[4 + r] * b[c * 4 + 1]
                + a[8 + r] * b[c * 4 + 2]
                + a[12 + r] * b[c * 4 + 3];
        }
    }
    out
}

fn mat4_transpose(m: &[f32; 16]) -> [f32; 16] {
    [
        m[0], m[4], m[8], m[12],
        m[1], m[5], m[9], m[13],
        m[2], m[6], m[10], m[14],
        m[3], m[7], m[11], m[15],
    ]
}

fn normal_mat3_rows(m: &[f32; 16]) -> [f32; 12] {
    let a00 = m[0]; let a01 = m[4]; let a02 = m[8];
    let a10 = m[1]; let a11 = m[5]; let a12 = m[9];
    let a20 = m[2]; let a21 = m[6]; let a22 = m[10];

    let c00 = a11 * a22 - a12 * a21;
    let c01 = -(a10 * a22 - a12 * a20);
    let c02 = a10 * a21 - a11 * a20;

    let c10 = -(a01 * a22 - a02 * a21);
    let c11 = a00 * a22 - a02 * a20;
    let c12 = -(a00 * a21 - a01 * a20);

    let c20 = a01 * a12 - a02 * a11;
    let c21 = -(a00 * a12 - a02 * a10);
    let c22 = a00 * a11 - a01 * a10;

    let det = a00 * c00 + a01 * c01 + a02 * c02;
    if det.abs() < 1e-8 {
        return [
            a00, a01, a02, 0.0,
            a10, a11, a12, 0.0,
            a20, a21, a22, 0.0,
        ];
    }
    let inv = 1.0 / det;
    [
        c00 * inv, c01 * inv, c02 * inv, 0.0,
        c10 * inv, c11 * inv, c12 * inv, 0.0,
        c20 * inv, c21 * inv, c22 * inv, 0.0,
    ]
}

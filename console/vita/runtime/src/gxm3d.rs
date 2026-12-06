//! PlayStation Vita Hardware GXM 3D Renderer for Three.js r187 (`__gxm3d`).
//!
//! Architecture mirrors PS3's `rsx3d.c`:
//! - Renders the 3D scene into a native 960x544 CDRAM offscreen target with S8D24 depth+stencil
//!   (supporting hardware stenciled planar mirrors, PBR + Tangent Normal + MRAO + Emissive + HDRI,
//!   Living Earth, Rayleigh Atmosphere halo, Sky Dome, InstancedMesh, Points & Lines).
//! - Runs optional quarter-res (240x136) 2-pass separable Gaussian HDR Bloom.
//! - Composites Scene + Bloom straight into PocketJS's open `vita2d` display scene right before
//!   PocketJS renders the crisp 2x Retina SolidJS HUD on top.

use core::ffi::c_void;
use core::mem::size_of;
use core::ptr;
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

#[allow(dead_code)]
pub const PRIM_TRIANGLES: u32 = 0;
pub const PRIM_POINTS: u32 = 1;
pub const PRIM_LINES: u32 = 2;
pub const PRIM_LINE_STRIP: u32 = 3;

const MAX_SEQ_VERTS: usize = 65535;
const MAX_LINE_STRIP_SEGS: usize = 1024;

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
}

struct Geom {
    vb: [Block; 2],
    double_buffered: bool,
    active_buf: usize,
    ib: Option<Block>,
    vert_count: u32,
    max_verts: u32,
    index_count: u32,
    bytes: usize,
}

struct TexEntry {
    tex: Texture,
    _backing: Option<Block>,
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

        // S8D24 depth + stencil surface (4 bytes/pixel) so hardware planar mirrors work!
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
        first_inst: usize,
        count: usize,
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

pub struct Gxm3dEngine {
    _patcher: Patcher,
    _vram_arena: Arena,
    _main_arena: Arena,
    _uploader: Uploader,
    progs: Programs,
    scene_target: SceneTarget,
    bloom_a: Target,
    bloom_b: Target,

    quad_vb: Block,
    quad_ib: Block,
    seq_ib: Block,
    line_strip_ib: Block,

    white_tex: Texture,
    flat_normal_tex: Texture,
    default_env_tex: Texture,

    geoms: Vec<Option<Geom>>,
    texs: Vec<Option<TexEntry>>,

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

    pub compute: ComputeEngine,
    pub stats: Gxm3dStats,
    pub shader_info: String,
    vram_tracked: usize,
}

impl Gxm3dEngine {
    pub unsafe fn new() -> Result<Self, String> {
        let bins = shaders::load_all()?;
        let shader_info = format!(
            "{} (cached {}, compiled {})",
            bins.compiler_version, bins.cache_hits, bins.compiled_count
        );

        let patcher = Patcher::new(256 * 1024, 256 * 1024, 256 * 1024)?;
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

        // Fullscreen quad (2 triangles) for sky & bloom passes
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

        // Shared sequential u16 index buffer (0..65534) for non-indexed draws (Marching Cubes, Points, Lines)
        let mut seq_ib = Block::with_access(Kind::Main, MAX_SEQ_VERTS * 2, false)?;
        let sip = seq_ib.alloc(MAX_SEQ_VERTS * 2, 16).unwrap().cast::<u16>();
        for i in 0..MAX_SEQ_VERTS {
            sip.add(i).write(i as u16);
        }

        // LineStrip -> Line pairs index buffer: [0,1, 1,2, 2,3, ...]
        let mut line_strip_ib = Block::with_access(Kind::Main, MAX_LINE_STRIP_SEGS * 4, false)?;
        let lip = line_strip_ib.alloc(MAX_LINE_STRIP_SEGS * 4, 16).unwrap().cast::<u16>();
        for i in 0..MAX_LINE_STRIP_SEGS {
            lip.add(i * 2).write(i as u16);
            lip.add(i * 2 + 1).write((i + 1) as u16);
        }

        // Fallback textures: 8x8 white, 8x8 flat normal (128,128,255,255), 32x16 studio env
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

        let vram_tracked = scene_target.bytes + bloom_a.bytes + bloom_b.bytes;

        Ok(Self {
            _patcher: patcher,
            _vram_arena: vram_arena,
            _main_arena: main_arena,
            _uploader: uploader,
            progs,
            scene_target,
            bloom_a,
            bloom_b,
            quad_vb,
            quad_ib,
            seq_ib,
            line_strip_ib,
            white_tex,
            flat_normal_tex,
            default_env_tex,
            geoms: vec![None], // slot 0 reserved as invalid
            texs: vec![None],  // slot 0 reserved as invalid
            has_frame: false,
            clear_color: [0.03, 0.05, 0.09, 1.0],
            sky_enabled: false,
            sky_zenith: [0.05, 0.08, 0.16, 1.0],
            sky_horizon: [0.15, 0.22, 0.35, 1.0],
            sky_ground: [0.04, 0.05, 0.08, 1.0],
            sky_sun_dir: [0.4, 0.7, 0.5, 0.0],
            sky_sun_col: [1.0, 0.9, 0.8, 1.0],
            view_proj_cm: identity_mat4(),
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
            draws: Vec::with_capacity(256),
            instances: Vec::with_capacity(512),
            compute: ComputeEngine::new(),
            stats: Gxm3dStats {
                tv_width: SCREEN_W,
                tv_height: SCREEN_H,
                ..Default::default()
            },
            shader_info,
            vram_tracked,
        })
    }

    pub unsafe fn create_geometry(
        &mut self,
        verts: &[Gxm3dVertex],
        indices32: Option<&[u32]>,
        indices16: Option<&[u16]>,
    ) -> u32 {
        if verts.is_empty() {
            return 0;
        }
        let vbytes = verts.len() * size_of::<Gxm3dVertex>();
        let Ok(mut vb0) = Block::with_access(Kind::Main, vbytes, false) else {
            return 0;
        };
        let Some(vp) = vb0.alloc(vbytes, 16) else {
            vb0.free();
            return 0;
        };
        ptr::copy_nonoverlapping(verts.as_ptr().cast::<u8>(), vp, vbytes);

        let mut ib_opt: Option<Block> = None;
        let mut icount = 0u32;
        let mut ibytes = 0usize;
        if let Some(i16s) = indices16 {
            if !i16s.is_empty() {
                ibytes = i16s.len() * 2;
                if let Ok(mut ib) = Block::with_access(Kind::Main, ibytes, false) {
                    if let Some(ip) = ib.alloc(ibytes, 16) {
                        ptr::copy_nonoverlapping(i16s.as_ptr().cast::<u8>(), ip, ibytes);
                        icount = i16s.len() as u32;
                        ib_opt = Some(ib);
                    } else {
                        ib.free();
                    }
                }
            }
        } else if let Some(i32s) = indices32 {
            if !i32s.is_empty() {
                ibytes = i32s.len() * 2;
                if let Ok(mut ib) = Block::with_access(Kind::Main, ibytes, false) {
                    if let Some(ip) = ib.alloc(ibytes, 16) {
                        let dst = ip.cast::<u16>();
                        for (k, &v) in i32s.iter().enumerate() {
                            dst.add(k).write(v.min(u16::MAX as u32) as u16);
                        }
                        icount = i32s.len() as u32;
                        ib_opt = Some(ib);
                    } else {
                        ib.free();
                    }
                }
            }
        }

        let dummy_vb1 = match Block::with_access(Kind::Main, 4096, false) {
            Ok(b) => b,
            Err(_) => {
                vb0.free();
                if let Some(ib) = ib_opt { ib.free(); }
                return 0;
            }
        };
        let total = vbytes + ibytes;
        self.vram_tracked += total;
        let g = Geom {
            vb: [vb0, dummy_vb1],
            double_buffered: false,
            active_buf: 0,
            ib: ib_opt,
            vert_count: verts.len() as u32,
            max_verts: verts.len() as u32,
            index_count: icount,
            bytes: total,
        };
        self.insert_geom(g)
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
            vb: [vb0, vb1],
            double_buffered: true,
            active_buf: 0,
            ib: None,
            vert_count: 0,
            max_verts: cap as u32,
            index_count: 0,
            bytes: vbytes * 2,
        };
        self.insert_geom(g)
    }

    pub unsafe fn update_geometry(&mut self, geo_id: u32, verts: &[Gxm3dVertex]) -> bool {
        let Some(Some(g)) = self.geoms.get_mut(geo_id as usize) else {
            return false;
        };
        let n = verts.len().min(g.max_verts as usize);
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
            if let Some(g) = slot.take() {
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
        // Try CDRAM first for maximum SGX543 bandwidth; gracefully fall back to GPU-mapped Main RAM!
        let block = Block::with_access(Kind::Cdram, total_bytes, false)
            .or_else(|_| Block::with_access(Kind::Main, total_bytes, false));
        let Ok(mut backing) = block else {
            return 0;
        };
        let Some(dst) = backing.alloc(total_bytes, 512) else {
            backing.free();
            return 0;
        };

        let w_us = w as usize;
        let h_us = h as usize;
        if channels == 4 {
            let row_bytes = w_us * 4;
            if pixels.len() < row_bytes * h_us {
                backing.free();
                return 0;
            }
            for y in 0..h_us {
                ptr::copy_nonoverlapping(
                    pixels.as_ptr().add(y * row_bytes),
                    dst.add(y * stride * 4),
                    row_bytes,
                );
            }
        } else {
            if pixels.len() < w_us * h_us * 3 {
                backing.free();
                return 0;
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
            _backing: Some(backing),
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

    pub unsafe fn dispose_texture(&mut self, tex_id: u32) {
        if let Some(slot) = self.texs.get_mut(tex_id as usize) {
            if let Some(entry) = slot.take() {
                g::vita2d_wait_rendering_done();
                self.vram_tracked = self.vram_tracked.saturating_sub(entry.tex.bytes);
                if let Some(b) = entry._backing {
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
        // Exp2 fog: exp(-(d*dist)^2) = exp2(-dist^2 * d^2 * log2(e))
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
        if p.len() < 30 || geo_id == 0 {
            return;
        }
        let mut model_cm = [0.0f32; 16];
        model_cm.copy_from_slice(&p[0..16]);
        self.draws.push(DrawCmd::Mesh {
            geo_id,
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
            first_inst,
            count,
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

    pub fn end_frame(&mut self) {
        // Commands are executed in `render_offscreen()` right before PocketJS opens the display scene.
    }

    pub fn get_stats(&self) -> Gxm3dStats {
        let mut s = self.stats;
        s.geometries = self.geoms.iter().skip(1).filter(|x| x.is_some()).count() as u32;
        s.textures = self.texs.iter().skip(1).filter(|x| x.is_some()).count() as u32;
        s.vram_bytes = self.vram_tracked as u32;
        s
    }

    /// Executes the 3D scene pass and optional quarter-res bloom passes into offscreen targets.
    /// Must be called on the render thread BEFORE `graphics::begin_frame(...)` opens the vita2d scene.
    pub unsafe fn render_offscreen(&mut self) -> Result<(), String> {
        if !self.has_frame {
            return Ok(());
        }
        let t0 = Instant::now();
        let ctx = g::vita2d_get_context();

        self.stats.draw_calls = 0;
        self.stats.triangles = 0;
        self.stats.points = 0;
        self.stats.lines = 0;

        // 1. Main 960x544 3D scene pass (Color + S8D24 Depth-Stencil)
        self.scene_target.begin(ctx)?;
        set_viewport(ctx, SCREEN_W, SCREEN_H);
        g::sceGxmSetRegionClip(
            ctx,
            g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE,
            0,
            0,
            SCREEN_W - 1,
            SCREEN_H - 1,
        );
        g::sceGxmSetTwoSidedEnable(ctx, g::SceGxmTwoSidedMode_SCE_GXM_TWO_SIDED_DISABLED);
        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_ENABLED);

        // Background: either atmospheric sky dome or flat clear quad
        self.draw_sky_or_clear(ctx);

        // Optional hardware-stenciled planar mirror (Demo 2: Liquid Metal!)
        if self.mirror.enabled {
            self.draw_mirror_pass(ctx);
        }

        // Reset stencil & depth for normal scene
        disable_stencil(ctx);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED);

        // Opaque meshes
        self.draw_pbr_pass(ctx, &self.view_proj_cm.clone(), None, false, false, false);
        // Transparent / additive meshes (clouds, atmosphere halo)
        self.draw_pbr_pass(ctx, &self.view_proj_cm.clone(), None, false, false, true);
        // Unlit points & lines (16K cosmos stars, pedestal rings, kinetic accent ring)
        self.draw_unlit_pass(ctx, &self.view_proj_cm.clone(), None, false);

        self.scene_target.end(ctx);

        // 2. Optional quarter-res (240x136) HDR Bloom passes (Extract -> H-Blur -> V-Blur)
        if self.bloom_enabled && self.bloom_intensity > 0.01 {
            // Pass A: Extract into bloom_a
            self.bloom_a.begin(ctx, 1.0)?;
            set_viewport(ctx, BLOOM_W, BLOOM_H);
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

            // Pass B: Horizontal blur bloom_a -> bloom_b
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

            // Pass C: Vertical blur bloom_b -> bloom_a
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

    /// Composites the rendered 3D scene (+ bloom) into the currently open `vita2d` display scene.
    /// Call right after `graphics::begin_frame(...)` and before `Runtime::render_over_with(...)`.
    pub unsafe fn composite_to_display(&self) {
        if !self.has_frame {
            return;
        }
        let ctx = g::vita2d_get_context();
        set_viewport(ctx, SCREEN_W, SCREEN_H);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        g::sceGxmSetFrontFragmentProgramEnable(ctx, g::SceGxmFragmentProgramMode_SCE_GXM_FRAGMENT_PROGRAM_ENABLED);
        g::sceGxmSetVertexProgram(ctx, self.progs.bloom_vp);
        g::sceGxmSetFragmentProgram(ctx, self.progs.bloom_comp_fp);

        let mut fbuf: *mut c_void = ptr::null_mut();
        g::sceGxmReserveFragmentDefaultUniformBuffer(ctx, &mut fbuf);
        let strength = if self.bloom_enabled { self.bloom_intensity } else { 0.0 };
        set_uniform(fbuf, self.progs.bloom.comp_params, &[strength, 0.0, 0.0, 0.0]);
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
        // Pass 1: Write stencil = 1 on floor surface (no color, no depth write)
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
            m.geo_id,
            m.tex_id,
            0,
            0,
            0,
            &self.view_proj_cm.clone(),
            &m.model_cm,
            m.base_color,
            [0.0; 3],
            m.mat[0],
            m.mat[1],
            m.mat[2],
            m.uv_xform,
            FLAG_DOUBLE_SIDED,
            false,
        );

        // Pass 2: Draw reflected reflectable meshes where stencil == 1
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
        let vp_cm = self.view_proj_cm;
        self.draw_pbr_pass(ctx, &vp_cm, Some(&refl_mat), true, true, false);

        // Pass 3: Blend marble floor over reflection where stencil == 1 (also writes floor depth so objects below floor are clipped)
        let mut floor_col = m.base_color;
        floor_col[3] = (1.0 - m.reflectivity).clamp(0.15, 0.95);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED);
        self.draw_single_mesh(
            ctx,
            m.geo_id,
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
            FLAG_DOUBLE_SIDED | FLAG_TRANSPARENT | FLAG_DEPTH_WRITE,
            false,
        );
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
        let count = self.draws.len();
        for idx in 0..count {
            let cmd = self.draws[idx].clone();
            match cmd {
                DrawCmd::Mesh {
                    geo_id,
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
                    let is_trans = (flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0;
                    if is_trans != draw_transparent {
                        continue;
                    }
                    if only_reflectable && (flags & FLAG_REFLECTABLE) == 0 {
                        continue;
                    }
                    let final_model = match pre_mul_cm {
                        Some(pm) => mat4_mul_cm(pm, &model_cm),
                        None => model_cm,
                    };
                    self.draw_single_mesh(
                        ctx,
                        geo_id,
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
                    );
                }
                DrawCmd::Instanced {
                    geo_id,
                    tex_id,
                    first_inst,
                    count: icount,
                    base_color,
                    emissive,
                    roughness,
                    metalness,
                    env_int,
                    uv_xform,
                    flags,
                } => {
                    let is_trans = (flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) != 0;
                    if is_trans != draw_transparent {
                        continue;
                    }
                    if only_reflectable && (flags & FLAG_REFLECTABLE) == 0 {
                        continue;
                    }
                    for j in 0..icount {
                        let inst = self.instances[first_inst + j];
                        let final_model = match pre_mul_cm {
                            Some(pm) => mat4_mul_cm(pm, &inst.model_cm),
                            None => inst.model_cm,
                        };
                        let col = [
                            base_color[0] * inst.color[0],
                            base_color[1] * inst.color[1],
                            base_color[2] * inst.color[2],
                            base_color[3] * inst.color[3],
                        ];
                        self.draw_single_mesh(
                            ctx,
                            geo_id,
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
                            flags,
                            mirrored,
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
        geo_id: u32,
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
    ) {
        let Some(Some(geo)) = self.geoms.get(geo_id as usize) else {
            return;
        };
        let draw_count = if geo.index_count > 0 {
            geo.index_count
        } else {
            geo.vert_count
        };
        if draw_count < 3 {
            return;
        }

        // Depth state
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

        // Cull mode (GXM with negative viewport Y scale has CCW front faces, same as OpenGL;
        // mirroring flips winding so we invert CW/CCW when `mirrored == true`).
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
        g::sceGxmSetCullMode(ctx, cull);

        // Choose fragment program (Earth, Atmo, or PBR opaque/alpha/additive)
        let (fp, fparams) = if (flags & FLAG_EARTH) != 0 {
            (self.progs.earth_fp, &self.progs.earth_f)
        } else if (flags & FLAG_ATMO) != 0 {
            (self.progs.atmo_fp, &self.progs.atmo_f)
        } else if (flags & FLAG_ADDITIVE) != 0 {
            (self.progs.pbr_fp_add, &self.progs.pbr_f)
        } else if (flags & FLAG_TRANSPARENT) != 0 {
            (self.progs.pbr_fp_alpha, &self.progs.pbr_f)
        } else {
            (self.progs.pbr_fp_opaque, &self.progs.pbr_f)
        };

        g::sceGxmSetVertexProgram(ctx, self.progs.pbr_vp);
        g::sceGxmSetFragmentProgram(ctx, fp);

        // Vertex uniforms (transposed to row-major for Cg mul(M, v))
        let mvp_cm = mat4_mul_cm(vp_cm, model_cm);
        let mvp_rm = mat4_transpose(&mvp_cm);
        let model_rm = mat4_transpose(model_cm);
        let nrm_rows = normal_mat3_rows(model_cm);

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
            &[
                roughness,
                metalness,
                env_int,
                if (flags & FLAG_NORMAL_VIS) != 0 { 1.0 } else { 0.0 },
            ],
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

        // Bind textures
        let t_albedo = self.resolve_tex(tex_id, &self.white_tex);
        let t_env = self.resolve_tex(self.env_tex_id, &self.default_env_tex);
        let t_mrao = self.resolve_tex(mr_tex_id, &self.white_tex);
        let t_em = self.resolve_tex(em_tex_id, &self.white_tex);
        let t_nrm = self.resolve_tex(nrm_tex_id, &self.flat_normal_tex);

        if let Some(s) = fparams.s_albedo {
            g::sceGxmSetFragmentTexture(ctx, s, &t_albedo.gxm);
        }
        if let Some(s) = fparams.s_env {
            g::sceGxmSetFragmentTexture(ctx, s, &t_env.gxm);
        }
        if let Some(s) = fparams.s_mrao {
            g::sceGxmSetFragmentTexture(ctx, s, &t_mrao.gxm);
        }
        if let Some(s) = fparams.s_emissive {
            g::sceGxmSetFragmentTexture(ctx, s, &t_em.gxm);
        }
        if let Some(s) = fparams.s_normal {
            g::sceGxmSetFragmentTexture(ctx, s, &t_nrm.gxm);
        }

        // Bind vertex & index buffers and draw
        let vb_ptr = geo.vb[geo.active_buf].base();
        let ib_ptr = match &geo.ib {
            Some(ib) => ib.base(),
            None => self.seq_ib.base(),
        };
        let clamped_count = if geo.ib.is_none() {
            draw_count.min(MAX_SEQ_VERTS as u32)
        } else {
            draw_count
        };
        g::sceGxmSetVertexStream(ctx, 0, vb_ptr.cast());
        g::sceGxmDraw(
            ctx,
            g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES,
            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
            ib_ptr.cast(),
            clamped_count,
        );

        self.stats.draw_calls += 1;
        self.stats.triangles += clamped_count / 3;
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

            match prim_type {
                PRIM_POINTS => {
                    let n = vcount.min(MAX_SEQ_VERTS as u32);
                    g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_POINT);
                    g::sceGxmSetFrontPointLineWidth(ctx, 1);
                    let ib_ptr = match &geo.ib {
                        Some(ib) => ib.base(),
                        None => self.seq_ib.base(),
                    };
                    g::sceGxmDraw(
                        ctx,
                        g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_POINTS,
                        g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                        ib_ptr.cast(),
                        n,
                    );
                    g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
                    self.stats.points += n;
                }
                PRIM_LINES => {
                    let n = (vcount.min(MAX_SEQ_VERTS as u32) / 2) * 2;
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
                            g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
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

    // PBR vertex attributes (64-byte Gxm3dVertex)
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
    let pbr_fp_opaque = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Opaque, pbr_v_reg.program())?;
    let pbr_fp_alpha = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Alpha, pbr_v_reg.program())?;
    let pbr_fp_add = program::fragment_program(patcher, &pbr_f_reg, Output::Uchar4, msaa, Blend::Additive, pbr_v_reg.program())?;
    let earth_fp = program::fragment_program(patcher, &earth_f_reg, Output::Uchar4, msaa, Blend::Opaque, pbr_v_reg.program())?;
    let atmo_fp = program::fragment_program(patcher, &atmo_f_reg, Output::Uchar4, msaa, Blend::Additive, pbr_v_reg.program())?;

    // Sky vertex attributes (16-byte float4)
    let mut sky_attrs = Vec::new();
    if let Some(r) = sky_v_reg.attribute_index("aPos") {
        sky_attrs.push(Attr { reg: r, offset: 0, format: F32, count: 4, stream: 0 });
    }
    let sky_vp = program::vertex_program(patcher, &sky_v_reg, &sky_attrs, &[16])?;
    let sky_fp = program::fragment_program(patcher, &sky_f_reg, Output::Uchar4, msaa, Blend::Opaque, sky_v_reg.program())?;

    // Unlit vertex attributes (64-byte Gxm3dVertex: aPos at 0, aColor at 32)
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

    // Bloom quad vertex attributes (16-byte float4)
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
        s_albedo: reg.sampler_index("uAlbedo"),
        s_env: reg.sampler_index("uEnvMap"),
        s_mrao: reg.sampler_index("uMRAO"),
        s_emissive: reg.sampler_index("uEmissiveTex"),
        s_normal: reg.sampler_index("uNormalTex"),
    };
    let pbr_f = resolve_frag(&pbr_f_reg);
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

/// Inverse-transpose upper 3x3 of column-major `m`, packed into 3 float4 rows for Cg `uNormalMat[3]`.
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
    // Cofactor matrix IS det * (M^-1)^T, so rows are already (M^-1)^T rows!
    [
        c00 * inv, c01 * inv, c02 * inv, 0.0,
        c10 * inv, c11 * inv, c12 * inv, 0.0,
        c20 * inv, c21 * inv, c22 * inv, 0.0,
    ]
}

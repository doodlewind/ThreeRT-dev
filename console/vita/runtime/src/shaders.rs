//! Shader library for PS Vita Three.js GXM backend.
//! Compiles embedded Cg sources once via `libshacccg.suprx` and caches compiled GXP
//! binaries under `ux0:data/vita-three/gxp/<name>_<hash>.gxp` (so subsequent boots
//! are instant and never recompile unchanged shaders).

use std::fs;
use pocket_vita_gxm::shacccg::{Compiler, Stage};
use sha2::{Digest, Sha256};

const CACHE_DIR: &str = "ux0:/data/vita-three/gxp";

pub struct ShaderBinaries {
    pub pbr_v: Vec<u8>,
    pub pbr_f: Vec<u8>,
    pub pbr_fast_f: Vec<u8>,
    pub unlit_tex_f: Vec<u8>,
    pub cutout_f: Vec<u8>,
    pub proc_surface_f: Vec<u8>,
    pub earth_f: Vec<u8>,
    pub atmo_f: Vec<u8>,
    pub sky_v: Vec<u8>,
    pub sky_f: Vec<u8>,
    pub unlit_v: Vec<u8>,
    pub unlit_f: Vec<u8>,
    pub bloom_v: Vec<u8>,
    pub bloom_extract_f: Vec<u8>,
    pub bloom_blur_f: Vec<u8>,
    pub bloom_comp_f: Vec<u8>,
    pub compiler_version: String,
    pub cache_hits: u32,
    pub compiled_count: u32,
}

const PBR_V_SRC: &str = include_str!("../shaders/pbr_v.cg");
const PBR_F_SRC: &str = include_str!("../shaders/pbr_f.cg");
const PBR_FAST_F_SRC: &str = include_str!("../shaders/pbr_fast_f.cg");
const UNLIT_TEX_F_SRC: &str = include_str!("../shaders/unlit_tex_f.cg");
const CUTOUT_F_SRC: &str = include_str!("../shaders/cutout_f.cg");
const PROC_SURFACE_F_SRC: &str = include_str!("../shaders/proc_surface_f.cg");
const EARTH_F_SRC: &str = include_str!("../shaders/earth_f.cg");
const ATMO_F_SRC: &str = include_str!("../shaders/atmo_f.cg");
const SKY_V_SRC: &str = include_str!("../shaders/sky_v.cg");
const SKY_F_SRC: &str = include_str!("../shaders/sky_f.cg");
const UNLIT_V_SRC: &str = include_str!("../shaders/unlit_v.cg");
const UNLIT_F_SRC: &str = include_str!("../shaders/unlit_f.cg");
const UNLIT_FALLBACK_F_SRC: &str = r#"
uniform float4 uUnlitParams;
float4 main(float4 vColor : COLOR0) : COLOR { return vColor; }
"#;
const BLOOM_V_SRC: &str = include_str!("../shaders/bloom_v.cg");
const BLOOM_EXTRACT_F_SRC: &str = include_str!("../shaders/bloom_extract_f.cg");
const BLOOM_BLUR_F_SRC: &str = include_str!("../shaders/bloom_blur_f.cg");
const BLOOM_COMP_F_SRC: &str = include_str!("../shaders/bloom_comp_f.cg");

fn source_hash(name: &str, src: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"vita-three-v2:");
    hasher.update(name.as_bytes());
    hasher.update(b":");
    hasher.update(src.as_bytes());
    let digest = hasher.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7]
    )
}

fn compile_or_load(
    compiler: &mut Option<Compiler>,
    name: &str,
    stage: Stage,
    src: &str,
    cache_hits: &mut u32,
    compiled_count: &mut u32,
) -> Result<Vec<u8>, String> {
    let hash = source_hash(name, src);
    let cache_path = format!("{CACHE_DIR}/{name}_{hash}.gxp");
    if let Ok(bytes) = fs::read(&cache_path) {
        if bytes.len() >= 16 && &bytes[..4] == b"GXP\0" {
            *cache_hits += 1;
            return Ok(bytes);
        }
    }
    if compiler.is_none() {
        *compiler = Some(Compiler::load()?);
    }
    let c = compiler.as_ref().unwrap();
    let out = c
        .compile(name, src, stage, &[])
        .map_err(|diags| format!("{name}: {diags:?}"))?;
    let _ = fs::create_dir_all(CACHE_DIR);
    let _ = fs::write(&cache_path, &out.program);
    *compiled_count += 1;
    Ok(out.program)
}

pub fn load_all() -> Result<ShaderBinaries, String> {
    let mut compiler: Option<Compiler> = None;
    let mut cache_hits = 0u32;
    let mut compiled_count = 0u32;

    let pbr_v = compile_or_load(&mut compiler, "pbr_v.cg", Stage::Vertex, PBR_V_SRC, &mut cache_hits, &mut compiled_count)?;
    let pbr_f = compile_or_load(&mut compiler, "pbr_f.cg", Stage::Fragment, PBR_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let pbr_fast_f = compile_or_load(&mut compiler, "pbr_fast_f.cg", Stage::Fragment, PBR_FAST_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let unlit_tex_f = compile_or_load(&mut compiler, "unlit_tex_f.cg", Stage::Fragment, UNLIT_TEX_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let cutout_f = compile_or_load(&mut compiler, "cutout_f.cg", Stage::Fragment, CUTOUT_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let proc_surface_f = compile_or_load(&mut compiler, "proc_surface_f.cg", Stage::Fragment, PROC_SURFACE_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let earth_f = compile_or_load(&mut compiler, "earth_f.cg", Stage::Fragment, EARTH_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let atmo_f = compile_or_load(&mut compiler, "atmo_f.cg", Stage::Fragment, ATMO_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let sky_v = compile_or_load(&mut compiler, "sky_v.cg", Stage::Vertex, SKY_V_SRC, &mut cache_hits, &mut compiled_count)?;
    let sky_f = compile_or_load(&mut compiler, "sky_f.cg", Stage::Fragment, SKY_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let unlit_v = compile_or_load(&mut compiler, "unlit_v.cg", Stage::Vertex, UNLIT_V_SRC, &mut cache_hits, &mut compiled_count)?;
    let unlit_f = match compile_or_load(&mut compiler, "unlit_f.cg", Stage::Fragment, UNLIT_F_SRC, &mut cache_hits, &mut compiled_count) {
        Ok(b) => b,
        Err(_) => compile_or_load(&mut compiler, "unlit_fallback_f.cg", Stage::Fragment, UNLIT_FALLBACK_F_SRC, &mut cache_hits, &mut compiled_count)?,
    };
    let bloom_v = compile_or_load(&mut compiler, "bloom_v.cg", Stage::Vertex, BLOOM_V_SRC, &mut cache_hits, &mut compiled_count)?;
    let bloom_extract_f = compile_or_load(&mut compiler, "bloom_extract_f.cg", Stage::Fragment, BLOOM_EXTRACT_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let bloom_blur_f = compile_or_load(&mut compiler, "bloom_blur_f.cg", Stage::Fragment, BLOOM_BLUR_F_SRC, &mut cache_hits, &mut compiled_count)?;
    let bloom_comp_f = compile_or_load(&mut compiler, "bloom_comp_f.cg", Stage::Fragment, BLOOM_COMP_F_SRC, &mut cache_hits, &mut compiled_count)?;

    let compiler_version = compiler
        .as_ref()
        .map(|c| format!("{} ({})", c.version, c.path))
        .unwrap_or_else(|| "cached-gxp".to_string());

    Ok(ShaderBinaries {
        pbr_v,
        pbr_f,
        pbr_fast_f,
        unlit_tex_f,
        cutout_f,
        proc_surface_f,
        earth_f,
        atmo_f,
        sky_v,
        sky_f,
        unlit_v,
        unlit_f,
        bloom_v,
        bloom_extract_f,
        bloom_blur_f,
        bloom_comp_f,
        compiler_version,
        cache_hits,
        compiled_count,
    })
}

//! Where the engine's library reads files from. Natively: the file system, as before (these are `std::fs`'s and the
//! `image` / `gltf` crates' own readers, called from one place). In a browser (wasm32) there is no file system: the
//! page fetches what a scene names (`World::files`) and hands the bytes over with `provide` before the scene is built,
//! and the two presets are compiled in. The paths are the ones the native build would open (asset root joined with
//! the scene's uri), so the same scene code names the same files on both.
//!
//! An asset is a file of the game's package (`models/car.glb`, under the asset root) or one the game keeps in its
//! store (`user:maps/de_dust2/map.glb`: docs/RUNTIME.md "Files"), under the directory the app names with
//! `set_user_root`. `asset_path` is where either is; every reader of a scene's files goes through it.

use anyhow::Result;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// The scheme of an asset in the game's store.
pub const USER_SCHEME: &str = "user:";

/// The longest path in a game's store.
pub const MAX_STORE_PATH: usize = 200;

static USER_ROOT: RwLock<Option<PathBuf>> = RwLock::new(None);

/// The directory `user:` assets resolve against: the store of the game the app runs (`None`: no store, and a `user:`
/// asset is missing as a missing file is). One a process; an app sets it before it builds the game's scene.
pub fn set_user_root(root: Option<&Path>) {
    *USER_ROOT.write().unwrap_or_else(|e| e.into_inner()) = root.map(Path::to_path_buf);
}

/// The directory `set_user_root` named.
pub fn user_root() -> Option<PathBuf> {
    USER_ROOT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// A path in a game's store: relative, `/`-separated, segments of `[A-Za-z0-9._-]`, no `.` or `..` segment, at most
/// 200 characters. The error says what is wrong with it.
pub fn check_store_path(path: &str) -> std::result::Result<(), String> {
    if path.is_empty() {
        return Err("a store path is not empty".into());
    }
    if path.len() > MAX_STORE_PATH {
        return Err(format!("a store path is at most {MAX_STORE_PATH} characters"));
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("\"{path}\": a store path is relative, with no empty, \".\" or \"..\" segment"));
        }
        if !seg.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) {
            return Err(format!("\"{path}\": a store path's segments are of A-Z a-z 0-9 . _ -"));
        }
    }
    Ok(())
}

/// Where the asset `uri` is: under `assets` for a file of the game's package, under the user root for `user:<path>`.
/// A `user:` asset without a user root, or with a path that is not a store path, is a path that is not there
/// (`user:/missing`: it is missing, as a missing file is, and never outside the store).
pub fn asset_path(assets: &Path, uri: &str) -> PathBuf {
    match uri.strip_prefix(USER_SCHEME) {
        Some(rel) => match (user_root(), check_store_path(rel)) {
            (Some(root), Ok(())) => root.join(rel),
            _ => PathBuf::from("user:/missing"),
        },
        None => assets.join(uri),
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static PROVIDED: std::cell::RefCell<std::collections::HashMap<std::path::PathBuf, std::sync::Arc<[u8]>>> = Default::default();
}

/// A file's bytes for the path the engine will ask for (a browser's page, after it fetched them).
#[cfg(target_arch = "wasm32")]
pub fn provide(path: &Path, bytes: Vec<u8>) {
    PROVIDED.with(|p| p.borrow_mut().insert(path.to_path_buf(), bytes.into()));
}

/// The file's bytes.
pub fn read(path: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(not(target_arch = "wasm32"))]
    return std::fs::read(path);
    #[cfg(target_arch = "wasm32")]
    return PROVIDED
        .with(|p| p.borrow().get(path).map(|b| b.to_vec()))
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, format!("{}: not provided (a page fetches a scene's files before it is built)", path.display())));
}

/// The file's length and modification time (ns since the epoch), for the caches' keys; (0, 0) for one that is not
/// there. In a browser: its length (bytes provided anew under a path are another version only if their length differs;
/// a page that replaces a file reloads).
pub fn version(path: &Path) -> (u64, u128) {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let m = std::fs::metadata(path).ok();
        let mtime = m.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
        (m.map_or(0, |m| m.len()), mtime)
    }
    #[cfg(target_arch = "wasm32")]
    {
        (PROVIDED.with(|p| p.borrow().get(path).map_or(0, |b| b.len() as u64)), 0)
    }
}

/// A texture file decoded to RGBA8.
pub fn image(path: &Path) -> Result<image::RgbaImage> {
    #[cfg(not(target_arch = "wasm32"))]
    return Ok(image::open(path)?.to_rgba8());
    #[cfg(target_arch = "wasm32")]
    return Ok(image::load_from_memory(&read(path)?)?.to_rgba8());
}

/// Decodes a Radiance RGBE (`.hdr`) image from bytes into top-down linear RGBA32F texels.
pub fn decode_rgbe_hdr(bytes: &[u8]) -> Result<(u32, u32, Vec<[f32; 4]>)> {
    use anyhow::{anyhow, bail};
    let mut pos = 0usize;
    let mut exposure = 1.0f32;
    // Read ASCII header lines until an empty line.
    loop {
        let Some(nl) = bytes[pos..].iter().position(|&b| b == b'\n') else {
            bail!("RGBE HDR: truncated header");
        };
        let line = std::str::from_utf8(&bytes[pos..pos + nl]).unwrap_or("").trim_end_matches('\r');
        pos += nl + 1;
        if line.is_empty() {
            break;
        }
        if let Some(rest) = line.strip_prefix("EXPOSURE=") {
            if let Ok(e) = rest.trim().parse::<f32>() {
                if e.is_finite() && e > 0.0 {
                    exposure *= e;
                }
            }
        }
    }
    // Resolution line: typically "-Y <height> +X <width>"
    let Some(nl) = bytes[pos..].iter().position(|&b| b == b'\n') else {
        bail!("RGBE HDR: missing resolution line");
    };
    let res = std::str::from_utf8(&bytes[pos..pos + nl]).map_err(|_| anyhow!("RGBE HDR: invalid resolution line"))?.trim();
    pos += nl + 1;
    let parts: Vec<&str> = res.split_whitespace().collect();
    if parts.len() != 4 || (parts[0] != "-Y" && parts[0] != "+Y") || (parts[2] != "+X" && parts[2] != "-X") {
        bail!("RGBE HDR: unsupported orientation {res:?}");
    }
    let flip_y = parts[0] == "+Y";
    let flip_x = parts[2] == "-X";
    let height: usize = parts[1].parse().map_err(|_| anyhow!("RGBE HDR: invalid height"))?;
    let width: usize = parts[3].parse().map_err(|_| anyhow!("RGBE HDR: invalid width"))?;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        bail!("RGBE HDR: dimensions {width}x{height} out of bounds");
    }
    let inv_exp = 1.0 / exposure;
    let rgbe_to_f32 = |r: u8, g: u8, b: u8, e: u8| -> [f32; 4] {
        if e == 0 {
            [0.0, 0.0, 0.0, 1.0]
        } else {
            let f = 2.0f32.powi(e as i32 - 128 - 8) * inv_exp;
            [(r as f32 + 0.5) * f, (g as f32 + 0.5) * f, (b as f32 + 0.5) * f, 1.0]
        }
    };
    let mut out = vec![[0.0f32; 4]; width * height];
    let mut scanline = vec![[0u8; 4]; width];
    for y in 0..height {
        if pos + 4 > bytes.len() {
            bail!("RGBE HDR: unexpected EOF at row {y}");
        }
        let h0 = bytes[pos];
        let h1 = bytes[pos + 1];
        let h2 = bytes[pos + 2];
        let h3 = bytes[pos + 3];
        if (8..=0x7fff).contains(&width) && h0 == 2 && h1 == 2 && (((h2 as usize) << 8) | (h3 as usize)) == width {
            pos += 4;
            for ch in 0..4 {
                let mut x = 0usize;
                while x < width {
                    if pos >= bytes.len() {
                        bail!("RGBE HDR: truncated RLE stream");
                    }
                    let code = bytes[pos] as usize;
                    pos += 1;
                    if code > 128 {
                        let count = code - 128;
                        if pos >= bytes.len() || x + count > width {
                            bail!("RGBE HDR: RLE run overrun");
                        }
                        let val = bytes[pos];
                        pos += 1;
                        for k in 0..count {
                            scanline[x + k][ch] = val;
                        }
                        x += count;
                    } else {
                        let count = code;
                        if count == 0 || pos + count > bytes.len() || x + count > width {
                            bail!("RGBE HDR: RLE literal overrun");
                        }
                        for k in 0..count {
                            scanline[x + k][ch] = bytes[pos + k];
                        }
                        pos += count;
                        x += count;
                    }
                }
            }
        } else {
            if pos + width * 4 > bytes.len() {
                bail!("RGBE HDR: truncated uncompressed scanline");
            }
            for x in 0..width {
                let p = pos + x * 4;
                scanline[x] = [bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]];
            }
            pos += width * 4;
        }
        let dst_y = if flip_y { height - 1 - y } else { y };
        for x in 0..width {
            let dst_x = if flip_x { width - 1 - x } else { x };
            let [r, g, b, e] = scanline[x];
            out[dst_y * width + dst_x] = rgbe_to_f32(r, g, b, e);
        }
    }
    Ok((width as u32, height as u32, out))
}

/// Decodes an HDR or LDR image buffer (`.hdr` RGBE, `.exr`, `.png`, `.jpg`) into top-down linear RGBA32F texels.
pub fn hdr_from_bytes(bytes: &[u8]) -> Result<(u32, u32, Vec<[f32; 4]>)> {
    if bytes.starts_with(b"#?RADIANCE") || bytes.starts_with(b"#?RGBE") || bytes.starts_with(b"FORMAT=32-bit_rle_rgbe") {
        return decode_rgbe_hdr(bytes);
    }
    let dyn_img = image::load_from_memory(bytes)?;
    let is_hdr = matches!(
        dyn_img,
        image::DynamicImage::ImageRgb32F(_) | image::DynamicImage::ImageRgba32F(_)
    );
    let img = dyn_img.to_rgba32f();
    let (w, h) = img.dimensions();
    let srgb_to_linear = |c: f32| -> f32 {
        let c = c.max(0.0);
        if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    };
    let texels: Vec<[f32; 4]> = img
        .pixels()
        .map(|p| {
            let [r, g, b, a] = p.0;
            if is_hdr {
                [r, g, b, a]
            } else {
                [srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), a]
            }
        })
        .collect();
    Ok((w, h, texels))
}

/// Reads and decodes an HDR or LDR image file into top-down linear RGBA32F texels.
pub fn hdr_image(path: &Path) -> Result<(u32, u32, Vec<[f32; 4]>)> {
    hdr_from_bytes(&read(path)?)
}

/// A glTF / GLB file: its document, and the binary chunk of a GLB. (The buffers and images it names beside it are
/// read by `gltf_base`.)
pub fn gltf(path: &Path) -> gltf::Result<gltf::Gltf> {
    #[cfg(not(target_arch = "wasm32"))]
    return gltf::Gltf::open(path);
    #[cfg(target_arch = "wasm32")]
    return gltf::Gltf::from_slice(&read(path).map_err(gltf::Error::Io)?);
}

/// A render preset's JSON: `<dir>/<name>.json`; in a browser, the two the engine ships, compiled in.
pub fn preset(dir: &Path, name: &str) -> std::io::Result<Vec<u8>> {
    #[cfg(not(target_arch = "wasm32"))]
    return std::fs::read(dir.join(format!("{name}.json")));
    #[cfg(target_arch = "wasm32")]
    {
        let _ = dir;
        match name {
            "cinematic" => Ok(include_bytes!("../../presets/cinematic.json").to_vec()),
            "preview" => Ok(include_bytes!("../../presets/preview.json").to_vec()),
            other => Err(std::io::Error::new(std::io::ErrorKind::NotFound, format!("preset {other}: a browser build has cinematic and preview"))),
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    /// A one-triangle glTF with its buffer inline.
    fn triangle_gltf() -> String {
        use base64::Engine;
        let mut buf: Vec<u8> = [0f32, 0., 0., 1., 0., 0., 0., 1., 0.].iter().flat_map(|v| v.to_le_bytes()).collect();
        buf.extend([0u16, 1, 2, 0].iter().flat_map(|v| v.to_le_bytes()));
        let data = base64::engine::general_purpose::STANDARD.encode(&buf);
        format!(
            r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"nodes":[0]}}],"nodes":[{{"mesh":0}}],
            "meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}},"indices":1}}]}}],
            "buffers":[{{"byteLength":44,"uri":"data:application/octet-stream;base64,{data}"}}],
            "bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":36}},{{"buffer":0,"byteOffset":36,"byteLength":6}}],
            "accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[1,1,0]}},
                         {{"bufferView":1,"componentType":5123,"count":3,"type":"SCALAR"}}]}}"#
        )
    }

    /// `user:` assets (docs/RUNTIME.md "Files"): a scene names a file of the game's store, and the engine reads it from
    /// the directory the app gave, never outside it; without one the asset is missing. (One test: the user root is the
    /// process's.)
    #[test]
    fn user_assets_resolve_against_the_store() {
        let dir = std::env::temp_dir().join(format!("threert-user-assets-{}", std::process::id()));
        let (assets, store) = (dir.join("game"), dir.join("store"));
        std::fs::create_dir_all(assets.join("models")).unwrap();
        std::fs::create_dir_all(store.join("maps/de_x")).unwrap();
        std::fs::write(store.join("maps/de_x/map.gltf"), triangle_gltf()).unwrap();
        std::fs::write(assets.join("models/tri.gltf"), triangle_gltf()).unwrap();
        // The scene's paths: a store path after `user:`, nothing else.
        for ok in ["user:maps/de_x/map.gltf", "models/tri.gltf"] {
            assert!(crate::world::check_uri(ok).is_ok(), "{ok}");
        }
        for bad in ["user:../game/models/tri.gltf", "user:/etc/passwd", "user:", "user:a b", "other:x", "../x", "/abs"] {
            assert!(crate::world::check_uri(bad).is_err(), "{bad}");
        }
        set_user_root(None);
        assert_eq!(asset_path(&assets, "models/tri.gltf"), assets.join("models/tri.gltf"));
        assert!(!asset_path(&assets, "user:maps/de_x/map.gltf").exists(), "no store: missing");
        assert!(crate::scene::model_gltf("user:maps/de_x/map.gltf", &assets).is_err());
        set_user_root(Some(&store));
        assert_eq!(asset_path(&assets, "user:maps/de_x/map.gltf"), store.join("maps/de_x/map.gltf"));
        assert_eq!(asset_path(&assets, "user:../game/models/tri.gltf"), PathBuf::from("user:/missing"), "never outside the store");
        let m = crate::scene::model_gltf("user:maps/de_x/map.gltf", &assets).unwrap();
        assert_eq!(m.triangles(glam::Mat4::IDENTITY, None, None).unwrap().len(), 1);
        assert_eq!(crate::scene::model_gltf("models/tri.gltf", &assets).unwrap().triangles(glam::Mat4::IDENTITY, None, None).unwrap().len(), 1);
        // A sound from the store too.
        #[cfg(feature = "audio")]
        {
            let samples: Vec<i16> = (0..2205).map(|i| ((i as f32 * 0.1).sin() * 8000.0) as i16).collect();
            std::fs::write(store.join("maps/de_x/ambient.wav"), crate::audio::tests_wav(22_050, &samples)).unwrap();
            let mut a = crate::audio::Audio::new();
            a.open(&assets);
            assert!(a.sound("user:maps/de_x/ambient.wav").is_some());
            assert!(a.sound("user:maps/de_x/missing.wav").is_none());
            assert!(a.sound("user:../game/x.wav").is_none());
            assert_eq!(a.take_log().len(), 2);
        }
        set_user_root(None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rgbe_hdr_decodes_uncompressed_and_rle_scanlines() {
        // 1. Uncompressed 4x2 RGBE with EXPOSURE=2.0 (divides stored radiance by 2.0)
        let mut raw = Vec::new();
        raw.extend_from_slice(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\nEXPOSURE=2.0\n\n-Y 2 +X 4\n");
        for i in 0..8u8 {
            // R = 128 * 2^(130-128)/256 = 2.0 -> divided by exposure 2.0 => 1.0
            raw.extend_from_slice(&[128, 64, 32, if i == 7 { 0 } else { 130 }]);
        }
        let (w, h, px) = decode_rgbe_hdr(&raw).unwrap();
        assert_eq!((w, h, px.len()), (4, 2, 8));
        assert!((px[0][0] - 128.5 / 128.0).abs() < 1e-6);
        assert!((px[0][1] - 64.5 / 128.0).abs() < 1e-6);
        assert!((px[0][2] - 32.5 / 128.0).abs() < 1e-6);
        assert_eq!(px[7], [0.0, 0.0, 0.0, 1.0]);

        // 2. New-style per-channel RLE scanline (width = 8)
        let mut rle = Vec::new();
        rle.extend_from_slice(b"#?RGBE\n\n-Y 1 +X 8\n");
        rle.extend_from_slice(&[2, 2, 0, 8]); // new-style RLE marker for width=8
        // Channel R: run of 8 values = 128 (code 128 + 8 = 136, val 128)
        rle.extend_from_slice(&[136, 128]);
        // Channel G: literal 8 values = 0, 10, ..., 70
        rle.extend_from_slice(&[8, 0, 10, 20, 30, 40, 50, 60, 70]);
        // Channel B: run of 8 values = 64
        rle.extend_from_slice(&[136, 64]);
        // Channel E: run of 8 values = 129 (scale = 2^(1)/256 = 1/128)
        rle.extend_from_slice(&[136, 129]);
        let (rw, rh, rpx) = decode_rgbe_hdr(&rle).unwrap();
        assert_eq!((rw, rh, rpx.len()), (8, 1, 8));
        assert!((rpx[0][0] - 128.5 / 128.0).abs() < 1e-6);
        assert!((rpx[4][1] - 40.5 / 128.0).abs() < 1e-6);
        assert!((rpx[7][2] - 64.5 / 128.0).abs() < 1e-6);
    }
}

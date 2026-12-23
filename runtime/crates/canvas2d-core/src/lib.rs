//! Canvas 2D, text and image files, with no script engine in them: one canvas for every platform. Skia draws it,
//! HarfBuzz's port to Rust (harfrust) shapes its text, and the system's fonts are found through Skia. Images are
//! decoded and encoded by ImageIO on macOS and by the `image` crate elsewhere.
//!
//! What binds a script engine to it (the runtime's `__native.c2d`, the path tracer's command lists) calls `Canvas`
//! directly; `registry` holds a page's canvases, images, paths, gradients and patterns by number.
pub mod canvas;
pub mod codec;
pub mod css;
mod families;
pub mod filter;
pub mod fonts;
pub mod registry;
pub mod textblock;

mod bitfont;
mod path;
mod text;

pub use codec::Decoded;

/// Premultiplied RGBA8 pixels, rows top-down.
pub struct Bitmap<'a> {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub data: &'a [u8],
    /// bumps on every change (so consumers re-upload only when needed)
    pub version: u64,
}

/// 2D canvases and decoded images share one id space. `None` for unknown ids and for
/// zero-sized or unallocatable canvases.
pub fn with_bitmap<R>(id: u32, f: impl FnOnce(&Bitmap) -> R) -> Option<R> {
    registry::with_bitmap(id, f)
}

/// Current version of a bitmap (cheap check before `with_bitmap`).
pub fn bitmap_version(id: u32) -> Option<u64> {
    registry::bitmap_version(id)
}

/// The font files of `dir` beside the system's (the app's bundle's, a game's own, a host's): their families can be
/// asked for by name on every platform, which is how a text comes out the same on a Mac and on a Linux render node.
pub fn add_font_dir(dir: &std::path::Path) {
    fonts::add_dir(dir);
}

/// Encode unpremultiplied RGBA8 (rows top-down) as PNG. Empty on failure.
pub fn encode_png(w: u32, h: u32, rgba_top_down: &[u8]) -> Vec<u8> {
    codec::encode(w, h, rgba_top_down, false, codec::Format::Png).unwrap_or_default()
}

/// Decode PNG/JPEG/GIF/WebP bytes into premultiplied RGBA8 (any thread).
pub fn decode_image(bytes: &[u8]) -> Result<Decoded, String> {
    codec::decode(bytes)
}

/// Add decoded pixels to the bitmap registry (main thread); returns the id.
pub fn insert_image(img: Decoded) -> u32 {
    registry::insert_image(img.width, img.height, img.data)
}

/// Register immutable, successfully decoded pixels with their original bytes.
/// Uploaders can release the redundant copy without detaching the image.
pub fn insert_decoded(img: Decoded, bytes: Vec<u8>) -> u32 {
    registry::insert_decoded(img, bytes)
}

/// Memory is short, or a page has settled: drop decoded pixels that have been idle since the last call and can be
/// decoded again.
pub fn trim() {
    registry::trim();
}

/// Images, their decoded and encoded bytes, canvases and their bytes.
pub fn usage() -> [u64; 5] {
    registry::usage()
}

/// The uploader must synchronously copy the borrowed pixels on success.
/// Only successful uploads can demote a recoverable image to its source.
pub fn with_bitmap_upload<R, E>(id: u32, f: impl FnOnce(&Bitmap) -> Result<R, E>) -> Option<Result<R, E>> {
    let result = with_bitmap(id, f);
    if matches!(result, Some(Ok(_))) {
        registry::uploaded(id);
    }
    result
}

//! Canvas 2D, image decoding/encoding and fonts, with no script engine in them:
//! - macOS: CoreGraphics / CoreText / ImageIO
//! - Non-macOS (Linux, Windows): pure-Rust `tiny-skia` + `cosmic-text` + `image`
//!
//! The two backends have one face: the same names with the same signatures (`canvas`'s `Canvas`, `State`, `Path`,
//! `Mat`, `Paint`, `Gradient`, `Pattern`, `Image`; `registry`; `codec`; `fonts`; `textblock`), and `Draw`, through
//! which a canvas is drawn on whichever of them it is. What binds a script engine to them (the runtime's
//! `__native.c2d`, the path tracer's command lists) is written once against that face.
#[cfg(target_os = "macos")]
pub mod canvas;
#[cfg(target_os = "macos")]
pub mod codec;
#[cfg(target_os = "macos")]
pub mod fonts;
#[cfg(target_os = "macos")]
pub mod registry;
#[cfg(target_os = "macos")]
pub mod text;
#[cfg(target_os = "macos")]
pub mod textblock;

#[cfg(not(target_os = "macos"))]
pub mod portable;
#[cfg(not(target_os = "macos"))]
pub use portable as registry;
#[cfg(not(target_os = "macos"))]
pub use portable::{canvas, codec, fonts, textblock};

pub mod css;
mod draw;

pub use codec::Decoded;
pub use draw::{image_from_rgba, with_draw, Draw};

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
    #[cfg(target_os = "macos")]
    {
        registry::SURFACES.with(|s| {
            let s = s.borrow();
            let surf = s.get(&id)?;
            if surf.data.is_empty() {
                return None;
            }
            Some(f(&Bitmap { width: surf.width, height: surf.height, stride: surf.width as usize * 4, data: &surf.data, version: surf.version }))
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        portable::with_bitmap(id, f)
    }
}

/// Current version of a bitmap (cheap check before `with_bitmap`).
pub fn bitmap_version(id: u32) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        registry::SURFACES.with(|s| s.borrow().get(&id).map(|s| s.version))
    }
    #[cfg(not(target_os = "macos"))]
    {
        portable::bitmap_version(id)
    }
}

/// Where the bundled font files live (`<bundle>/fonts`); set by the app before the first page.
pub fn set_font_dir(dir: std::path::PathBuf) {
    fonts::set_dir(dir);
}

/// The font files of `dir` beside the system's and the bundle's (a game's own fonts, a host's): their families can be
/// asked for by name on every platform, which is how a text comes out the same on a Mac and on a Linux render node.
pub fn add_font_dir(dir: &std::path::Path) {
    fonts::add_dir(dir);
}

/// Register the bundled fonts (process scope). Idempotent; also done lazily on first font use.
pub fn ensure_fonts() {
    fonts::register();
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
    #[cfg(target_os = "macos")]
    {
        registry::insert_image(img.width, img.height, img.data)
    }
    #[cfg(not(target_os = "macos"))]
    {
        portable::insert_image(img.width, img.height, img.data)
    }
}

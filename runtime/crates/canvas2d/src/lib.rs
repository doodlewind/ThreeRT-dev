//! Canvas 2D for the runtime's pages: `__native.c2d`, the functions `runtime/js/canvas2d.ts` calls, bound to
//! JavaScriptCore here and drawn by `threert-canvas2d-core` (CoreGraphics / CoreText / ImageIO on macOS; `tiny-skia` +
//! `cosmic-text` + `image` elsewhere). The core's bitmaps, codecs and fonts are this crate's too, as they were.
use jsc::{Ctx, Value};

pub use canvas2d_core::{bitmap_version, codec, decode_image, encode_png, ensure_fonts, fonts, insert_image, set_font_dir, textblock, with_bitmap, Bitmap, Decoded};

mod js;

/// Define `__native.c2d`.
pub fn install(c: Ctx, native: Value) {
    rt::on_reset(canvas2d_core::registry::reset);
    js::install(c, native);
}

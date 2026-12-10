//! Drawing on a canvas, whichever backend it is: CoreGraphics draws through a context that holds the surface's
//! pixels, the portable rasterizer is handed them with every call. `Draw` is a canvas with its pixels, and the calls
//! that differ between the two are its methods. A canvas's state and current path are the same on both
//! (`draw.cv.state`, `draw.cv.path`).
use crate::canvas::{Canvas, Image, Path, Use2};
use crate::registry::{self, Surface};

pub struct Draw<'a> {
    pub cv: &'a mut Canvas,
    /// The surface's pixels: premultiplied RGBA8, rows top-down.
    pub px: &'a mut Vec<u8>,
}

impl Surface {
    /// This surface's canvas with its pixels (none: a decoded image, which is not drawn on).
    pub fn draw(&mut self) -> Option<Draw<'_>> {
        let cv = self.canvas.as_deref_mut()?;
        Some(Draw { cv, px: &mut self.data })
    }

    /// The pixels of a rectangle as `ImageData` has them (unpremultiplied RGBA8), written to `out`; what lies outside
    /// the surface is transparent black.
    pub fn image_data(&self, sx: i64, sy: i64, sw: usize, sh: usize, out: &mut [u8]) {
        match &self.canvas {
            Some(cv) if !self.data.is_empty() => cv.get_image_data(&self.data, sx, sy, sw, sh, out),
            _ => out[..sw * sh * 4].fill(0),
        }
    }
}

/// An image of `ImageData` pixels (unpremultiplied RGBA8, w x h): what `draw_image` and `Pattern::new` take, for
/// pixels that are in no page's table. None when the size is empty or the data short.
pub fn image_from_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<Image> {
    let n = w as usize * h as usize * 4;
    if n == 0 || rgba.len() < n {
        return None;
    }
    let mut data = rgba[..n].to_vec();
    for p in data.chunks_exact_mut(4) {
        let a = p[3];
        (p[0], p[1], p[2]) = (crate::codec::premul(p[0], a), crate::codec::premul(p[1], a), crate::codec::premul(p[2], a));
    }
    #[cfg(target_os = "macos")]
    return registry::image_from_premul(w, h, &data);
    #[cfg(not(target_os = "macos"))]
    Some(data)
}

/// Run `f` on a page's canvas (`registry::with_canvas`, which bumps the bitmap's version when pixels may have changed).
pub fn with_draw<R>(id: u32, f: impl FnOnce(&mut Draw) -> R) -> Option<R> {
    registry::with_canvas(id, |cv, px| f(&mut Draw { cv, px }))
}

impl Draw<'_> {
    /// Back to a new canvas's state, cleared.
    pub fn reset(&mut self) {
        #[cfg(target_os = "macos")]
        self.cv.reset();
        #[cfg(not(target_os = "macos"))]
        self.cv.reset(self.px);
    }
    pub fn fill(&mut self, path2d: Option<&Path>, evenodd: bool) {
        #[cfg(target_os = "macos")]
        self.cv.fill(path2d, evenodd);
        #[cfg(not(target_os = "macos"))]
        self.cv.fill(self.px, path2d, evenodd);
    }
    pub fn stroke(&mut self, path2d: Option<&Path>) {
        #[cfg(target_os = "macos")]
        self.cv.stroke(path2d);
        #[cfg(not(target_os = "macos"))]
        self.cv.stroke(self.px, path2d);
    }
    pub fn fill_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        #[cfg(target_os = "macos")]
        self.cv.fill_rect(x, y, w, h);
        #[cfg(not(target_os = "macos"))]
        self.cv.fill_rect(self.px, x, y, w, h);
    }
    pub fn stroke_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        #[cfg(target_os = "macos")]
        self.cv.stroke_rect(x, y, w, h);
        #[cfg(not(target_os = "macos"))]
        self.cv.stroke_rect(self.px, x, y, w, h);
    }
    pub fn clear_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        #[cfg(target_os = "macos")]
        self.cv.clear_rect(x, y, w, h);
        #[cfg(not(target_os = "macos"))]
        self.cv.clear_rect(self.px, x, y, w, h);
    }
    /// `text` (UTF-16) at (x, y), filled or stroked, under the state's font, alignment and baseline.
    pub fn draw_text(&mut self, text: &[u16], x: f64, y: f64, max_width: Option<f64>, use_: Use2) {
        #[cfg(target_os = "macos")]
        self.cv.draw_text(text, x, y, max_width, use_);
        #[cfg(not(target_os = "macos"))]
        self.cv.draw_text(self.px, text, x, y, max_width, use_);
    }
    /// `TextMetrics` of `text` under the state's font: width, then the actual and font boxes (runtime/js/canvas2d.ts).
    pub fn measure_text(&mut self, text: &[u16]) -> [f64; 12] {
        #[cfg(target_os = "macos")]
        {
            let font = self.cv.state.font();
            crate::text::measure(&font, &self.cv.state, text)
        }
        #[cfg(not(target_os = "macos"))]
        self.cv.measure_text(text)
    }
    /// The rectangle (sx, sy, sw, sh) of `image` (iw x ih pixels) into (dx, dy, dw, dh), sizes positive. A source
    /// rectangle that reaches outside the image is cut to it, and the destination shrinks in proportion (the
    /// specification's rule); nothing is drawn of one that lies outside.
    #[allow(clippy::too_many_arguments)]
    pub fn draw_image(&mut self, image: &Image, iw: u32, ih: u32, mut sx: f64, mut sy: f64, mut sw: f64, mut sh: f64, mut dx: f64, mut dy: f64, mut dw: f64, mut dh: f64) {
        if sw == 0.0 || sh == 0.0 {
            return;
        }
        let (kx, ky) = (dw / sw, dh / sh);
        if sx < 0.0 {
            dx -= sx * kx;
            dw += sx * kx;
            sw += sx;
            sx = 0.0;
        }
        if sy < 0.0 {
            dy -= sy * ky;
            dh += sy * ky;
            sh += sy;
            sy = 0.0;
        }
        if sx + sw > iw as f64 {
            let over = sx + sw - iw as f64;
            dw -= over * kx;
            sw -= over;
        }
        if sy + sh > ih as f64 {
            let over = sy + sh - ih as f64;
            dh -= over * ky;
            sh -= over;
        }
        if sw <= 0.0 || sh <= 0.0 {
            return;
        }
        #[cfg(target_os = "macos")]
        self.cv.draw_image(image, iw as f64, ih as f64, sx, sy, sw, sh, dx, dy, dw, dh);
        #[cfg(not(target_os = "macos"))]
        self.cv.draw_image(self.px, image, iw, ih, sx, sy, sw, sh, dx, dy, dw, dh);
    }
    /// `ImageData` pixels (unpremultiplied RGBA8, sw x sh) written at (dx, dy), inside the dirty rectangle
    /// (x0, y0, x1, y1); no state applies.
    pub fn put_image_data(&mut self, src: &[u8], sw: usize, sh: usize, dx: i64, dy: i64, dirty: (i64, i64, i64, i64)) {
        if !self.px.is_empty() {
            self.cv.put_image_data(self.px, src, sw, sh, dx, dy, dirty);
        }
    }
}

//! Per-page objects: bitmaps (2D canvases and decoded images share one id space), Path2D objects, gradients,
//! patterns and fonts. Main thread only; cleared on page reset.
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use crate::canvas::{image_from_premul, image_pixels, Canvas, Gradient, Image, Path, Pattern};
use crate::{codec, Bitmap};

pub struct Surface {
    pub width: u32,
    pub height: u32,
    /// Some for 2D canvases, which hold their own pixels.
    pub canvas: Option<Box<Canvas>>,
    pub version: u64,
    /// A decoded image's pixels, while they are held.
    image: Option<Image>,
    source: Option<Encoded>,
}

// Uploaded static images usually live as long as their Three.js texture, but
// their CPU copies are rarely needed afterwards. Keep the exact encoded bytes
// that produced them. If a drawing, snapshot or second upload needs them
// again, restore once and keep the decoded pixels for subsequent reads,
// until `trim` finds that there have been none for a while.
struct Encoded {
    bytes: Vec<u8>,
    restored: OnceCell<Option<Image>>,
    idle: Cell<bool>,
}

thread_local! {
    static NEXT_ID: Cell<u32> = const { Cell::new(1) };
    pub static SURFACES: RefCell<HashMap<u32, Surface>> = RefCell::new(HashMap::new());
    pub static PATHS: RefCell<HashMap<u32, Path>> = RefCell::new(HashMap::new());
    pub static GRADIENTS: RefCell<HashMap<u32, Rc<RefCell<Gradient>>>> = RefCell::new(HashMap::new());
    pub static PATTERNS: RefCell<HashMap<u32, Rc<Pattern>>> = RefCell::new(HashMap::new());
    /// The fonts the page has loaded, whether text may use them yet or not (`fonts::set_face`).
    pub static FONTS: RefCell<HashMap<u32, skia_safe::Typeface>> = RefCell::new(HashMap::new());
}

pub fn next_id() -> u32 {
    NEXT_ID.with(|n| {
        let v = n.get();
        n.set(if v == u32::MAX { 1 } else { v + 1 });
        v
    })
}

impl Surface {
    /// A 2D canvas of its own, in no page's table: transparent, the default state. (Without pixels when it is empty
    /// or too large to allocate: every draw on it is then a no-op.)
    pub fn canvas(width: u32, height: u32) -> Surface {
        Surface { width, height, canvas: Some(Box::new(Canvas::new(width, height))), version: 1, image: None, source: None }
    }

    /// The canvas to draw on. Panics for a decoded image, which is not drawn on.
    pub fn canvas_mut(&mut self) -> &mut Canvas {
        self.canvas.as_deref_mut().expect("a canvas")
    }

    /// A decoded image's pixels, decoded again when they were let go.
    fn held(&self) -> Option<&Image> {
        if let Some(source) = &self.source {
            source.idle.set(false);
        }
        self.image.as_ref().or_else(|| {
            let source = self.source.as_ref()?;
            let decode = || codec::decode(&source.bytes).ok().filter(|d| (d.width, d.height) == (self.width, self.height)).and_then(|d| image_from_premul(d.width, d.height, d.data));
            source.restored.get_or_init(decode).as_ref()
        })
    }

    /// Premultiplied RGBA8, rows from the top, without gaps; empty when there are none.
    pub fn pixels(&self) -> &[u8] {
        match &self.canvas {
            Some(canvas) => canvas.pixels(),
            None => self.held().map(image_pixels).unwrap_or_default(),
        }
    }

    /// The pixels of a rectangle as `ImageData` has them (`Canvas::get_image_data`).
    pub fn image_data(&self, sx: i64, sy: i64, sw: usize, sh: usize, out: &mut [u8]) {
        match &self.canvas {
            Some(canvas) => canvas.get_image_data(sx, sy, sw, sh, out),
            None => out[..sw * sh * 4].fill(0),
        }
    }

    /// The bytes of the pixels held in memory, decoded.
    pub fn resident(&self) -> usize {
        let size = self.width as usize * self.height as usize * 4;
        match &self.canvas {
            Some(canvas) => canvas.pixels().len(),
            None => size * (self.image.is_some() as usize + self.source.as_ref().is_some_and(|s| matches!(s.restored.get(), Some(Some(_)))) as usize),
        }
    }
}

pub fn create_canvas(w: u32, h: u32) -> u32 {
    let id = next_id();
    SURFACES.with_borrow_mut(|s| s.insert(id, Surface::canvas(w, h)));
    id
}

/// Reallocate a canvas (pixels cleared, state reset — like setting canvas.width).
pub fn resize_canvas(id: u32, width: u32, height: u32) -> bool {
    SURFACES.with_borrow_mut(|s| {
        let Some(surface) = s.get_mut(&id).filter(|s| s.canvas.is_some()) else { return false };
        // (The old pixels go before the new ones are asked for.)
        surface.canvas = None;
        *surface = Surface { version: surface.version + 1, ..Surface::canvas(width, height) };
        true
    })
}

/// Premultiplied RGBA8 pixels as an image. (Of short data: an image without pixels.)
pub fn insert_image(width: u32, height: u32, data: Vec<u8>) -> u32 {
    hold(width, height, image_from_premul(width, height, data))
}

/// An image of its own, w x h.
pub fn insert(width: u32, height: u32, image: Image) -> u32 {
    hold(width, height, Some(image))
}

fn hold(width: u32, height: u32, image: Option<Image>) -> u32 {
    let id = next_id();
    SURFACES.with_borrow_mut(|s| s.insert(id, Surface { width, height, canvas: None, version: 1, image, source: None }));
    id
}

pub(crate) fn insert_decoded(img: codec::Decoded, bytes: Vec<u8>) -> u32 {
    let size = img.data.len();
    let id = insert_image(img.width, img.height, img.data);
    if size >= 1024 * 1024 && bytes.capacity() < size / 2 {
        SURFACES.with_borrow_mut(|s| {
            s.get_mut(&id).unwrap().source = Some(Encoded { bytes, restored: OnceCell::new(), idle: Cell::new(false) });
        });
    }
    id
}

// Only immutable codec output can be recovered. A canvas, an unencoded
// bitmap or a restored image never loses its authoritative pixels.
pub(crate) fn uploaded(id: u32) {
    SURFACES.with_borrow_mut(|s| {
        if let Some(surface) = s.get_mut(&id).filter(|s| s.source.is_some()) {
            surface.image = None;
        }
    });
}

/// Drop the pixels of images that nobody has looked at since the last call. A model's file often has more
/// textures than a page ever shows, and three.js decodes them all.
pub fn trim() {
    SURFACES.with_borrow_mut(|s| {
        for surface in s.values_mut() {
            let Some(source) = &mut surface.source else { continue };
            if source.idle.replace(true) {
                source.restored = OnceCell::new();
                surface.image = None;
            }
        }
    });
}

/// Images and canvases, and what they hold in bytes: decoded, encoded and drawn.
pub fn usage() -> [u64; 5] {
    SURFACES.with_borrow(|s| {
        let mut sum = [0; 5];
        for surface in s.values() {
            let held = surface.resident() as u64;
            if surface.canvas.is_some() {
                sum[3] += 1;
                sum[4] += held;
                continue;
            }
            sum[0] += 1;
            sum[1] += held;
            sum[2] += surface.source.as_ref().map_or(0, |s| s.bytes.capacity() as u64);
        }
        sum
    })
}

pub fn release(id: u32) {
    SURFACES.with_borrow_mut(|s| s.remove(&id));
    PATHS.with_borrow_mut(|p| p.remove(&id));
    GRADIENTS.with_borrow_mut(|g| g.remove(&id));
    PATTERNS.with_borrow_mut(|p| p.remove(&id));
    FONTS.with_borrow_mut(|f| f.remove(&id));
}

pub fn reset() {
    SURFACES.with_borrow_mut(HashMap::clear);
    PATHS.with_borrow_mut(HashMap::clear);
    GRADIENTS.with_borrow_mut(HashMap::clear);
    PATTERNS.with_borrow_mut(HashMap::clear);
    FONTS.with_borrow_mut(HashMap::clear);
    crate::fonts::remove_faces();
}

/// Run `f` on a canvas; bumps the bitmap's version when pixels may have changed.
pub fn with_canvas<R>(id: u32, f: impl FnOnce(&mut Canvas) -> R) -> Option<R> {
    SURFACES.with_borrow_mut(|s| {
        let surface = s.get_mut(&id)?;
        let canvas = surface.canvas.as_mut()?;
        let r = f(canvas);
        if std::mem::take(&mut canvas.dirty) {
            surface.version += 1;
        }
        Some(r)
    })
}

pub fn surface_size(id: u32) -> Option<(u32, u32)> {
    SURFACES.with_borrow(|s| s.get(&id).map(|s| (s.width, s.height)))
}

/// A bitmap's pixels as they are now. None when it has none.
pub fn snapshot(id: u32) -> Option<Image> {
    SURFACES.with_borrow(|s| {
        let surface = s.get(&id)?;
        match &surface.canvas {
            Some(canvas) => canvas.image(),
            None => surface.held().cloned(),
        }
    })
}

pub(crate) fn with_bitmap<R>(id: u32, f: impl FnOnce(&Bitmap) -> R) -> Option<R> {
    SURFACES.with_borrow(|s| {
        let surface = s.get(&id)?;
        let data = surface.pixels();
        if data.is_empty() {
            return None;
        }
        Some(f(&Bitmap { width: surface.width, height: surface.height, stride: surface.width as usize * 4, data, version: surface.version }))
    })
}

pub(crate) fn bitmap_version(id: u32) -> Option<u64> {
    SURFACES.with_borrow(|s| s.get(&id).map(|s| s.version))
}

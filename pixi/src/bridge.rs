//! `__native.pixi`: what crosses between the page's WebGPU objects and the path tracer. The two hosts share a device,
//! so a `GPUTexture` of the page's (by its id) is the path tracer's render target, or a picture in its scene.

use std::cell::Cell;

use jsc::{Ctx, NativeResult, Value};

thread_local! {
    static READY: Cell<bool> = const { Cell::new(false) };
}

/// Whether the page said that its scene is loaded (`__native.pixi.ready()`): recordings and stills count from there.
pub fn ready() -> bool {
    READY.with(|r| r.get())
}

fn num(c: Ctx, a: &[Value], i: usize) -> f64 {
    a.get(i).map_or(0.0, |v| v.to_num(c))
}

fn texture(c: Ctx, a: &[Value], i: usize) -> Result<wgpu::Texture, String> {
    let id = num(c, a, i) as u32;
    webgpu::shared_texture(id).ok_or_else(|| format!("TypeError: pixi: {id} is not a live GPUTexture"))
}

/// `renderFrame(dt, texture)`: the next frame, into the texture. The frame's summary, as JSON.
fn render_frame(c: Ctx, a: &[Value]) -> NativeResult {
    let dt = (num(c, a, 0) as f32).clamp(0.0, 0.25);
    let target = texture(c, a, 1)?;
    threert_path::render_frame_to(dt, &target).map(|s| c.str(&s))
}

/// `writeStream(name, texture)`: the next picture of a stream texture. False while the scene has no such stream.
fn write_stream(c: Ctx, a: &[Value]) -> NativeResult {
    let name = a.first().map(|v| v.to_string(c)).unwrap_or_default();
    let picture = texture(c, a, 1)?;
    threert_path::write_stream_texture(&name, &picture).map(|b| c.bool(b))
}

fn set_ready(c: Ctx, _: &[Value]) -> NativeResult {
    READY.with(|r| r.set(true));
    Ok(c.undefined())
}

pub fn install(c: Ctx, native: Value) {
    let o = c.object();
    native.set(c, "pixi", o);
    let fns: [(&str, fn(Ctx, &[Value]) -> NativeResult); 3] = [("renderFrame", render_frame), ("writeStream", write_stream), ("ready", set_ready)];
    for (name, f) in fns {
        o.set(c, name, c.function(move |c, _, a| f(c, a)));
    }
}

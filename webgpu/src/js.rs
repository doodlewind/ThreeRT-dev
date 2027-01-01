//! `__native.gpu`: the functions `runtime/webgpu.ts` calls. Ids are slab ids; `Err` results
//! become JS exceptions that the JS layer maps to the WebGPU exception types (TypeError for
//! descriptor parse errors, OperationError for mapping misuse). GPU validation errors are
//! reported through the error sink instead and return an id anyway (an "invalid" object).
use std::time::Instant;

use jsc::{Ctx, NativeResult, TypedArrayType, Value};
use serde_json::Value as J;

use crate::args;
use crate::arguments::Arguments;
use crate::canvas::{Canvas, Config};
use crate::replay;
use crate::shader::ShaderSpec;
use crate::desc;
use crate::fmt;
use crate::gpu::{self, ErrKind};
use crate::image;
use crate::res::{BufferRes, MapState, QuerySetRes, Res, TextureRes, ViewRes};
use crate::{STATE, State, WINDOW, completions, flush_writes_now, token};

type F = fn(Ctx, &[Value]) -> NativeResult;

fn arg(a: &[Value], i: usize) -> Value {
    #[cfg(any(feature = "v8", feature = "tsn"))]
    {
        a.get(i).copied().unwrap_or_else(Value::none)
    }
    #[cfg(not(any(feature = "v8", feature = "tsn")))]
    {
        a.get(i).copied().unwrap_or(Value(std::ptr::null()))
    }
}
fn is_missing(c: Ctx, a: &[Value], i: usize) -> bool {
    a.get(i).is_none_or(|v| args::is_nullish(c, *v))
}
fn num(c: Ctx, a: &[Value], i: usize) -> f64 {
    a.get(i).map(|v| args::num(c, *v)).unwrap_or(f64::NAN)
}
/// Non-negative integer argument (ids, offsets, sizes); NaN/negative → 0.
fn u(c: Ctx, a: &[Value], i: usize) -> u32 {
    let d = num(c, a, i);
    if d.is_finite() && d > 0.0 { d.min(u32::MAX as f64) as u32 } else { 0 }
}
fn u64a(c: Ctx, a: &[Value], i: usize) -> u64 {
    let d = num(c, a, i);
    if d.is_finite() && d > 0.0 { d as u64 } else { 0 }
}
/// Optional size: negative / missing → None.
fn opt_u64(c: Ctx, a: &[Value], i: usize) -> Option<u64> {
    let d = num(c, a, i);
    if d.is_finite() && d >= 0.0 { Some(d as u64) } else { None }
}
fn string(c: Ctx, a: &[Value], i: usize) -> String {
    a.get(i).map(|v| v.to_string(c)).unwrap_or_default()
}
fn json(c: Ctx, a: &[Value], i: usize) -> Result<J, String> {
    if is_missing(c, a, i) {
        return Ok(J::Null);
    }
    serde_json::from_str(&string(c, a, i)).map_err(|e| format!("bad descriptor JSON: {e}"))
}
fn id_val(c: Ctx, id: u32) -> Value {
    args::num_val(c, id as f64)
}
fn gpu() -> Result<gpu::Handle, String> {
    gpu::get().ok_or_else(|| "no GPU device".to_string())
}
fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.stats.calls += 1;
        f(&mut st)
    })
}
/// An object for the page whose wgpu creation failed before reaching wgpu (bad id): report a
/// validation error; the page gets id 0, which fails validation wherever it is used.
fn invalid(c: Ctx, msg: String) -> NativeResult {
    gpu::validation(msg);
    Ok(id_val(c, 0))
}

#[cfg(feature = "ray-query")]
fn install_reconstruction(c: Ctx, o: Value) {
    use crate::reconstruction;
    if let Some(g) = gpu::get() {
        let markers = wgpu::Features::TIMESTAMP_QUERY | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS;
        if g.device.features().contains(markers) && crate::timing::vulkan_timestamp_bits() >= 40 {
            use crate::timing::view;
            o.set(c, "beginViewSample", c.function(|c, _, a| {
                let g = gpu()?;
                let id = u(c,a,0);
                Ok(with(|st| view::begin(st, g.as_ref(), id)).map_or_else(|| c.null(), |v| c.bool(v)))
            }));
            o.set(c, "endViewSample", c.function(|c, _, a| {
                let g = gpu()?;
                let id = u(c,a,0);
                with(|st| view::end(st, g.as_ref(), id));
                Ok(c.null())
            }));
            o.set(c, "readViewSample", c.function(|c, _, a| {
                let id = u(c,a,0);
                Ok(with(|st| view::read_ms(st, id)).map_or_else(|| c.null(), |ms| c.num(ms)))
            }));
        }
    }
    o.set(c, "prepareReconstruction", c.function(|c, _, a| {
        let g = gpu()?;
        let id = u(c,a,0);
        let method = string(c,a,1);
        let size = std::array::from_fn(|i| u(c,a,i+2));
        let status = with(|st| reconstruction::prepare(g.as_ref(), &mut st.slab, id, &method, size))?;
        Ok(c.str(&status))
    }));
    o.set(c, "reconstruct", c.function(|c, _, a| {
        let g = gpu()?;
        let textures = std::array::from_fn(|i| u(c,a,i));
        let data = ids(c, arg(a,8), 35);
        // Keep the camera at slot 8. Older callers omit the optional guides.
        let reflection_surface = u(c,a,9);
        let material_albedo = u(c,a,10);
        let status = with(|st| reconstruction::encode(
            g.as_ref(), st, textures, &data, reflection_surface, material_albedo,
        ))?;
        Ok(c.str(&status))
    }));
    #[cfg(feature = "oidn")]
    o.set(c, "denoiseHdr", c.function(|c, _, a| {
        let g = gpu()?;
        let id = u(c,a,0);
        let exposure = num(c,a,1) as f32;
        let ok = with(|st| reconstruction::denoise(g.as_ref(), st, id, exposure))?;
        Ok(c.num(if ok { 1.0 } else { 0.0 }))
    }));
}

/// The elements of a typed array of exactly this kind, valid until the next call into the engine.
fn elements<'a, T: Copy>(c: Ctx, v: Value, kind: TypedArrayType) -> Option<&'a mut [T]> {
    if v.typed_kind(c) != kind {
        return None;
    }
    let bytes = args::view(c, v)?;
    // SAFETY: a typed array is aligned to its element, `kind` names T's layout, and no other slice of it is live.
    Some(unsafe { std::slice::from_raw_parts_mut(bytes.as_mut_ptr().cast(), bytes.len() / size_of::<T>()) })
}

/// Files of the page's folder on their way to the GPU (stream.rs), for a host that has them on a drive. Call after
/// `install`. A request returns a ticket. `streamPoll` hands over what has arrived, one request a call.
pub fn install_streams(c: Ctx, native: Value, directory: std::path::PathBuf) {
    use crate::stream::{Kind, Mesh, Shape, Step, Streams};
    let o = native.get(c, "gpu");
    let streams = std::rc::Rc::new(std::cell::RefCell::new(None::<Streams>));
    let bytes_of = |c: Ctx, a: &[Value], i: usize| usize::try_from(u64a(c, a, i)).map_err(|e| e.to_string());
    let s = streams.clone();
    // (name) → number of the file. Throws where there is no such file.
    o.set(c, "streamOpen", c.function(move |c, _, a| {
        let mut s = s.borrow_mut();
        if s.is_none() {
            *s = Some(Streams::new(directory.clone(), gpu()?.device.clone()));
        }
        Ok(args::num_val(c, s.as_mut().unwrap().open(&string(c, a, 0))? as f64))
    }));
    let s = streams.clone();
    // (file, offset, bytes, steps: before and then each as vertices, clusters, refs, at, ranges: at, count, errorScale) → ticket
    o.set(c, "streamMesh", c.function(move |c, _, a| {
        let words = |i| elements::<u32>(c, arg(a, i), TypedArrayType::Uint32).map(|w| w.to_vec()).ok_or("streamMesh: expected a Uint32Array");
        let (steps, ranges) = (words(3)?, words(4)?);
        let mut steps = steps.as_chunks::<4>().0.iter().map(|w| w.map(|n| n as usize)).map(|[vertices, clusters, refs, at]| Step { vertices, clusters, refs, at });
        let before = steps.next().ok_or("streamMesh: no steps")?;
        let mesh = Mesh { before, steps: steps.collect(), ranges: ranges.as_chunks::<2>().0.iter().map(|r| (r[0], r[1])).collect(), error_scale: num(c, a, 5) as f32 };
        let ticket = s.borrow_mut().as_mut().ok_or("no file is open")?.request(u(c, a, 0) as usize, u64a(c, a, 1), bytes_of(c, a, 2)?, Kind::Mesh(mesh))?;
        Ok(args::num_val(c, ticket as f64))
    }));
    let s = streams.clone();
    // (file, offset, bytes, [vertices, indices, bytes of an index, where the colours, the indices and the positions begin],
    // [least x, y, z, size x, y, z], tables, keep) → ticket
    o.set(c, "streamShape", c.function(move |c, _, a| {
        let counts = elements::<u32>(c, arg(a, 3), TypedArrayType::Uint32).and_then(|w| <[u32; 6]>::try_from(&*w).ok()).ok_or("streamShape: expected six counts")?;
        let [vertices, indices, wide, bytes_at, index_at, position_at] = counts.map(|n| n as usize);
        let bounds = elements::<f64>(c, arg(a, 4), TypedArrayType::Float64).and_then(|w| <[f64; 6]>::try_from(&*w).ok()).ok_or("streamShape: expected six bounds")?;
        let tables = elements::<f32>(c, arg(a, 5), TypedArrayType::Float32).and_then(|w| <[f32; 512]>::try_from(&*w).ok()).ok_or("streamShape: expected two tables of 256")?;
        let [x, y, z, sx, sy, sz] = bounds;
        let shape = Shape { vertices, indices, wide, bytes_at, index_at, position_at, min: [x, y, z], size: [sx, sy, sz], tables: tables.into(), keep: args::truthy(c, arg(a, 6)) };
        let ticket = s.borrow_mut().as_mut().ok_or("no file is open")?.request(u(c, a, 0) as usize, u64a(c, a, 1), bytes_of(c, a, 2)?, Kind::Shape(shape))?;
        Ok(args::num_val(c, ticket as f64))
    }));
    let s = streams.clone();
    o.set(c, "streamCancel", c.function(move |c, _, a| {
        if let Some(s) = s.borrow().as_ref() {
            s.cancel(u(c, a, 0));
        }
        Ok(args::undef(c))
    }));
    let s = streams.clone();
    // () → null, or [ticket, buffer, its size, ArrayBuffer], or [ticket, 0, 0, what went wrong]
    o.set(c, "streamPoll", c.function(move |c, _, _| {
        let Some(loaded) = s.borrow().as_ref().and_then(Streams::finished) else { return Ok(args::null(c)) };
        let ticket = args::num_val(c, loaded.ticket as f64);
        let (buf, size, bytes) = match loaded.result {
            Ok(r) => r,
            Err(e) => return Ok(c.array(&[ticket, args::int_val(c, 0), args::int_val(c, 0), c.str(&e)])),
        };
        let usage = wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC;
        let id = with(|st| {
            let id = st.slab.insert(Res::Buffer(BufferRes { buf, size, usage, map: MapState::Unmapped, map_range: 0..size, map_write: false, map_token: 0.0, destroyed: false, arguments: Arguments::of(usage, size) }));
            st.history.forget(id);
            id
        });
        Ok(c.array(&[ticket, id_val(c, id), args::num_val(c, size as f64), jsc::array_buffer(c, bytes)]))
    }));
    // () → bytes read, milliseconds of all threads for reading, and for unpacking
    o.set(c, "streamTimes", c.function(move |c, _, _| {
        let t = streams.borrow().as_ref().map_or([0.; 3], Streams::times);
        Ok(c.array(&t.map(|n| args::num_val(c, n))))
    }));
}

// The hybrid's hit records packed natively (ray/pack.rs). Each returns 1, or 0
// for input the page's own encoder must handle.
#[cfg(feature = "ray-query")]
fn install_hit_records(c: Ctx, o: Value) {
    use crate::ray::pack::{self, Floats, Index};
    fn floats<'a>(c: Ctx, a: &[Value], i: usize) -> Option<Floats<'a>> {
        let v = arg(a, i);
        if v.typed_kind(c) != TypedArrayType::Float32 {
            return None;
        }
        let bytes = args::view(c, v)?;
        // SAFETY: a Float32Array's bytes are aligned f32s.
        let data = unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast::<f32>(), bytes.len() / 4) };
        Some(Floats { data, stride: u(c, a, i + 1) as usize, offset: u(c, a, i + 2) as usize })
    }
    fn index<'a>(c: Ctx, a: &[Value], i: usize) -> Option<Index<'a>> {
        if is_missing(c, a, i) {
            return Some(Index::None);
        }
        let v = arg(a, i);
        let kind = v.typed_kind(c);
        let bytes = args::view(c, v)?;
        // SAFETY: typed arrays are aligned to their element size.
        Some(match kind {
            TypedArrayType::Uint16 => Index::U16(unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast(), bytes.len() / 2) }),
            TypedArrayType::Uint32 => Index::U32(unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast(), bytes.len() / 4) }),
            _ => return None,
        })
    }
    fn out<'a>(c: Ctx, v: Value) -> Option<&'a mut [u32]> {
        if v.typed_kind(c) != TypedArrayType::Uint32 {
            return None;
        }
        let bytes = args::view(c, v)?;
        // SAFETY: a Uint32Array's bytes are aligned u32s, and no other slice of them is live.
        Some(unsafe { std::slice::from_raw_parts_mut(bytes.as_mut_ptr().cast(), bytes.len() / 4) })
    }
    let done = |c: Ctx, r: Option<()>| Ok(c.num(if r.is_some() { 1. } else { 0. }));
    // (position, stride, offset, normal | null, stride, offset, index | null, count, table, at)
    o.set(c, "hitNormals", c.function(move |c, _, a| {
        let r = (|| {
            let p = floats(c, a, 0)?;
            let n = if is_missing(c, a, 3) { None } else { Some(floats(c, a, 3)?) };
            pack::normals(p, n, index(c, a, 6)?, u(c, a, 7) as usize, out(c, arg(a, 8))?, u(c, a, 9) as usize)
        })();
        done(c, r)
    }));
    // (color, stride, offset, itemSize, index | null, count, table, at, step)
    o.set(c, "hitColors", c.function(move |c, _, a| {
        let r = (|| {
            let color = floats(c, a, 0)?;
            let item = u(c, a, 3) as usize;
            pack::colors(color, item, index(c, a, 4)?, u(c, a, 5) as usize, out(c, arg(a, 6))?, u(c, a, 7) as usize, u(c, a, 8) as usize)
        })();
        done(c, r)
    }));
    // (position, stride, offset, uv, stride, offset, base | null, stride, offset, index | null, count, table, at, step)
    o.set(c, "hitUV", c.function(move |c, _, a| {
        let r = (|| {
            let p = floats(c, a, 0)?;
            let uv = floats(c, a, 3)?;
            let base = if is_missing(c, a, 6) { None } else { Some(floats(c, a, 6)?) };
            pack::uv(p, uv, base, index(c, a, 9)?, u(c, a, 10) as usize, out(c, arg(a, 11))?, u(c, a, 12) as usize, u(c, a, 13) as usize)
        })();
        done(c, r)
    }));
}

/// Copies of large instanced meshes, of which rays meet those that look largest (ray/crowds.rs). Someone has written to
/// `written` of them, pairs of the first and the one after the last, or anywhere.
#[cfg(feature = "ray-query")]
fn install_crowds(c: Ctx, o: Value) {
    use crate::ray::crowds::{Eye, RANGES, Range, Values, with};
    fn floats<'a>(c: Ctx, a: &[Value], i: usize) -> Result<&'a mut [f32], String> {
        elements::<f32>(c, arg(a, i), TypedArrayType::Float32).ok_or_else(|| "crowd: expected a Float32Array".into())
    }
    fn words<'a>(c: Ctx, a: &[Value], i: usize) -> Result<&'a mut [u32], String> {
        elements::<u32>(c, arg(a, i), TypedArrayType::Uint32).ok_or_else(|| "crowd: expected a Uint32Array".into())
    }
    fn written<'a>(c: Ctx, a: &[Value], i: usize) -> Result<Option<&'a [Range]>, String> {
        if is_missing(c, a, i) { Ok(None) } else { words(c, a, i).map(|w| Some(&*w.as_chunks::<2>().0)) }
    }
    o.set(c, "crowdAdd", c.function(|c, _, _| Ok(args::int_val(c, with(|all| all.add()) as i32))));
    o.set(c, "crowdRemove", c.function(|c, _, a| {
        with(|all| all.remove(u(c, a, 0)));
        Ok(args::undef(c))
    }));
    // (crowd, matrices, count, ball around the geometry, written)
    o.set(c, "crowdLook", c.function(|c, _, a| {
        let matrices = floats(c, a, 1)?.as_chunks::<16>().0;
        let matrices = matrices.get(..u(c, a, 2) as usize).ok_or("crowd: too few matrices")?;
        let &[x, y, z, radius] = &*floats(c, a, 3)? else { return Err("crowd: expected a ball".into()) };
        let written = written(c, a, 4)?;
        with(|all| Some(all.get(u(c, a, 0))?.look(matrices, [x, y, z, radius], written))).ok_or("crowd: unknown")?;
        Ok(args::undef(c))
    }));
    // (numbers of the crowds, six for each: the place of the camera in its space and the lengths of its axes, room): in place
    // of the number of a crowd that has nothing to take there is a zero.
    o.set(c, "crowdChoose", c.function(|c, _, a| {
        let eyes = elements::<f64>(c, arg(a, 1), TypedArrayType::Float64).ok_or("crowd: expected a Float64Array")?;
        let ids = words(c, a, 0)?;
        let views: Vec<_> = ids.iter().zip(eyes.as_chunks::<6>().0)
            .map(|(&id, &[x, y, z, a, b, c])| (id, Eye { at: [x, y, z], scale: [a, b, c] })).collect();
        Ok(args::int_val(c, with(|all| {
            let wanted = all.choose(&views, u(c, a, 2) as usize);
            for id in ids {
                if !all.get(*id).is_some_and(|crowd| crowd.waits()) {
                    *id = 0;
                }
            }
            wanted
        }) as i32))
    }));
    // (crowd, matrices, those of the copies that are in, colors | null, the same, the copy at each place, numbers | null,
    // written matrices, written colors, how many can come, report): the report has the first place of those that are all free, how
    // many are in and have come, how many ranges of places and of numbers have changed, and these.
    o.set(c, "crowdTake", c.function(|c, _, a| {
        let matrices = Values { all: floats(c, a, 1)?.as_chunks::<16>().0, inside: floats(c, a, 2)?.as_chunks_mut::<16>().0, written: written(c, a, 7)? };
        let tints = if is_missing(c, a, 3) { None } else {
            Some(Values { all: floats(c, a, 3)?.as_chunks::<3>().0, inside: floats(c, a, 4)?.as_chunks_mut::<3>().0, written: written(c, a, 8)? })
        };
        let copies = words(c, a, 5)?;
        let numbers = if is_missing(c, a, 6) { None } else { Some(words(c, a, 6)?) };
        let report = words(c, a, 10)?;
        let taken = with(|all| Some(all.get(u(c, a, 0))?.take(matrices, tints, copies, numbers, u(c, a, 9) as usize))).ok_or("crowd: unknown")?;
        if report.len() < 4 * RANGES + 5 {
            return Err("crowd: no room for the report".into());
        }
        let (head, ranges) = report.split_at_mut(5);
        head.copy_from_slice(&[taken.end, taken.used as u32, taken.come as u32, taken.places.len() as u32, taken.numbers.len() as u32]);
        for (to, from) in ranges.as_chunks_mut::<2>().0.iter_mut().zip(taken.places.iter().chain(&taken.numbers)) {
            *to = *from;
        }
        Ok(args::undef(c))
    }));
}

pub fn install(c: Ctx, native: Value) {
    let o = c.object();
    native.set(c, "gpu", o);
    #[cfg(feature = "native-raster")]
    o.set(c, "raster", c.num(1.));
    #[cfg(feature = "ray-query")]
    if let Some(g) = gpu::get().filter(|g| g.device.features().contains(crate::ray::FEATURES)) {
        o.set(c, "rayLibrary", c.str(crate::ray::SHADER_LIBRARY));
        o.set(c, "rayRadianceLibrary", c.str(crate::ray::RADIANCE_LIBRARY));
        // Triangles of static meshes regrouped in space (ray/chunks.rs): add each mesh, sort, take every chunk, sort 0.
        o.set(c, "rayChunkAdd", c.function(|c, _, a| {
            use crate::ray::chunks::{Indices, with};
            let positions = elements::<f32>(c, arg(a, 0), TypedArrayType::Float32).ok_or("rayChunkAdd: expected a Float32Array")?;
            let index = arg(a, 1);
            let added = if args::is_nullish(c, index) {
                with(|s| s.add(positions, Indices::None))
            } else if u(c, a, 2) == 4 {
                let words = elements::<u32>(c, index, TypedArrayType::Uint32).ok_or("rayChunkAdd: expected a Uint32Array")?;
                with(|s| s.add(positions, Indices::U32(words)))
            } else {
                let halves = elements::<u16>(c, index, TypedArrayType::Uint16).ok_or("rayChunkAdd: expected a Uint16Array")?;
                with(|s| s.add(positions, Indices::U16(halves)))
            };
            Ok(args::int_val(c, added as i32))
        }));
        o.set(c, "rayChunkSort", c.function(|c, _, a| {
            let limit = u(c, a, 0) as usize;
            Ok(args::int_val(c, crate::ray::chunks::with(|s| {
                if limit == 0 {
                    *s = Default::default();
                    return 0;
                }
                s.sort(limit) as i32
            })))
        }));
        o.set(c, "rayChunkSize", c.function(|c, _, a| {
            Ok(args::int_val(c, crate::ray::chunks::with(|s| s.len(u(c, a, 0) as usize)) as i32))
        }));
        o.set(c, "rayChunkTake", c.function(|c, _, a| {
            let positions = elements::<f32>(c, arg(a, 1), TypedArrayType::Float32).ok_or("rayChunkTake: expected a Float32Array")?;
            let origins = elements::<u32>(c, arg(a, 2), TypedArrayType::Uint32).ok_or("rayChunkTake: expected a Uint32Array")?;
            let taken = crate::ray::chunks::with(|s| s.take(u(c, a, 0) as usize, positions.as_chunks_mut::<9>().0, origins));
            Ok(args::int_val(c, taken as i32))
        }));
        install_crowds(c, o);
        // Copies placed by the GPU: `world/placed.rs`.
        o.set(c, "worldPlaces", c.function(|c, _, _| Ok(args::int_val(c, crate::ray::can_place(&gpu()?.device) as i32))));
        // (scene, batch, balls, regions): how many copies have moved. `regions` begins with their number, or `!` of it if there
        // was no room for all.
        o.set(c, "worldMoved", c.function(|c, _, a| {
            use crate::world::{PrimitiveId, placed::Ball};
            let balls = elements::<f32>(c, arg(a, 2), TypedArrayType::Float32).ok_or("worldMoved: expected a Float32Array")?;
            let regions = elements::<f64>(c, arg(a, 3), TypedArrayType::Float64).ok_or("worldMoved: expected a Float64Array")?;
            let [count, known @ ..] = regions else { return Err("worldMoved: no regions".into()) };
            let known = known.as_chunks_mut::<4>().0;
            let mut found: Vec<_> = known.iter().take(*count as usize).map(|&[x, y, z, radius]| Ball { center: [x, y, z], radius }).collect();
            let (moved, fits) = with_world(u(c, a, 0), None, |world| {
                let (placed, batch) = (world.placed(), world.placed_batch(PrimitiveId(u(c, a, 1)))?);
                Some((placed.moved(Some(batch)), placed.regions(batch, balls.as_chunks::<4>().0, &mut found, known.len())))
            }).ok_or("worldMoved: not a batch of this frame")?;
            for (to, Ball { center: [x, y, z], radius }) in known.iter_mut().zip(&found) {
                *to = [*x, *y, *z, *radius];
            }
            let all = found.len() as i32;
            *count = f64::from(if fits { all } else { !all });
            Ok(args::int_val(c, moved as i32))
        }));
        o.set(c, "worldPoses", c.function(|c, _, a| {
            let out = elements::<f32>(c, arg(a, 2), TypedArrayType::Float32).ok_or("worldPoses: expected a Float32Array")?;
            Ok(args::int_val(c, with_world(u(c, a, 0), false, |world| world.poses(crate::world::PrimitiveId(u(c, a, 1)), out)) as i32))
        }));
        o.set(c, "worldWriteMotion", c.function(|c, _, a| {
            let len = u(c, a, 4) as usize;
            let rows = ids(c, arg(a, 3), len);
            if rows.len() != len {
                return Err("worldWriteMotion: truncated rows".into());
            }
            with(|st| crate::ray::follow(gpu()?, st, u(c, a, 0), u(c, a, 1), u(c, a, 2), &rows))?;
            Ok(args::undef(c))
        }));
        install_reconstruction(c, o);
        install_hit_records(c, o);
        o.set(
            c,
            "createRayScene",
            c.function(|c, _, _| {
                let scene = crate::ray::Scene::new(&gpu()?.device);
                Ok(id_val(
                    c,
                    with(|st| st.slab.insert(Res::RayScene(Box::new(scene)))),
                ))
            }),
        );
        if crate::ray::clusters::available(&g.device) {
            o.set(c, "rayClusters", c.function(|c, _, a| {
                let open = with(|st| crate::ray::clusters::open(gpu()?, st, u(c, a, 0), u(c, a, 1), u(c, a, 2), u(c, a, 3)))?;
                Ok(c.bool(open))
            }));
            o.set(c, "rayClustersWrite", c.function(|c, _, a| {
                let chunks = elements::<f32>(c, arg(a, 2), TypedArrayType::Float32).ok_or("rayClustersWrite: expected a Float32Array")?;
                let errors = elements::<f32>(c, arg(a, 3), TypedArrayType::Float32).ok_or("rayClustersWrite: expected a Float32Array")?;
                let done = with(|st| Ok::<_, String>(crate::ray::clusters::write(gpu()?, st, u(c, a, 0), u(c, a, 1), chunks, errors, num(c, a, 4) as f32)))?;
                Ok(c.bool(done))
            }));
            o.set(c, "rayClustersDiscard", c.function(|c, _, a| {
                with(|st| crate::ray::clusters::discard(st, u(c, a, 0), u(c, a, 1), u(c, a, 2)));
                Ok(args::undef(c))
            }));
            o.set(c, "rayClustersBuild", c.function(|c, _, a| {
                let view = elements::<f32>(c, arg(a, 1), TypedArrayType::Float32).and_then(|v| <[f32; crate::ray::clusters::VIEW]>::try_from(&*v).ok());
                let n = u(c, a, 3) as usize * crate::ray::clusters::ROW;
                let rows = ids(c, arg(a, 2), n);
                let Some(view) = view.filter(|_| rows.len() == n) else { return Err("rayClustersBuild: truncated".into()) };
                let stats = with(|st| crate::ray::clusters::build(gpu()?, st, u(c, a, 0), view, &rows))?;
                Ok(stats.map_or_else(|| args::undef(c), |s| c.array(&s.map(|v| c.num(v)))))
            }));
        }
        o.set(
            c,
            "buildRayScene",
            c.function(|c, _, a| {
                let start = STATE.with(|s| s.borrow().stats.bridge.is_some().then(Instant::now));
                let g = gpu()?;
                let id = u(c, a, 0);
                let n = u(c, a, 2) as usize;
                let count = u(c, a, 6) as usize;
                if count > crate::ray::MAX_INSTANCES {
                    return Err("buildRayScene: too many retained batches".into());
                }
                if n != 0 || count == 0 {
                    crate::ray::validate_len(n)?;
                }
                let batches = if count != 0 {
                    ids(c, arg(a, 5), count)
                } else {
                    Vec::new()
                };
                if batches.len() != count {
                    return Err("buildRayScene: truncated retained batches".into());
                }
                let words = if n != 0 {
                    ids(c, arg(a, 1), n)
                } else {
                    Vec::new()
                };
                if words.len() != n {
                    return Err("buildRayScene: truncated instance data".into());
                }
                let len = u(c, a, 4) as usize;
                if len > (1 << 24) {
                    return Err("buildRayScene: section data too large".into());
                }
                let sections = if len != 0 {
                    ids(c, arg(a, 3), len)
                } else {
                    Vec::new()
                };
                if sections.len() != len {
                    return Err("buildRayScene: truncated section data".into());
                }
                let built = with(|st| {
                    let Some(start) = start else {
                        return crate::ray::build(g, st, id, words, sections, batches);
                    };
                    let read = start.elapsed().as_nanos() as u64;
                    let writes = st.stats.write_ns;
                    let result = crate::ray::build(g, st, id, words, sections, batches);
                    if let Some(b) = &mut st.stats.bridge {
                        b.ray_bytes += (n + len + count) as u64 * 4;
                        b.ray_batch_bytes += count as u64 * 4;
                        if let Ok(stats) = &result {
                            b.ray_retained_updates += stats.retained_updates as u64;
                        }
                        b.ray_section_bytes += len as u64 * 4;
                        b.ray_read_ns += read;
                        b.ray_work_ns += start.elapsed().as_nanos() as u64 - read;
                        b.ray_staging_ns += st.stats.write_ns - writes;
                    }
                    result
                })?;
                Ok(c.array(&[
                    c.num(built.commands as f64),
                    c.num(built.refits as f64),
                    c.num(built.live as f64),
                    c.num(built.quality_rebuilds as f64),
                    c.num(built.retained_updates as f64),
                ]))
            }),
        );
    }
    let fns: &[(&str, F)] = &[
        ("info", info),
        ("memoryAvailable", memory_available),
        ("preferredFormat", preferred_format),
        ("createBuffer", create_buffer),
        ("bufferDestroy", buffer_destroy),
        ("mapAsync", map_async),
        ("getMappedRange", get_mapped_range),
        ("unmap", unmap),
        ("poll", poll),
        ("workDone", work_done),
        ("createTexture", create_texture),
        ("textureDestroy", texture_destroy),
        ("createView", create_view),
        ("createSampler", create_sampler),
        ("createShaderModule", create_shader_module),
        ("shaderInfo", shader_info),
        ("createBindGroupLayout", create_bind_group_layout),
        ("createPipelineLayout", create_pipeline_layout),
        ("createBindGroup", create_bind_group),
        ("createRenderPipeline", create_render_pipeline),
        ("queuePipeline", queue_pipeline),
        ("queueShaderModule", queue_shader_module),
        ("createComputePipeline", create_compute_pipeline),
        ("getBindGroupLayout", get_bind_group_layout),
        ("createQuerySet", create_query_set),
        ("querySetDestroy", query_set_destroy),
        ("createRenderBundleEncoder", create_render_bundle_encoder),
        ("finishBundle", finish_bundle),
        ("submit", submit),
        ("writeTexture", write_texture),
        ("copyExternal", copy_external),
        ("pushErrorScope", push_error_scope),
        ("popErrorScope", pop_error_scope),
        ("takeErrors", take_errors),
        ("memoryReport", memory_report),
        ("reportError", report_error),
        ("release", release),
        ("canvasCreate", canvas_create),
        ("windowCanvas", window_canvas),
        ("windowInfo", window_info),
        ("canvasResize", canvas_resize),
        ("canvasConfigure", canvas_configure),
        ("canvasUnconfigure", canvas_unconfigure),
        ("canvasRead", canvas_read),
        ("canvasRelease", canvas_release),
        #[cfg(feature = "ray-query")]
        ("worldCommitFrame", world_commit_frame),
        #[cfg(feature = "ray-query")]
        ("worldDiscardBindings", world_discard_bindings),
        #[cfg(feature = "ray-query")]
        ("worldBindSlots", world_bind_slots),
        #[cfg(feature = "ray-query")]
        ("worldRebindSlots", world_rebind_slots),
        #[cfg(feature = "ray-query")]
        ("worldWritten", world_written),
        ("worldUpsertMesh", world_upsert_mesh),
        ("worldRemoveMesh", world_remove_mesh),
        ("worldUpsertMaterial", world_upsert_material),
        ("worldRemoveMaterial", world_remove_material),
        ("worldUpsertPrimitive", world_upsert_primitive),
        ("worldRemovePrimitive", world_remove_primitive),
        ("stats", stats),
    ];
    let trace = rt::call_trace();
    let bind = |name: &'static str, f: F| {
        let value = if let Some(trace) = trace {
            c.function(move |c, _this, a| {
                trace(name);
                let result = f(c, a);
                trace("");
                result
            })
        } else {
            c.function(move |c, _this, a| f(c, a))
        };
        o.set(c, name, value);
    };
    for &(name, f) in fns {
        bind(name, f);
    }
    #[cfg(feature = "v8")]
    {
        let bind_fast = |name: &'static str, f: F, overloads: &'static [jsc::v8::fast_api::CFunction]| {
            if trace.is_some() {
                bind(name, f);
            } else {
                o.set(c, name, c.fast_function(move |c, _this, a| f(c, a), overloads));
            }
        };
        bind_fast("writeBuffer", write_buffer, fast::WRITE_BUFFER);
        bind_fast("writeBuffers", write_buffers, fast::WRITE_BUFFERS);
        bind_fast("writeBuffersSubmitOne", write_buffers_submit_one, fast::WRITE_BUFFERS_SUBMIT_ONE);
        bind_fast("finish", finish, fast::FINISH);
        bind_fast("submitOne", submit_one, fast::SUBMIT_ONE);
        bind_fast("canvasTexture", canvas_texture, fast::CANVAS_TEXTURE);
        bind_fast("createDefaultView", create_default_view, fast::CREATE_DEFAULT_VIEW);
        bind_fast(
            "worldBeginFrame",
            world_begin_frame,
            fast::WORLD_BEGIN_FRAME,
        );
        bind_fast(
            "worldSyncInstanced",
            world_sync_instanced,
            fast::WORLD_SYNC_INSTANCED,
        );
    }
    #[cfg(not(feature = "v8"))]
    {
        bind("writeBuffer", write_buffer);
        bind("writeBuffers", write_buffers);
        bind("writeBuffersSubmitOne", write_buffers_submit_one);
        bind("finish", finish);
        bind("submitOne", submit_one);
        bind("canvasTexture", canvas_texture);
        bind("createDefaultView", create_default_view);
        bind("worldBeginFrame", world_begin_frame);
        bind("worldSyncInstanced", world_sync_instanced);
    }
}

#[cfg(feature = "v8")]
mod fast {
    use super::*;
    use jsc::v8::fast_api::{CFunction, CFunctionInfo, Int64Representation, Type};

    pub const WRITE_BUFFER: &[CFunction] = &[CFunction::new(
        write_buffer_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::Uint64.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::Int64.as_info(),
            ],
            Int64Representation::Number,
        ),
    )];

    pub const WRITE_BUFFERS: &[CFunction] = &[CFunction::new(
        write_buffers_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[
                Type::V8Value.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
            ],
            Int64Representation::Number,
        ),
    )];

    pub const WRITE_BUFFERS_SUBMIT_ONE: &[CFunction] = &[CFunction::new(
        write_buffers_submit_one_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[
                Type::V8Value.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::Uint32.as_info(),
            ],
            Int64Representation::Number,
        ),
    )];

    pub const FINISH: &[CFunction] = &[CFunction::new(
        finish_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[
                Type::V8Value.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
            ],
            Int64Representation::Number,
        ),
    )];

    pub const SUBMIT_ONE: &[CFunction] = &[CFunction::new(
        submit_one_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[Type::V8Value.as_info(), Type::Uint32.as_info()],
            Int64Representation::Number,
        ),
    )];

    pub const CANVAS_TEXTURE: &[CFunction] = &[CFunction::new(
        canvas_texture_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[Type::V8Value.as_info(), Type::Uint32.as_info()],
            Int64Representation::Number,
        ),
    )];

    pub const CREATE_DEFAULT_VIEW: &[CFunction] = &[CFunction::new(
        create_default_view_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[Type::V8Value.as_info(), Type::Uint32.as_info()],
            Int64Representation::Number,
        ),
    )];

    pub const WORLD_BEGIN_FRAME: &[CFunction] = &[CFunction::new(
        world_begin_frame_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[Type::V8Value.as_info(), Type::Uint32.as_info()],
            Int64Representation::Number,
        ),
    )];

    pub const WORLD_SYNC_INSTANCED: &[CFunction] = &[CFunction::new(
        world_sync_instanced_fast as _,
        &CFunctionInfo::new(
            Type::Uint32.as_info(),
            &[
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::Uint32.as_info(),
                Type::V8Value.as_info(),
                Type::V8Value.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
                Type::V8Value.as_info(),
                Type::Uint32.as_info(),
            ],
            Int64Representation::Number,
        ),
    )];
}

// ------------------------------------------------------------------------------------- adapter

fn info(c: Ctx, _a: &[Value]) -> NativeResult {
    let Some(g) = gpu::get() else { return Ok(c.null()) };
    let l = g.device.limits();
    let ai = g.adapter.get_info();
    let vendor = match ai.vendor {
        0x5143 => "qualcomm".to_owned(), 0x13b5 => "arm".to_owned(),
        0x106b => "apple".to_owned(), 0x10de => "nvidia".to_owned(),
        0x1002 => "amd".to_owned(), 0x8086 => "intel".to_owned(),
        0 if ai.backend == wgpu::Backend::Metal => "apple".to_owned(),
        id => format!("0x{id:04x}"),
    };
    let architecture = format!("{:?}", ai.backend).to_ascii_lowercase();
    let limits = serde_json::json!({
        "maxTextureDimension1D": l.max_texture_dimension_1d,
        "maxTextureDimension2D": l.max_texture_dimension_2d,
        "maxTextureDimension3D": l.max_texture_dimension_3d,
        "maxTextureArrayLayers": l.max_texture_array_layers,
        "maxBindGroups": l.max_bind_groups,
        "maxBindGroupsPlusVertexBuffers": l.max_bind_groups + l.max_vertex_buffers,
        "maxBindingsPerBindGroup": l.max_bindings_per_bind_group,
        "maxDynamicUniformBuffersPerPipelineLayout": l.max_dynamic_uniform_buffers_per_pipeline_layout,
        "maxDynamicStorageBuffersPerPipelineLayout": l.max_dynamic_storage_buffers_per_pipeline_layout,
        "maxSampledTexturesPerShaderStage": l.max_sampled_textures_per_shader_stage,
        "maxSamplersPerShaderStage": l.max_samplers_per_shader_stage,
        "maxStorageBuffersPerShaderStage": l.max_storage_buffers_per_shader_stage,
        "maxStorageBuffersInVertexStage": l.max_storage_buffers_in_vertex_stage,
        "maxStorageBuffersInFragmentStage": l.max_storage_buffers_in_fragment_stage,
        "maxStorageTexturesPerShaderStage": l.max_storage_textures_per_shader_stage,
        "maxStorageTexturesInVertexStage": l.max_storage_textures_in_vertex_stage,
        "maxStorageTexturesInFragmentStage": l.max_storage_textures_in_fragment_stage,
        "maxUniformBuffersPerShaderStage": l.max_uniform_buffers_per_shader_stage,
        "maxUniformBufferBindingSize": l.max_uniform_buffer_binding_size,
        "maxStorageBufferBindingSize": l.max_storage_buffer_binding_size,
        "minUniformBufferOffsetAlignment": l.min_uniform_buffer_offset_alignment,
        "minStorageBufferOffsetAlignment": l.min_storage_buffer_offset_alignment,
        "maxVertexBuffers": l.max_vertex_buffers,
        "maxBufferSize": l.max_buffer_size,
        "maxVertexAttributes": l.max_vertex_attributes,
        "maxVertexBufferArrayStride": l.max_vertex_buffer_array_stride,
        "maxInterStageShaderVariables": l.max_inter_stage_shader_variables,
        "maxColorAttachments": l.max_color_attachments,
        "maxColorAttachmentBytesPerSample": l.max_color_attachment_bytes_per_sample,
        "maxComputeWorkgroupStorageSize": l.max_compute_workgroup_storage_size,
        "maxComputeInvocationsPerWorkgroup": l.max_compute_invocations_per_workgroup,
        "maxComputeWorkgroupSizeX": l.max_compute_workgroup_size_x,
        "maxComputeWorkgroupSizeY": l.max_compute_workgroup_size_y,
        "maxComputeWorkgroupSizeZ": l.max_compute_workgroup_size_z,
        "maxComputeWorkgroupsPerDimension": l.max_compute_workgroups_per_dimension,
        "maxBlasGeometryCount": l.max_blas_geometry_count,
        "maxBlasPrimitiveCount": l.max_blas_primitive_count,
        "maxBuffersAndAccelerationStructuresPerShaderStage": l.max_buffers_and_acceleration_structures_per_shader_stage,
    });
    let out = serde_json::json!({
        "features": g.js_features,
        "limits": limits,
        "info": { "vendor": vendor, "architecture": architecture, "device": ai.name, "description": ai.name,
            "isFallbackAdapter": ai.device_type == wgpu::DeviceType::Cpu },
    });
    Ok(c.str(&out.to_string()))
}

/// Bytes the GPU still takes before it has to move something out, or null.
fn memory_available(c: Ctx, _a: &[Value]) -> NativeResult {
    Ok(crate::memory::available().map_or(c.null(), |n| c.num(n as f64)))
}

/// The host target's format when it is a valid canvas format, else bgra8unorm.
fn preferred_format(c: Ctx, _a: &[Value]) -> NativeResult {
    let f = WINDOW.with(|w| w.borrow().format());
    let name = match f {
        Some(wgpu::TextureFormat::Rgba8Unorm) => "rgba8unorm",
        Some(wgpu::TextureFormat::Rgba16Float) => "rgba16float",
        _ => "bgra8unorm",
    };
    Ok(c.str(name))
}

// ------------------------------------------------------------------------------------- buffers

/// createBuffer(size, usage, mappedAtCreation, label) → id. Throws RangeError text for an
/// unaligned mappedAtCreation size (the JS layer rethrows it as RangeError).
fn create_buffer(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let size = u64a(c, a, 0);
    let usage = wgpu::BufferUsages::from(wgpu::wgt::BufferUsagesWebGPU::from_bits_retain(u(c, a, 1)));
    #[cfg(feature = "ray-query")]
    let usage = if usage.intersects(wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::INDEX)
        && g.device.features().contains(crate::ray::FEATURES)
    {
        usage | wgpu::BufferUsages::BLAS_INPUT
    } else {
        usage
    };
    let mapped = args::truthy(c, arg(a, 2));
    if mapped && size % 4 != 0 {
        return Err("RangeError: mappedAtCreation buffers need a size that is a multiple of 4".into());
    }
    let label = if is_missing(c, a, 3) { None } else { Some(string(c, a, 3)) };
    // A creation error must not leave wgpu believing an invalid buffer is mapped (reading its
    // mapped range would panic): capture, then re-report to the page.
    let (buf, err) = gpu::capture(|| g.device.create_buffer(&wgpu::BufferDescriptor { label: label.as_deref(), size, usage, mapped_at_creation: mapped }));
    let ok = err.is_none();
    if let Some(e) = err {
        gpu::validation(e);
    }
    let map = if mapped && ok { MapState::Mapped } else { MapState::Unmapped };
    let id = with(|st| {
        let id = st.slab.insert(Res::Buffer(BufferRes { buf, size, usage, map, map_range: 0..size, map_write: mapped, map_token: 0.0, destroyed: !ok, arguments: Arguments::of(usage, size) }));
        st.history.forget(id);
        id
    });
    Ok(id_val(c, id))
}

fn buffer_destroy(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let id = u(c, a, 0);
    with(|st| {
        st.history.forget(id);
        let Ok(b) = st.slab.buffer_mut(id) else { return };
        let mapped = b.map != MapState::Unmapped && !b.destroyed;
        b.map = MapState::Unmapped;
        b.destroyed = true;
        let buf = b.buf.clone();
        let Err(doomed) = replay::doom(st, id, replay::Doomed::Buffer(buf, mapped)) else { return };
        // A material change can retire hundreds of old uniform buffers
        // interleaved with writes to their replacements. An unrelated
        // staged write cannot observe this destroy. Preserve every real
        // queue boundary, including previously encoded draws, uploads and
        // writes to this buffer. Bound the scan for very large batches.
        if !st.tuned || st.replay.pending() || st.pending_uploads || st.frame.is_some() || !st.finished.is_empty()
            || st.writes.ops.len() > 1024 || st.writes.ops.iter().any(|op| op.0 == id)
        {
            flush_writes_now(st, g.as_ref());
        }
        doomed.destroy();
    });
    Ok(args::undef(c))
}

/// mapAsync(id, mode, offset, size|-1) → token (> 0), or 0 after a validation error.
fn map_async(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let (id, mode, off) = (u(c, a, 0), u(c, a, 1), u64a(c, a, 2));
    let size = opt_u64(c, a, 3);
    let tok = token();
    let r = with(|st| -> Result<(), String> {
        let b = st.slab.buffer_mut(id)?;
        if b.map != MapState::Unmapped {
            return Err("mapAsync: the buffer is already mapped or has a pending map".into());
        }
        if b.destroyed {
            return Err("mapAsync: the buffer is destroyed".into());
        }
        let end = match size {
            Some(s) => off.checked_add(s).ok_or("mapAsync: range overflows")?,
            None => b.size.max(off),
        };
        let (m, need) = match mode {
            1 => (wgpu::MapMode::Read, wgpu::BufferUsages::MAP_READ),
            2 => (wgpu::MapMode::Write, wgpu::BufferUsages::MAP_WRITE),
            _ => return Err(format!("mapAsync: mode must be READ or WRITE, got {mode}")),
        };
        if !b.usage.contains(need) {
            return Err("mapAsync: the buffer's usage does not allow this map mode".into());
        }
        if off % 8 != 0 || (end - off) % 4 != 0 || end > b.size {
            return Err(format!("mapAsync: invalid range [{off}, {end}) for a buffer of size {}", b.size));
        }
        b.map = MapState::Pending;
        b.map_range = off..end;
        b.map_write = mode == 2;
        b.map_token = tok;
        let buffer = b.buf.clone();
        completions::completion(tok, id).after_submit(st, g.as_ref(), move |_, done| {
            if end == off {
                done.finish(0);
            } else {
                buffer.slice(off..end).map_async(m, move |r| done.finish(u32::from(r.is_err())));
            }
        });
        Ok(())
    });
    match r {
        Ok(()) => Ok(args::num_val(c, tok)),
        Err(e) => {
            gpu::validation(e);
            Ok(args::num_val(c, 0.0))
        }
    }
}

/// poll() → [token, status, token, status, …] (status 0 ok, 1 failed) or null. Settles the
/// map state of buffers whose mapAsync completed. A pipeline status is a
/// tuple [pipeline id, error | null, reason] consumed only by new adapters.
/// That of an error scope is null or [kind, message], as from popErrorScope.
fn poll(c: Ctx, _a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let _ = g.device.poll(wgpu::PollType::Poll);
    let events = completions::take();
    let mut out = Vec::with_capacity(events.len() * 2);
    with(|st| {
        st.settle_pipelines();
        if let Some(compiler) = &st.compiler {
            for done in compiler.take() {
                if done.shader {
                    st.stats.async_shaders += 1;
                    st.stats.async_shader_ns += done.elapsed_ns;
                } else {
                    st.stats.async_pipelines += 1;
                    st.stats.async_pipeline_ns += done.elapsed_ns;
                }
                out.push(args::num_val(c, done.token));
                out.push(match done.result {
                    Ok(p) => c.array(&[id_val(c, st.slab.insert(p.resource())), c.null()]),
                    Err((msg, reason)) => c.array(&[id_val(c, 0), c.str(&msg), c.str(reason)]),
                });
            }
        }
        for &(tok, status, id) in &events {
            if id == 0 {
                continue;
            }
            if let Ok(b) = st.slab.buffer_mut(id) {
                if b.map == MapState::Pending && b.map_token == tok {
                    if status == 0 {
                        b.map = MapState::Mapped;
                    } else {
                        b.map = MapState::Unmapped;
                        gpu::quietly(|| b.buf.unmap());
                    }
                }
            }
        }
    });
    for (token, error) in gpu::take_settled() {
        out.push(args::num_val(c, token));
        out.push(scope_error(c, error));
    }
    for (t, s, _) in events {
        out.push(args::num_val(c, t));
        out.push(args::int_val(c, s as i32));
    }
    Ok(if out.is_empty() { c.null() } else { c.array(&out) })
}

fn work_done(c: Ctx, _a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let tok = token();
    with(|st| completions::completion(tok, 0).after_submit(st, g.as_ref(), |queue, done| {
        queue.on_submitted_work_done(move || done.finish(0));
    }));
    Ok(args::num_val(c, tok))
}

/// getMappedRange(id, offset, size|-1) → Uint8Array with a copy of the mapped bytes.
fn get_mapped_range(c: Ctx, a: &[Value]) -> NativeResult {
    let (id, off) = (u(c, a, 0), u64a(c, a, 1));
    let size = opt_u64(c, a, 2);
    let bytes = with(|st| -> Result<Vec<u8>, String> {
        let b = st.slab.buffer(id)?;
        if b.map != MapState::Mapped {
            return Err("OperationError: the buffer is not mapped".into());
        }
        let end = match size {
            Some(s) => off.checked_add(s).ok_or("OperationError: range overflows")?,
            None => b.map_range.end.max(off),
        };
        if off % 8 != 0 || (end - off) % 4 != 0 || off < b.map_range.start || end > b.map_range.end {
            return Err(format!("OperationError: getMappedRange [{off}, {end}) is outside the mapped range or unaligned"));
        }
        if end == off || b.destroyed {
            return Ok(vec![0; (end - off) as usize]);
        }
        Ok(b.buf.slice(off..end).get_mapped_range().map_err(|e| format!("OperationError: {e}"))?.to_vec())
    })?;
    Ok(c.typed_array(TypedArrayType::Uint8, bytes.len(), &bytes))
}

/// unmap(id, [offset, Uint8Array, …] | null): writes back the page's views of a write mapping.
fn unmap(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    // gather (offset, bytes) before touching the slab (reading arrays calls into JSC)
    let mut writes: Vec<(u64, Vec<u8>)> = Vec::new();
    if !is_missing(c, a, 1) {
        let list = arg(a, 1);
        let n = list.len(c);
        for i in 0..n / 2 {
            let off = list.at(c, i * 2).to_num(c).max(0.0) as u64;
            let v = list.at(c, i * 2 + 1);
            if let Some(b) = args::with_buffer_or_view_bytes(c, v, |b| b.to_vec()) {
                writes.push((off, b));
            }
        }
    }
    with(|st| {
        // Cancellation must not overtake registration on the render thread.
        if st.replay.pending() && st.slab.buffer(id).is_ok_and(|b| b.map == MapState::Pending) {
            replay::flush(st);
        }
        let Ok(b) = st.slab.buffer_mut(id) else { return };
        match b.map {
            MapState::Unmapped => {}
            MapState::Pending => {
                b.map = MapState::Unmapped;
                gpu::quietly(|| b.buf.unmap());
            }
            MapState::Mapped => {
                if b.map_write && !b.destroyed {
                    for (off, data) in &writes {
                        let end = off + data.len() as u64;
                        if data.is_empty() || *off < b.map_range.start || end > b.map_range.end {
                            continue;
                        }
                        match b.buf.slice(*off..end).get_mapped_range_mut() {
                            Ok(mut range) => {
                                range.copy_from_slice(data);
                                if let Some(known) = &b.arguments {
                                    known.write(*off, data);
                                }
                            }
                            Err(e) => gpu::validation(format!("unmap: {e}")),
                        }
                    }
                }
                b.map = MapState::Unmapped;
                if !b.destroyed {
                    b.buf.unmap();
                }
            }
        }
    });
    Ok(args::undef(c))
}

fn write_buffer_core(
    id: u32,
    dst: u64,
    bytes: &[u8],
    src_off: usize,
    requested: Option<usize>,
) -> u32 {
    crate::pace::check();
    let size = requested.unwrap_or_else(|| bytes.len().saturating_sub(src_off));
    if src_off > bytes.len() || size > bytes.len() - src_off {
        return 2;
    }
    let src = &bytes[src_off..src_off + size];
    with(|st| {
        #[cfg(feature = "ray-query")]
        let t0 = st.stats.bridge.is_some().then(Instant::now);
        let err = match st.slab.buffer(id) {
            Err(e) => Some(e),
            Ok(b) if b.destroyed => Some("writeBuffer: the buffer is destroyed".into()),
            Ok(b) if b.map != MapState::Unmapped => Some("writeBuffer: the buffer is mapped".into()),
            Ok(b) if !b.usage.contains(wgpu::BufferUsages::COPY_DST) => Some("writeBuffer: the buffer lacks COPY_DST usage".into()),
            Ok(b) if dst % 4 != 0 || size % 4 != 0 || dst.checked_add(size as u64).is_none_or(|end| end > b.size) =>
                Some(format!("writeBuffer: invalid range [{dst}, {}) for a buffer of size {}", dst.saturating_add(size as u64), b.size)),
            Ok(_) => None,
        };
        if let Some(e) = err {
            gpu::validation(e);
            return;
        }
        if size == 0 {
            return;
        }
        let cacheable = st.tuned && !st.threaded;
        // A native renderer holding a buffer clone can write outside this binding.
        #[cfg(feature = "native-raster")]
        let cacheable = cacheable && st.slab.raster_access(id).is_none();
        let dirty = if cacheable {
            let b = st.slab.buffer(id).expect("validated buffer");
            st.history.update(id, b.usage, b.size, dst, src)
        } else {
            0..size
        };
        if !dirty.is_empty() {
            st.writes.push(id, dst + dirty.start as u64, &src[dirty], st.tuned);
        }
        st.stats.writes += 1;
        st.stats.write_bytes += size as u64;
        #[cfg(feature = "ray-query")]
        if let Some(t0) = t0 {
            let elapsed = t0.elapsed().as_nanos() as u64;
            st.stats.write_ns += elapsed;
            if let Some(b) = &mut st.stats.bridge {
                b.write_capture_ns += elapsed;
            }
        }
    });
    0
}

/// writeBuffer(id, bufferOffset, data, dataByteOffset, byteSize|-1)
fn write_buffer(c: Ctx, a: &[Value]) -> NativeResult {
    let (id, dst) = (u(c, a, 0), u64a(c, a, 1));
    let data = arg(a, 2);
    let src_off = u64a(c, a, 3) as usize;
    let requested = opt_u64(c, a, 4).map(|s| s as usize);
    let code = args::with_buffer_or_view_bytes(c, data, |bytes| {
        write_buffer_core(id, dst, bytes, src_off, requested)
    })
    .unwrap_or(1);
    match code {
        0 => Ok(args::int_val(c, 0)),
        1 => Err("TypeError: writeBuffer data must be an ArrayBuffer or ArrayBufferView".into()),
        _ => Err("OperationError: writeBuffer data range is out of bounds".into()),
    }
}

#[cfg(feature = "v8")]
extern "C" fn write_buffer_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    id: u32,
    dst: u64,
    data: jsc::v8::Local<jsc::v8::Value>,
    src_off: u32,
    req_size: i64,
) -> u32 {
    let mut stack = [0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
    let Some(bytes) = jsc::view_bytes_stack(data, &mut stack) else {
        return 1;
    };
    let requested = if req_size >= 0 { Some(req_size as usize) } else { None };
    write_buffer_core(id, dst, bytes, src_off as usize, requested)
}

fn write_buffers_core(
    meta_bytes: &[u8],
    op_count: u32,
    data_bytes: &[u8],
    data_len: u32,
) -> u32 {
    crate::pace::check();
    let op_count = op_count as usize;
    let data_len = data_len as usize;
    let Some(meta_need) = op_count.checked_mul(12) else {
        return 2;
    };
    if meta_need > meta_bytes.len() || data_len > data_bytes.len() {
        return 2;
    }
    if op_count == 0 {
        return 0;
    }
    with(|st| {
        #[cfg(feature = "ray-query")]
        let t0 = st.stats.bridge.is_some().then(Instant::now);
        st.writes.staging.reserve(data_len);
        st.writes.ops.reserve(op_count);
        let tuned = st.tuned && !st.threaded;
        let mut cursor = 0usize;
        let mut ok_ops = 0u64;
        let mut total_bytes = 0u64;
        let mut rc = 0u32;
        for chunk in meta_bytes[..meta_need].chunks_exact(12) {
            let id = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let dst = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]) as u64;
            let byte_size = u32::from_le_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);
            let size = byte_size as usize;
            let Some(end) = cursor.checked_add(size) else {
                rc = 2;
                break;
            };
            if end > data_len {
                rc = 2;
                break;
            }
            let src = &data_bytes[cursor..end];
            cursor = end;
            let err = match st.slab.buffer(id) {
                Err(e) => Some(e),
                Ok(b) if b.destroyed => Some("writeBuffer: the buffer is destroyed".into()),
                Ok(b) if b.map != MapState::Unmapped => Some("writeBuffer: the buffer is mapped".into()),
                Ok(b) if !b.usage.contains(wgpu::BufferUsages::COPY_DST) => Some("writeBuffer: the buffer lacks COPY_DST usage".into()),
                Ok(b) if dst % 4 != 0 || size % 4 != 0 || dst.checked_add(size as u64).is_none_or(|e| e > b.size) =>
                    Some(format!("writeBuffer: invalid range [{dst}, {}) for a buffer of size {}", dst.saturating_add(size as u64), b.size)),
                Ok(_) => None,
            };
            if let Some(e) = err {
                gpu::validation(e);
                rc = 2;
                continue;
            }
            if size == 0 {
                continue;
            }
            if tuned {
                #[cfg(feature = "native-raster")]
                let cacheable = st.slab.raster_access(id).is_none();
                #[cfg(not(feature = "native-raster"))]
                let cacheable = true;
                let dirty = if cacheable {
                    let b = st.slab.buffer(id).expect("validated buffer");
                    st.history.update(id, b.usage, b.size, dst, src)
                } else {
                    0..size
                };
                if !dirty.is_empty() {
                    st.writes.push(id, dst + dirty.start as u64, &src[dirty], true);
                }
            } else {
                let start = st.writes.staging.len() as u32;
                st.writes.staging.extend_from_slice(src);
                st.writes.ops.push((id, dst, start, byte_size));
            }
            ok_ops += 1;
            total_bytes += size as u64;
        }
        st.stats.writes += ok_ops;
        st.stats.write_bytes += total_bytes;
        #[cfg(feature = "ray-query")]
        if let Some(t0) = t0 {
            let elapsed = t0.elapsed().as_nanos() as u64;
            st.stats.write_ns += elapsed;
            if let Some(b) = &mut st.stats.bridge {
                b.write_capture_ns += elapsed;
            }
        }
        rc
    })
}

/// writeBuffers(meta: Uint32Array, opCount, data: Uint8Array, byteLen) → 0 ok, 1 bad view, 2 bad bounds/buffer
fn write_buffers(c: Ctx, a: &[Value]) -> NativeResult {
    let op_count = u(c, a, 1);
    let data_len = u(c, a, 3);
    let code = args::with_view_bytes(c, arg(a, 0), |meta| {
        args::with_view_bytes(c, arg(a, 2), |data| {
            write_buffers_core(meta, op_count, data, data_len)
        })
    })
    .flatten()
    .unwrap_or(1);
    Ok(args::int_val(c, code as i32))
}

#[cfg(feature = "v8")]
extern "C" fn write_buffers_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    meta: jsc::v8::Local<jsc::v8::Value>,
    op_count: u32,
    data: jsc::v8::Local<jsc::v8::Value>,
    data_len: u32,
) -> u32 {
    let mut meta_stack = [0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
    let mut data_stack = [0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
    let (Some(meta_bytes), Some(data_bytes)) = (
        jsc::view_bytes_stack(meta, &mut meta_stack),
        jsc::view_bytes_stack(data, &mut data_stack),
    ) else {
        return 1;
    };
    write_buffers_core(meta_bytes, op_count, data_bytes, data_len)
}

/// writeBuffersSubmitOne(meta, opCount, data, byteLen, cbId) → has_uncaptured
fn write_buffers_submit_one(c: Ctx, a: &[Value]) -> NativeResult {
    let _ = gpu()?;
    let op_count = u(c, a, 1);
    let data_len = u(c, a, 3);
    let cb_id = u(c, a, 4);
    let ok = args::with_view_bytes(c, arg(a, 0), |meta| {
        args::with_view_bytes(c, arg(a, 2), |data| {
            let _ = write_buffers_core(meta, op_count, data, data_len);
            true
        })
    })
    .flatten()
    .unwrap_or(false);
    if !ok {
        gpu::validation("writeBuffersSubmitOne: expected TypedArray arguments");
    }
    Ok(args::int_val(c, submit_one_core(cb_id) as i32))
}

#[cfg(feature = "v8")]
extern "C" fn write_buffers_submit_one_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    meta: jsc::v8::Local<jsc::v8::Value>,
    op_count: u32,
    data: jsc::v8::Local<jsc::v8::Value>,
    data_len: u32,
    cb_id: u32,
) -> u32 {
    let mut meta_stack = [0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
    let mut data_stack = [0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
    if let (Some(meta_bytes), Some(data_bytes)) = (
        jsc::view_bytes_stack(meta, &mut meta_stack),
        jsc::view_bytes_stack(data, &mut data_stack),
    ) {
        let _ = write_buffers_core(meta_bytes, op_count, data_bytes, data_len);
    } else {
        gpu::validation("writeBuffersSubmitOne: expected TypedArray arguments");
    }
    submit_one_core(cb_id)
}

// ------------------------------------------------------------------------------------- textures

fn create_texture(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let spec = desc::texture(&json(c, a, 0)?)?;
    let tex = g.device.create_texture(&spec.desc());
    let id = with(|st| {
        st.slab.insert(Res::Texture(TextureRes { tex, format: spec.format, size: spec.size, mips: spec.mips, samples: spec.samples, dimension: spec.dimension, usage: spec.usage, canvas: false }))
    });
    Ok(id_val(c, id))
}

fn texture_destroy(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    if with(|st| {
        st.canvases
            .get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| cv.deferred && cv.current == id)
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return Ok(args::undef(c));
        }
    }
    with(|st| {
        if let Some(g) = gpu::get() {
            // canvas textures belong to the canvas (the host's target must stay usable)
            if let Some(tex) = st.slab.texture(id).ok().filter(|t| !t.canvas).map(|t| t.tex.clone())
                && replay::doom(st, id, replay::Doomed::Texture(tex)).is_ok()
            {
                #[cfg(feature = "native-raster")]
                st.slab.mark_raster(id, crate::res::RasterAccess::Destroyed);
                return;
            }
            flush_writes_now(st, g.as_ref());
        }
        if let Ok(t) = st.slab.texture(id) {
            if !t.canvas {
                crate::reclaim::texture(&t.tex);
                t.tex.destroy();
                #[cfg(feature = "native-raster")]
                st.slab.mark_raster(id, crate::res::RasterAccess::Destroyed);
                if let Some(g) = gpu::get() {
                    crate::reclaim::arm(&g.queue);
                }
            }
        }
    });
    Ok(args::undef(c))
}

fn create_default_view_core(tex: u32) -> u32 {
    let r = with(|st| -> Result<u32, String> {
        if matches!(st.slab.get(tex), Some(Res::DeferredCanvas)) {
            let id = st.slab.insert(Res::DeferredCanvasView { texture: tex, desc: None });
            if let Some(Some(cv)) = st.canvases.get_mut(st.window_canvas as usize) {
                if cv.current == tex {
                    cv.direct_views.push(id);
                }
            }
            return Ok(id);
        }
        let t = st.slab.texture(tex)?;
        let view = t.tex.create_view(&wgpu::TextureViewDescriptor::default());
        let canvas = t.canvas;
        let format = t.format;
        let id = st.slab.insert(Res::View(ViewRes { view, texture: tex, base_mip: 0, format }));
        if canvas {
            if let Some(Some(cv)) = st.canvases.get_mut(st.window_canvas as usize) {
                if cv.current == tex && cv.owned.is_none() {
                    cv.direct_views.push(id);
                }
            }
        }
        Ok(id)
    });
    match r {
        Ok(id) => id,
        Err(e) => {
            gpu::validation(format!("createView: {e}"));
            0
        }
    }
}

fn create_default_view(c: Ctx, a: &[Value]) -> NativeResult {
    Ok(id_val(c, create_default_view_core(u(c, a, 0))))
}

#[cfg(feature = "v8")]
extern "C" fn create_default_view_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    tex: u32,
) -> u32 {
    create_default_view_core(tex)
}

fn create_view(c: Ctx, a: &[Value]) -> NativeResult {
    let tex = u(c, a, 0);
    let spec = desc::view(&json(c, a, 1)?)?;
    let r = with(|st| -> Result<u32, String> {
        if matches!(st.slab.get(tex), Some(Res::DeferredCanvas)) {
            let id = st.slab.insert(Res::DeferredCanvasView { texture: tex, desc: Some(spec) });
            if let Some(Some(cv)) = st.canvases.get_mut(st.window_canvas as usize) {
                if cv.current == tex {
                    cv.direct_views.push(id);
                }
            }
            return Ok(id);
        }
        let t = st.slab.texture(tex)?;
        let view = t.tex.create_view(&spec.desc());
        let canvas = t.canvas;
        let format = spec.format.unwrap_or(t.format);
        let id = st.slab.insert(Res::View(ViewRes { view, texture: tex, base_mip: spec.base_mip, format }));
        if canvas {
            if let Some(Some(cv)) = st.canvases.get_mut(st.window_canvas as usize) {
                if cv.current == tex && cv.owned.is_none() {
                    cv.direct_views.push(id);
                }
            }
        }
        Ok(id)
    });
    match r {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("createView: {e}")),
    }
}

fn create_sampler(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let mut d = desc::sampler(&json(c, a, 0)?)?;
    Ok(id_val(c, with(|st| {
        let cap = if st.anisotropy_cap > 0 { st.anisotropy_cap } else if st.tuned { 2 } else { 16 };
        if d.anisotropy_clamp > cap {
            d.anisotropy_clamp = cap;
        }
        let s = g.device.create_sampler(&d);
        st.slab.insert(Res::Sampler(s))
    })))
}

// ------------------------------------------------------------------------------------- shaders

fn shader_spec(c: Ctx, a: &[Value]) -> ShaderSpec {
    let code = string(c, a, 0);
    let label = if is_missing(c, a, 1) { None } else { Some(string(c, a, 1)) };
    ShaderSpec { code, label }
}

fn create_shader_module(c: Ctx, a: &[Value]) -> NativeResult {
    let (shader, error) = shader_spec(c, a).build(&gpu()?.device);
    if let Some((e, message)) = error {
        if message.is_empty() { crate::gpu::sink_wgpu(e); }
        else { gpu::validation(format!("{e}\n{message}")); }
    }
    Ok(id_val(c, with(|st| st.slab.insert(Res::Shader(shader)))))
}

/// shaderInfo(id) → JSON [{message, type, lineNum, linePos, offset, length}]
fn shader_info(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let info = with(|st| st.slab.shader(id).map(|s| pollster::block_on(s.module.get_compilation_info())));
    let mut out = Vec::new();
    if let Ok(info) = info {
        for m in info.messages {
            let ty = match m.message_type {
                wgpu::CompilationMessageType::Error => "error",
                wgpu::CompilationMessageType::Warning => "warning",
                wgpu::CompilationMessageType::Info => "info",
            };
            let (line, pos, off, len) = m.location.map(|l| (l.line_number, l.line_position, l.offset, l.length)).unwrap_or((0, 0, 0, 0));
            out.push(serde_json::json!({"message": m.message, "type": ty, "lineNum": line, "linePos": pos, "offset": off, "length": len}));
        }
    }
    Ok(c.str(&J::Array(out).to_string()))
}

// ------------------------------------------------------------------------------------- layouts, groups, pipelines

fn create_bind_group_layout(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let j = json(c, a, 0)?;
    let entries = desc::bind_group_layout(&j)?;
    let label = j.get("label").and_then(|l| l.as_str()).map(str::to_owned);
    let l = g.device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: label.as_deref(), entries: &entries });
    Ok(id_val(c, with(|st| st.slab.insert(Res::BindGroupLayout(l)))))
}

fn create_pipeline_layout(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let ids = desc::pipeline_layout(&json(c, a, 0)?)?;
    let r = with(|st| -> Result<u32, String> {
        let layouts = ids.iter().map(|id| id.map(|id| st.slab.bind_group_layout(id)).transpose()).collect::<Result<Vec<_>, _>>()?;
        let l = g.device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &layouts, immediate_size: 0 });
        Ok(st.slab.insert(Res::PipelineLayout(l)))
    });
    match r {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("createPipelineLayout: {e}")),
    }
}

fn create_bind_group(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let spec = desc::bind_group(&json(c, a, 0)?)?;
    if with(|st| {
        st.canvases
            .get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| {
                cv.deferred
                    && spec.entries.iter().any(|(_, r)| match r {
                        desc::BgResource::Object(id) => *id == cv.current || cv.direct_views.contains(id),
                        desc::BgResource::Table(ids) => ids.iter().any(|id| cv.direct_views.contains(id)),
                        _ => false,
                    })
            })
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return invalid(c, format!("createBindGroup: {e}"));
        }
    }
    let r = with(|st| -> Result<u32, String> {
        let bg = spec.create(&g.device, &st.slab)?;
        Ok(st.slab.insert(Res::BindGroup(bg)))
    });
    match r {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("createBindGroup: {e}")),
    }
}

/// The page has its pipeline at once, and hears of what is wrong with it through the error scopes that are open now.
fn render_pipeline(c: Ctx, a: &[Value]) -> Result<Result<u32, String>, String> {
    let g = gpu()?;
    let spec = desc::render_pipeline(&json(c, a, 0)?)?;
    Ok(with(|st| -> Result<u32, String> {
        let inputs = spec.resolve(&st.slab)?;
        let label = spec.label.as_deref().map(Into::into);
        let cache = st.pipeline_cache.as_ref().or_else(|| g.cache()).cloned();
        let pipeline = st.compiler(&g).later(move |device| spec.build(device, &inputs, cache.as_ref()));
        Ok(st.slab.insert(Res::RenderPipeline(crate::res::RenderRes { pipeline, label })))
    }))
}

fn compute_pipeline(c: Ctx, a: &[Value]) -> Result<Result<u32, String>, String> {
    let g = gpu()?;
    let spec = desc::compute_pipeline(&json(c, a, 0)?)?;
    Ok(with(|st| -> Result<u32, String> {
        let inputs = spec.resolve(&st.slab)?;
        let label = spec.label.clone();
        let cache = st.pipeline_cache.as_ref().or_else(|| g.cache()).cloned();
        let pipeline = st.compiler(&g).later(move |device| spec.build(device, &inputs, cache.as_ref()));
        Ok(st.slab.insert(Res::ComputePipeline(crate::res::ComputeRes { pipeline, label })))
    }))
}

fn create_render_pipeline(c: Ctx, a: &[Value]) -> NativeResult {
    match render_pipeline(c, a)? {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("createRenderPipeline: {e}")),
    }
}

fn create_compute_pipeline(c: Ctx, a: &[Value]) -> NativeResult {
    match compute_pipeline(c, a)? {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("createComputePipeline: {e}")),
    }
}

/// Resolve resource IDs on the page and send owned inputs to the compiler.
fn queue_pipeline(c: Ctx, a: &[Value]) -> NativeResult {
    use crate::pipelines::Spec;
    let j = json(c, a, 0)?;
    let spec = if u(c, a, 1) == 1 {
        Spec::Compute(desc::compute_pipeline(&j)?)
    } else {
        Spec::Render(desc::render_pipeline(&j)?)
    };
    queue_compile(c, spec)
}

// Private ray-scene preparation. WebGPU createShaderModule keeps its
// synchronous result and error scopes, including for ordinary Three draws.
fn queue_shader_module(c: Ctx, a: &[Value]) -> NativeResult {
    queue_compile(c, crate::pipelines::Spec::Shader(shader_spec(c, a)))
}

fn queue_compile(c: Ctx, spec: crate::pipelines::Spec) -> NativeResult {
    let g = gpu()?;
    let tok = token();
    with(|st| {
        st.compiler(&g);
        let cache = st.pipeline_cache.as_ref().or_else(|| g.cache());
        match st.compiler.as_ref().unwrap().enqueue(tok, spec, &st.slab, cache) {
            Ok(()) => Ok(args::num_val(c, tok)),
            Err(error) => Ok(c.array(&[id_val(c, 0), c.str(&error), c.str("validation")])),
        }
    })
}

fn get_bind_group_layout(c: Ctx, a: &[Value]) -> NativeResult {
    let (id, index) = (u(c, a, 0), u(c, a, 1));
    let r = with(|st| -> Result<u32, String> {
        let l = match st.slab.get(id) {
            Some(Res::RenderPipeline(p)) => p.pipeline.get()?.get_bind_group_layout(index),
            Some(Res::ComputePipeline(p)) => p.pipeline.get()?.get_bind_group_layout(index),
            _ => return Err(format!("invalid pipeline id {id}")),
        };
        Ok(st.slab.insert(Res::BindGroupLayout(l)))
    });
    match r {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("getBindGroupLayout: {e}")),
    }
}

fn create_query_set(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let ty = match string(c, a, 0).as_str() {
        "occlusion" => wgpu::QueryType::Occlusion,
        "timestamp" => wgpu::QueryType::Timestamp,
        t => return Err(format!("TypeError: '{t}' is not a valid GPUQueryType")),
    };
    let count = u(c, a, 1);
    let set = g.device.create_query_set(&wgpu::QuerySetDescriptor { label: None, ty, count });
    Ok(id_val(c, with(|st| st.slab.insert(Res::QuerySet(QuerySetRes { set, ty, count })))))
}

fn query_set_destroy(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    // wgpu has no QuerySet::destroy; dropping our handle frees it once the GPU is done
    with(|st| {
        if st.slab.query_set(id).is_ok() {
            st.slab.remove(id);
        }
    });
    Ok(args::undef(c))
}

// ------------------------------------------------------------------------------------- encoding, submission

fn create_render_bundle_encoder(c: Ctx, a: &[Value]) -> NativeResult {
    let encoder = desc::render_bundle_encoder(&gpu()?.device, &json(c, a, 0)?)?;
    let id = with(|st| {
        let id = st.slab.insert(Res::RenderBundleEncoder);
        if id != 0 {
            st.bundle_encoders.insert(id, encoder);
        }
        id
    });
    Ok(id_val(c, id))
}

fn finish_bundle(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let n = u(c, a, 2) as usize;
    let label = string(c, a, 3);
    let result = args::with_view_bytes(c, arg(a, 1), |bytes| {
        with(|st| {
            let encoder = st.bundle_encoders.remove(&id).ok_or("invalid or finished bundle encoder")?;
            st.slab.remove(id);
            #[cfg(feature = "ray-query")]
            let started = st.stats.bridge.is_some().then(Instant::now);
            let bundle = if bytes.as_ptr() as usize % 4 == 0 {
                let words = command_words(bytes, n)?;
                crate::cmd::bundle(encoder, &st.slab, words, Some(&label))?
            } else {
                let mut words = Vec::with_capacity(n);
                copy_words_into(bytes, n, &mut words)?;
                crate::cmd::bundle(encoder, &st.slab, &words, Some(&label))?
            };
            // Bundle recording includes native validation and encoding. Do
            // not charge that CPU work to command buffer argument ingestion.
            #[cfg(feature = "ray-query")]
            if let (Some(start), Some(stats)) = (started, &mut st.stats.bridge) {
                stats.bundle_work_ns += start.elapsed().as_nanos() as u64;
                stats.bundle_bytes += n as u64 * 4;
                stats.command_bytes += n as u64 * 4;
            }
            Ok::<_, String>(st.slab.insert(Res::RenderBundle(bundle)))
        })
    })
    .ok_or("finishBundle: expected a Uint32Array")?;
    match result {
        Ok(id) => Ok(id_val(c, id)),
        Err(e) => invalid(c, format!("GPURenderBundleEncoder.finish: {e}")),
    }
}

/// Read the words before any further calls into JavaScriptCore.
fn command_words(bytes: &[u8], n: usize) -> Result<&[u32], String> {
    if n > bytes.len() / 4 || bytes.as_ptr() as usize % 4 != 0 {
        return Err("finish: bad command stream length".into());
    }
    // SAFETY: the view is aligned, has at least n words and stays on the page thread.
    Ok(unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast::<u32>(), n) })
}

fn copy_words_into(bytes: &[u8], n: usize, dst: &mut Vec<u32>) -> Result<(), String> {
    if n > bytes.len() / 4 {
        return Err("finish: bad command stream length".into());
    }
    let old = dst.len();
    dst.reserve(n);
    // SAFETY: dst has capacity for `n` u32s, `bytes` has at least `n * 4` bytes,
    // and JS Uint32Array bytes are in native endianness.
    unsafe {
        std::ptr::copy_nonoverlapping(
            bytes.as_ptr(),
            dst.as_mut_ptr().add(old).cast::<u8>(),
            n * 4,
        );
        dst.set_len(old + n);
    }
    Ok(())
}

fn finish_core(bytes: &[u8], n: usize) -> Result<u32, String> {
    if n > bytes.len() / 4 {
        return Err("finish: bad command stream length".into());
    }
    let id = with(|st| {
        #[cfg(feature = "ray-query")]
        let t0 = st.stats.bridge.is_some().then(Instant::now);
        let mut words = replay::take_command_words(st);
        let _ = copy_words_into(bytes, n, &mut words);
        #[cfg(feature = "ray-query")]
        if let Some(t0) = t0 {
            st.stats.finish_ns += t0.elapsed().as_nanos() as u64;
            if let Some(b) = &mut st.stats.bridge {
                b.command_bytes += n as u64 * 4;
            }
        }
        st.slab.insert(Res::CommandBuffer(Some(words)))
    });
    Ok(id)
}

/// finish(words: Uint32Array, length) → command buffer id. The stream is kept and replayed at
/// submit, into the frame's encoder.
fn finish(c: Ctx, a: &[Value]) -> NativeResult {
    let n = u(c, a, 1) as usize;
    let id = args::with_view_bytes(c, arg(a, 0), |bytes| finish_core(bytes, n))
        .ok_or("finish: expected a Uint32Array")??;
    Ok(id_val(c, id))
}

#[cfg(feature = "v8")]
#[repr(C, align(8))]
struct AlignedViewStack([u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP]);

#[cfg(feature = "v8")]
extern "C" fn finish_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    words: jsc::v8::Local<jsc::v8::Value>,
    n: u32,
) -> u32 {
    let mut stack = AlignedViewStack([0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP]);
    let Some(bytes) = jsc::view_bytes_stack(words, &mut stack.0) else {
        return 0;
    };
    finish_core(bytes, n as usize).unwrap_or(0)
}

/// Ids from a Uint32Array (or a plain array) argument.
fn ids(c: Ctx, v: Value, n: usize) -> Vec<u32> {
    if let Some(out) = args::with_view_bytes(c, v, |b| {
        if b.len() >= n * 4 {
            let mut out = Vec::with_capacity(n);
            let _ = copy_words_into(b, n, &mut out);
            Some(out)
        } else {
            None
        }
    })
    .flatten()
    {
        return out;
    }
    if v.is_array(c) {
        let len = (v.len(c) as usize).min(n);
        return (0..len).map(|i| v.at(c, i as u32).to_u32(c)).collect();
    }
    Vec::new()
}

fn submit_one_core(id: u32) -> u32 {
    crate::pace::check();
    let Some(g) = gpu::get() else {
        gpu::validation("no GPU device");
        return gpu::has_uncaptured() as u32;
    };
    let need_materialize = with(|st| {
        let Some(Some(cv)) = st.canvases.get(st.window_canvas as usize) else {
            return false;
        };
        if !cv.deferred {
            return false;
        }
        match st.slab.get(id) {
            Some(Res::CommandBuffer(Some(words))) => {
                crate::cmd::stream_references_canvas(words, cv.current, &cv.direct_views)
            }
            _ => false,
        }
    });
    if need_materialize {
        if let Err(e) = crate::materialize_window_canvas() {
            with(|st| {
                if let Some(Res::CommandBuffer(cb)) = st.slab.get_mut(id) {
                    let _ = cb.take();
                    st.slab.remove(id);
                }
            });
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return gpu::has_uncaptured() as u32;
        }
    }
    with(|st| {
        #[cfg(feature = "ray-query")]
        let t0 = st.stats.bridge.as_mut().map(|b| {
            b.submit_bytes += 4;
            Instant::now()
        });
        let words = match st.slab.get_mut(id) {
            Some(Res::CommandBuffer(cb)) => {
                let w = cb.take();
                st.slab.remove(id);
                match w {
                    Some(words) => words,
                    None => {
                        gpu::validation(format!("submit: command buffer {id} is invalid or was already submitted"));
                        return;
                    }
                }
            }
            _ => {
                gpu::validation(format!("submit: {id} is not a command buffer"));
                return;
            }
        };
        #[cfg(feature = "ray-query")]
        let write_before = st.stats.write_ns;
        replay::submit_one(st, g.as_ref(), words);
        #[cfg(feature = "ray-query")]
        if let Some(t0) = t0 {
            st.stats.submit_ns += (t0.elapsed().as_nanos() as u64).saturating_sub(st.stats.write_ns - write_before);
        }
        if crate::submit_mode() == crate::SubmitMode::Each {
            flush_writes_now(st, g.as_ref());
        }
        #[cfg(feature = "ray-query")]
        if let (Some(t0), Some(b)) = (t0, &mut st.stats.bridge) {
            b.submit_work_ns += t0.elapsed().as_nanos() as u64;
        }
        st.settle_pipelines();
    });
    gpu::has_uncaptured() as u32
}

fn submit_one(c: Ctx, a: &[Value]) -> NativeResult {
    let _ = gpu()?;
    Ok(args::int_val(c, submit_one_core(u(c, a, 0)) as i32))
}

#[cfg(feature = "v8")]
extern "C" fn submit_one_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    id: u32,
) -> u32 {
    submit_one_core(id)
}

/// submit(ids, n): replay the command buffers into an encoder of their own, after the writes
/// queued before them; the frame's command buffers reach the queue together at the next flush.
fn submit(c: Ctx, a: &[Value]) -> NativeResult {
    crate::pace::check();
    let g = gpu()?;
    let t0 = Instant::now();
    let list = ids(c, arg(a, 0), u(c, a, 1) as usize);
    let need_materialize = with(|st| {
        let Some(Some(cv)) = st.canvases.get(st.window_canvas as usize) else {
            return false;
        };
        if !cv.deferred {
            return false;
        }
        list.iter().any(|id| match st.slab.get(*id) {
            Some(Res::CommandBuffer(Some(words))) => {
                crate::cmd::stream_references_canvas(words, cv.current, &cv.direct_views)
            }
            _ => false,
        })
    });
    if need_materialize {
        if let Err(e) = crate::materialize_window_canvas() {
            with(|st| {
                for id in &list {
                    if let Some(Res::CommandBuffer(cb)) = st.slab.get_mut(*id) {
                        let _ = cb.take();
                        st.slab.remove(*id);
                    }
                }
            });
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return Ok(args::int_val(c, gpu::has_uncaptured() as i32));
        }
    }
    with(|st| {
        #[cfg(feature = "ray-query")]
        let read = st.stats.bridge.as_mut().map(|b| {
            let read = t0.elapsed().as_nanos() as u64;
            b.submit_bytes += list.len() as u64 * 4;
            b.submit_read_ns += read;
            read
        });
        let mut streams = Vec::with_capacity(list.len());
        let mut bad = None;
        for id in &list {
            let Some(Res::CommandBuffer(cb)) = st.slab.get_mut(*id) else {
                // Invalid input cannot release another kind of object.
                bad = Some(format!("submit: {id} is not a command buffer"));
                continue;
            };
            match cb.take() {
                Some(words) => streams.push(words),
                None => bad = Some(format!("submit: command buffer {id} is invalid or was already submitted")),
            }
            st.slab.remove(*id);
        }
        if let Some(e) = bad {
            // WebGPU: one invalid command buffer fails the whole submit
            gpu::validation(e);
            return;
        }
        let write_before = st.stats.write_ns;
        replay::submit(st, g.as_ref(), &mut streams);
        if let Some(mut words) = streams.pop().filter(|v| v.capacity() <= 256 * 1024) {
            words.clear();
            st.command_words = words;
        }
        // The staging copy is already included in write_ns.
        st.stats.submit_ns += (t0.elapsed().as_nanos() as u64).saturating_sub(st.stats.write_ns - write_before);
        if crate::submit_mode() == crate::SubmitMode::Each {
            flush_writes_now(st, g.as_ref());
        }
        #[cfg(feature = "ray-query")]
        if let (Some(read), Some(b)) = (read, &mut st.stats.bridge) {
            b.submit_work_ns += t0.elapsed().as_nanos() as u64 - read;
        }
        st.settle_pipelines();
    });
    Ok(args::int_val(c, gpu::has_uncaptured() as i32))
}

/// writeTexture(tex, mip, x, y, z, aspect, data, byteOffset, bytesPerRow|-1, rowsPerImage|-1, w, h, d, fresh)
/// Queue a small write that is certainly valid between the page's commands. Everything else, and every mistake to
/// report, takes the queue's own path.
#[allow(clippy::too_many_arguments)]
fn small_texture_write(
    st: &mut State, tex: u32, mip: u32, origin: wgpu::Origin3d, aspect: wgpu::TextureAspect, src: &[u8],
    bpr: Option<u32>, size: wgpu::Extent3d,
) -> bool {
    if src.len() > crate::TextureRegion::LIMIT || origin.z != 0 || size.depth_or_array_layers != 1
        || size.width == 0 || size.height == 0 || aspect != wgpu::TextureAspect::All || mip > 15
    {
        return false;
    }
    let Ok(t) = st.slab.texture(tex) else { return false };
    let t = &t.tex;
    let format = t.format();
    let Some(texel) = format.block_copy_size(None).filter(|_| format.block_dimensions() == (1, 1) && !format.is_depth_stencil_format()) else {
        return false;
    };
    let (w, h) = ((t.width() >> mip).max(1), (t.height() >> mip).max(1));
    let row = size.width as usize * texel as usize;
    let pitch = bpr.map_or(row, |v| v as usize);
    if t.dimension() != wgpu::TextureDimension::D2 || t.sample_count() != 1 || mip >= t.mip_level_count()
        || !t.usage().contains(wgpu::TextureUsages::COPY_DST)
        || origin.x.checked_add(size.width).is_none_or(|v| v > w.min(0x3fff))
        || origin.y.checked_add(size.height).is_none_or(|v| v > h.min(0x3fff))
        || pitch < row || (bpr.is_none() && size.height > 1)
        || src.len() < pitch * (size.height as usize - 1) + row
    {
        return false;
    }
    let region = crate::TextureRegion { mip, x: origin.x, y: origin.y, width: size.width, height: size.height };
    st.writes.push_texture(tex, region, src, pitch, texel as usize);
    true
}

/// Whether nothing the page has recorded or submitted can use a texture yet. Then its first contents need not wait for
/// any of that. The page knows whether it has made a view or a copy of it.
fn fresh(st: &State, tex: u32, a: &[Value], c: Ctx, at: usize) -> bool {
    args::truthy(c, arg(a, at)) && !st.writes.ops.iter().any(|op| op.0 == tex)
}

fn write_texture(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let tex = u(c, a, 0);
    let mip = u(c, a, 1);
    let origin = wgpu::Origin3d { x: u(c, a, 2), y: u(c, a, 3), z: u(c, a, 4) };
    let aspect = fmt::aspect_code(u(c, a, 5));
    let data = arg(a, 6);
    let off = u64a(c, a, 7) as usize;
    let bpr = opt_u64(c, a, 8).map(|v| v as u32);
    let rpi = opt_u64(c, a, 9).map(|v| v as u32);
    let size = wgpu::Extent3d { width: u(c, a, 10), height: u(c, a, 11), depth_or_array_layers: u(c, a, 12) };
    if with(|st| {
        st.canvases
            .get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| cv.deferred && cv.current == tex)
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return Ok(args::undef(c));
        }
    }
    args::with_buffer_or_view_bytes(c, data, |bytes| {
        if off > bytes.len() {
            gpu::validation("writeTexture: data offset is past the end of the data");
            return;
        }
        let src = &bytes[off..];
        if with(|st| small_texture_write(st, tex, mip, origin, aspect, src, bpr, size)) {
            return;
        }
        let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: bpr, rows_per_image: rpi };
        let done = with(|st| {
            if fresh(st, tex, a, c, 13) {
                return false;
            }
            let Some(texture) = st.slab.texture(tex).ok().filter(|t| !t.canvas).map(|t| t.tex.clone()) else { return false };
            replay::upload(st, g.as_ref(), || {
                let src = src.to_vec();
                move |queue| queue.write_texture(wgpu::TexelCopyTextureInfo { texture: &texture, mip_level: mip, origin, aspect }, &src, layout, size)
            }) || { crate::before_texture_upload(st, g.as_ref()); false }
        });
        if done {
            return;
        }
        with(|st| match st.slab.texture(tex) {
            Ok(t) => {
                g.queue.write_texture(
                    wgpu::TexelCopyTextureInfo { texture: &t.tex, mip_level: mip, origin, aspect },
                    src,
                    layout,
                    size,
                );
                st.pending_uploads = true;
            }
            Err(e) => gpu::validation(format!("writeTexture: {e}")),
        });
    })
    .ok_or("TypeError: writeTexture data must be an ArrayBuffer or ArrayBufferView")?;
    Ok(args::undef(c))
}

/// copyExternal(kind, source, srcWidth, srcHeight, srcX, srcY, flipY, tex, mip, x, y, z, premultiplied, w, h, fresh)
/// kind 1: canvas2d bitmap id (2D canvas, image, ImageBitmap); 2: unpremultiplied RGBA bytes
/// (ImageData); 3: a WebGPU canvas context id.
fn copy_external(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let kind = u(c, a, 0);
    let (sw, sh) = (u(c, a, 2), u(c, a, 3));
    let (sx, sy) = (u(c, a, 4), u(c, a, 5));
    let flip_y = args::truthy(c, arg(a, 6));
    let tex = u(c, a, 7);
    let mip = u(c, a, 8);
    let origin = wgpu::Origin3d { x: u(c, a, 9), y: u(c, a, 10), z: u(c, a, 11) };
    let dst_premultiplied = args::truthy(c, arg(a, 12));
    let size = (u(c, a, 13), u(c, a, 14));
    if size.0 == 0 || size.1 == 0 {
        return Ok(args::undef(c));
    }
    if with(|st| {
        st.canvases
            .get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| cv.deferred && (cv.current == tex || (kind == 3 && u(c, a, 1) == st.window_canvas)))
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return Ok(args::undef(c));
        }
    }
    let params = image::CopyParams { origin: (sx, sy), flip_y, size, dst_premultiplied };
    let Some((format, dst, tuned)) = with(|st| st.slab.texture(tex).ok().map(|t| (t.format, t.tex.clone(), st.tuned))) else {
        gpu::validation(format!("copyExternalImageToTexture: invalid destination texture {tex}"));
        return Ok(args::undef(c));
    };
    // The upload goes straight to the queue, after the commands before it.
    let upload = |source: image::Source<'_>| {
        let done = with(|st| {
            if fresh(st, tex, a, c, 15) {
                return false;
            }
            let canvas = st.slab.texture(tex).is_ok_and(|t| t.canvas);
            let own = kind != 3 && !canvas && replay::upload(st, g.as_ref(), || {
                let (data, dst, params) = (source.data.to_vec(), dst.clone(), params.clone());
                let image::Source { width, height, stride, premultiplied, .. } = source;
                move |queue| {
                    let source = image::Source { width, height, stride, data: &data, premultiplied };
                    if let Err(e) = image::upload_source(queue, &dst, mip, origin, &source, &params, format, tuned) {
                        gpu::validation(e);
                    }
                }
            });
            if !own {
                crate::before_texture_upload(st, g.as_ref());
            }
            own
        });
        if done { Ok(()) } else { image::upload_source(&g.queue, &dst, mip, origin, &source, &params, format, tuned) }
    };
    let result = match kind {
        1 => canvas2d::with_bitmap_upload(u(c, a, 1), |bm| {
            upload(image::Source { width: bm.width, height: bm.height, stride: bm.stride, data: bm.data, premultiplied: true })
        }),
        2 => {
            let Some(res) = args::with_view_bytes(c, arg(a, 1), |bytes| {
                if (sw as usize).saturating_mul(sh as usize).saturating_mul(4) > bytes.len() {
                    return Err("TypeError: ImageData is smaller than its size".to_string());
                }
                Ok(upload(image::Source { width: sw, height: sh, stride: sw as usize * 4, data: bytes, premultiplied: false }))
            }) else {
                return Err("TypeError: bad ImageData".into());
            };
            Some(res?)
        }
        3 => {
            let ctx = u(c, a, 1);
            with(|st| crate::before_texture_upload(st, g.as_ref()));
            let src = with(|st| st.canvases.get(ctx as usize).and_then(|x| x.as_ref()).and_then(|cv| cv.content(&st.slab).map(|t| (t, cv.config.as_ref().is_some_and(|k| k.premultiplied)))));
            match src {
                Some((t, premul)) => match image::read_rgba(&g.device, &g.queue, &t, !premul, false) {
                    Ok((w, h, px)) => Some(upload(image::Source { width: w, height: h, stride: w as usize * 4, data: &px, premultiplied: premul })),
                    Err(e) => Some(Err(e)),
                },
                None => None,
            }
        }
        _ => return Err(format!("TypeError: unknown image source kind {kind}")),
    };
    match result {
        None => {} // blank source (e.g. a canvas without content): nothing to copy
        Some(Err(e)) => gpu::validation(e),
        Some(Ok(())) => with(|st| st.pending_uploads = true),
    }
    Ok(args::undef(c))
}

// ------------------------------------------------------------------------------------- errors

fn push_error_scope(c: Ctx, a: &[Value]) -> NativeResult {
    let f = string(c, a, 0);
    let kind = ErrKind::from_filter(&f).ok_or_else(|| format!("TypeError: '{f}' is not a valid GPUErrorFilter"))?;
    // A late validation error from an earlier submit belongs outside this scope, see [`gpu::unscoped`].
    gpu::push_scope(kind);
    Ok(args::undef(c))
}

/// popErrorScope(wait) → null | [kind, message]; throws when the stack is empty. While pipelines of this scope are still
/// compiling, it is a token for [`poll`], or with `wait` it takes until they are done.
fn pop_error_scope(c: Ctx, a: &[Value]) -> NativeResult {
    with(|st| {
        st.settle_pipelines();
        while u(c, a, 0) == 1 && gpu::open_in_scope() > 0 {
            let Some(compiler) = &st.compiler else { break };
            compiler.settle(&mut st.stats, true);
        }
    });
    match gpu::pop_scope() {
        Err(()) => Err("OperationError: the error scope stack is empty".into()),
        Ok(gpu::Popped::Now(error)) => Ok(scope_error(c, error)),
        Ok(gpu::Popped::Later(token)) => Ok(args::num_val(c, token)),
    }
}

fn scope_error(c: Ctx, error: Option<(ErrKind, String)>) -> Value {
    match error {
        None => args::null(c),
        Some((k, m)) => c.array(&[args::int_val(c, k as i32), c.str(&m)]),
    }
}

/// reportError(kind, message): errors the JS layer detects (encoder state misuse).
fn report_error(c: Ctx, a: &[Value]) -> NativeResult {
    let kind = match u(c, a, 0) {
        1 => ErrKind::OutOfMemory,
        2 => ErrKind::Internal,
        _ => ErrKind::Validation,
    };
    gpu::report(kind, string(c, a, 1));
    Ok(args::undef(c))
}

/// memoryReport(): what the allocator holds, the largest names first. Structures and staging memory, which no
/// page object stands for, appear here too. null where the backend keeps no account.
fn memory_report(c: Ctx, _a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let Some(report) = g.device.generate_allocator_report() else { return Ok(args::null(c)) };
    let mut names: std::collections::BTreeMap<String, (u64, u32)> = Default::default();
    for a in &report.allocations {
        // Names repeat with a number of their own.
        let entry = names.entry(a.name.trim_end_matches(|c: char| c.is_ascii_digit()).to_string()).or_default();
        entry.0 += a.size;
        entry.1 += 1;
    }
    let mut rows: Vec<_> = names.into_iter().collect();
    rows.sort_by_key(|(_, (bytes, _))| std::cmp::Reverse(*bytes));
    let value = serde_json::json!({
        "allocated": report.total_allocated_bytes, "reserved": report.total_reserved_bytes, "blocks": report.blocks.len(),
        "names": rows.iter().take(48).map(|(name, (bytes, count))| serde_json::json!([name, bytes, count])).collect::<Vec<_>>(),
    });
    Ok(c.json(&value.to_string()))
}

fn take_errors(c: Ctx, _a: &[Value]) -> NativeResult {
    if !gpu::has_uncaptured() {
        return Ok(args::null(c));
    }
    let mut out = Vec::new();
    for (k, m) in gpu::take_uncaptured() {
        out.push(args::int_val(c, k as i32));
        out.push(c.str(&m));
    }
    Ok(c.array(&out))
}

/// release(ids, n): the page dropped these objects.
fn release(c: Ctx, a: &[Value]) -> NativeResult {
    let list = ids(c, arg(a, 0), u(c, a, 1) as usize);
    with(|st| {
        let mut textures = false;
        for id in list {
            #[cfg(feature = "native-raster")]
            if st.slab.raster_access(id) == Some(crate::res::RasterAccess::Native) {
                continue; // the native renderer owns these registrations
            }
            // canvas textures are owned by their canvas
            match st.slab.get(id) {
                Some(Res::RenderBundleEncoder) => { st.bundle_encoders.remove(&id); }
                Some(Res::Buffer(_)) => st.history.forget(id),
                Some(Res::Texture(t)) if t.canvas => continue,
                Some(Res::Texture(t)) => {
                    textures |= crate::reclaim::texture(&t.tex);
                }
                _ => {}
            }
            st.slab.remove(id);
        }
        // Only platforms that staged a native allocation for reclamation
        // require a submission here. The mirror owns every in-flight handle.
        if let Some(g) = gpu::get().filter(|_| textures) {
            flush_writes_now(st, g.as_ref());
            crate::reclaim::arm(&g.queue);
        }
    });
    Ok(args::int_val(c, gpu::has_uncaptured() as i32))
}

// ------------------------------------------------------------------------------------- canvases

fn new_canvas(st: &mut State, cv: Canvas) -> u32 {
    if st.canvases.is_empty() {
        st.canvases.push(None); // ID zero is reserved, including after a page reset.
    }
    if let Some(i) = st.canvases.iter().skip(1).position(|c| c.is_none()) {
        st.canvases[i + 1] = Some(cv);
        return (i + 1) as u32;
    }
    st.canvases.push(Some(cv));
    (st.canvases.len() - 1) as u32
}

fn canvas_create(c: Ctx, a: &[Value]) -> NativeResult {
    let (w, h) = (u(c, a, 0), u(c, a, 1));
    Ok(id_val(c, with(|st| new_canvas(st, Canvas::new(false, w, h)))))
}

/// The page's window canvas context (created on first use, sized like the target).
fn window_canvas(c: Ctx, _a: &[Value]) -> NativeResult {
    let size = WINDOW.with(|w| w.borrow().dimensions());
    let id = with(|st| {
        if st.window_canvas == 0 {
            let (w, h, _, _) = size.unwrap_or((300, 150, 0.0, 0.0));
            st.window_canvas = new_canvas(st, Canvas::new(true, w, h));
        }
        st.window_canvas
    });
    Ok(id_val(c, id))
}

/// → [targetWidth, targetHeight, logicalWidth, logicalHeight] (0s without a target)
fn window_info(c: Ctx, _a: &[Value]) -> NativeResult {
    let (w, h, lw, lh) = WINDOW.with(|w| w.borrow().dimensions().unwrap_or((0, 0, 0.0, 0.0)));
    Ok(c.array(&[id_val(c, w), id_val(c, h), args::num_val(c, lw), args::num_val(c, lh)]))
}

// A submitted pass may still reference the current canvas texture. Finish
// encoding before a resize/reconfigure can destroy or replace that texture.
fn before_canvas_change(st: &mut State, id: u32, changed: impl FnOnce(&Canvas) -> bool) {
    // A batched inline encoder also holds the old texture until the
    // queue accepts it. Changing the canvas must respect both paths.
    if st.canvases.get(id as usize).and_then(Option::as_ref)
        .is_some_and(|cv| (cv.current != 0 || cv.owned.is_some()) && changed(cv))
    {
        if let Some(g) = gpu::get() {
            flush_writes_now(st, g.as_ref());
        }
    }
}

fn canvas_resize(c: Ctx, a: &[Value]) -> NativeResult {
    let (id, w, h) = (u(c, a, 0), u(c, a, 1), u(c, a, 2));
    if with(|st| {
        id == st.window_canvas
            && st.canvases
                .get(id as usize)
                .and_then(Option::as_ref)
                .is_some_and(|cv| cv.deferred && (cv.width != w || cv.height != h))
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
        }
    }
    with(|st| {
        before_canvas_change(st, id, |cv| cv.width != w || cv.height != h);
        let State { canvases, slab, .. } = st;
        if let Some(Some(cv)) = canvases.get_mut(id as usize) {
            if cv.width != w || cv.height != h {
                cv.width = w;
                cv.height = h;
                // the current texture keeps its size until the next frame; a new one is made then
                cv.release_current(slab);
            }
        }
    });
    Ok(args::undef(c))
}

/// canvasConfigure(id, format, usage, premultiplied, viewFormats[])
fn canvas_configure(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let f = string(c, a, 1);
    let format = match f.as_str() {
        "bgra8unorm" => wgpu::TextureFormat::Bgra8Unorm,
        "rgba8unorm" => wgpu::TextureFormat::Rgba8Unorm,
        "rgba16float" => wgpu::TextureFormat::Rgba16Float,
        _ => return Err(format!("TypeError: '{f}' is not a supported canvas format")),
    };
    let usage = desc::texture_usage(u(c, a, 2));
    let premultiplied = args::truthy(c, arg(a, 3));
    let mut view_formats = Vec::new();
    if let J::Array(v) = json(c, a, 4)? {
        for s in v.iter().filter_map(|x| x.as_str()) {
            view_formats.push(fmt::texture_format(s).ok_or_else(|| format!("TypeError: '{s}' is not a valid GPUTextureFormat"))?);
        }
    }
    if with(|st| {
        id == st.window_canvas
            && st.canvases
                .get(id as usize)
                .and_then(Option::as_ref)
                .is_some_and(|cv| cv.deferred)
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
        }
    }
    with(|st| {
        let cfg = Config { format, usage, premultiplied, view_formats };
        before_canvas_change(st, id, |cv| cv.config.as_ref() != Some(&cfg));
        let State { canvases, slab, .. } = st;
        if let Some(Some(cv)) = canvases.get_mut(id as usize) {
            if cv.config.as_ref() != Some(&cfg) {
                cv.drop_textures(slab);
                cv.config = Some(cfg);
            }
        }
    });
    Ok(args::undef(c))
}

fn canvas_unconfigure(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    if with(|st| {
        id == st.window_canvas
            && st.canvases
                .get(id as usize)
                .and_then(Option::as_ref)
                .is_some_and(|cv| cv.deferred)
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
        }
    }
    with(|st| {
        before_canvas_change(st, id, |_| true);
        let State { canvases, slab, .. } = st;
        if let Some(Some(cv)) = canvases.get_mut(id as usize) {
            cv.drop_textures(slab);
            cv.config = None;
        }
    });
    Ok(args::undef(c))
}

fn canvas_texture_core(id: u32) -> Result<u32, String> {
    let g = gpu()?;
    // Fast path: already handed out a texture (real or deferred) for this frame.
    let existing = with(|st| {
        let cv = st.canvases.get(id as usize)?.as_ref()?;
        if cv.current != 0 && st.slab.get(cv.current).is_some() {
            Some(cv.current)
        } else {
            None
        }
    });
    if let Some(tex) = existing {
        return Ok(tex);
    }
    // Defer swapchain acquire until the first command buffer / API call actually
    // uses the canvas texture so earlier offscreen passes overlap with the prior
    // frame's asynchronous present on the replay worker.
    let can_defer = WINDOW.with(|w| {
        let w = w.borrow();
        if w.target.is_some() {
            return None;
        }
        let l = w.lazy.as_ref()?;
        if l.attempted {
            return None;
        }
        Some((l.physical, l.format))
    });
    if let Some((phys, fmt)) = can_defer {
        let deferred = with(|st| {
            let State { canvases, slab, .. } = st;
            let cv = canvases.get_mut(id as usize)?.as_mut()?;
            let cfg = cv.config.as_ref()?;
            if cv.window && cv.width == phys.0 && cv.height == phys.1 && cfg.format == fmt && cv.width > 0 && cv.height > 0 {
                Some(cv.defer_texture(slab))
            } else {
                None
            }
        });
        if let Some(tex) = deferred {
            return Ok(tex);
        }
    }
    let need_acquire = with(|st| {
        st.canvases
            .get(id as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| cv.window && cv.config.is_some() && cv.width > 0 && cv.height > 0)
    });
    if need_acquire {
        crate::submit_before_acquire(g.as_ref());
    }
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        if need_acquire {
            w.acquire()?;
        }
        with(|st| {
            let State { canvases, slab, .. } = st;
            match canvases.get_mut(id as usize) {
                Some(Some(cv)) => cv.current_texture(&g.device, slab, w.target.as_ref()),
                _ => Err("unknown canvas context".into()),
            }
        })
    })
}

/// getCurrentTexture → texture id (throws "InvalidStateError: …" when unconfigured).
fn canvas_texture(c: Ctx, a: &[Value]) -> NativeResult {
    match canvas_texture_core(u(c, a, 0)) {
        Ok(t) => Ok(id_val(c, t)),
        Err(e) => Err(format!("InvalidStateError: {e}")),
    }
}

#[cfg(feature = "v8")]
extern "C" fn canvas_texture_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    id: u32,
) -> u32 {
    canvas_texture_core(id).unwrap_or(0)
}

/// canvasRead(id) → [width, height, Uint8Array RGBA (unpremultiplied, top-down)] or null
fn canvas_read(c: Ctx, a: &[Value]) -> NativeResult {
    let g = gpu()?;
    let id = u(c, a, 0);
    if with(|st| {
        id == st.window_canvas
            && st.canvases
                .get(id as usize)
                .and_then(Option::as_ref)
                .is_some_and(|cv| cv.deferred)
    }) {
        if let Err(e) = crate::materialize_window_canvas() {
            gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
            return Ok(args::null(c));
        }
    }
    let src = with(|st| {
        flush_writes_now(st, g.as_ref());
        let cv = st.canvases.get(id as usize)?.as_ref()?;
        let premul = cv.config.as_ref().is_some_and(|k| k.premultiplied);
        cv.content(&st.slab).map(|t| (t, premul))
    });
    let Some((tex, premul)) = src else { return Ok(args::null(c)) };
    match image::read_rgba(&g.device, &g.queue, &tex, !premul, premul) {
        Ok((w, h, px)) => Ok(c.array(&[id_val(c, w), id_val(c, h), c.typed_array(TypedArrayType::Uint8, px.len(), &px)])),
        Err(e) => {
            eprintln!("[webgpu] canvas readback: {e}");
            Ok(args::null(c))
        }
    }
}

fn canvas_release(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    with(|st| {
        before_canvas_change(st, id, |_| true);
        if id as usize >= st.canvases.len() || id == st.window_canvas {
            return;
        }
        if let Some(mut cv) = st.canvases[id as usize].take() {
            cv.drop_textures(&mut st.slab);
        }
    });
    Ok(args::undef(c))
}

fn stats(c: Ctx, _a: &[Value]) -> NativeResult {
    let s = with(|st| {
        replay::snapshot(st);
        let mut s = st.stats;
        s.calls -= 1;
        (s, st.slab.live)
    });
    let (s, live) = s;
    let j = serde_json::json!({
        "calls": s.calls, "finishMs": s.finish_ns as f64 / 1e6, "submitMs": s.submit_ns as f64 / 1e6, "writeMs": s.write_ns as f64 / 1e6,
        "writes": s.writes, "writeBytes": s.write_bytes, "passes": s.passes, "draws": s.draws, "submits": s.submits, "liveObjects": live,
        "pipelines": s.pipelines, "pipelineMs": s.pipeline_ns as f64 / 1e6,
        "bundleDraws": s.bundle_draws, "cachedDraws": s.cached_draws, "bundleBuilds": s.bundle_builds,
        "uploadOps": s.upload_ops, "uploadBytes": s.upload_bytes,
        "replayStageMs": s.replay_stage_ns as f64 / 1e6, "replayQueueMs": s.replay_queue_ns as f64 / 1e6,
        "asyncCallbacks": s.async_callbacks,
        "asyncSubmits": s.async_submits, "replayMs": s.replay_ns as f64 / 1e6, "replayWaitMs": s.replay_wait_ns as f64 / 1e6,
        "asyncShaders": s.async_shaders, "asyncShaderMs": s.async_shader_ns as f64 / 1e6,
        "asyncPipelines": s.async_pipelines, "asyncPipelineMs": s.async_pipeline_ns as f64 / 1e6,
    });
    #[cfg(feature = "native-raster")]
    let j = {
        let mut j = j;
        j["raster"] = serde_json::json!({
            "batches": s.raster.batches, "draws": s.raster.draws,
            "stateChanges": s.raster.state_changes, "stateReused": s.raster.state_reused,
        });
        j
    };
    Ok(c.str(&j.to_string()))
}

// ------------------------------------------------------------------------------------- retained world

// The trailing scene handle keeps the unscoped ABI usable by older bundles.
// A released or recycled handle must never fall through to another world.
fn with_world<R>(
    scene: u32,
    missing: R,
    f: impl FnOnce(&mut crate::world::RetainedWorld) -> R,
) -> R {
    with(|st| {
        if scene == 0 {
            return f(&mut st.world);
        }
        #[cfg(feature = "ray-query")]
        if let Some(Res::RayScene(ray)) = st.slab.get_mut(scene) {
            return f(&mut ray.world);
        }
        missing
    })
}

fn world_begin_frame_core(scene: u32) -> u32 {
    with_world(scene, 0, |world| world.begin_frame() as u32)
}

fn world_begin_frame(c: Ctx, a: &[Value]) -> NativeResult {
    Ok(id_val(c, world_begin_frame_core(u(c, a, 0))))
}

#[cfg(feature = "v8")]
extern "C" fn world_begin_frame_fast(_recv: jsc::v8::Local<jsc::v8::Object>, scene: u32) -> u32 {
    world_begin_frame_core(scene)
}

#[cfg(feature = "ray-query")]
fn world_commit_frame(c: Ctx, a: &[Value]) -> NativeResult {
    with_world(u(c, a, 0), (), |world| world.commit_ray_frame());
    Ok(args::undef(c))
}

#[cfg(feature = "ray-query")]
fn world_discard_bindings(c: Ctx, a: &[Value]) -> NativeResult {
    with_world(u(c, a, 0), (), |world| world.discard_ray_bindings());
    Ok(args::undef(c))
}

#[cfg(feature = "ray-query")]
fn world_bind_slots(c: Ctx, a: &[Value]) -> NativeResult {
    let scene = u(c, a, 0);
    let id = crate::world::PrimitiveId(u(c, a, 1));
    let count = u(c, a, 3) as usize;
    if count > crate::ray::MAX_INSTANCES {
        return Ok(c.bool(false));
    }
    let slots = ids(c, arg(a, 2), count);
    let bound = slots.len() == count
        && with(|st| {
            let Some(Res::RayScene(ray)) = st.slab.get_mut(scene) else {
                return false;
            };
            ray.bind_world_slots(id, slots)
        });
    Ok(c.bool(bound))
}

/// worldRebindSlots(scene, id, pairs of a copy and its slot, how many pairs) -> bound
#[cfg(feature = "ray-query")]
fn world_rebind_slots(c: Ctx, a: &[Value]) -> NativeResult {
    let id = crate::world::PrimitiveId(u(c, a, 1));
    let count = 2 * u(c, a, 3) as usize;
    let words = ids(c, arg(a, 2), count);
    let changed: Vec<_> = words.as_chunks::<2>().0.iter().map(|&[copy, slot]| (copy, slot)).collect();
    let bound = words.len() == count
        && with(|st| match st.slab.get_mut(u(c, a, 0)) {
            Some(Res::RayScene(ray)) => ray.rebind_world_slots(id, &changed),
            _ => false,
        });
    Ok(c.bool(bound))
}

/// worldWritten(scene, id, pairs of the first copy and the one after the last, how many pairs)
#[cfg(feature = "ray-query")]
fn world_written(c: Ctx, a: &[Value]) -> NativeResult {
    let words = ids(c, arg(a, 2), 2 * u(c, a, 3) as usize);
    with_world(u(c, a, 0), (), |world| world.written(crate::world::PrimitiveId(u(c, a, 1)), words.as_chunks::<2>().0));
    Ok(args::undef(c))
}

/// worldUpsertMesh(id, posBuf, posRev, verts, idxBuf, idxRev, idxCount, idxWidth[, scene]) -> MeshId
fn world_upsert_mesh(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let rec = crate::world::MeshRecord {
        pos_buf: u(c, a, 1),
        pos_rev: u(c, a, 2),
        vertex_count: u(c, a, 3),
        idx_buf: u(c, a, 4),
        idx_rev: u(c, a, 5),
        idx_count: u(c, a, 6),
        idx_width: u(c, a, 7).min(u8::MAX as u32) as u8,
        normal_buf: 0,
        uv_buf: 0,
        sections: None,
        rt_proxy: None,
        local_sphere: [0.0, 0.0, 0.0, 0.0],
        depth_center: [0.0, 0.0, 0.0],
    };
    let out = with_world(u(c, a, 8), 0, |world| {
        if id == 0 {
            world.insert_mesh(rec).map_or(0, |m| m.0)
        } else if world.update_mesh(crate::world::MeshId(id), rec) {
            id
        } else {
            0
        }
    });
    Ok(id_val(c, out))
}

fn world_remove_mesh(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    with_world(u(c, a, 1), (), |world| {
        world.remove_mesh(crate::world::MeshId(id));
    });
    Ok(args::undef(c))
}

/// worldUpsertMaterial(id, flags, version, tableRow[, scene]) -> MaterialId
fn world_upsert_material(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let rec = crate::world::MaterialRecord {
        flags: crate::world::PrimFlags(u(c, a, 1)),
        version: u(c, a, 2),
        table_row: u(c, a, 3),
        surface_hash: 0,
    };
    let out = with_world(u(c, a, 4), 0, |world| {
        if id == 0 {
            world.insert_material(rec).map_or(0, |m| m.0)
        } else if world.update_material(crate::world::MaterialId(id), rec) {
            id
        } else {
            0
        }
    });
    Ok(id_val(c, out))
}

fn world_remove_material(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    with_world(u(c, a, 1), (), |world| {
        world.remove_material(crate::world::MaterialId(id));
    });
    Ok(args::undef(c))
}

/// worldUpsertPrimitive(id, objectId, flags, layers, rtMask, meshId, matId, count[, scene]) -> PrimitiveId
fn world_upsert_primitive(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    let desc = crate::world::PrimitiveDesc {
        object_id: u64a(c, a, 1),
        flags: crate::world::PrimFlags(u(c, a, 2)),
        layers: u(c, a, 3),
        rt_mask: u(c, a, 4).min(u16::MAX as u32) as u16,
        mesh: crate::world::MeshId(u(c, a, 5)),
        material: crate::world::MaterialId(u(c, a, 6)),
        group_order: 0.0,
        render_order: 0.0,
        instance_count: u(c, a, 7),
        local_cull_sphere: None,
    };
    let out = with_world(u(c, a, 8), 0, |world| {
        if id == 0 {
            world.insert_primitive(desc).map_or(0, |p| p.0)
        } else if world.update_primitive(crate::world::PrimitiveId(id), desc) {
            id
        } else {
            0
        }
    });
    Ok(id_val(c, out))
}

fn world_remove_primitive(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u(c, a, 0);
    with_world(u(c, a, 1), (), |world| {
        world.remove_primitive(crate::world::PrimitiveId(id));
    });
    Ok(args::undef(c))
}

#[inline]
fn byte_ranges_overlap(a_ptr: *const u8, a_len: usize, b_ptr: *const u8, b_len: usize) -> bool {
    if a_len == 0 || b_len == 0 {
        return false;
    }
    let a0 = a_ptr as usize;
    let a1 = a0.saturating_add(a_len);
    let b0 = b_ptr as usize;
    let b1 = b0.saturating_add(b_len);
    a0 < b1 && b0 < a1
}

const WORLD_PARENT_BYTES: usize = std::mem::size_of::<[f64; 16]>();

/// Shared zero-copy implementation for both slow and V8 Fast API `worldSyncInstanced`.
///
/// # Safety
/// `world_bytes`, `local_bytes`, `col_bytes`, and `(out_ptr, out_len)` must point to
/// valid live memory for the duration of this call. Overlap between `out` and inputs
/// is explicitly checked before constructing `&mut [u32]`.
unsafe fn world_sync_instanced_raw(
    scene: u32,
    prim_id: u32,
    sync_flags: u32,
    world_bytes: &[u8],
    local_bytes: &[u8],
    col_bytes: Option<&[u8]>,
    count: usize,
    out_ptr: *mut u8,
    out_len: usize,
) -> u32 {
    if world_bytes.len() != WORLD_PARENT_BYTES {
        return u32::MAX;
    }
    let Some(local_need) = count.checked_mul(64) else {
        return u32::MAX;
    };
    let Some(out_need) = count.checked_mul(crate::world::WORLD_SYNC_STRIDE * 4) else {
        return u32::MAX;
    };
    if local_bytes.len() < local_need || (local_bytes.as_ptr() as usize) % 4 != 0 {
        return u32::MAX;
    }
    if out_len < out_need || out_ptr.is_null() || (out_ptr as usize) % 4 != 0 {
        return u32::MAX;
    }
    if byte_ranges_overlap(out_ptr, out_len, world_bytes.as_ptr(), world_bytes.len())
        || byte_ranges_overlap(out_ptr, out_len, local_bytes.as_ptr(), local_bytes.len())
    {
        return u32::MAX;
    }
    let col_slice = if let Some(cb) = col_bytes {
        let Some(col_need) = count.checked_mul(12) else {
            return u32::MAX;
        };
        if cb.len() < col_need
            || (cb.as_ptr() as usize) % 4 != 0
            || byte_ranges_overlap(out_ptr, out_len, cb.as_ptr(), cb.len())
        {
            return u32::MAX;
        }
        Some(unsafe { std::slice::from_raw_parts(cb.as_ptr().cast::<u32>(), count * 3) })
    } else {
        None
    };

    // Matrix4 elements are JS numbers. Narrow only after composing with each local matrix.
    let world_mat = std::array::from_fn(|i| {
        f64::from_ne_bytes(world_bytes[i * 8..i * 8 + 8].try_into().unwrap())
    });
    let local_slice =
        unsafe { std::slice::from_raw_parts(local_bytes.as_ptr().cast::<u32>(), count * 16) };
    let out_slice = unsafe {
        std::slice::from_raw_parts_mut(
            out_ptr.cast::<u32>(),
            count * crate::world::WORLD_SYNC_STRIDE,
        )
    };

    with_world(scene, u32::MAX, |world| {
        world
            .sync_primitive_transforms_packed(
                crate::world::PrimitiveId(prim_id),
                sync_flags,
                &world_mat,
                Some(local_slice),
                col_slice,
                out_slice,
            )
            .unwrap_or(u32::MAX)
    })
}

/// worldSyncInstanced(primId, syncFlags, worldMat, localMats, localCols, count, outWords[, scene]) -> dirtyCount | 0xffffffff
fn world_sync_instanced(c: Ctx, a: &[Value]) -> NativeResult {
    let prim_id = u(c, a, 0);
    let sync_flags = u(c, a, 1);
    let count = u(c, a, 5) as usize;
    let scene = u(c, a, 7);
    let has_cols = (sync_flags & crate::world::SYNC_HAS_COLORS) != 0;

    // Resolve the mutable output buffer FIRST (before borrowing read-only views)
    // so any backing-store materialization on V8 completes before input pointers are read.
    let Some((out_ptr, out_len)) = args::view(c, arg(a, 6)).map(|b| (b.as_mut_ptr(), b.len()))
    else {
        return Ok(id_val(c, u32::MAX));
    };

    let res = args::with_view_bytes(c, arg(a, 2), |wb| {
        args::with_view_bytes(c, arg(a, 3), |lb| {
            if has_cols {
                args::with_view_bytes(c, arg(a, 4), |cb| unsafe {
                    world_sync_instanced_raw(
                        scene,
                        prim_id,
                        sync_flags,
                        wb,
                        lb,
                        Some(cb),
                        count,
                        out_ptr,
                        out_len,
                    )
                })
                .unwrap_or(u32::MAX)
            } else {
                unsafe {
                    world_sync_instanced_raw(
                        scene, prim_id, sync_flags, wb, lb, None, count, out_ptr, out_len,
                    )
                }
            }
        })
        .unwrap_or(u32::MAX)
    })
    .unwrap_or(u32::MAX);
    Ok(id_val(c, res))
}

#[cfg(feature = "v8")]
extern "C" fn world_sync_instanced_fast(
    _recv: jsc::v8::Local<jsc::v8::Object>,
    prim_id: u32,
    sync_flags: u32,
    world_mat: jsc::v8::Local<jsc::v8::Value>,
    local_mats: jsc::v8::Local<jsc::v8::Value>,
    local_cols: jsc::v8::Local<jsc::v8::Value>,
    count: u32,
    out_words: jsc::v8::Local<jsc::v8::Value>,
    scene: u32,
) -> u32 {
    if !out_words.is_array_buffer_view() {
        return u32::MAX;
    }
    let out_view = unsafe { jsc::v8::Local::<jsc::v8::ArrayBufferView>::cast_unchecked(out_words) };
    // Never materialize an ArrayBuffer inside a no_alloc V8 Fast API callback.
    if !out_view.has_buffer() {
        return u32::MAX;
    }
    let out_len = out_view.byte_length();
    let out_ptr = if out_len == 0 {
        std::ptr::null_mut()
    } else {
        out_view.data() as *mut u8
    };

    let mut w_stack = AlignedViewStack([0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP]);
    let mut l_stack = AlignedViewStack([0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP]);
    let mut c_stack = AlignedViewStack([0u8; jsc::v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP]);
    let Some(wb) = jsc::view_bytes_stack(world_mat, &mut w_stack.0) else {
        return u32::MAX;
    };
    let Some(lb) = jsc::view_bytes_stack(local_mats, &mut l_stack.0) else {
        return u32::MAX;
    };
    let has_cols = (sync_flags & crate::world::SYNC_HAS_COLORS) != 0;
    let cb = if has_cols {
        match jsc::view_bytes_stack(local_cols, &mut c_stack.0) {
            Some(b) => Some(b),
            None => return u32::MAX,
        }
    } else {
        None
    };

    unsafe {
        world_sync_instanced_raw(
            scene,
            prim_id,
            sync_flags,
            wb,
            lb,
            cb,
            count as usize,
            out_ptr,
            out_len,
        )
    }
}

#[cfg(all(test, feature = "ray-query"))]
#[test]
fn retained_world_is_scoped_to_the_live_ray_scene() {
    // Page teardown resets the process-wide error scopes.
    let _alone = gpu::alone();
    let cx = jsc::Context::new("world-views");
    let c = cx.ctx();
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    crate::install(c, native);
    let (stale, a, b) = with(|st| {
        let scene = || Res::RayScene(Box::default());
        let stale = st.slab.insert(scene());
        st.slab.remove(stale);
        (stale, st.slab.insert(scene()), st.slab.insert(scene()))
    });
    for (name, id) in [("stale", stale), ("a", a), ("b", b)] {
        c.global().set(c, name, id_val(c, id));
    }
    let result = c.eval(
        r#"
        const g = __native.gpu;
        const insert = scene => {
            const mesh = g.worldUpsertMesh(0, 1, 0, 3, 0, 0, 0, 0, scene);
            const mat = g.worldUpsertMaterial(0, 1, 0, 0, scene);
            return g.worldUpsertPrimitive(0, 15, 1, 1, 7, mesh, mat, 1, scene);
        };
        if (g.worldBeginFrame(a) !== 1 || g.worldBeginFrame(b) !== 1) throw Error("shared epoch");
        if (g.worldBeginFrame(stale) || insert(stale)) throw Error("stale scene");
        const ia = insert(a), ib = insert(b);
        const parent = new Float64Array(new ArrayBuffer(128));
        parent[0] = parent[5] = parent[10] = parent[15] = 1;
        const local = new Float32Array(parent);
        const out = new Uint32Array(new ArrayBuffer(104));
        const sync = (scene, id, x) => {
            local[12] = x;
            return g.worldSyncInstanced(id, 0, parent, local, null, 1, out, scene);
        };
        if (!ia || ia !== ib || sync(a, ia, 5) !== 1 || sync(b, ib, 8) !== 1) throw Error("first sync");
        if (sync(stale, ia, 3) !== 0xffffffff) throw Error("stale sync");
        if (g.worldBeginFrame(a) !== 2 || sync(a, ia, 5) !== 0) throw Error("pose A");
        g.worldCommitFrame(a);
        g.worldCommitFrame(b);
        g.worldDiscardBindings(a);
        g.worldDiscardBindings(stale);
        g.worldRemovePrimitive(ia, a);
        if (sync(a, ia, 5) !== 0xffffffff || sync(b, ib, 8) !== 0) throw Error("released wrong owner");
        "#,
        "world-views.js",
    );
    let discarded = with_world(a, false, |world| world.ray_changes().is_none());
    let other = with_world(b, false, |world| world.ray_changes().is_some());
    rt::reset_page();
    assert!(discarded && other);
    result.unwrap();
}

#[test]
fn world_bridge_preserves_parent_precision_and_rejects_incompatible_views() {
    // Exercise the actual JS bindings without a device or any GPU allocations.
    // Page teardown resets the process-wide error scopes.
    let _alone = gpu::alone();
    let cx = jsc::Context::new("world-bridge");
    let c = cx.ctx();
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    crate::install(c, native);
    let result = c.eval(
        r#"
        const g = __native.gpu;
        const mesh = g.worldUpsertMesh(0, 1, 0, 3, 0, 0, 0, 0);
        const mat = g.worldUpsertMaterial(0, 1, 0, 0);
        const id = g.worldUpsertPrimitive(0, 1, 1, 1, 7, mesh, mat, 1);
        const buffer = new ArrayBuffer(128 + 104);
        const parent = new Float64Array(buffer, 0, 16);
        const local = new Float32Array(new ArrayBuffer(68), 4, 16);
        const out = new Uint32Array(buffer, 128, 26);
        const values = new Float32Array(buffer, 128, 26);
        parent[0] = parent[5] = parent[10] = parent[15] = 1;
        local.set(parent);
        parent[12] = 1000000.025;
        local[12] = -1000000;
        const sync = (p, o) => g.worldSyncInstanced(id, 0, p, local, null, 1, o);
        g.worldBeginFrame();
        if (sync(new Float32Array(16), out) !== 0xffffffff) throw Error("old format");
        if (sync(parent, new Uint32Array(buffer, 112, 26)) !== 0xffffffff) throw Error("overlap");
        if (sync(parent, out.subarray(1)) !== 0xffffffff) throw Error("short output");
        if (sync(parent, out) !== 1 || out[0] !== 0 || values[5] !== Math.fround(0.025))
            throw Error("initial translation");
        g.worldBeginFrame();
        if (sync(parent, out) !== 0) throw Error("static instance");
        parent[12] = 1000000.0125;
        if (sync(parent, out) !== 1 || values[17] !== Math.fround(0.0125)) throw Error("motion");
        g.worldRemovePrimitive(id);
        if (sync(parent, out) !== 0xffffffff) throw Error("removed primitive");
        "#,
        "world-bridge.js",
    );
    rt::reset_page();
    result.unwrap();
}

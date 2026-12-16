//! QuickJS zero-copy TypedArray bindings for PlayStation Vita GXM 3D engine (`globalThis.__gxm3d`).
//! Supports both the ThreeRT Showcase `ThreeNativeBridge` contract AND the full ThreeRT Vita
//! `meshy.land` player pipeline (async 3-tier fetch, zero-JS-copy background PNG/JPEG/WebP->CDRAM
//! texture upload, native ARMv7 `meshopt` decompression, retained skeletal skinning, sub-range
//! `BatchedMesh` draws, retained `InstancePool`s, dynamic internal resolution, hardware frame pacing,
//! and live frame/memory telemetry).

use core::ffi::{c_char, CStr};
use core::slice;
use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

use libquickjs_sys::*;
use sha2::{Digest, Sha256};

use crate::gxm3d::{Gxm3dEngine, Gxm3dVertex};
use crate::{meshopt, net_cache};

extern "C" {
    fn JS_RunGC(rt: *mut JSRuntime);
    fn JS_GetRuntime(ctx: *mut JSContext) -> *mut JSRuntime;
    fn JS_NewStringLen(ctx: *mut JSContext, text: *const u8, length: usize) -> JSValue;
    fn JS_ToBool(ctx: *mut JSContext, val: JSValue) -> i32;
    fn JS_NewArray(ctx: *mut JSContext) -> JSValue;
    fn JS_SetPropertyUint32(ctx: *mut JSContext, this_obj: JSValue, idx: u32, val: JSValue) -> i32;
    fn JS_NewArrayBufferCopy(ctx: *mut JSContext, buf: *const u8, len: usize) -> JSValue;
    fn JS_ToCStringLen2(
        ctx: *mut JSContext,
        plen: *mut usize,
        val: JSValue,
        cesu8: i32,
    ) -> *const c_char;
    fn JS_FreeCString(ctx: *mut JSContext, ptr: *const c_char);
    fn JS_GetTypedArrayBuffer(
        ctx: *mut JSContext,
        obj: JSValue,
        pbyte_offset: *mut usize,
        pbyte_length: *mut usize,
        pbytes_per_element: *mut usize,
    ) -> JSValue;
}

static mut G_ENGINE: *mut Gxm3dEngine = core::ptr::null_mut();
static mut G_RIGHT_STICK: [f32; 2] = [0.0, 0.0];
static G_CONTROL: Mutex<Option<String>> = Mutex::new(None);
static G_GUEST_TELEMETRY: Mutex<Option<String>> = Mutex::new(None);
static G_TARGET_FPS: AtomicU32 = AtomicU32::new(60);
static G_VM_REBOOT_REQUESTED: AtomicBool = AtomicBool::new(false);
static G_VM_BOOT_STATE: Mutex<Option<String>> = Mutex::new(None);

pub fn take_vm_reboot_requested() -> bool {
    G_VM_REBOOT_REQUESTED.swap(false, Ordering::AcqRel)
}

pub unsafe fn attach_engine(engine: *mut Gxm3dEngine) {
    G_ENGINE = engine;
}

pub unsafe fn set_right_stick(rx: f32, ry: f32) {
    G_RIGHT_STICK = [rx, ry];
}

pub fn set_control_json(json: Option<String>) {
    if let Ok(mut guard) = G_CONTROL.lock() {
        *guard = json;
    }
}

pub fn take_guest_telemetry() -> Option<String> {
    G_GUEST_TELEMETRY.try_lock().ok().and_then(|g| g.clone())
}

pub fn target_fps() -> u32 {
    G_TARGET_FPS.load(Ordering::Relaxed)
}

#[inline]
unsafe fn engine_mut() -> Option<&'static mut Gxm3dEngine> {
    if G_ENGINE.is_null() {
        None
    } else {
        Some(&mut *G_ENGINE)
    }
}

#[inline]
unsafe fn arg_u32(ctx: *mut JSContext, argc: i32, argv: *mut JSValue, i: isize) -> u32 {
    if (i as i32) >= argc {
        return 0;
    }
    let mut out: i32 = 0;
    JS_ToInt32(ctx, &mut out, *argv.offset(i));
    out as u32
}

#[inline]
unsafe fn arg_f64(ctx: *mut JSContext, argc: i32, argv: *mut JSValue, i: isize) -> f64 {
    if (i as i32) >= argc {
        return 0.0;
    }
    let mut out: f64 = 0.0;
    JS_ToFloat64(ctx, &mut out, *argv.offset(i));
    out
}

#[inline]
unsafe fn arg_bool(ctx: *mut JSContext, argc: i32, argv: *mut JSValue, i: isize) -> bool {
    if (i as i32) >= argc {
        return false;
    }
    JS_ToBool(ctx, *argv.offset(i)) > 0
}

unsafe fn arg_string(ctx: *mut JSContext, argc: i32, argv: *mut JSValue, i: isize) -> Option<String> {
    if (i as i32) >= argc {
        return None;
    }
    let v = *argv.offset(i);
    if JS_IsNull(v) || JS_IsUndefined(v) {
        return None;
    }
    let mut len: usize = 0;
    let ptr = JS_ToCStringLen2(ctx, &mut len, v, 0);
    if ptr.is_null() {
        return None;
    }
    let bytes = slice::from_raw_parts(ptr.cast::<u8>(), len);
    let s = String::from_utf8_lossy(bytes).into_owned();
    JS_FreeCString(ctx, ptr);
    Some(s)
}

unsafe fn get_typed_bytes_mut<'a>(
    ctx: *mut JSContext,
    val: JSValue,
) -> Option<(&'a mut [u8], usize)> {
    // Support raw ArrayBuffer directly as well as any TypedArray view!
    let mut direct_len: usize = 0;
    let direct_ptr = JS_GetArrayBuffer(ctx, &mut direct_len, val);
    if !direct_ptr.is_null() {
        return Some((slice::from_raw_parts_mut(direct_ptr, direct_len), 1));
    }
    let exc = JS_GetException(ctx);
    if !JS_IsNull(exc) && !JS_IsUndefined(exc) {
        JS_FreeValue(ctx, exc);
    }

    let mut byte_off: usize = 0;
    let mut byte_len: usize = 0;
    let mut bpe: usize = 0;
    let ab = JS_GetTypedArrayBuffer(ctx, val, &mut byte_off, &mut byte_len, &mut bpe);
    if JS_IsException(ab) {
        let exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        return None;
    }
    let mut ab_len: usize = 0;
    let buf = JS_GetArrayBuffer(ctx, &mut ab_len, ab);
    JS_FreeValue(ctx, ab);
    if buf.is_null() || byte_off.checked_add(byte_len)? > ab_len {
        return None;
    }
    Some((slice::from_raw_parts_mut(buf.add(byte_off), byte_len), bpe))
}

unsafe fn get_typed_bytes<'a>(
    ctx: *mut JSContext,
    val: JSValue,
) -> Option<(&'a [u8], usize)> {
    let (s, bpe) = get_typed_bytes_mut(ctx, val)?;
    Some((s, bpe))
}

unsafe fn get_f32_slice<'a>(
    ctx: *mut JSContext,
    val: JSValue,
    min_floats: usize,
) -> Option<&'a [f32]> {
    let (bytes, bpe) = get_typed_bytes(ctx, val)?;
    if bpe != 4 || bytes.len() < min_floats * 4 || (bytes.as_ptr() as usize) & 3 != 0 {
        return None;
    }
    Some(slice::from_raw_parts(bytes.as_ptr().cast::<f32>(), bytes.len() / 4))
}

unsafe fn get_u16_slice<'a>(
    ctx: *mut JSContext,
    val: JSValue,
    min_elems: usize,
) -> Option<&'a [u16]> {
    let (bytes, bpe) = get_typed_bytes(ctx, val)?;
    if bpe != 2 || bytes.len() < min_elems * 2 || (bytes.as_ptr() as usize) & 1 != 0 {
        return None;
    }
    Some(slice::from_raw_parts(bytes.as_ptr().cast::<u16>(), bytes.len() / 2))
}

unsafe fn extract_index_slices<'a>(
    ctx: *mut JSContext,
    val: JSValue,
) -> (Option<Cow<'a, [u32]>>, Option<Cow<'a, [u16]>>) {
    if JS_IsNull(val) || JS_IsUndefined(val) {
        return (None, None);
    }
    if let Some((ibytes, bpe)) = get_typed_bytes(ctx, val) {
        if bpe == 1 && !ibytes.is_empty() {
            let widened: Vec<u16> = ibytes.iter().map(|&b| b as u16).collect();
            return (None, Some(Cow::Owned(widened)));
        } else if bpe == 2 {
            let count = ibytes.len() / 2;
            if (ibytes.as_ptr() as usize) & 1 == 0 {
                return (
                    None,
                    Some(Cow::Borrowed(slice::from_raw_parts(
                        ibytes.as_ptr().cast::<u16>(),
                        count,
                    ))),
                );
            }
            let mut copy = Vec::with_capacity(count);
            for c in ibytes.chunks_exact(2) {
                copy.push(u16::from_le_bytes([c[0], c[1]]));
            }
            return (None, Some(Cow::Owned(copy)));
        } else if bpe == 4 {
            let count = ibytes.len() / 4;
            if (ibytes.as_ptr() as usize) & 3 == 0 {
                return (
                    Some(Cow::Borrowed(slice::from_raw_parts(
                        ibytes.as_ptr().cast::<u32>(),
                        count,
                    ))),
                    None,
                );
            }
            let mut copy = Vec::with_capacity(count);
            for c in ibytes.chunks_exact(4) {
                copy.push(u32::from_le_bytes([c[0], c[1], c[2], c[3]]));
            }
            return (Some(Cow::Owned(copy)), None);
        }
    }
    (None, None)
}

unsafe extern "C" fn js_reset_resources(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        eng.reset_resources();
    }
    let rt = JS_GetRuntime(ctx);
    if !rt.is_null() {
        JS_RunGC(rt);
        JS_RunGC(rt);
        JS_RunGC(rt);
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_render_scale(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 2 {
            let w = arg_u32(ctx, argc, argv, 0);
            let h = arg_u32(ctx, argc, argv, 1);
            eng.set_render_scale(w, h);
        } else if argc == 1 {
            let h = arg_u32(ctx, argc, argv, 0);
            eng.set_render_scale(0, h);
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_target_fps(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc >= 1 {
        let fps = arg_u32(ctx, argc, argv, 0);
        G_TARGET_FPS.store(if fps <= 30 { 30 } else { 60 }, Ordering::Relaxed);
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_cull_budget(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        let detail = arg_f64(ctx, argc, argv, 0) as f32;
        let inst = if argc >= 2 { arg_f64(ctx, argc, argv, 1) as f32 } else { detail };
        eng.set_cull_budget(detail, inst);
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_proc_params(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 4 {
            let mode = arg_u32(ctx, argc, argv, 0);
            let a = [
                arg_f64(ctx, argc, argv, 1) as f32,
                arg_f64(ctx, argc, argv, 2) as f32,
                arg_f64(ctx, argc, argv, 3) as f32,
            ];
            let b = [
                arg_f64(ctx, argc, argv, 4) as f32,
                arg_f64(ctx, argc, argv, 5) as f32,
                arg_f64(ctx, argc, argv, 6) as f32,
                arg_f64(ctx, argc, argv, 7) as f32,
            ];
            eng.set_proc_params(mode, a, b);
        }
    }
    JS_UNDEFINED
}

/// Attribute element encoding kinds passed from `vita-three.ts`:
/// Low byte (`kind & 0xff`):
///   0 = Float32Array, 1 = Uint8Array norm, 2 = Int8Array norm,
///   3 = Uint16Array norm, 4 = Int16Array norm,
///   5 = Uint8Array raw, 6 = Uint16Array raw, 7 = Int16Array raw.
/// Bits 8..15 (`(kind >> 8) & 0xff`): interleaved element offset (0 for tight arrays)
/// Bits 16..31 (`kind >> 16`): interleaved element stride (0 -> defaults to `item_size`)
#[inline]
unsafe fn read_attr_comp(
    bytes: &[u8],
    kind: u32,
    item_size: usize,
    vert_idx: usize,
    comp_idx: usize,
) -> f32 {
    let base_kind = kind & 0xff;
    let elem_off = ((kind >> 8) & 0xff) as usize;
    let raw_stride = (kind >> 16) as usize;
    let stride = if raw_stride > 0 { raw_stride } else { item_size };
    let elem_idx = vert_idx * stride + elem_off + comp_idx;
    match base_kind {
        0 => {
            let off = elem_idx * 4;
            if off + 4 > bytes.len() {
                return 0.0;
            }
            f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
        }
        1 => bytes.get(elem_idx).copied().unwrap_or(0) as f32 * (1.0 / 255.0),
        2 => (bytes.get(elem_idx).copied().unwrap_or(0) as i8 as f32 * (1.0 / 127.0)).max(-1.0),
        3 => {
            let off = elem_idx * 2;
            if off + 2 > bytes.len() {
                return 0.0;
            }
            u16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32 * (1.0 / 65535.0)
        }
        4 => {
            let off = elem_idx * 2;
            if off + 2 > bytes.len() {
                return 0.0;
            }
            (i16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32 * (1.0 / 32767.0)).max(-1.0)
        }
        5 => bytes.get(elem_idx).copied().unwrap_or(0) as f32,
        6 => {
            let off = elem_idx * 2;
            if off + 2 > bytes.len() {
                return 0.0;
            }
            u16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32
        }
        7 => {
            let off = elem_idx * 2;
            if off + 2 > bytes.len() {
                return 0.0;
            }
            i16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32
        }
        _ => 0.0,
    }
}

unsafe fn pack_vertices_from_js_attrs(
    ctx: *mut JSContext,
    vcount: usize,
    pos_val: JSValue,
    pos_kind: u32,
    nrm_val: JSValue,
    nrm_kind: u32,
    uv_val: JSValue,
    uv_kind: u32,
    col_val: JSValue,
    col_kind: u32,
    col_size: usize,
    idx32: Option<&[u32]>,
    idx16: Option<&[u16]>,
) -> Option<Vec<Gxm3dVertex>> {
    if vcount == 0 {
        return None;
    }
    let (pos_bytes, _) = get_typed_bytes(ctx, pos_val)?;
    let nrm_bytes = if !JS_IsNull(nrm_val) && !JS_IsUndefined(nrm_val) {
        get_typed_bytes(ctx, nrm_val).map(|(b, _)| b)
    } else {
        None
    };
    let uv_bytes = if !JS_IsNull(uv_val) && !JS_IsUndefined(uv_val) {
        get_typed_bytes(ctx, uv_val).map(|(b, _)| b)
    } else {
        None
    };
    let col_bytes = if col_size > 0 && !JS_IsNull(col_val) && !JS_IsUndefined(col_val) {
        get_typed_bytes(ctx, col_val).map(|(b, _)| b)
    } else {
        None
    };

    let mut out = vec![
        Gxm3dVertex {
            px: 0.0,
            py: 0.0,
            pz: 0.0,
            nx: 0.0,
            ny: 0.0,
            nz: 0.0,
            u: 0.0,
            v: 0.0,
            r: 1.0,
            g: 1.0,
            b: 1.0,
            a: 1.0,
            tx: 1.0,
            ty: 0.0,
            tz: 0.0,
            tw: 1.0,
        };
        vcount
    ];

    // Fast specialization when position is tight 4-byte-aligned Float32Array (99.9% of Three.js meshes)
    let fast_pos = if pos_kind == 0
        && pos_bytes.len() >= vcount * 12
        && (pos_bytes.as_ptr() as usize) & 3 == 0
    {
        Some(slice::from_raw_parts(pos_bytes.as_ptr().cast::<f32>(), vcount * 3))
    } else {
        None
    };
    let fast_nrm = match nrm_bytes {
        Some(nb)
            if nrm_kind == 0 && nb.len() >= vcount * 12 && (nb.as_ptr() as usize) & 3 == 0 =>
        {
            Some(slice::from_raw_parts(nb.as_ptr().cast::<f32>(), vcount * 3))
        }
        _ => None,
    };
    let fast_uv = match uv_bytes {
        Some(ub) if uv_kind == 0 && ub.len() >= vcount * 8 && (ub.as_ptr() as usize) & 3 == 0 => {
            Some(slice::from_raw_parts(ub.as_ptr().cast::<f32>(), vcount * 2))
        }
        _ => None,
    };
    let fast_col = match col_bytes {
        Some(cb)
            if col_kind == 0
                && col_size >= 3
                && cb.len() >= vcount * col_size * 4
                && (cb.as_ptr() as usize) & 3 == 0 =>
        {
            Some(slice::from_raw_parts(
                cb.as_ptr().cast::<f32>(),
                vcount * col_size,
            ))
        }
        _ => None,
    };

    for i in 0..vcount {
        let v = &mut out[i];
        if let Some(fp) = fast_pos {
            let p3 = i * 3;
            v.px = fp[p3];
            v.py = fp[p3 + 1];
            v.pz = fp[p3 + 2];
        } else {
            v.px = read_attr_comp(pos_bytes, pos_kind, 3, i, 0);
            v.py = read_attr_comp(pos_bytes, pos_kind, 3, i, 1);
            v.pz = read_attr_comp(pos_bytes, pos_kind, 3, i, 2);
        }

        if let Some(fnrm) = fast_nrm {
            let n3 = i * 3;
            v.nx = fnrm[n3];
            v.ny = fnrm[n3 + 1];
            v.nz = fnrm[n3 + 2];
        } else if let Some(nb) = nrm_bytes {
            v.nx = read_attr_comp(nb, nrm_kind, 3, i, 0);
            v.ny = read_attr_comp(nb, nrm_kind, 3, i, 1);
            v.nz = read_attr_comp(nb, nrm_kind, 3, i, 2);
        }

        if let Some(fuv) = fast_uv {
            let u2 = i * 2;
            v.u = fuv[u2];
            v.v = 1.0 - fuv[u2 + 1];
        } else if let Some(ub) = uv_bytes {
            v.u = read_attr_comp(ub, uv_kind, 2, i, 0);
            v.v = 1.0 - read_attr_comp(ub, uv_kind, 2, i, 1);
        }

        if let Some(fcol) = fast_col {
            let ci = i * col_size;
            v.r = fcol[ci];
            v.g = fcol[ci + 1];
            v.b = fcol[ci + 2];
            v.a = if col_size >= 4 { fcol[ci + 3] } else { 1.0 };
        } else if let Some(cb) = col_bytes {
            let c0 = read_attr_comp(cb, col_kind, col_size, i, 0);
            v.r = c0;
            v.g = if col_size >= 2 {
                read_attr_comp(cb, col_kind, col_size, i, 1)
            } else {
                c0
            };
            v.b = if col_size >= 3 {
                read_attr_comp(cb, col_kind, col_size, i, 2)
            } else {
                c0
            };
            v.a = if col_size >= 4 {
                read_attr_comp(cb, col_kind, col_size, i, 3)
            } else {
                1.0
            };
        }
    }

    // Native ARMv7 vertex normal computation when geometry omitted `normal` attribute!
    if nrm_bytes.is_none() {
        if let Some(i16s) = idx16 {
            let tris = i16s.len() / 3;
            for t in 0..tris {
                let i0 = i16s[t * 3] as usize;
                let i1 = i16s[t * 3 + 1] as usize;
                let i2 = i16s[t * 3 + 2] as usize;
                if i0 < vcount && i1 < vcount && i2 < vcount {
                    let ax = out[i1].px - out[i0].px;
                    let ay = out[i1].py - out[i0].py;
                    let az = out[i1].pz - out[i0].pz;
                    let bx = out[i2].px - out[i0].px;
                    let by = out[i2].py - out[i0].py;
                    let bz = out[i2].pz - out[i0].pz;
                    let cx = ay * bz - az * by;
                    let cy = az * bx - ax * bz;
                    let cz = ax * by - ay * bx;
                    for &idx in &[i0, i1, i2] {
                        out[idx].nx += cx;
                        out[idx].ny += cy;
                        out[idx].nz += cz;
                    }
                }
            }
        } else if let Some(i32s) = idx32 {
            let tris = i32s.len() / 3;
            for t in 0..tris {
                let i0 = i32s[t * 3] as usize;
                let i1 = i32s[t * 3 + 1] as usize;
                let i2 = i32s[t * 3 + 2] as usize;
                if i0 < vcount && i1 < vcount && i2 < vcount {
                    let ax = out[i1].px - out[i0].px;
                    let ay = out[i1].py - out[i0].py;
                    let az = out[i1].pz - out[i0].pz;
                    let bx = out[i2].px - out[i0].px;
                    let by = out[i2].py - out[i0].py;
                    let bz = out[i2].pz - out[i0].pz;
                    let cx = ay * bz - az * by;
                    let cy = az * bx - ax * bz;
                    let cz = ax * by - ay * bx;
                    for &idx in &[i0, i1, i2] {
                        out[idx].nx += cx;
                        out[idx].ny += cy;
                        out[idx].nz += cz;
                    }
                }
            }
        } else {
            let tris = vcount / 3;
            for t in 0..tris {
                let i0 = t * 3;
                let i1 = i0 + 1;
                let i2 = i0 + 2;
                let ax = out[i1].px - out[i0].px;
                let ay = out[i1].py - out[i0].py;
                let az = out[i1].pz - out[i0].pz;
                let bx = out[i2].px - out[i0].px;
                let by = out[i2].py - out[i0].py;
                let bz = out[i2].pz - out[i0].pz;
                let cx = ay * bz - az * by;
                let cy = az * bx - ax * bz;
                let cz = ax * by - ay * bx;
                for idx in i0..=i2 {
                    out[idx].nx = cx;
                    out[idx].ny = cy;
                    out[idx].nz = cz;
                }
            }
        }
        for v in &mut out {
            let len2 = v.nx * v.nx + v.ny * v.ny + v.nz * v.nz;
            if len2 > 1e-12 {
                let inv = 1.0 / len2.sqrt();
                v.nx *= inv;
                v.ny *= inv;
                v.nz *= inv;
            } else {
                v.ny = 1.0;
            }
        }
    }

    Some(out)
}

unsafe extern "C" fn js_create_geometry_attrs(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 12 {
        return JS_NewInt32(ctx, 0);
    }
    let vcount = arg_u32(ctx, argc, argv, 0) as usize;
    let pos_val = *argv.offset(1);
    let pos_kind = arg_u32(ctx, argc, argv, 2);
    let nrm_val = *argv.offset(3);
    let nrm_kind = arg_u32(ctx, argc, argv, 4);
    let uv_val = *argv.offset(5);
    let uv_kind = arg_u32(ctx, argc, argv, 6);
    let col_val = *argv.offset(7);
    let col_kind = arg_u32(ctx, argc, argv, 8);
    let col_size = arg_u32(ctx, argc, argv, 9) as usize;
    let (idx32, idx16) = extract_index_slices(ctx, *argv.offset(10));
    let allow_clusters = arg_bool(ctx, argc, argv, 11);

    let Some(verts) = pack_vertices_from_js_attrs(
        ctx,
        vcount,
        pos_val,
        pos_kind,
        nrm_val,
        nrm_kind,
        uv_val,
        uv_kind,
        col_val,
        col_kind,
        col_size,
        idx32.as_deref(),
        idx16.as_deref(),
    ) else {
        return JS_NewInt32(ctx, 0);
    };
    let id = eng.create_geometry_ex(&verts, idx32.as_deref(), idx16.as_deref(), allow_clusters);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_update_geometry_attrs(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewBool(ctx, false);
    };
    if argc < 11 {
        return JS_NewBool(ctx, false);
    }
    let geo_id = arg_u32(ctx, argc, argv, 0);
    let vcount = arg_u32(ctx, argc, argv, 1) as usize;
    let pos_val = *argv.offset(2);
    let pos_kind = arg_u32(ctx, argc, argv, 3);
    let nrm_val = *argv.offset(4);
    let nrm_kind = arg_u32(ctx, argc, argv, 5);
    let uv_val = *argv.offset(6);
    let uv_kind = arg_u32(ctx, argc, argv, 7);
    let col_val = *argv.offset(8);
    let col_kind = arg_u32(ctx, argc, argv, 9);
    let col_size = arg_u32(ctx, argc, argv, 10) as usize;

    let Some(verts) = pack_vertices_from_js_attrs(
        ctx, vcount, pos_val, pos_kind, nrm_val, nrm_kind, uv_val, uv_kind, col_val, col_kind,
        col_size, None, None,
    ) else {
        return JS_NewBool(ctx, false);
    };
    JS_NewBool(ctx, eng.update_geometry(geo_id, &verts))
}

unsafe extern "C" fn js_create_skinned_geometry_attrs(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 15 {
        return JS_NewInt32(ctx, 0);
    }
    let vcount = arg_u32(ctx, argc, argv, 0) as usize;
    let pos_val = *argv.offset(1);
    let pos_kind = arg_u32(ctx, argc, argv, 2);
    let nrm_val = *argv.offset(3);
    let nrm_kind = arg_u32(ctx, argc, argv, 4);
    let uv_val = *argv.offset(5);
    let uv_kind = arg_u32(ctx, argc, argv, 6);
    let col_val = *argv.offset(7);
    let col_kind = arg_u32(ctx, argc, argv, 8);
    let col_size = arg_u32(ctx, argc, argv, 9) as usize;
    let (idx32, idx16) = extract_index_slices(ctx, *argv.offset(10));
    let si_val = *argv.offset(11);
    let si_kind = arg_u32(ctx, argc, argv, 12);
    let sw_val = *argv.offset(13);
    let sw_kind = arg_u32(ctx, argc, argv, 14);

    let Some(verts) = pack_vertices_from_js_attrs(
        ctx,
        vcount,
        pos_val,
        pos_kind,
        nrm_val,
        nrm_kind,
        uv_val,
        uv_kind,
        col_val,
        col_kind,
        col_size,
        idx32.as_deref(),
        idx16.as_deref(),
    ) else {
        return JS_NewInt32(ctx, 0);
    };
    let Some((si_bytes, _)) = get_typed_bytes(ctx, si_val) else {
        return JS_NewInt32(ctx, 0);
    };
    let Some((sw_bytes, _)) = get_typed_bytes(ctx, sw_val) else {
        return JS_NewInt32(ctx, 0);
    };

    let mut skin_idx = vec![0u16; vcount * 4];
    let mut skin_wgt = vec![0.0f32; vcount * 4];
    for i in 0..vcount {
        let b = i * 4;
        for c in 0..4 {
            skin_idx[b + c] = read_attr_comp(si_bytes, si_kind, 4, i, c) as u16;
        }
        let w0 = read_attr_comp(sw_bytes, sw_kind, 4, i, 0);
        let w1 = read_attr_comp(sw_bytes, sw_kind, 4, i, 1);
        let w2 = read_attr_comp(sw_bytes, sw_kind, 4, i, 2);
        let w3 = read_attr_comp(sw_bytes, sw_kind, 4, i, 3);
        let sum = w0 + w1 + w2 + w3;
        let inv = if sum > 1e-5 { 1.0 / sum } else { 1.0 };
        skin_wgt[b] = w0 * inv;
        skin_wgt[b + 1] = w1 * inv;
        skin_wgt[b + 2] = w2 * inv;
        skin_wgt[b + 3] = w3 * inv;
    }

    let id = eng.create_skinned_geometry(
        &verts,
        idx32.as_deref(),
        idx16.as_deref(),
        &skin_idx,
        &skin_wgt,
    );
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_create_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 2 {
        return JS_NewInt32(ctx, 0);
    }
    let vcount = arg_u32(ctx, argc, argv, 1) as usize;
    if vcount == 0 {
        return JS_NewInt32(ctx, 0);
    }
    let Some(floats) = get_f32_slice(ctx, *argv.offset(0), vcount * 16) else {
        return JS_NewInt32(ctx, 0);
    };
    let verts = slice::from_raw_parts(floats.as_ptr().cast::<Gxm3dVertex>(), vcount);

    let (idx32, idx16) = if argc >= 3 {
        extract_index_slices(ctx, *argv.offset(2))
    } else {
        (None, None)
    };
    let allow_clusters = if argc >= 4 {
        arg_bool(ctx, argc, argv, 3)
    } else {
        true
    };
    let id = eng.create_geometry_ex(verts, idx32.as_deref(), idx16.as_deref(), allow_clusters);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_create_skinned_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 5 {
        return JS_NewInt32(ctx, 0);
    }
    let vcount = arg_u32(ctx, argc, argv, 1) as usize;
    if vcount == 0 {
        return JS_NewInt32(ctx, 0);
    }
    let Some(floats) = get_f32_slice(ctx, *argv.offset(0), vcount * 16) else {
        return JS_NewInt32(ctx, 0);
    };
    let verts = slice::from_raw_parts(floats.as_ptr().cast::<Gxm3dVertex>(), vcount);
    let (idx32, idx16) = extract_index_slices(ctx, *argv.offset(2));
    let Some(skin_idx) = get_u16_slice(ctx, *argv.offset(3), vcount * 4) else {
        return JS_NewInt32(ctx, 0);
    };
    let Some(skin_wgt) = get_f32_slice(ctx, *argv.offset(4), vcount * 4) else {
        return JS_NewInt32(ctx, 0);
    };
    let id = eng.create_skinned_geometry(verts, idx32.as_deref(), idx16.as_deref(), skin_idx, skin_wgt);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_update_skinned_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewBool(ctx, false);
    };
    if argc < 4 {
        return JS_NewBool(ctx, false);
    }
    let geo_id = arg_u32(ctx, argc, argv, 0);
    let Some(bones) = get_f32_slice(ctx, *argv.offset(1), 16) else {
        return JS_NewBool(ctx, false);
    };
    let Some(bind_mat) = get_f32_slice(ctx, *argv.offset(2), 16) else {
        return JS_NewBool(ctx, false);
    };
    let Some(bind_inv) = get_f32_slice(ctx, *argv.offset(3), 16) else {
        return JS_NewBool(ctx, false);
    };
    JS_NewBool(ctx, eng.update_skinned_geometry(geo_id, bones, bind_mat, bind_inv))
}

unsafe extern "C" fn js_create_dynamic_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 1 {
        return JS_NewInt32(ctx, 0);
    }
    let max_verts = arg_u32(ctx, argc, argv, 0);
    let id = eng.create_dynamic_geometry(max_verts);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_update_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewBool(ctx, false);
    };
    if argc < 3 {
        return JS_NewBool(ctx, false);
    }
    let geo_id = arg_u32(ctx, argc, argv, 0);
    let vcount = arg_u32(ctx, argc, argv, 2) as usize;
    if vcount == 0 {
        return JS_NewBool(ctx, false);
    }
    let Some(floats) = get_f32_slice(ctx, *argv.offset(1), vcount * 16) else {
        return JS_NewBool(ctx, false);
    };
    let verts = slice::from_raw_parts(floats.as_ptr().cast::<Gxm3dVertex>(), vcount);
    JS_NewBool(ctx, eng.update_geometry(geo_id, verts))
}

unsafe extern "C" fn js_dispose_geometry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            eng.dispose_geometry(arg_u32(ctx, argc, argv, 0));
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_upsert_instance_pool(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 4 {
        return JS_NewInt32(ctx, 0);
    }
    let pool_id = arg_u32(ctx, argc, argv, 0);
    let count = arg_u32(ctx, argc, argv, 3) as usize;
    if count == 0 {
        return JS_NewInt32(ctx, 0);
    }
    let Some(mats) = get_f32_slice(ctx, *argv.offset(1), count * 16) else {
        return JS_NewInt32(ctx, 0);
    };
    let cval = *argv.offset(2);
    let cols = if !JS_IsNull(cval) && !JS_IsUndefined(cval) {
        get_f32_slice(ctx, cval, count * 3)
    } else {
        None
    };
    let id = eng.upsert_instance_pool(pool_id, mats, cols, count);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_dispose_instance_pool(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            eng.dispose_instance_pool(arg_u32(ctx, argc, argv, 0));
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_draw_instance_pool(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 6 {
            let pool_id = arg_u32(ctx, argc, argv, 0);
            let geo_id = arg_u32(ctx, argc, argv, 1);
            let tex_id = arg_u32(ctx, argc, argv, 2);
            let count = arg_u32(ctx, argc, argv, 3) as usize;
            let flags = arg_u32(ctx, argc, argv, 5);
            if let Some(p) = get_f32_slice(ctx, *argv.offset(4), 14) {
                let parent_cm = if argc >= 7 {
                    let pv = *argv.offset(6);
                    if !JS_IsNull(pv) && !JS_IsUndefined(pv) {
                        get_f32_slice(ctx, pv, 16).map(|s| {
                            let mut m = [0.0f32; 16];
                            m.copy_from_slice(&s[..16]);
                            m
                        })
                    } else {
                        None
                    }
                } else {
                    None
                };
                eng.draw_instance_pool(pool_id, geo_id, tex_id, count, parent_cm, p, flags);
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_create_texture(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 3 {
        return JS_NewInt32(ctx, 0);
    }
    let w = arg_u32(ctx, argc, argv, 1);
    let h = arg_u32(ctx, argc, argv, 2);
    let Some((bytes, _)) = get_typed_bytes(ctx, *argv.offset(0)) else {
        return JS_NewInt32(ctx, 0);
    };
    let px = (w as usize).saturating_mul(h as usize);
    let channels = if bytes.len() >= px * 4 {
        4
    } else if bytes.len() >= px * 3 {
        3
    } else {
        return JS_NewInt32(ctx, 0);
    };
    let repeat = if argc >= 4 { arg_bool(ctx, argc, argv, 3) } else { true };
    let linear = if argc >= 5 { arg_bool(ctx, argc, argv, 4) } else { true };
    let id = eng.create_texture(bytes, w, h, channels, repeat, linear);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_update_texture(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewBool(ctx, false);
    };
    if argc < 4 {
        return JS_NewBool(ctx, false);
    }
    let tex_id = arg_u32(ctx, argc, argv, 0);
    let w = arg_u32(ctx, argc, argv, 2);
    let h = arg_u32(ctx, argc, argv, 3);
    let Some((bytes, _)) = get_typed_bytes(ctx, *argv.offset(1)) else {
        return JS_NewBool(ctx, false);
    };
    let px = (w as usize).saturating_mul(h as usize);
    let channels = if bytes.len() >= px * 4 {
        4
    } else if bytes.len() >= px * 3 {
        3
    } else {
        return JS_NewBool(ctx, false);
    };
    JS_NewBool(ctx, eng.update_texture(tex_id, bytes, w, h, channels))
}

unsafe extern "C" fn js_set_texture_sampling(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 4 {
            eng.set_texture_sampling(
                arg_u32(ctx, argc, argv, 0),
                arg_bool(ctx, argc, argv, 1),
                arg_bool(ctx, argc, argv, 2),
                arg_bool(ctx, argc, argv, 3),
            );
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_dispose_texture(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            eng.dispose_texture(arg_u32(ctx, argc, argv, 0));
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_begin_frame(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        eng.begin_frame(
            arg_f64(ctx, argc, argv, 0) as f32,
            arg_f64(ctx, argc, argv, 1) as f32,
            arg_f64(ctx, argc, argv, 2) as f32,
            if argc >= 4 { arg_f64(ctx, argc, argv, 3) as f32 } else { 1.0 },
        );
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_sky(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        let enabled = argc >= 1 && arg_bool(ctx, argc, argv, 0);
        if !enabled {
            eng.set_sky(false, None);
        } else if argc >= 2 {
            if let Some(p) = get_f32_slice(ctx, *argv.offset(1), 15) {
                eng.set_sky(true, Some(p));
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_camera(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            if let Some(p) = get_f32_slice(ctx, *argv.offset(0), 31) {
                eng.set_camera(p);
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_lights(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            if let Some(p) = get_f32_slice(ctx, *argv.offset(0), 36) {
                eng.set_lights(p);
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_fog(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 4 {
            eng.set_fog(
                arg_f64(ctx, argc, argv, 0) as f32,
                arg_f64(ctx, argc, argv, 1) as f32,
                arg_f64(ctx, argc, argv, 2) as f32,
                arg_f64(ctx, argc, argv, 3) as f32,
            );
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_environment(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 1 {
            eng.set_environment(arg_u32(ctx, argc, argv, 0));
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_bloom(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        let enabled = argc >= 1 && arg_bool(ctx, argc, argv, 0);
        let threshold = if argc >= 2 { arg_f64(ctx, argc, argv, 1) as f32 } else { 0.58 };
        let intensity = if argc >= 3 { arg_f64(ctx, argc, argv, 2) as f32 } else { 0.55 };
        eng.set_bloom(enabled, threshold, intensity);
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_set_mirror(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        let enabled = argc >= 1 && arg_bool(ctx, argc, argv, 0);
        if !enabled {
            eng.set_mirror(false, 0.0, 0.0, 0, 0, None);
        } else if argc >= 6 {
            let plane_y = arg_f64(ctx, argc, argv, 1) as f32;
            let refl = arg_f64(ctx, argc, argv, 2) as f32;
            let geo_id = arg_u32(ctx, argc, argv, 3);
            let tex_id = arg_u32(ctx, argc, argv, 4);
            if let Some(p) = get_f32_slice(ctx, *argv.offset(5), 28) {
                eng.set_mirror(true, plane_y, refl, geo_id, tex_id, Some(p));
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_draw_mesh(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 4 {
            let geo_id = arg_u32(ctx, argc, argv, 0);
            let tex_id = arg_u32(ctx, argc, argv, 1);
            let flags = arg_u32(ctx, argc, argv, 3);
            let mr_tex_id = if argc >= 5 { arg_u32(ctx, argc, argv, 4) } else { 0 };
            let em_tex_id = if argc >= 6 { arg_u32(ctx, argc, argv, 5) } else { 0 };
            let nrm_tex_id = if argc >= 7 { arg_u32(ctx, argc, argv, 6) } else { 0 };
            if let Some(p) = get_f32_slice(ctx, *argv.offset(2), 30) {
                eng.draw_mesh(geo_id, tex_id, mr_tex_id, em_tex_id, nrm_tex_id, p, flags);
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_draw_mesh_range(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 6 {
            let geo_id = arg_u32(ctx, argc, argv, 0);
            let idx_start = arg_u32(ctx, argc, argv, 1);
            let idx_count = arg_u32(ctx, argc, argv, 2);
            let tex_id = arg_u32(ctx, argc, argv, 3);
            let flags = arg_u32(ctx, argc, argv, 5);
            let mr_tex_id = if argc >= 7 { arg_u32(ctx, argc, argv, 6) } else { 0 };
            let em_tex_id = if argc >= 8 { arg_u32(ctx, argc, argv, 7) } else { 0 };
            let nrm_tex_id = if argc >= 9 { arg_u32(ctx, argc, argv, 8) } else { 0 };
            if idx_count >= 3 {
                if let Some(p) = get_f32_slice(ctx, *argv.offset(4), 30) {
                    eng.draw_mesh_range(
                        geo_id,
                        Some((idx_start, idx_count)),
                        tex_id,
                        mr_tex_id,
                        em_tex_id,
                        nrm_tex_id,
                        p,
                        flags,
                    );
                }
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_draw_instanced(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 7 {
            let geo_id = arg_u32(ctx, argc, argv, 0);
            let tex_id = arg_u32(ctx, argc, argv, 1);
            let count = arg_u32(ctx, argc, argv, 4) as usize;
            let flags = arg_u32(ctx, argc, argv, 6);
            if count > 0 {
                if let (Some(mats), Some(p)) = (
                    get_f32_slice(ctx, *argv.offset(2), count * 16),
                    get_f32_slice(ctx, *argv.offset(5), 14),
                ) {
                    let cval = *argv.offset(3);
                    let cols = if !JS_IsNull(cval) && !JS_IsUndefined(cval) {
                        get_f32_slice(ctx, cval, count * 3)
                    } else {
                        None
                    };
                    let parent_cm = if argc >= 8 {
                        let pv = *argv.offset(7);
                        if !JS_IsNull(pv) && !JS_IsUndefined(pv) {
                            get_f32_slice(ctx, pv, 16).map(|s| {
                                let mut m = [0.0f32; 16];
                                m.copy_from_slice(&s[..16]);
                                m
                            })
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    eng.draw_instanced_ex(geo_id, tex_id, mats, cols, count, parent_cm, p, flags);
                }
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_draw_unlit(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        if argc >= 4 {
            let geo_id = arg_u32(ctx, argc, argv, 0);
            let prim_type = arg_u32(ctx, argc, argv, 1);
            let flags = arg_u32(ctx, argc, argv, 3);
            if let Some(p) = get_f32_slice(ctx, *argv.offset(2), 22) {
                eng.draw_unlit(geo_id, prim_type, p, flags);
            }
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_end_frame(
    _ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    if let Some(eng) = engine_mut() {
        eng.end_frame();
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_get_stats(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let obj = JS_NewObject(ctx);
    if let Some(eng) = engine_mut() {
        let st = eng.get_stats();
        JS_SetPropertyStr(ctx, obj, c"drawCalls".as_ptr(), JS_NewInt32(ctx, st.draw_calls as i32));
        JS_SetPropertyStr(ctx, obj, c"triangles".as_ptr(), JS_NewInt32(ctx, st.triangles as i32));
        JS_SetPropertyStr(ctx, obj, c"points".as_ptr(), JS_NewInt32(ctx, st.points as i32));
        JS_SetPropertyStr(ctx, obj, c"lines".as_ptr(), JS_NewInt32(ctx, st.lines as i32));
        JS_SetPropertyStr(ctx, obj, c"geometries".as_ptr(), JS_NewInt32(ctx, st.geometries as i32));
        JS_SetPropertyStr(ctx, obj, c"textures".as_ptr(), JS_NewInt32(ctx, st.textures as i32));
        JS_SetPropertyStr(ctx, obj, c"vramBytes".as_ptr(), JS_NewFloat64(ctx, st.vram_bytes as f64));
        JS_SetPropertyStr(ctx, obj, c"tvWidth".as_ptr(), JS_NewInt32(ctx, st.tv_width as i32));
        JS_SetPropertyStr(ctx, obj, c"tvHeight".as_ptr(), JS_NewInt32(ctx, st.tv_height as i32));
        JS_SetPropertyStr(ctx, obj, c"renderMs".as_ptr(), JS_NewFloat64(ctx, st.render_ms as f64));
        JS_SetPropertyStr(ctx, obj, c"culledObjects".as_ptr(), JS_NewInt32(ctx, st.culled_objects as i32));
        JS_SetPropertyStr(ctx, obj, c"culledClusters".as_ptr(), JS_NewInt32(ctx, st.culled_clusters as i32));
        JS_SetPropertyStr(ctx, obj, c"culledInstances".as_ptr(), JS_NewInt32(ctx, st.culled_instances as i32));
    }
    obj
}

// ---------------------------------------------------------------------------
// Native ARMv7 `meshopt` glTF Buffer Decompression
// ---------------------------------------------------------------------------

unsafe extern "C" fn js_meshopt_decode(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 5 {
        return JS_NewBool(ctx, false);
    }
    let count = arg_u32(ctx, argc, argv, 1) as usize;
    let stride = arg_u32(ctx, argc, argv, 2) as usize;
    let Some(mode) = arg_string(ctx, argc, argv, 4) else {
        return JS_NewBool(ctx, false);
    };
    let filter = arg_string(ctx, argc, argv, 5);
    let Some((src_bytes, _)) = get_typed_bytes(ctx, *argv.offset(3)) else {
        return JS_NewBool(ctx, false);
    };
    let src_ptr = src_bytes.as_ptr();
    let src_len = src_bytes.len();
    let Some((dst_bytes, _)) = get_typed_bytes_mut(ctx, *argv.offset(0)) else {
        return JS_NewBool(ctx, false);
    };
    let src_slice = slice::from_raw_parts(src_ptr, src_len);
    let ok = meshopt::decode_gltf_buffer(
        dst_bytes,
        count,
        stride,
        src_slice,
        &mode,
        filter.as_deref(),
    )
    .is_ok();
    JS_NewBool(ctx, ok)
}

unsafe extern "C" fn js_utf8_decode(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 1 {
        return JS_NewStringLen(ctx, b"".as_ptr(), 0);
    }
    let Some((bytes, _)) = get_typed_bytes(ctx, *argv.offset(0)) else {
        return JS_NewStringLen(ctx, b"".as_ptr(), 0);
    };
    if bytes.is_empty() {
        return JS_NewStringLen(ctx, b"".as_ptr(), 0);
    }
    if core::str::from_utf8(bytes).is_ok() {
        JS_NewStringLen(ctx, bytes.as_ptr(), bytes.len())
    } else {
        let lossy = String::from_utf8_lossy(bytes);
        JS_NewStringLen(ctx, lossy.as_ptr(), lossy.len())
    }
}

unsafe extern "C" fn js_utf8_encode(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 1 {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let v = *argv.offset(0);
    if JS_IsNull(v) || JS_IsUndefined(v) {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let mut len: usize = 0;
    let ptr = JS_ToCStringLen2(ctx, &mut len, v, 0);
    if ptr.is_null() {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let ab = JS_NewArrayBufferCopy(
        ctx,
        if len == 0 { b"".as_ptr() } else { ptr.cast::<u8>() },
        len,
    );
    JS_FreeCString(ctx, ptr);
    ab
}

unsafe extern "C" fn js_base64_decode(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 1 {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let v = *argv.offset(0);
    if JS_IsNull(v) || JS_IsUndefined(v) {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let mut len: usize = 0;
    let ptr = JS_ToCStringLen2(ctx, &mut len, v, 0);
    if ptr.is_null() {
        return JS_NewArrayBufferCopy(ctx, b"".as_ptr(), 0);
    }
    let raw = slice::from_raw_parts(ptr.cast::<u8>(), len);
    let mut out = Vec::with_capacity((len * 3) / 4 + 4);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for &b in raw {
        let val: i32 = match b {
            b'A'..=b'Z' => (b - b'A') as i32,
            b'a'..=b'z' => (b - b'a' + 26) as i32,
            b'0'..=b'9' => (b - b'0' + 52) as i32,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    JS_FreeCString(ctx, ptr);
    JS_NewArrayBufferCopy(
        ctx,
        if out.is_empty() { b"".as_ptr() } else { out.as_ptr() },
        out.len(),
    )
}

unsafe extern "C" fn js_sha256(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let bytes: &[u8] = if argc >= 1 {
        get_typed_bytes(ctx, *argv.offset(0)).map(|(b, _)| b).unwrap_or(&[])
    } else {
        &[]
    };
    let digest = Sha256::digest(bytes);
    JS_NewArrayBufferCopy(ctx, digest.as_ptr(), digest.len())
}

unsafe extern "C" fn js_sha256_hex(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let bytes: &[u8] = if argc >= 1 {
        get_typed_bytes(ctx, *argv.offset(0)).map(|(b, _)| b).unwrap_or(&[])
    } else {
        &[]
    };
    let digest = Sha256::digest(bytes);
    let mut hex = [0u8; 64];
    for (i, &b) in digest.iter().enumerate() {
        hex[i * 2] = HEX[(b >> 4) as usize];
        hex[i * 2 + 1] = HEX[(b & 0x0f) as usize];
    }
    JS_NewStringLen(ctx, hex.as_ptr(), 64)
}

unsafe extern "C" fn js_gc(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let rt = JS_GetRuntime(ctx);
    if !rt.is_null() {
        JS_RunGC(rt);
        JS_RunGC(rt);
        JS_RunGC(rt);
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_request_vm_reboot(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let state = arg_string(ctx, argc, argv, 0);
    if let Ok(mut guard) = G_VM_BOOT_STATE.lock() {
        *guard = state;
    }
    G_VM_REBOOT_REQUESTED.store(true, Ordering::Release);
    JS_UNDEFINED
}

unsafe extern "C" fn js_consume_vm_boot_state(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    if let Ok(mut guard) = G_VM_BOOT_STATE.lock() {
        if let Some(s) = guard.take() {
            return JS_NewStringLen(ctx, s.as_ptr(), s.len());
        }
    }
    JS_UNDEFINED
}

/// Native ARMv7 Cortex-A9 vertex normal computation for `BufferGeometry.computeVertexNormals()`.
/// Returns `Int8Array` (`normalized: true`, 3 bytes/vert) when `vcount > 4096` (saving 4x RAM on
/// 1M-vertex anatomy models) or `Float32Array` (12 bytes/vert) when `vcount <= 4096`.
unsafe extern "C" fn js_compute_vertex_normals(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 3 {
        return JS_UNDEFINED;
    }
    let vcount = arg_u32(ctx, argc, argv, 0) as usize;
    if vcount == 0 {
        return JS_UNDEFINED;
    }
    let pos_val = *argv.offset(1);
    let pos_kind = arg_u32(ctx, argc, argv, 2);
    let Some((pos_bytes, _)) = get_typed_bytes(ctx, pos_val) else {
        return JS_UNDEFINED;
    };
    let (idx32, idx16) = if argc >= 4 {
        extract_index_slices(ctx, *argv.offset(3))
    } else {
        (None, None)
    };

    let fast_pos = if pos_kind == 0
        && pos_bytes.len() >= vcount * 12
        && (pos_bytes.as_ptr() as usize) & 3 == 0
    {
        Some(slice::from_raw_parts(pos_bytes.as_ptr().cast::<f32>(), vcount * 3))
    } else {
        None
    };

    #[inline(always)]
    unsafe fn get_pos(
        i: usize,
        fast_pos: Option<&[f32]>,
        pos_bytes: &[u8],
        pos_kind: u32,
    ) -> [f32; 3] {
        if let Some(fp) = fast_pos {
            let p3 = i * 3;
            [fp[p3], fp[p3 + 1], fp[p3 + 2]]
        } else {
            [
                read_attr_comp(pos_bytes, pos_kind, 3, i, 0),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 1),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 2),
            ]
        }
    }

    let mut acc = vec![0.0f32; vcount * 3];
    if let Some(ref i16s) = idx16 {
        let tris = i16s.len() / 3;
        for t in 0..tris {
            let i0 = i16s[t * 3] as usize;
            let i1 = i16s[t * 3 + 1] as usize;
            let i2 = i16s[t * 3 + 2] as usize;
            if i0 < vcount && i1 < vcount && i2 < vcount {
                let p0 = get_pos(i0, fast_pos, pos_bytes, pos_kind);
                let p1 = get_pos(i1, fast_pos, pos_bytes, pos_kind);
                let p2 = get_pos(i2, fast_pos, pos_bytes, pos_kind);
                let ax = p1[0] - p0[0];
                let ay = p1[1] - p0[1];
                let az = p1[2] - p0[2];
                let bx = p2[0] - p0[0];
                let by = p2[1] - p0[1];
                let bz = p2[2] - p0[2];
                let cx = ay * bz - az * by;
                let cy = az * bx - ax * bz;
                let cz = ax * by - ay * bx;
                for idx in [i0, i1, i2] {
                    let o = idx * 3;
                    acc[o] += cx;
                    acc[o + 1] += cy;
                    acc[o + 2] += cz;
                }
            }
        }
    } else if let Some(ref i32s) = idx32 {
        let tris = i32s.len() / 3;
        for t in 0..tris {
            let i0 = i32s[t * 3] as usize;
            let i1 = i32s[t * 3 + 1] as usize;
            let i2 = i32s[t * 3 + 2] as usize;
            if i0 < vcount && i1 < vcount && i2 < vcount {
                let p0 = get_pos(i0, fast_pos, pos_bytes, pos_kind);
                let p1 = get_pos(i1, fast_pos, pos_bytes, pos_kind);
                let p2 = get_pos(i2, fast_pos, pos_bytes, pos_kind);
                let ax = p1[0] - p0[0];
                let ay = p1[1] - p0[1];
                let az = p1[2] - p0[2];
                let bx = p2[0] - p0[0];
                let by = p2[1] - p0[1];
                let bz = p2[2] - p0[2];
                let cx = ay * bz - az * by;
                let cy = az * bx - ax * bz;
                let cz = ax * by - ay * bx;
                for idx in [i0, i1, i2] {
                    let o = idx * 3;
                    acc[o] += cx;
                    acc[o + 1] += cy;
                    acc[o + 2] += cz;
                }
            }
        }
    } else {
        let tris = vcount / 3;
        for t in 0..tris {
            let i0 = t * 3;
            let p0 = get_pos(i0, fast_pos, pos_bytes, pos_kind);
            let p1 = get_pos(i0 + 1, fast_pos, pos_bytes, pos_kind);
            let p2 = get_pos(i0 + 2, fast_pos, pos_bytes, pos_kind);
            let ax = p1[0] - p0[0];
            let ay = p1[1] - p0[1];
            let az = p1[2] - p0[2];
            let bx = p2[0] - p0[0];
            let by = p2[1] - p0[1];
            let bz = p2[2] - p0[2];
            let cx = ay * bz - az * by;
            let cy = az * bx - ax * bz;
            let cz = ax * by - ay * bx;
            for idx in i0..=i0 + 2 {
                let o = idx * 3;
                acc[o] = cx;
                acc[o + 1] = cy;
                acc[o + 2] = cz;
            }
        }
    }

    if vcount > 4096 {
        let mut q = vec![0u8; vcount * 3];
        for i in 0..vcount {
            let o = i * 3;
            let nx = acc[o];
            let ny = acc[o + 1];
            let nz = acc[o + 2];
            let l2 = nx * nx + ny * ny + nz * nz;
            if l2 > 1e-12 {
                let inv = 127.0 / l2.sqrt();
                q[o] = ((nx * inv).round().clamp(-127.0, 127.0) as i8) as u8;
                q[o + 1] = ((ny * inv).round().clamp(-127.0, 127.0) as i8) as u8;
                q[o + 2] = ((nz * inv).round().clamp(-127.0, 127.0) as i8) as u8;
            } else {
                q[o + 1] = 127;
            }
        }
        drop(acc);
        JS_NewArrayBufferCopy(ctx, q.as_ptr(), q.len())
    } else {
        for i in 0..vcount {
            let o = i * 3;
            let nx = acc[o];
            let ny = acc[o + 1];
            let nz = acc[o + 2];
            let l2 = nx * nx + ny * ny + nz * nz;
            if l2 > 1e-12 {
                let inv = 1.0 / l2.sqrt();
                acc[o] = nx * inv;
                acc[o + 1] = ny * inv;
                acc[o + 2] = nz * inv;
            } else {
                acc[o] = 0.0;
                acc[o + 1] = 1.0;
                acc[o + 2] = 0.0;
            }
        }
        JS_NewArrayBufferCopy(ctx, acc.as_ptr().cast::<u8>(), acc.len() * 4)
    }
}

/// Native ARMv7 AABB + BoundingSphere computation (`Float32Array(10)`):
/// `[minX, minY, minZ, maxX, maxY, maxZ, cx, cy, cz, radius]`
unsafe extern "C" fn js_compute_bounds(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 3 {
        return JS_UNDEFINED;
    }
    let vcount = arg_u32(ctx, argc, argv, 0) as usize;
    if vcount == 0 {
        return JS_UNDEFINED;
    }
    let Some((pos_bytes, _)) = get_typed_bytes(ctx, *argv.offset(1)) else {
        return JS_UNDEFINED;
    };
    let pos_kind = arg_u32(ctx, argc, argv, 2);
    let fast_pos = if pos_kind == 0
        && pos_bytes.len() >= vcount * 12
        && (pos_bytes.as_ptr() as usize) & 3 == 0
    {
        Some(slice::from_raw_parts(pos_bytes.as_ptr().cast::<f32>(), vcount * 3))
    } else {
        None
    };

    let mut min_p = [f32::INFINITY; 3];
    let mut max_p = [f32::NEG_INFINITY; 3];
    for i in 0..vcount {
        let (x, y, z) = if let Some(fp) = fast_pos {
            let p3 = i * 3;
            (fp[p3], fp[p3 + 1], fp[p3 + 2])
        } else {
            (
                read_attr_comp(pos_bytes, pos_kind, 3, i, 0),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 1),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 2),
            )
        };
        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
            continue;
        }
        if x < min_p[0] { min_p[0] = x; }
        if y < min_p[1] { min_p[1] = y; }
        if z < min_p[2] { min_p[2] = z; }
        if x > max_p[0] { max_p[0] = x; }
        if y > max_p[1] { max_p[1] = y; }
        if z > max_p[2] { max_p[2] = z; }
    }
    if !min_p[0].is_finite() {
        let zeros = [0.0f32; 10];
        return JS_NewArrayBufferCopy(ctx, zeros.as_ptr().cast::<u8>(), 40);
    }
    let cx = (min_p[0] + max_p[0]) * 0.5;
    let cy = (min_p[1] + max_p[1]) * 0.5;
    let cz = (min_p[2] + max_p[2]) * 0.5;
    let mut max_r2 = 0.0f32;
    for i in 0..vcount {
        let (x, y, z) = if let Some(fp) = fast_pos {
            let p3 = i * 3;
            (fp[p3], fp[p3 + 1], fp[p3 + 2])
        } else {
            (
                read_attr_comp(pos_bytes, pos_kind, 3, i, 0),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 1),
                read_attr_comp(pos_bytes, pos_kind, 3, i, 2),
            )
        };
        let dx = x - cx;
        let dy = y - cy;
        let dz = z - cz;
        let r2 = dx * dx + dy * dy + dz * dz;
        if r2 > max_r2 {
            max_r2 = r2;
        }
    }
    let out = [
        min_p[0],
        min_p[1],
        min_p[2],
        max_p[0],
        max_p[1],
        max_p[2],
        cx,
        cy,
        cz,
        max_r2.sqrt(),
    ];
    JS_NewArrayBufferCopy(ctx, out.as_ptr().cast::<u8>(), 40)
}

// ---------------------------------------------------------------------------
// Async 3-Tier Network Fetch & Background Texture Decode -> GXM CDRAM Upload
// ---------------------------------------------------------------------------

unsafe extern "C" fn js_fetch_start(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(url) = arg_string(ctx, argc, argv, 0) else {
        return JS_NewInt32(ctx, 0);
    };
    let method = arg_string(ctx, argc, argv, 1).unwrap_or_else(|| "GET".into());
    let id = net_cache::fetch_start(url, method);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_fetch_poll(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let cap = if argc >= 1 {
        (arg_u32(ctx, argc, argv, 0) as usize).clamp(1, 32)
    } else {
        12
    };
    let items = net_cache::poll_fetches(cap);
    let arr = JS_NewArray(ctx);
    for (idx, item) in items.into_iter().enumerate() {
        let obj = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, obj, c"id".as_ptr(), JS_NewInt32(ctx, item.id as i32));
        JS_SetPropertyStr(ctx, obj, c"status".as_ptr(), JS_NewInt32(ctx, item.status as i32));
        JS_SetPropertyStr(
            ctx,
            obj,
            c"mime".as_ptr(),
            JS_NewStringLen(ctx, item.mime.as_ptr(), item.mime.len()),
        );
        JS_SetPropertyStr(
            ctx,
            obj,
            c"url".as_ptr(),
            JS_NewStringLen(ctx, item.url.as_ptr(), item.url.len()),
        );
        if let Some(err) = item.error {
            JS_SetPropertyStr(
                ctx,
                obj,
                c"error".as_ptr(),
                JS_NewStringLen(ctx, err.as_ptr(), err.len()),
            );
        } else {
            let ptr = if item.body.is_empty() {
                b"".as_ptr()
            } else {
                item.body.as_ptr()
            };
            let ab = JS_NewArrayBufferCopy(ctx, ptr, item.body.len());
            JS_SetPropertyStr(ctx, obj, c"body".as_ptr(), ab);
        }
        JS_SetPropertyUint32(ctx, arr, idx as u32, obj);
    }
    arr
}

unsafe extern "C" fn js_fetch_texture_start(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(url) = arg_string(ctx, argc, argv, 0) else {
        return JS_NewInt32(ctx, 0);
    };
    let max_dim = if argc >= 2 { arg_u32(ctx, argc, argv, 1) } else { 512 };
    let flip_y = if argc >= 3 { arg_bool(ctx, argc, argv, 2) } else { false };
    let repeat = if argc >= 4 { arg_bool(ctx, argc, argv, 3) } else { true };
    let linear = if argc >= 5 { arg_bool(ctx, argc, argv, 4) } else { true };
    let id = net_cache::fetch_texture_start(url, max_dim, flip_y, repeat, linear);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_decode_texture_start(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    if argc < 1 {
        return JS_NewInt32(ctx, 0);
    }
    let Some((bytes, _)) = get_typed_bytes(ctx, *argv.offset(0)) else {
        return JS_NewInt32(ctx, 0);
    };
    let max_dim = if argc >= 2 { arg_u32(ctx, argc, argv, 1) } else { 512 };
    let flip_y = if argc >= 3 { arg_bool(ctx, argc, argv, 2) } else { false };
    let repeat = if argc >= 4 { arg_bool(ctx, argc, argv, 3) } else { true };
    let linear = if argc >= 5 { arg_bool(ctx, argc, argv, 4) } else { true };
    let id = net_cache::decode_bytes_start(bytes.to_vec(), max_dim, flip_y, repeat, linear);
    JS_NewInt32(ctx, id as i32)
}

unsafe extern "C" fn js_poll_textures(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let cap = if argc >= 1 {
        (arg_u32(ctx, argc, argv, 0) as usize).clamp(1, 16)
    } else {
        6
    };
    let jobs = net_cache::poll_images(cap);
    let arr = JS_NewArray(ctx);
    let mut eng_opt = engine_mut();
    for (idx, job) in jobs.into_iter().enumerate() {
        let obj = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, obj, c"id".as_ptr(), JS_NewInt32(ctx, job.id as i32));
        match (job.image, eng_opt.as_deref_mut()) {
            (Ok(img), Some(eng)) => {
                let tex_id = eng.create_texture(
                    &img.pixels,
                    img.width,
                    img.height,
                    img.channels,
                    job.repeat,
                    job.linear,
                );
                if tex_id > 0 {
                    JS_SetPropertyStr(ctx, obj, c"texId".as_ptr(), JS_NewInt32(ctx, tex_id as i32));
                    JS_SetPropertyStr(ctx, obj, c"width".as_ptr(), JS_NewInt32(ctx, img.width as i32));
                    JS_SetPropertyStr(ctx, obj, c"height".as_ptr(), JS_NewInt32(ctx, img.height as i32));
                } else {
                    let msg = "GXM texture allocation failed";
                    JS_SetPropertyStr(
                        ctx,
                        obj,
                        c"error".as_ptr(),
                        JS_NewStringLen(ctx, msg.as_ptr(), msg.len()),
                    );
                }
            }
            (Err(err), _) => {
                JS_SetPropertyStr(
                    ctx,
                    obj,
                    c"error".as_ptr(),
                    JS_NewStringLen(ctx, err.as_ptr(), err.len()),
                );
            }
            (_, None) => {
                let msg = "GXM engine unavailable";
                JS_SetPropertyStr(
                    ctx,
                    obj,
                    c"error".as_ptr(),
                    JS_NewStringLen(ctx, msg.as_ptr(), msg.len()),
                );
            }
        }
        JS_SetPropertyUint32(ctx, arr, idx as u32, obj);
    }
    arr
}

// ---------------------------------------------------------------------------
// Persistent Save Storage, Hardware Telemetry & Compute Engine
// ---------------------------------------------------------------------------

unsafe extern "C" fn js_storage_read(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(ns) = arg_string(ctx, argc, argv, 0) else {
        return JS_UNDEFINED;
    };
    if let Some(s) = net_cache::storage_read(&ns) {
        JS_NewStringLen(ctx, s.as_ptr(), s.len())
    } else {
        JS_UNDEFINED
    }
}

unsafe extern "C" fn js_storage_write(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let (Some(ns), Some(val)) = (
        arg_string(ctx, argc, argv, 0),
        arg_string(ctx, argc, argv, 1),
    ) else {
        return JS_NewBool(ctx, false);
    };
    JS_NewBool(ctx, net_cache::storage_write(&ns, &val))
}

unsafe extern "C" fn js_get_frame_timing(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let obj = JS_NewObject(ctx);
    let timing = pocketjs_vita::frame_timing::averages();
    JS_SetPropertyStr(ctx, obj, c"advanceUs".as_ptr(), JS_NewFloat64(ctx, timing.advance as f64));
    JS_SetPropertyStr(ctx, obj, c"renderUs".as_ptr(), JS_NewFloat64(ctx, timing.render as f64));
    JS_SetPropertyStr(ctx, obj, c"gpuWaitUs".as_ptr(), JS_NewFloat64(ctx, timing.gpu_wait as f64));
    JS_SetPropertyStr(ctx, obj, c"frameUs".as_ptr(), JS_NewFloat64(ctx, timing.frame as f64));

    let mut mem: vitasdk_sys::SceKernelFreeMemorySizeInfo = core::mem::zeroed();
    mem.size = core::mem::size_of_val(&mem) as i32;
    if vitasdk_sys::sceKernelGetFreeMemorySize(&mut mem) >= 0 {
        JS_SetPropertyStr(ctx, obj, c"freeCdramBytes".as_ptr(), JS_NewFloat64(ctx, mem.size_cdram as f64));
        JS_SetPropertyStr(ctx, obj, c"freeUserBytes".as_ptr(), JS_NewFloat64(ctx, mem.size_user as f64));
    }
    obj
}

unsafe extern "C" fn js_set_guest_telemetry(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let s = arg_string(ctx, argc, argv, 0);
    if let Ok(mut g) = G_GUEST_TELEMETRY.try_lock() {
        *g = s;
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_spu_marching_cubes(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 7 {
        return JS_NewInt32(ctx, 0);
    }
    let geo_id = arg_u32(ctx, argc, argv, 0);
    let grid_n = arg_u32(ctx, argc, argv, 1) as usize;
    let bounds_half = arg_f64(ctx, argc, argv, 2) as f32;
    let iso = arg_f64(ctx, argc, argv, 3) as f32;
    let color_mode = arg_u32(ctx, argc, argv, 5);
    let Some(balls_f32) = get_f32_slice(ctx, *argv.offset(6), 4) else {
        return JS_NewInt32(ctx, 0);
    };
    let bcount = balls_f32.len() / 4;
    let balls = slice::from_raw_parts(balls_f32.as_ptr().cast::<[f32; 4]>(), bcount);

    let Some(dst_slice) = eng.map_dynamic_mut(geo_id) else {
        return JS_NewInt32(ctx, 0);
    };
    let dst_ptr = dst_slice.as_mut_ptr();
    let dst_len = dst_slice.len();
    let dst_mut = slice::from_raw_parts_mut(dst_ptr, dst_len);
    let produced = eng
        .compute
        .marching_cubes(dst_mut, grid_n, bounds_half, iso, color_mode, balls);
    eng.commit_dynamic(geo_id, produced as u32);
    JS_NewInt32(ctx, produced as i32)
}

unsafe extern "C" fn js_spu_init_particles(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewBool(ctx, false);
    };
    if argc < 3 {
        return JS_NewBool(ctx, false);
    }
    let count = arg_u32(ctx, argc, argv, 0) as usize;
    let inner_r = arg_f64(ctx, argc, argv, 1) as f32;
    let outer_r = arg_f64(ctx, argc, argv, 2) as f32;
    JS_NewBool(ctx, eng.compute.init_particles(count, inner_r, outer_r))
}

unsafe extern "C" fn js_spu_step_particles(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: i32,
    argv: *mut JSValue,
) -> JSValue {
    let Some(eng) = engine_mut() else {
        return JS_NewInt32(ctx, 0);
    };
    if argc < 5 {
        return JS_NewInt32(ctx, 0);
    }
    let geo_id = arg_u32(ctx, argc, argv, 0);
    let count = arg_u32(ctx, argc, argv, 1) as usize;
    let time = arg_f64(ctx, argc, argv, 2) as f32;
    let curl_amp = arg_f64(ctx, argc, argv, 3) as f32;
    let swirl_speed = arg_f64(ctx, argc, argv, 4) as f32;

    let Some(dst_slice) = eng.map_dynamic_mut(geo_id) else {
        return JS_NewInt32(ctx, 0);
    };
    let dst_ptr = dst_slice.as_mut_ptr();
    let dst_len = dst_slice.len();
    let dst_mut = slice::from_raw_parts_mut(dst_ptr, dst_len);
    let produced = eng
        .compute
        .step_particles(dst_mut, count, time, curl_amp, swirl_speed);
    eng.commit_dynamic(geo_id, produced as u32);
    JS_NewInt32(ctx, produced as i32)
}

unsafe extern "C" fn js_get_spu_stats(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let obj = JS_NewObject(ctx);
    if let Some(eng) = engine_mut() {
        let st = eng.compute.stats;
        JS_SetPropertyStr(ctx, obj, c"activeSpus".as_ptr(), JS_NewInt32(ctx, st.active_cores as i32));
        JS_SetPropertyStr(ctx, obj, c"lastMs".as_ptr(), JS_NewFloat64(ctx, st.last_ms as f64));
        JS_SetPropertyStr(ctx, obj, c"lastVerts".as_ptr(), JS_NewInt32(ctx, st.last_verts as i32));
        JS_SetPropertyStr(ctx, obj, c"totalDispatches".as_ptr(), JS_NewInt32(ctx, st.total_dispatches as i32));
    }
    obj
}

unsafe extern "C" fn js_now_ms(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let us = vitasdk_sys::sceKernelGetProcessTimeWide();
    JS_NewFloat64(ctx, us as f64 * 0.001)
}

unsafe extern "C" fn js_get_right_stick(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let arr = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, arr, 0, JS_NewFloat64(ctx, G_RIGHT_STICK[0] as f64));
    JS_SetPropertyUint32(ctx, arr, 1, JS_NewFloat64(ctx, G_RIGHT_STICK[1] as f64));
    arr
}

unsafe extern "C" fn js_get_control(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    if let Ok(guard) = G_CONTROL.try_lock() {
        if let Some(s) = guard.as_ref() {
            return JS_NewStringLen(ctx, s.as_ptr(), s.len());
        }
    }
    JS_UNDEFINED
}

unsafe extern "C" fn js_noop_false(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    JS_NewBool(ctx, false)
}

unsafe extern "C" fn js_noop_undef(
    _ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    JS_UNDEFINED
}

unsafe extern "C" fn js_noop_scene_info(
    ctx: *mut JSContext,
    _this: JSValue,
    _argc: i32,
    _argv: *mut JSValue,
) -> JSValue {
    let obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, c"loaded".as_ptr(), JS_NewBool(ctx, false));
    obj
}

pub unsafe fn register_global(ctx: *mut JSContext, global: JSValue) {
    extern "C" {
        fn JS_GetRuntime(ctx: *mut JSContext) -> *mut JSRuntime;
        fn JS_SetMaxStackSize(rt: *mut JSRuntime, stack_size: usize);
        fn JS_SetMemoryLimit(rt: *mut JSRuntime, limit: usize);
    }
    let rt = JS_GetRuntime(ctx);
    if !rt.is_null() {
        JS_SetMaxStackSize(rt, 2 * 1024 * 1024);
        // Keep QuickJS below ~185 MiB available newlib dlmalloc space (`_newlib_heap_size_user = 228 MiB`
        // minus GXM/worker buffers) so QuickJS runs normal GC without hitting `malloc() == NULL` thrashing.
        JS_SetMemoryLimit(rt, 160 * 1024 * 1024);
    }
    let obj = JS_NewObject(ctx);
    let funcs: &[(&CStr, JSCFunction, i32)] = &[
        (c"resetResources", Some(js_reset_resources), 0),
        (c"setRenderScale", Some(js_set_render_scale), 2),
        (c"setTargetFps", Some(js_set_target_fps), 1),
        (c"setCullBudget", Some(js_set_cull_budget), 2),
        (c"setProcParams", Some(js_set_proc_params), 8),
        (c"createGeometry", Some(js_create_geometry), 4),
        (c"createGeometryAttrs", Some(js_create_geometry_attrs), 12),
        (c"createSkinnedGeometry", Some(js_create_skinned_geometry), 5),
        (c"createSkinnedGeometryAttrs", Some(js_create_skinned_geometry_attrs), 15),
        (c"updateSkinnedGeometry", Some(js_update_skinned_geometry), 4),
        (c"createDynamicGeometry", Some(js_create_dynamic_geometry), 1),
        (c"updateGeometry", Some(js_update_geometry), 3),
        (c"updateGeometryAttrs", Some(js_update_geometry_attrs), 11),
        (c"disposeGeometry", Some(js_dispose_geometry), 1),
        (c"upsertInstancePool", Some(js_upsert_instance_pool), 4),
        (c"disposeInstancePool", Some(js_dispose_instance_pool), 1),
        (c"drawInstancePool", Some(js_draw_instance_pool), 7),
        (c"createTexture", Some(js_create_texture), 5),
        (c"updateTexture", Some(js_update_texture), 4),
        (c"setTextureSampling", Some(js_set_texture_sampling), 4),
        (c"disposeTexture", Some(js_dispose_texture), 1),
        (c"beginFrame", Some(js_begin_frame), 4),
        (c"setSky", Some(js_set_sky), 2),
        (c"setCamera", Some(js_set_camera), 1),
        (c"setLights", Some(js_set_lights), 1),
        (c"setFog", Some(js_set_fog), 4),
        (c"setEnvironment", Some(js_set_environment), 1),
        (c"setBloom", Some(js_set_bloom), 3),
        (c"setMirror", Some(js_set_mirror), 6),
        (c"drawMesh", Some(js_draw_mesh), 7),
        (c"drawMeshRange", Some(js_draw_mesh_range), 9),
        (c"drawInstanced", Some(js_draw_instanced), 8),
        (c"drawUnlit", Some(js_draw_unlit), 4),
        (c"endFrame", Some(js_end_frame), 0),
        (c"getStats", Some(js_get_stats), 0),
        (c"meshoptDecode", Some(js_meshopt_decode), 6),
        (c"utf8Decode", Some(js_utf8_decode), 1),
        (c"utf8Encode", Some(js_utf8_encode), 1),
        (c"base64Decode", Some(js_base64_decode), 1),
        (c"sha256", Some(js_sha256), 1),
        (c"sha256Hex", Some(js_sha256_hex), 1),
        (c"gc", Some(js_gc), 0),
        (c"requestVmReboot", Some(js_request_vm_reboot), 1),
        (c"consumeVmBootState", Some(js_consume_vm_boot_state), 0),
        (c"computeVertexNormals", Some(js_compute_vertex_normals), 4),
        (c"computeBounds", Some(js_compute_bounds), 3),
        (c"fetchStart", Some(js_fetch_start), 2),
        (c"fetchPoll", Some(js_fetch_poll), 1),
        (c"fetchTextureStart", Some(js_fetch_texture_start), 5),
        (c"decodeTextureStart", Some(js_decode_texture_start), 5),
        (c"pollTextures", Some(js_poll_textures), 1),
        (c"storageRead", Some(js_storage_read), 1),
        (c"storageWrite", Some(js_storage_write), 2),
        (c"getFrameTiming", Some(js_get_frame_timing), 0),
        (c"setGuestTelemetry", Some(js_set_guest_telemetry), 1),
        (c"spuMarchingCubes", Some(js_spu_marching_cubes), 7),
        (c"spuInitParticles", Some(js_spu_init_particles), 3),
        (c"spuStepParticles", Some(js_spu_step_particles), 5),
        (c"getSpuStats", Some(js_get_spu_stats), 0),
        (c"nowMs", Some(js_now_ms), 0),
        (c"getRightStick", Some(js_get_right_stick), 0),
        (c"getControl", Some(js_get_control), 0),
        (c"loadScene", Some(js_noop_false), 1),
        (c"unloadScene", Some(js_noop_undef), 0),
        (c"setSceneOpts", Some(js_noop_undef), 6),
        (c"getSceneInfo", Some(js_noop_scene_info), 0),
    ];
    for &(name, func, arity) in funcs {
        let f = JS_NewCFunction2(ctx, func, name.as_ptr(), arity, 0, 0);
        JS_SetPropertyStr(ctx, obj, name.as_ptr(), f);
    }
    JS_SetPropertyStr(ctx, global, c"__gxm3d".as_ptr(), obj);
}

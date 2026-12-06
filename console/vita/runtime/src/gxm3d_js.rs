//! QuickJS zero-copy TypedArray bindings for PlayStation Vita GXM 3D engine (`globalThis.__gxm3d`).
//! Implements the exact same `ThreeNativeBridge` contract as PS3's `rsx3d_js.c` so `console/js/renderer.ts`
//! and all 4 Showcase demos run unmodified on PS Vita.

use core::ffi::CStr;
use core::slice;
use std::sync::Mutex;

use libquickjs_sys::*;

use crate::gxm3d::{Gxm3dEngine, Gxm3dVertex};

extern "C" {
    fn JS_NewStringLen(ctx: *mut JSContext, text: *const u8, length: usize) -> JSValue;
    fn JS_ToBool(ctx: *mut JSContext, val: JSValue) -> i32;
    fn JS_NewArray(ctx: *mut JSContext) -> JSValue;
    fn JS_SetPropertyUint32(ctx: *mut JSContext, this_obj: JSValue, idx: u32, val: JSValue) -> i32;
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

unsafe fn get_typed_bytes<'a>(
    ctx: *mut JSContext,
    val: JSValue,
) -> Option<(&'a [u8], usize)> {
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
    Some((slice::from_raw_parts(buf.add(byte_off), byte_len), bpe))
}

unsafe fn get_f32_slice<'a>(
    ctx: *mut JSContext,
    val: JSValue,
    min_floats: usize,
) -> Option<&'a [f32]> {
    let (bytes, bpe) = get_typed_bytes(ctx, val)?;
    if bpe != 4 || bytes.len() < min_floats * 4 {
        return None;
    }
    Some(slice::from_raw_parts(bytes.as_ptr().cast::<f32>(), bytes.len() / 4))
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

    let mut idx16: Option<&[u16]> = None;
    let mut idx32: Option<&[u32]> = None;
    if argc >= 3 {
        let v = *argv.offset(2);
        if !JS_IsNull(v) && !JS_IsUndefined(v) {
            if let Some((ibytes, bpe)) = get_typed_bytes(ctx, v) {
                if bpe == 2 {
                    idx16 = Some(slice::from_raw_parts(ibytes.as_ptr().cast::<u16>(), ibytes.len() / 2));
                } else if bpe == 4 {
                    idx32 = Some(slice::from_raw_parts(ibytes.as_ptr().cast::<u32>(), ibytes.len() / 4));
                }
            }
        }
    }
    let id = eng.create_geometry(verts, idx32, idx16);
    JS_NewInt32(ctx, id as i32)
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
    let Some((bytes, bpe)) = get_typed_bytes(ctx, *argv.offset(0)) else {
        return JS_NewInt32(ctx, 0);
    };
    if bpe != 1 {
        return JS_NewInt32(ctx, 0);
    }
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
                    eng.draw_instanced(geo_id, tex_id, mats, cols, count, p, flags);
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
    }
    obj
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

    // Split borrow: map dynamic slice via raw ptr then run compute engine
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
    let obj = JS_NewObject(ctx);
    let funcs: &[(&CStr, JSCFunction, i32)] = &[
        (c"createGeometry", Some(js_create_geometry), 3),
        (c"createDynamicGeometry", Some(js_create_dynamic_geometry), 1),
        (c"updateGeometry", Some(js_update_geometry), 3),
        (c"disposeGeometry", Some(js_dispose_geometry), 1),
        (c"createTexture", Some(js_create_texture), 5),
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
        (c"drawInstanced", Some(js_draw_instanced), 7),
        (c"drawUnlit", Some(js_draw_unlit), 4),
        (c"endFrame", Some(js_end_frame), 0),
        (c"getStats", Some(js_get_stats), 0),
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
        let f = JS_NewCFunction2(
            ctx,
            func,
            name.as_ptr(),
            arity,
            0, // JS_CFUNC_generic
            0,
        );
        JS_SetPropertyStr(ctx, obj, name.as_ptr(), f);
    }
    JS_SetPropertyStr(ctx, global, c"__gxm3d".as_ptr(), obj);
}

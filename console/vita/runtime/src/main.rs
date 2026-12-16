//! ThreeRT PlayStation Vita Hardware GXM 3D Runtime (`threert-vita-console`).
//!
//! Combines:
//! - `pocketjs-vita`: QuickJS guest + 2x Retina (960x544) PocketJS SolidJS UI & In-Game HUD
//! - `gxm3d`: SGX543MP4+ TBDR PBR + Spatial Clusters + Retained Instances/Skinning + Dynamic Res + Bloom
//! - `meshopt` & `net_cache`: Native ARMv7 glTF meshopt decompression, 3-tier cache & multi-core texture decode
//! - `compute`: 3x Cortex-A9 parallel Marching Cubes & 16K Orbital Cosmos particles
//! - `dev`: Pocket Devkit USB loop (`status`, `capture`, `push`, `native`, `control.json`)
#![allow(static_mut_refs)]

use std::sync::Arc;

use pocketjs_core::spec;
use pocketjs_vita::{embedded, graphics, input, profile, vita_log, Runtime};
use serde_json::{json, Value};

mod compute;
mod dev;
mod dev_delivery;
mod dev_protocol;
mod devmenu;
mod gxm3d;
mod gxm3d_js;
mod mc_tables;
mod meshopt;
mod net_cache;
mod shaders;

use dev_protocol::{Bundle, Op};
use devmenu::Action;

#[no_mangle]
#[used]
pub static sceUserMainThreadStackSize: u32 = 4 * 1024 * 1024;

#[no_mangle]
#[used]
pub static _newlib_heap_size_user: u32 = 228 * 1024 * 1024;

static mut GLOBAL_FRAME: u32 = 0;

extern "C" {
    fn scePowerSetArmClockFrequency(freq: i32) -> i32;
    fn scePowerSetBusClockFrequency(freq: i32) -> i32;
    fn scePowerSetGpuClockFrequency(freq: i32) -> i32;
    fn scePowerSetGpuXbarClockFrequency(freq: i32) -> i32;
}

unsafe fn boost_clocks() {
    scePowerSetArmClockFrequency(444);
    scePowerSetBusClockFrequency(222);
    scePowerSetGpuClockFrequency(222);
    scePowerSetGpuXbarClockFrequency(166);
}

unsafe fn boot_guest(active: &Option<Arc<Bundle>>) -> Result<Runtime, String> {
    let mut runtime = Runtime::new()?;
    gxm3d_js::register_global(runtime.context(), runtime.global());
    let started = if let Some(bundle) = active {
        runtime.eval_package(bundle.package.clone())
    } else {
        embedded::eval(&mut runtime)
    };
    if let Err(error) = started {
        runtime.shutdown();
        return Err(error);
    }
    Ok(runtime)
}

fn embedded_hash() -> String {
    if cfg!(feature = "runtime") || embedded::BUNDLE.is_empty() {
        return "unavailable".into();
    }
    let sections = pocket_package::Bundle::parse(embedded::BUNDLE, false).ok().and_then(|bundle| {
        Some((
            bundle.section(pocket_package::bundle::section::JS).ok()??,
            bundle
                .section(pocket_package::bundle::section::PAK)
                .ok()?
                .unwrap_or(&[]),
        ))
    });
    sections
        .map(|(js, pak)| {
            let js = js.strip_suffix(&[0]).unwrap_or(js);
            format!("{:016x}", pocket_package::fnv1a64(&[js, pak]))
        })
        .unwrap_or_else(|| "unavailable".into())
}

fn read_right_stick_norm(pad: &input::Pad) -> (f32, f32) {
    let norm = |v: u8| -> f32 {
        let f = (v as f32 - 128.0) / 127.0;
        if f.abs() < 0.12 { 0.0 } else { f.clamp(-1.0, 1.0) }
    };
    (norm(pad.rx), norm(pad.ry))
}

unsafe fn run_app(dev: &mut dev::Host) -> ! {
    boost_clocks();
    dev.active_hash = embedded_hash();
    dev.engine = json!({ "backend": "vita-gxm3d", "stage": "init-gxm" });
    dev.publish(0, embedded::OUTPUT);

    if let Err(e) = graphics::init() {
        dev.error = format!("graphics::init: {e}");
    }

    dev.engine = json!({ "backend": "vita-gxm3d", "stage": "compile-shaders" });
    dev.publish(0, embedded::OUTPUT);

    let mut engine: Option<Box<gxm3d::Gxm3dEngine>> = match gxm3d::Gxm3dEngine::new() {
        Ok(eng) => {
            let mut boxed = Box::new(eng);
            gxm3d_js::attach_engine(&mut *boxed as *mut gxm3d::Gxm3dEngine);
            dev.engine = json!({
                "backend": "vita-gxm3d",
                "stage": "boot-guest",
                "shaders": boxed.shader_info,
                "ready": true,
            });
            dev.publish(0, embedded::OUTPUT);
            Some(boxed)
        }
        Err(e) => {
            vita_log(format_args!("[Vita ThreeRT] GXM3D init failed: {e}"));
            dev.engine = json!({
                "backend": "vita-gxm3d",
                "stage": "gxm-error",
                "ready": false,
                "error": e,
            });
            dev.publish(0, embedded::OUTPUT);
            None
        }
    };

    dev.error.clear();
    let mut active: Option<Arc<Bundle>> = None;
    let mut runtime = boot_guest(&active)
        .map_err(|e| {
            dev.error = e;
            dev.menu.visible = !cfg!(feature = "runtime");
        })
        .ok();
    let mut pending: Option<(Option<dev::Request>, Option<Arc<Bundle>>, String)> = None;
    let mut last_flip_us = vitasdk_sys::sceKernelGetProcessTimeWide();

    loop {
        let current_frame = GLOBAL_FRAME;
        let pad = input::read();
        let (rx, ry) = read_right_stick_norm(&pad);
        gxm3d_js::set_right_stick(rx, ry);

        let (buttons, analog, touches) = (
            pad.buttons as i32,
            pad.left_analog(),
            input::read_touches([graphics::LOGICAL_W, graphics::LOGICAL_H]),
        );
        let (filtered, action) = dev.menu.input(buttons as u32);
        let buttons = filtered as i32;
        let touches = if dev.menu.visible {
            input::TouchSnapshot::EMPTY
        } else {
            touches
        };

        let advance_at = pocketjs_vita::frame_timing::now_us();
        if let Some(guest) = runtime.as_mut() {
            let result = guest.frame_with_input(
                buttons,
                if dev.menu.visible {
                    spec::ANALOG_CENTER as i32
                } else {
                    analog
                },
                &touches,
            );
            pocketjs_vita::frame_timing::add(0, pocketjs_vita::frame_timing::now_us() - advance_at);
            if let Err(error) = result {
                runtime.take().unwrap().shutdown();
                if let Some(eng) = engine.as_mut() {
                    eng.reset_resources();
                }
                if let Some((request, previous, hash)) = pending.take() {
                    active = previous;
                    dev.active_hash = hash;
                    runtime = boot_guest(&active).ok();
                    dev.error = format!("pushed bundle failed: {error}");
                    if let Some(req) = request {
                        req.finish(Err(dev.error.clone()));
                    }
                } else {
                    dev.error = error;
                }
            }
        }

        // 1) Execute 3D offscreen scene + bloom passes before opening vita2d display scene
        if let Some(eng) = engine.as_mut() {
            if let Err(e) = eng.render_offscreen() {
                dev.engine["renderError"] = json!(e);
            }
            if current_frame % 15 == 0 {
                let st = eng.get_stats();
                let spu = eng.compute.stats;
                dev.engine["stats"] = json!({
                    "drawCalls": st.draw_calls,
                    "triangles": st.triangles,
                    "points": st.points,
                    "lines": st.lines,
                    "vramBytes": st.vram_bytes,
                    "renderWidth": st.tv_width,
                    "renderHeight": st.tv_height,
                    "targetFps": gxm3d_js::target_fps(),
                    "renderMs": st.render_ms,
                    "computeMs": spu.last_ms,
                    "culledObjects": st.culled_objects,
                    "culledClusters": st.culled_clusters,
                    "culledInstances": st.culled_instances,
                });
                if let Some(guest_str) = gxm3d_js::take_guest_telemetry() {
                    if let Ok(val) = serde_json::from_str::<Value>(&guest_str) {
                        dev.engine["guest"] = val;
                    }
                }
            }
        }

        // 2) Open vita2d display scene, composite 3D + Bloom, draw PocketJS 2x HUD + Dev overlay, swap!
        let render_t0 = pocketjs_vita::frame_timing::now_us();
        graphics::begin_frame(0xff08_0c16);
        if let Some(eng) = engine.as_ref() {
            eng.composite_to_display();
        }
        let render_t1 = pocketjs_vita::frame_timing::now_us();
        if let Some(guest) = runtime.as_mut() {
            guest.render_over_with(|| dev.overlay());
        } else {
            if !dev.error.is_empty() {
                pocketjs_vita::overlay::notice(&dev.error);
            }
            dev.overlay();
            graphics::present();
        }
        pocketjs_vita::frame_timing::add(1, render_t1 - render_t0);
        pocketjs_vita::frame_timing::add(2, pocketjs_vita::frame_timing::now_us() - render_t1);

        // Hardware 2-vblank (30.00 Hz = 33.333 ms) frame pacing when locked to 30 fps:
        // eliminates 16.7ms / 33.3ms alternating judder on light frames!
        let now_flip_us = vitasdk_sys::sceKernelGetProcessTimeWide();
        if gxm3d_js::target_fps() == 30 && now_flip_us.saturating_sub(last_flip_us) < 25_000 {
            let _ = vitasdk_sys::sceDisplayWaitVblankStart();
            last_flip_us = vitasdk_sys::sceKernelGetProcessTimeWide();
        } else {
            last_flip_us = now_flip_us;
        }

        if pending.is_some() {
            vita2d_sys::vita2d_wait_rendering_done();
        }
        if let Some((request, _previous, _hash)) = pending.take() {
            dev.generation += 1;
            dev.error.clear();
            if let Some(req) = request {
                req.finish(Ok(json!({
                    "generation": dev.generation,
                    "bundle": dev.active_hash,
                    "frame": current_frame,
                    "nativeBuild": dev::NATIVE_BUILD,
                })));
            }
        }
        pocketjs_vita::frame_timing::end_frame();
        dev.publish(GLOBAL_FRAME, embedded::OUTPUT);

        if gxm3d_js::take_vm_reboot_requested() {
            if let Some(guest) = runtime.take() {
                guest.shutdown();
            }
            if let Some(eng) = engine.as_mut() {
                eng.reset_resources();
            }
            match boot_guest(&active) {
                Ok(guest) => {
                    runtime = Some(guest);
                }
                Err(error) => {
                    dev.error = format!("VM reboot failed: {error}");
                }
            }
        }

        let mut request = dev.poll();
        let op = request.as_ref().map(|r| r.command.op).or(match action {
            Action::Reload => Some(Op::Reload),
            Action::Reset => Some(Op::Reset),
            Action::Capture => Some(Op::Capture),
            Action::None => None,
        });
        match op {
            Some(Op::Status) => {
                request
                    .take()
                    .unwrap()
                    .finish(Ok(dev.status(current_frame, embedded::OUTPUT)));
            }
            Some(Op::Menu) => {
                dev.menu.visible = !dev.menu.visible;
                request
                    .take()
                    .unwrap()
                    .finish(Ok(json!({ "menu": dev.menu.visible })));
            }
            Some(Op::Capture) => {
                if let Some(req) = request.take() {
                    let _ = req.reply.try_send(dev.capture(GLOBAL_FRAME));
                } else {
                    dev.capture_from_menu(GLOBAL_FRAME);
                }
            }
            Some(Op::Push | Op::Reload | Op::Reset) => {
                let previous = active.clone();
                let hash = dev.active_hash.clone();
                if op == Some(Op::Push) {
                    active = request.as_mut().unwrap().bundle.take().map(Arc::new);
                }
                if op == Some(Op::Reset) {
                    active = None;
                }
                if let Some(guest) = runtime.take() {
                    guest.shutdown();
                }
                if let Some(eng) = engine.as_mut() {
                    eng.reset_resources();
                }
                match boot_guest(&active) {
                    Ok(guest) => {
                        runtime = Some(guest);
                        dev.active_hash = active
                            .as_ref()
                            .map(|b| b.hash.clone())
                            .unwrap_or_else(embedded_hash);
                        pending = Some((request.take(), previous, hash));
                    }
                    Err(error) => {
                        active = previous;
                        runtime = boot_guest(&active).ok();
                        dev.error = error.clone();
                        dev.menu.visible = true;
                        if let Some(req) = request.take() {
                            req.finish(Err(format!(
                                "candidate boot failed; previous guest restored: {error}"
                            )));
                        }
                    }
                }
            }
            Some(Op::Stage) => {
                let req = request.take().unwrap();
                let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
                req.finish(Ok(json!({ "path": path })));
            }
            Some(Op::Native) => {
                let req = request.take().unwrap();
                if let Some(guest) = runtime.take() {
                    guest.shutdown();
                }
                if let Some(eng) = engine.as_mut() {
                    eng.reset_resources();
                }
                let result = dev::exec_native(req.native_path.as_ref().unwrap());
                runtime = boot_guest(&active).ok();
                req.finish(result.map(|_| json!({})));
            }
            None => {}
        }

        GLOBAL_FRAME = GLOBAL_FRAME.wrapping_add(1);
    }
}

fn main() {
    let mut dev = dev::Host::new();
    unsafe { run_app(&mut dev) }
}

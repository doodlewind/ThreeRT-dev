use crate::meter::{Meter, RefreshCounter};
use crate::{
    city::{Camera, City, Draws},
    render::Renderer,
    walk::{Pad, Walk},
};
#[cfg(feature = "usb")]
use crate::{dev, usb};
use pocketjs_vita::{
    frame_timing::{self, now_us},
    graphics, input, overlay,
};
#[cfg(feature = "usb")]
use serde_json::json;
use vita2d_sys as g;
use vitasdk_sys as v;

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
static DISPLAY_US: AtomicU64 = AtomicU64::new(0);
static DISPLAY_REFRESH: AtomicU32 = AtomicU32::new(0);

// The display callback runs concurrently with input, culling and submission.
// At most one entry is queued. QueueFinish joins it before the next submission.
#[no_mangle]
unsafe extern "C" fn __wrap_sceDisplayWaitVblankStart() -> i32 {
    extern "C" {
        fn __real_sceDisplayWaitVblankStart() -> i32;
    }
    let rc = __real_sceDisplayWaitVblankStart();
    if rc == 0 {
        DISPLAY_REFRESH.store(v::sceDisplayGetVcount() as u32, Ordering::Relaxed);
        DISPLAY_US.store(now_us(), Ordering::Release);
    }
    rc
}

// Keep a dense street and its animated silhouettes together. If the
// additional CDRAM is unavailable, retry using libvita2d's own request.
#[cfg(feature = "usb")]
static BASE_PARAMETER_BYTES: AtomicU32 = AtomicU32::new(0);
#[cfg(feature = "usb")]
static PARAMETER_BYTES: AtomicU32 = AtomicU32::new(0);

#[no_mangle]
unsafe extern "C" fn __wrap_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32 {
    extern "C" {
        fn __real_sceGxmInitialize(p: *const v::SceGxmInitializeParams) -> i32;
    }
    if p.is_null() {
        return __real_sceGxmInitialize(p);
    }
    let mut config = *p;
    let requested = config.parameterBufferSize;
    #[cfg(feature = "usb")]
    BASE_PARAMETER_BYTES.store(requested, Ordering::Relaxed);
    // Do not change parameters for shared or LPDDR-backed buffers.
    if config.flags == 0 && requested <= 16 * 1024 * 1024 {
        config.parameterBufferSize = requested + 3 * 1024 * 1024;
        let rc = __real_sceGxmInitialize(&config);
        if rc >= 0 {
            #[cfg(feature = "usb")]
            PARAMETER_BYTES.store(config.parameterBufferSize, Ordering::Relaxed);
            return rc;
        }
    }
    #[cfg(feature = "usb")]
    PARAMETER_BYTES.store(requested, Ordering::Relaxed);
    __real_sceGxmInitialize(p)
}

// The native display target resolves coverage once during scanout.
#[no_mangle]
unsafe extern "C" fn __wrap_vita2d_init_advanced(bytes: u32) -> i32 {
    g::vita2d_init_advanced_with_msaa(bytes, crate::render::COVERAGE.gxm() as _)
}

/// The greys of a picture on the panel at a few places, each frame at others: the
/// processor reads that memory slowly.
unsafe fn glance(picture: *const u32, frame: u32) -> impl Iterator<Item = u8> {
    use threert_still::Meter;
    Meter::places([960, 544], frame as usize).map(move |[x, y]| {
        let [r, g, b, _] = picture.add(y * 960 + x).read_volatile().to_le_bytes();
        Meter::grey([r, g, b])
    })
}

unsafe fn clocks() {
    v::scePowerSetArmClockFrequency(444);
    v::scePowerSetBusClockFrequency(222);
    v::scePowerSetGpuClockFrequency(222);
    v::scePowerSetGpuXbarClockFrequency(166);
}

pub unsafe fn run() {
    #[cfg(feature = "usb")]
    let mut host = dev::Host::new();
    let mut stack = 0u64;
    clocks();
    #[cfg(feature = "usb")]
    {
        host.active_hash = "EdinburghRT".into();
        host.engine = json!({"renderer":"sceGxm","resolution":[960,544],
            "clocks":[v::scePowerGetArmClockFrequency(),v::scePowerGetBusClockFrequency(),v::scePowerGetGpuClockFrequency(),v::scePowerGetGpuXbarClockFrequency()]});
        usb::phase(&mut host, "graphics");
    }
    let result = (|| -> Result<_, String> {
        graphics::init()?;
        input::init();
        #[cfg(feature = "usb")]
        usb::phase(&mut host, "navigation");
        let mut hud = crate::hud::Hud::new();
        hud.loading(None, 0.025);
        let mut walk = Walk::load()?;
        #[cfg(feature = "usb")]
        usb::phase(&mut host, "tsn");
        walk.start(std::ptr::addr_of_mut!(stack).cast())?;
        hud.bake(&walk);
        hud.loading(Some(&walk), 0.09);
        let city = City::load()?;
        let (renderer, around) = Renderer::new(&city, |_stage, fraction| {
            hud.loading(Some(&walk), fraction);
            #[cfg(feature = "usb")]
            usb::phase(&mut host, _stage);
        })?;
        hud.loading(Some(&walk), 1.);
        Ok((walk, city, renderer, around, hud))
    })();
    #[cfg(feature = "usb")]
    let mut control = usb::Control::default();
    let (mut walk, city, mut renderer, mut around, hud) = match result {
        Ok(a) => a,
        Err(e) => {
            #[cfg(feature = "usb")]
            {
                host.error = e.clone();
                host.engine["stage"] = json!("failed");
            }
            let mut frame = 0u32;
            loop {
                graphics::begin_frame(0xff201a12);
                overlay::notice(&e);
                graphics::present();
                frame = frame.wrapping_add(1);
                #[cfg(feature = "usb")]
                {
                    host.publish(frame, usb::APP);
                    usb::service(
                        &mut host,
                        frame,
                        crate::devmenu::Action::None,
                        None,
                        &mut control,
                    );
                }
            }
        }
    };
    #[cfg(feature = "usb")]
    {
        host.engine["totalTriangles"] = json!(city.still.triangles());
        host.engine["parameterBytes"] = json!([
            BASE_PARAMETER_BYTES.load(Ordering::Relaxed),
            PARAMETER_BYTES.load(Ordering::Relaxed)
        ]);
        host.engine["programBytes"] = json!(renderer.programs());
        host.engine["stage"] = json!("walking");
    }
    let mut draws = Draws::default();
    let mut reflection = Draws::default();
    let mut frame = 0u32;
    let mut prev = now_us();
    let mut meter = Meter::new();
    #[cfg(feature = "usb")]
    let mut eyes = crate::walk::clearance::EyeTrace::default();
    let mut fps = 0.;
    let mut quality = crate::detail::Detail::default();
    let mut last_fb = std::ptr::null_mut();
    let mut refreshes = RefreshCounter::default();
    let mut hud_pending = false;
    let mut last = walk.pose;
    #[cfg(feature = "usb")]
    let mut peaks = [0_u64; 2];
    loop {
        let start = now_us();
        let dt = ((start - prev) as f32 * 0.000001).clamp(0.001, 0.085);
        prev = start;
        let raw = input::read();
        let pad = Pad::read(raw.buttons, [raw.lx, raw.ly, raw.rx, raw.ry]);
        let detail = crate::city::ERROR;
        #[cfg(feature = "usb")]
        let (buttons, action) = host.menu.input(pad.buttons);
        #[cfg(feature = "usb")]
        let pad = if host.menu.visible {
            Pad::default()
        } else {
            control.input(dt, Pad { buttons, ..pad }, walk.state[23])
        };
        #[cfg(feature = "usb")]
        let detail = control.detail.unwrap_or(detail);
        if let Err(e) = walk.drive(pad, dt) {
            #[cfg(feature = "usb")]
            {
                host.error = e.clone();
            }
            graphics::begin_frame(0xff201a12);
            overlay::notice(&e);
            graphics::present();
            #[cfg(feature = "usb")]
            {
                host.publish(frame, usb::APP);
                usb::service(&mut host, frame, action, Some(&mut walk), &mut control);
            }
            continue;
        }
        #[cfg(feature = "usb")]
        let advanced = now_us();
        #[cfg(feature = "usb")]
        control.review(&mut walk);
        let camera = Camera::new(walk.pose);
        let plane = walk.plane();
        let far = |a: [f32; 3], b: [f32; 3]| (0..3).map(|k| (a[k] - b[k]).powi(2)).sum::<f32>() > 9.;
        if far(walk.pose.eye, last.eye) {
            renderer.exposure.cut();
        }
        last = walk.pose;
        let altitude = camera.eye[2] - plane[2];
        // How much of the mirror image a camera this high sees, and then of a
        // street this wet.
        let gain = ((3.85 - altitude) * 0.55).clamp(0., 1.);
        let wet = if walk.classic { 1. } else { walk.state[18] };
        let strength = if wet > crate::render::DRY { gain * wet } else { 0. };
        let (crowd, forecast) = renderer.pose(&camera, &walk, plane);
        let last_batches = if walk.classic {
            0
        } else {
            draws.choice.draws.len()
        };
        let budget = quality.budget(walk.pose, strength, crowd, forecast, last_batches);
        #[cfg(feature = "usb")]
        let budget = control.budget.unwrap_or(budget);
        let limit = if altitude > 3.5 {
            budget.min(crate::city::AIR_BUDGET)
        } else {
            budget
        };
        let strength = if walk.pose.pitch > walk.pose.fov.to_radians() * 0.5 + 0.08 {
            0.
        } else {
            strength
        };
        let soaked = wet > crate::render::DRY;
        let lists = around.go(&city, camera.eye, soaked, strength > 0., dt);
        city.select(&camera, &mut around, &mut draws, limit, detail, soaked);
        let mirror = camera.mirror(plane);
        city.reflections(&mirror, &around, &mut reflection);
        // Where nothing is known of the mirror, there is none.
        let strength = if reflection.slot.is_some() && !reflection.choice.draws.is_empty() { strength } else { 0. };
        let prepared = now_us();
        let reflected = lists.and_then(|()| renderer.prepare(if strength > 0. { gain } else { 0. })).and_then(|()| {
            if strength > 0. {
                renderer.reflect(&mirror, &city, &reflection)
            } else {
                Ok(())
            }
        });
        // The city renders directly to the next display buffer.
        // The GXM meshes and the mapped weather buffers remain
        // live through the display callback. Let libvita2d's framebuffer
        // sync object order the swap after rendering. Reserve the external
        // PocketJS scene for errors and the development shell.
        let ui = reflected.is_err();
        #[cfg(feature = "usb")]
        let ui = ui || host.menu.visible;
        if ui {
            if hud_pending {
                g::sceGxmDisplayQueueFinish();
            }
            graphics::begin_frame(0xff988377);
        } else {
            g::vita2d_start_drawing();
            g::vita2d_disable_clipping();
        }
        // Keep only the outer tiles when the opaque map covers the street.
        // Aligned edges stay inside the panel even on a 32-pixel tile.
        let ctx = g::vita2d_get_context();
        if walk.help {
            g::sceGxmSetRegionClip(
                ctx,
                g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_OUTSIDE,
                64,
                64,
                895,
                479,
            );
        }
        let result =
            reflected.and_then(|()| renderer.street_view(&camera, &city, &draws, &walk));
        if walk.help {
            g::sceGxmSetRegionClip(
                ctx,
                g::SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE,
                0,
                0,
                959,
                543,
            );
        }
        if let Err(err) = result {
            #[cfg(feature = "usb")]
            {
                host.error = err.clone();
            }
            overlay::notice(&err);
        }
        let panel = walk.help || walk.rate;
        // The queue holds at most one previous frame. Split vita2d's
        // scratch vertices in two so that creating a new text run never
        // has to wait for the previous scanout. Our world pass above
        // uses dedicated GXM buffers and does not allocate from the pool.
        let _pool = if panel && !ui {
            g::vita2d_pool_reset();
            let pool = (g::vita2d_pool_free_space() / 2) & !255;
            // This layout needs fewer than 512 glyphs, at most 6
            // 24-byte vertices each, plus the map marker and lines.
            if pool < 128 * 1024 {
                g::sceGxmDisplayQueueFinish();
            } else if frame & 1 != 0 {
                g::vita2d_pool_malloc(pool);
            }
            pool
        } else {
            0
        };
        #[cfg(feature = "usb")]
        let left = if _pool > 0 {
            g::vita2d_pool_free_space()
        } else {
            0
        };
        if walk.help {
            hud.controls(&walk, fps);
        } else if walk.rate {
            hud.counter(fps);
        }
        #[cfg(feature = "usb")]
        let used = if _pool > 0 {
            left - g::vita2d_pool_free_space()
        } else {
            0
        };
        hud_pending = panel && !ui;
        #[cfg(feature = "usb")]
        if ui {
            host.overlay();
        }
        if !ui {
            g::vita2d_end_drawing();
        }
        let recorded = now_us();
        // The scene no longer needs the AOT heap. Collect transient objects
        // while GXM works, before waiting for the preceding scanout.
        crate::controller::tsn2_gc_turn();
        let collected = now_us();
        #[cfg(feature = "usb")]
        {
            peaks[0] = peaks[0].max(advanced - start);
            peaks[1] = peaks[1].max(collected - recorded);
        }
        // Render the next view while the last buffer waits for scanout.
        // Read the current surface *before* advancing libvita2d's buffer index.
        let rc = g::sceGxmDisplayQueueFinish();
        let mut fb: v::SceDisplayFrameBuf = std::mem::zeroed();
        fb.size = std::mem::size_of_val(&fb) as u32;
        let display = v::sceDisplayGetFrameBuf(&mut fb, v::SCE_DISPLAY_SETBUF_IMMEDIATE);
        let stamp = DISPLAY_US.swap(0, Ordering::AcqRel);
        let flipped = stamp != 0
            && rc == 0
            && display == 0
            && fb.base != last_fb
            && fb.base == g::vita2d_get_current_fb();
        last_fb = fb.base;
        // The map and the menu are no part of the street.
        if flipped && !walk.help && !ui {
            renderer.exposure.meter(dt, glance(fb.base.cast(), frame));
        }
        let raw_blank = DISPLAY_REFRESH.load(Ordering::Relaxed) as u16;
        let vblank = refreshes.observe(raw_blank);
        quality.present(flipped, vblank, draws.choice.triangles);
        let end = if stamp != 0 { stamp } else { now_us() };
        frame = frame.wrapping_add(1);
        #[cfg(feature = "usb")]
        if let Some(clip) = &mut control.clip {
            if control.after > 0. {
                control.after -= dt;
            } else {
                clip.push(flipped, frame, vblank, end);
            }
        }
        let paced = now_us();
        if ui {
            graphics::present();
        } else {
            g::vita2d_swap_buffers();
        }
        let submitted = now_us();
        frame_timing::add(0, prepared - start);
        frame_timing::add(1, submitted - paced);
        frame_timing::add(2, recorded - prepared);
        frame_timing::end_frame();
        let stages = [
            prepared - start,
            recorded - prepared,
            submitted - paced,
            paced - collected,
            collected - recorded,
        ];
        #[cfg(feature = "usb")]
        eyes.submit(crate::walk::clearance::EyeSample::from_view(
            walk.pose,
            &walk.state,
            walk.classic,
        ));
        if let Some(r) = meter.swap(flipped, vblank, end, stages) {
            fps = r.fps();
            #[cfg(feature = "usb")]
            {
                use crate::meter::WINDOW;
                let [cpu, record, present, wait, gc] = r.stages.map(|v| v / WINDOW as u64);
                let [minor, major, turns, late, used, allocated, nursery] =
                    crate::controller::gc_counters();
                host.engine["window"] = json!({
                    "frame":frame,"frames":WINDOW,"us":r.us,"fps":fps,"flips":r.flips,"vblanks":r.blanks,
                    "intervals":r.intervals,
                    "over2":r.over,"early":r.early,"p50":r.p50,"p95":r.p95,"max":r.max,"workMaxUs":r.busiest,
                    "cpuUs":cpu,"recordUs":record,"presentUs":present,"waitUs":wait,"gcUs":gc,
                    "camera":{"frames":eyes.count,"lifted":eyes.lifted,"maxMm":eyes.peak_mm,
                        "maxFov":eyes.max_fov,"near":eyes.near},
                    "peakTsnUs":peaks[0],"peakGcUs":peaks[1],
                    "gc":{"minor":minor,"major":major,"turns":turns,"late":late,"usedBytes":used,
                       "allocatedKiB":allocated,"nurseryKiB":nursery},
                });
                eyes.advance();
                peaks = [0; 2];
            }
        }
        #[cfg(feature = "usb")]
        {
            if frame < 4 || frame % 10 == 0 {
                host.engine["clip"] = control
                    .clip
                    .as_ref()
                    .map(|v| v.status())
                    .unwrap_or_default();
                host.engine["walk"] = json!({"classic":walk.classic,"us":advanced-start,
                    "body":&walk.state[6..16],"weather":&walk.state[16..27],
                    "sun":&walk.state[27..30],"cab":&walk.state[32..36],"actor":&walk.state[48..54]});
                host.engine["pose"] = json!({"eye":walk.pose.eye,"yaw":walk.pose.yaw,"pitch":walk.pose.pitch,"fov":walk.pose.fov,"view":walk.view+1,
                    "flying":walk.flying,"collision":walk.collision,"map":walk.help,"rate":walk.rate,"pool":[used,_pool]});
                host.engine["work"] = json!(renderer.work());
                host.engine["batch"] = json!({"crowd":crowd,"forecast":forecast,"mirror":reflection.choice.triangles,"mirrorCalls":reflection.choice.draws.len(),"calls":draws.choice.draws.len(),"triangles":draws.choice.triangles,
                    "stops":renderer.exposure.stops(),"listed":draws.slot.is_some(),"missed":around.missed,"budget":limit,"detail":detail,"error":draws.choice.radians,"mirrorError":reflection.choice.radians});
                host.engine["tag"] = json!(control.tag);
                host.engine["timeUs"] = json!(end);
                host.engine["inputSeconds"] = json!(control.elapsed);
                host.engine["inputStep"] = json!(control.step);
                host.engine["vcount"] = json!(vblank);
                host.engine["panelCount"] = json!(raw_blank);
                host.engine["stick"] = json!([raw.lx, raw.ly, raw.rx, raw.ry]);
                host.publish(frame, usb::APP);
            }
            if usb::service(&mut host, frame, action, Some(&mut walk), &mut control) {
                host.engine["window"] = serde_json::Value::Null;
                meter = Meter::new();
                eyes = crate::walk::clearance::EyeTrace::default();
                peaks = [0; 2];
                quality = crate::detail::Detail::default();
            }
        }
    }
}

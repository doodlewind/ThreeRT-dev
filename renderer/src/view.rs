//! Native real-time viewer window: the live renderer (1-N spp HW-RT path tracing per frame + temporal accumulation +
//! denoise + UE post) presented straight to a vsync'd swapchain at 60 fps. No encoding, no network.
//!
//!   threert-render play <game bundle.js> [--assets <dir>] [--room id] [--width 1280 --height 720 --fps 60]
//!                       [--retina] [--launch '{..}'] [--store <dir>] [--pick <dir|file>[,...]]
//!
//! The game runs in this process (script.rs): its code builds the scene, key bindings and clicks run its handlers, its
//! frame script animates. `view` is the same window. By default the view renders at the window's logical point size and
//! blits onto the swapchain (`--retina` / `THREERT_RETINA=1` renders at physical swapchain pixels); resizing the
//! window, or moving it to a display of another density, resizes the view (`fit`).
//!
//! A game that reads input (`pointer` in its definition; docs/RUNTIME.md "Input") has the keys, the pointer and the
//! camera to itself: the window sends it an `input` message every frame and keeps none of the controls below but
//! Esc. With `pointer: "look"` a click captures the pointer (its motion is the game's look), Esc lets go of it, and
//! Esc again quits. The window is the app of the host channel: `--launch '{"room":"K7Q4MZ"}'` is the `launch`
//! message, `--sensitivity 1.5` scales the look, `--hud-log` prints the HUD the game describes (the window draws
//! none; a selectable table's rows are chosen on stdin with a `hud.choose` host message, which it prints), the game's `net.*` messages are the binary's sockets and HTTP (src/net.rs), and its `audio.*` messages are
//! played (src/audio, the `audio` feature: the ears are the camera of each frame). Its `files.*` and `store.*` are
//! answered from `--pick <dir|file>[,...]` (the player's picks, in order) and `--store <dir>` (the game's storage,
//! `<assets>/.threert/store` by default; `user:` assets resolve there): src/userfiles.rs.
//!
//! Controls: left-drag orbit · right/shift-drag pan · wheel zoom · WASD/QE fly · R reset camera · 1/2/4/8 cap spp,
//! 0 adaptive · P snapshot · Esc quit. Scripted over stdio:
//!   stdin  JSON lines: {"cmd":"event","type":t,"payload":{..}} | {"cmd":"camera",...} | {"cmd":"snapshot","path":p} | {"cmd":"quit"}
//!                      | {"cmd":"resize","width":w,"height":h} (the window's size, pixels)
//!                      | {"cmd":"host","messages":[{"t":..}, ..]}
//!   stdout JSON lines: {"type":"ready"} | {"type":"click","u":..,"v":..,"cam":{..},"seq":n} | {"type":"key","key":"L"}
//!                      | {"type":"host","messages":[..]} (what the game posted)

use crate::gpu;
use crate::host::{launch_message_with_caps, HostServices, InputTracker};
use crate::live::{next_spp, parse_cmd, parse_scale, save_bgra, Camera, Cmd, LiveCore};
use crate::script::GameSession;
use anyhow::Result;
use glam::Vec3;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use winit::event::{DeviceEvent, DeviceId, ElementState, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::keyboard::{Key, KeyCode, ModifiersState, NamedKey, PhysicalKey};
use winit::window::{CursorGrabMode, Window, WindowId};

pub struct ViewArgs {
    /// `--quality`, `--reconstruction`, `--frame-generation`, `--latency` (live/rendering.rs).
    pub rendering: crate::live::RenderingRequest,
    /// Game bundle to run in-process.
    pub bundle: PathBuf,
    /// Asset root the scene's model / texture paths resolve against.
    pub assets: PathBuf,
    pub room: String,
    pub presets: PathBuf,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bounces: u32,
    /// Render scale; None = dynamic resolution (default).
    pub scale: Option<f32>,
    /// `--launch`: the `params` of the host channel's `launch` message.
    pub launch: Option<serde_json::Value>,
    /// `--hud-log`: the HUD the game describes, printed when it changes.
    pub hud_log: bool,
    /// `--sensitivity`: scales the pointer's motion into the game's look (1: `host::LOOK_RADIANS` a count).
    pub sensitivity: f32,
    /// `--store <dir>`: the game's store (`store.*`, `user:` assets; docs/RUNTIME.md "Files"); `<assets>/.threert/store`
    /// by default.
    pub store: PathBuf,
    /// `--pick a,b`: what the player picks, in order, for the game's `files.pick` requests (none: `"unsupported"`).
    pub pick: Vec<PathBuf>,
    /// `--retina` (`THREERT_RETINA=1`): render `LiveCore` at physical HiDPI swapchain pixels instead of logical points.
    pub retina: bool,
}

/// Editor-style orbit camera around a target point.
#[derive(Clone, Copy)]
struct Orbit {
    target: Vec3,
    yaw: f32,
    pitch: f32,
    dist: f32,
}

impl Orbit {
    fn from_camera(c: &Camera) -> Orbit {
        let dist = c.pos.length().clamp(1.0, 50.0);
        let target = c.pos + c.fwd * dist;
        let off = c.pos - target;
        Orbit { target, yaw: off.x.atan2(off.z), pitch: (off.y / dist).clamp(-1.0, 1.0).asin(), dist }
    }
    fn camera(&self, tan: f32) -> Camera {
        let cp = self.pitch.cos();
        let pos = self.target + Vec3::new(self.yaw.sin() * cp, self.pitch.sin(), self.yaw.cos() * cp) * self.dist;
        Camera::look_at(pos, self.target, tan)
    }
}

struct State {
    window: Arc<Window>,
    retina: bool,
    display_scale: f32,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    core: LiveCore,
    blit: wgpu::RenderPipeline,
    blit_layout: wgpu::BindGroupLayout,
    /// The view's and the surface's sizes for the blit (`BLIT`'s `size`).
    blit_size: wgpu::Buffer,
    hud_buf: wgpu::Buffer,
    hud_cap: usize,
    hud_size: (u32, u32),
    hud_on: bool,
    last_hud: Option<serde_json::Value>,
    blit_bg: wgpu::BindGroup,
    blit_interp_bg: Option<(usize, wgpu::BindGroup)>,
    /// The last rendered step presented its generated midpoint frame first; `targets.out` is queued for the next present.
    pending_real: bool,
    /// The last frame had a surface to draw on (`acquire`): its present paces the loop.
    shown: bool,
    home: Orbit,
    orbit: Orbit,
    tan: f32,
    cursor: PhysicalPosition<f64>,
    press: Option<(MouseButton, PhysicalPosition<f64>, bool)>,
    mods: ModifiersState,
    keys: std::collections::HashSet<String>,
    spp: u32,
    spp_cap: u32,
    /// User-selected bounce limit; the frame governor may lower bounces below it to hold the frame rate.
    max_bounces: u32,
    status: String,
    frames: u32,
    stats_t: Instant,
    fps: f32,
    last: Instant,
    rendered_once: bool,
    smooth_dt: f32,
    snapshot: Option<PathBuf>,
    game: GameSession,
    /// The game reads input (`pointer`): the keys and the pointer between two frames. None: the window's own
    /// controls, as for every game before input.
    input: Option<InputTracker>,
    /// `pointer: "look"`: a click captures the pointer.
    look: bool,
    /// The game's sound (the `audio.*` messages; the ears are the camera of the frame).
    #[cfg(feature = "audio")]
    audio: crate::audio::Audio,
}

impl State {
    /// Captures the pointer for the game's look (hidden, held in the window), or lets go of it.
    fn capture(&mut self, on: bool) {
        let Some(i) = self.input.as_mut() else { return };
        if on == i.captured {
            return;
        }
        if on {
            // (Locked where the system has it, macOS among them; held inside the window elsewhere.)
            if self.window.set_cursor_grab(CursorGrabMode::Locked).or_else(|_| self.window.set_cursor_grab(CursorGrabMode::Confined)).is_err() {
                return eprintln!("view: the pointer cannot be captured here");
            }
            self.window.set_cursor_visible(false);
        } else {
            let _ = self.window.set_cursor_grab(CursorGrabMode::None);
            self.window.set_cursor_visible(true);
        }
        i.captured = on;
    }
}

/// A key by its place on the keyboard, as game code names it (packages/gameplay/src/input.ts).
fn key_name(code: KeyCode) -> Option<String> {
    use KeyCode::*;
    let fixed = match code {
        Space => "Space",
        ShiftLeft | ShiftRight => "Shift",
        ControlLeft | ControlRight => "Ctrl",
        AltLeft | AltRight => "Alt",
        SuperLeft | SuperRight => "Meta",
        Tab => "Tab",
        Enter | NumpadEnter => "Enter",
        Escape => "Escape",
        Backspace => "Backspace",
        ArrowLeft => "Left",
        ArrowRight => "Right",
        ArrowUp => "Up",
        ArrowDown => "Down",
        Minus | Equal | BracketLeft | BracketRight | Semicolon | Quote | Comma | Period | Slash | Backslash | Backquote => return Some(format!("{code:?}")),
        _ => {
            // KeyW -> "W", Digit1 -> "1", Numpad1 -> "1", F5 -> "F5".
            let name = format!("{code:?}");
            if let Some(k) = name.strip_prefix("Key").or_else(|| name.strip_prefix("Digit")) {
                if k.len() == 1 {
                    return Some(k.to_string());
                }
            }
            if let Some(k) = name.strip_prefix("Numpad") {
                if k.len() == 1 && k.as_bytes()[0].is_ascii_digit() {
                    return Some(k.to_string());
                }
            }
            return (name.len() <= 3 && name.starts_with('F') && name[1..].parse::<u8>().is_ok()).then_some(name);
        }
    };
    Some(fixed.to_string())
}

struct App {
    args: ViewArgs,
    /// What the window offers the game beyond the picture (the binary's sockets and HTTP).
    services: Box<dyn HostServices>,
    cmds: mpsc::Receiver<Cmd>,
    state: Option<State>,
    error: Option<anyhow::Error>,
}

fn emit(v: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

impl App {
    fn init(&mut self, el: &ActiveEventLoop) -> Result<()> {
        let a = &self.args;
        let window = Arc::new(
            el.create_window(Window::default_attributes().with_title("ThreeRT live").with_inner_size(LogicalSize::new(a.width, a.height)))?,
        );
        let g = gpu::Gpu::new()?;
        let surface = g.instance.create_surface(window.clone())?;
        let caps = surface.get_capabilities(&g.adapter);
        // The renderer outputs sRGB-encoded bytes already: present through a non-sRGB format.
        let format = caps.formats.iter().copied().find(|f| !f.is_srgb()).unwrap_or(caps.formats[0]);
        let size = window.inner_size();
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: size.width.max(1),
            height: size.height.max(1),
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            color_space: Default::default(),
        };
        surface.configure(&g.device, &config);
        // By default `LiveCore` renders at the requested logical point size (`--width` x `--height`) and blits onto
        // the physical swapchain; `--retina` (`THREERT_RETINA=1`) opts into physical-pixel rendering.
        let (vw, vh, dscale) = view_size(size, window.scale_factor(), a.retina);
        let (mut game, mut core) = GameSession::start(&a.bundle, &a.room, &a.assets, g, &a.presets, vw, vh)?;
        // The host channel: how the game was opened, once after setup.
        if let Err(e) = game.host_messages(&mut core, &[launch_message_with_caps(a.launch.as_ref(), &self.services.caps())]) {
            eprintln!("game: launch: {e:#}");
        }
        let pointer = game.host.pointer().map(String::from);
        if let Some(p) = &pointer {
            eprintln!("view: the game reads input (pointer: {p}){}", if p == "look" { ": click to capture the pointer, Esc lets go" } else { "" });
        }
        core.bounces = a.bounces;
        core.set_scale(a.scale.unwrap_or(0.0));
        core.set_rendering(a.rendering.clone());
        core.set_display_scale(dscale);
        let d = &core.g.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("blit"), source: wgpu::ShaderSource::Wgsl(BLIT.into()) });
        let buffer = |binding, ty| wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Buffer { ty, has_dynamic_offset: false, min_binding_size: None }, count: None };
        let layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[
                buffer(0, wgpu::BufferBindingType::Storage { read_only: true }),
                buffer(1, wgpu::BufferBindingType::Uniform),
                buffer(2, wgpu::BufferBindingType::Storage { read_only: true }),
            ],
        });
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
        let blit = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("blit"),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), buffers: &[], compilation_options: Default::default() },
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs"), targets: &[Some(format.into())], compilation_options: Default::default() }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let blit_size = d.create_buffer(&wgpu::BufferDescriptor { label: Some("blit size"), size: 32, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let hud_cap = ((config.width.max(1) as usize) * (config.height.max(1) as usize) * 4).max(16);
        let hud_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("blit hud"),
            size: hud_cap as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let hud_size = (config.width.max(1), config.height.max(1));
        write_blit_size(&core.g.queue, &blit_size, vw, vh, config.width, config.height, hud_size.0, hud_size.1, false);
        let blit_bg = blit_bind_group(d, &layout, &core.targets.out, &blit_size, &hud_buf);
        let cam = core.scene_camera();
        let home = Orbit::from_camera(&cam);
        eprintln!("view: {}x{} (surface {}x{}, tier={}) on {} ({}), {:?}", vw, vh, config.width, config.height, core.g.tier.name(), core.g.adapter_info.name, if core.g.hwrt { "HW RT" } else { "BVH" }, format);
        emit(serde_json::json!({ "type": "ready", "adapter": core.g.adapter_info.name, "hwrt": core.g.hwrt, "tier": core.g.tier.name() }));
        self.state = Some(State {
            window,
            retina: a.retina,
            display_scale: dscale,
            surface,
            config,
            core,
            blit,
            blit_layout: layout,
            blit_size,
            hud_buf,
            hud_cap,
            hud_size,
            hud_on: false,
            last_hud: None,
            blit_bg,
            blit_interp_bg: None,
            pending_real: false,
            shown: false,
            home,
            orbit: home,
            tan: cam.tan_half_fov,
            cursor: PhysicalPosition::new(0.0, 0.0),
            press: None,
            mods: ModifiersState::empty(),
            keys: Default::default(),
            spp: 1,
            spp_cap: 16,
            max_bounces: a.bounces,
            status: String::new(),
            frames: 0,
            stats_t: Instant::now(),
            fps: 0.0,
            last: Instant::now(),
            rendered_once: false,
            smooth_dt: 1.0 / a.fps.max(1) as f32,
            snapshot: None,
            game,
            input: pointer.is_some().then(InputTracker::new),
            look: pointer.as_deref() == Some("look"),
            #[cfg(feature = "audio")]
            audio: {
                let mut au = crate::audio::Audio::new();
                au.open(&a.assets);
                au
            },
        });
        Ok(())
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.state.is_none() {
            if let Err(e) = self.init(el) {
                self.error = Some(e);
                el.exit();
            }
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        let fps = self.args.fps;
        let Some(s) = self.state.as_mut() else { return };
        match event {
            WindowEvent::CloseRequested => el.exit(),
            WindowEvent::ModifiersChanged(m) => s.mods = m.state(),
            WindowEvent::Focused(false) => {
                // (The keys' ups go to whoever has the keyboard now.)
                s.capture(false);
                if let Some(i) = s.input.as_mut() {
                    i.release_all();
                }
            }
            WindowEvent::CursorMoved { position, .. } => {
                let (dx, dy) = ((position.x - s.cursor.x) as f32, (position.y - s.cursor.y) as f32);
                s.cursor = position;
                if let Some(i) = s.input.as_mut() {
                    let size = s.window.inner_size();
                    i.pointer((position.x / size.width.max(1) as f64) as f32, (position.y / size.height.max(1) as f64) as f32);
                    // (The game's pointer: nothing orbits. A click is still a click: below.)
                    if let Some((_, start, moved)) = &mut s.press {
                        *moved |= (position.x - start.x).hypot(position.y - start.y) > 4.0 * s.window.scale_factor();
                    }
                    return;
                }
                let scale = s.window.scale_factor() as f32;
                if let Some((button, start, moved)) = &mut s.press {
                    if (position.x - start.x).hypot(position.y - start.y) > 4.0 * scale as f64 {
                        *moved = true;
                    }
                    if *moved {
                        let (dx, dy) = (dx / scale, dy / scale);
                        if *button == MouseButton::Right || s.mods.shift_key() {
                            let right = Vec3::new(s.orbit.yaw.cos(), 0.0, -s.orbit.yaw.sin());
                            let k = s.orbit.dist * 0.0015;
                            s.orbit.target += -right * dx * k + Vec3::Y * dy * k;
                        } else {
                            s.orbit.yaw -= dx * 0.005;
                            s.orbit.pitch = (s.orbit.pitch + dy * 0.004).clamp(-1.45, 1.45);
                        }
                    }
                }
            }
            WindowEvent::MouseInput { state, button, .. } if s.look => {
                // The pointer is the game's look: the first click captures it, and from then on the buttons are
                // the game's input (no `click` event: there is no place the pointer points at).
                let n = match button {
                    MouseButton::Left => 0,
                    MouseButton::Middle => 1,
                    MouseButton::Right => 2,
                    _ => return,
                };
                let captured = s.input.as_ref().is_some_and(|i| i.captured);
                if !captured && state == ElementState::Pressed {
                    s.capture(true);
                } else if let Some(i) = s.input.as_mut() {
                    // (An up always: of a button that went down while captured.)
                    if captured || state == ElementState::Released {
                        i.button(n, state == ElementState::Pressed);
                    }
                }
            }
            WindowEvent::MouseInput { state, button, .. } => match state {
                ElementState::Pressed => {
                    s.press = Some((button, s.cursor, false));
                    if let (Some(i), Some(n)) = (s.input.as_mut(), button_number(button)) {
                        i.button(n, true);
                    }
                }
                ElementState::Released => {
                    if let (Some(i), Some(n)) = (s.input.as_mut(), button_number(button)) {
                        i.button(n, false);
                    }
                    if let Some((MouseButton::Left, _, false)) = s.press.take() {
                        let size = s.window.inner_size();
                        let (u, v) = ((s.cursor.x / size.width as f64) as f32, (s.cursor.y / size.height as f64) as f32);
                        let mut meta = s.core.meta();
                        meta["type"] = "click".into();
                        meta["u"] = u.into();
                        meta["v"] = v.into();
                        emit(meta);
                        let cam = s.core.scene_camera();
                        if let Err(e) = s.game.click(&mut s.core, u, v) {
                            eprintln!("game: click failed: {e:#}");
                        }
                        follow_game_camera(s, cam);
                    }
                }
            },
            WindowEvent::MouseWheel { delta, .. } => {
                let dy = match delta {
                    MouseScrollDelta::LineDelta(_, y) => y * 40.0,
                    MouseScrollDelta::PixelDelta(p) => p.y as f32,
                };
                if let Some(i) = s.input.as_mut() {
                    return i.wheel(dy / 40.0);
                }
                s.orbit.dist = (s.orbit.dist * (-dy * 0.002).exp()).clamp(0.3, 100.0);
            }
            WindowEvent::KeyboardInput { event, .. } => {
                if s.mods.alt_key() && event.state == ElementState::Pressed && !event.repeat {
                    match event.physical_key {
                        PhysicalKey::Code(KeyCode::KeyG) => {
                            let next = if s.core.requested_frame_generation() == crate::live::FrameGeneration::Off {
                                crate::live::FrameGeneration::Auto
                            } else {
                                crate::live::FrameGeneration::Off
                            };
                            eprintln!("view: frame generation {}", next.name());
                            s.core.set_frame_generation(next);
                            return;
                        }
                        PhysicalKey::Code(KeyCode::KeyM) => {
                            let next: crate::live::Reconstruction = if s.core.reconstruction() == crate::live::Method::Builtin {
                                crate::live::Reconstruction::Auto
                            } else {
                                crate::live::Method::Builtin.into()
                            };
                            eprintln!("view: reconstruction {}", next.name());
                            s.core.set_reconstruction(next);
                            return;
                        }
                        _ => {}
                    }
                }
                // The game's input: the key by its place on the keyboard, down or up.
                let phys_name = match event.physical_key {
                    PhysicalKey::Code(code) => {
                        let k = key_name(code);
                        if let (Some(i), Some(n)) = (s.input.as_mut(), k.as_deref()) {
                            i.key(&format!("{code:?}"), n, event.state == ElementState::Pressed);
                        }
                        k
                    }
                    _ => None,
                };
                let log_name = match &event.logical_key {
                    Key::Character(c) => Some(c.to_uppercase()),
                    Key::Named(NamedKey::Escape) => Some("Escape".into()),
                    Key::Named(NamedKey::Space) => Some("Space".into()),
                    Key::Named(NamedKey::Enter) => Some("Enter".into()),
                    Key::Named(NamedKey::Tab) => Some("Tab".into()),
                    Key::Named(NamedKey::Backspace) => Some("Backspace".into()),
                    Key::Named(NamedKey::ArrowLeft) => Some("Left".into()),
                    Key::Named(NamedKey::ArrowRight) => Some("Right".into()),
                    Key::Named(NamedKey::ArrowUp) => Some("Up".into()),
                    Key::Named(NamedKey::ArrowDown) => Some("Down".into()),
                    _ => None,
                };
                let Some(name) = phys_name.clone().or_else(|| log_name.clone()) else { return };
                if event.state == ElementState::Pressed {
                    let handler = phys_name
                        .as_deref()
                        .and_then(|k| s.game.host.handler_for_key(k))
                        .or_else(|| log_name.as_deref().and_then(|k| s.game.host.handler_for_key(k)));
                    if let (Some(h), false) = (&handler, event.repeat) {
                        let cam = s.core.scene_camera();
                        if let Err(e) = s.game.event(&mut s.core, h, serde_json::json!({})) {
                            eprintln!("game: {h} failed: {e:#}");
                        }
                        follow_game_camera(s, cam);
                    } else if s.input.is_some() {
                        // The keys are the game's. Esc lets go of a captured pointer, and quits without one.
                        if name == "Escape" && !event.repeat {
                            if s.input.as_ref().is_some_and(|i| i.captured) {
                                s.capture(false);
                            } else {
                                el.exit();
                            }
                        }
                    } else if !event.repeat {
                        match name.as_str() {
                            "Escape" => el.exit(),
                            "R" => s.orbit = s.home,
                            "P" => s.snapshot = Some(PathBuf::from(format!("view-{}.png", s.core.frame))),
                            // Reconstruction (live/rendering.rs): M between ThreeRT's own and the best this device
                            // has (`auto`: MetalFX's joint denoiser on a Mac, DLSS on an RTX GPU), N through every method.
                            "M" | "N" => {
                                let next: crate::live::Reconstruction = if name == "N" {
                                    crate::live::next_method(&s.core.reconstruction()).into()
                                } else if s.core.reconstruction() == crate::live::Method::Builtin {
                                    crate::live::Reconstruction::Auto
                                } else {
                                    crate::live::Method::Builtin.into()
                                };
                                eprintln!("view: reconstruction {}", next.name());
                                s.core.set_reconstruction(next);
                            }
                            "G" => {
                                let next = if s.core.requested_frame_generation() == crate::live::FrameGeneration::Off {
                                    crate::live::FrameGeneration::Auto
                                } else {
                                    crate::live::FrameGeneration::Off
                                };
                                eprintln!("view: frame generation {}", next.name());
                                s.core.set_frame_generation(next);
                            }
                            "0" => s.spp_cap = 16,
                            "1" | "2" | "4" | "8" => s.spp_cap = name.parse().unwrap(),
                            // F1..F6 style view modes on the number row with Alt held
                            "V" => s.core.view_mode = (s.core.view_mode + 1) % 6,
                            _ => {}
                        }
                        emit(serde_json::json!({ "type": "key", "key": name }));
                    }
                    s.keys.insert(name);
                } else {
                    s.keys.remove(&name);
                }
            }
            // A display of another density (the window's pixels follow: `fit`).
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                if s.retina {
                    let dscale = (scale_factor as f32).max(1.0);
                    s.display_scale = dscale;
                    s.core.set_display_scale(dscale);
                }
            }
            WindowEvent::RedrawRequested => {
                if let Err(e) = frame(s, &self.cmds, self.services.as_mut(), &self.args, fps) {
                    eprintln!("view: {e:#}");
                }
                if s.keys.contains("__quit") {
                    el.exit();
                }
            }
            _ => {}
        }
    }

    fn device_event(&mut self, _el: &ActiveEventLoop, _id: DeviceId, event: DeviceEvent) {
        // A captured pointer does not move: its motion comes from the device, and is the game's look.
        if let (DeviceEvent::MouseMotion { delta }, Some(s)) = (event, self.state.as_mut()) {
            if let Some(i) = s.input.as_mut().filter(|i| i.captured) {
                i.motion(delta.0 as f32, delta.1 as f32, self.args.sensitivity);
            }
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let Some(s) = &self.state else { return };
        let target_period = 1.0 / self.args.fps.max(1) as f64;
        let render_due = s.last + Duration::from_secs_f64(target_period);
        let next_due = match (s.pending_real, pending_mid_offset(target_period, s.core.gpu_ms)) {
            (true, Some(mid)) => s.last + Duration::from_secs_f64(mid),
            _ => render_due,
        };
        if !s.rendered_once || Instant::now() >= next_due {
            s.window.request_redraw();
            el.set_control_flow(ControlFlow::Poll);
        } else {
            el.set_control_flow(ControlFlow::WaitUntil(next_due));
        }
    }
}

fn button_number(b: MouseButton) -> Option<u8> {
    match b {
        MouseButton::Left => Some(0),
        MouseButton::Middle => Some(1),
        MouseButton::Right => Some(2),
        _ => None,
    }
}

fn view_size(size: PhysicalSize<u32>, scale_factor: f64, retina: bool) -> (u32, u32, f32) {
    if retina {
        (size.width.max(1), size.height.max(1), (scale_factor as f32).max(1.0))
    } else {
        let s = scale_factor.max(1.0);
        (((size.width as f64 / s).round() as u32).max(1), ((size.height as f64 / s).round() as u32).max(1), 1.0)
    }
}

/// The surface and the view at the window's size, once the window's pixels are no longer the surface's (it was
/// resized, or moved to a display of another density): whether the view changed. Nothing to fit while the window has
/// no pixels (minimised). A size the device does not hold as a view: the view stays, stretched to the window.
fn fit(s: &mut State) -> bool {
    let size = s.window.inner_size();
    if size.width == 0 || size.height == 0 {
        return false;
    }
    let (vw, vh, dscale) = view_size(size, s.window.scale_factor(), s.retina);
    if (size.width, size.height) == (s.config.width, s.config.height) && (vw, vh) == (s.core.w, s.core.h) {
        return false;
    }
    if (size.width, size.height) != (s.config.width, s.config.height) {
        (s.config.width, s.config.height) = (size.width, size.height);
        s.surface.configure(&s.core.g.device, &s.config);
    }
    if (dscale - s.display_scale).abs() > 1e-4 {
        s.display_scale = dscale;
        s.core.set_display_scale(dscale);
    }
    let before = (s.core.w, s.core.h);
    if (vw, vh) != before {
        if let Err(e) = s.core.resize(vw, vh) {
            eprintln!("view: {e:#}");
        }
    }
    write_blit_size(&s.core.g.queue, &s.blit_size, s.core.w, s.core.h, size.width, size.height, s.hud_size.0, s.hud_size.1, s.hud_on);
    s.blit_bg = blit_bind_group(&s.core.g.device, &s.blit_layout, &s.core.targets.out, &s.blit_size, &s.hud_buf);
    s.blit_interp_bg = None;
    s.pending_real = false;
    if s.last_hud.is_some() {
        refresh_hud(s);
    }
    (s.core.w, s.core.h) != before
}

/// When a generated midpoint frame was just presented on a backend without hardware display timing and the GPU
/// finished early enough to leave idle headroom before the next content frame (`0.5 * target_period + gpu_sec < target_period`),
/// returns the wall-clock offset after `State::last` that places the real frame halfway between consecutive GPU
/// completions. When GPU-bound, returns `None` so `LiveCore::render_present_paced` spaces the two presents halfway
/// along the hardware command queue.
fn pending_mid_offset(target_period: f64, gpu_ms: f32) -> Option<f64> {
    let gpu_sec = (gpu_ms.max(0.0) as f64) * 0.001;
    let mid = 0.5 * target_period + gpu_sec;
    (mid + 0.001 < target_period).then_some(mid)
}

/// Minimum on-screen duration passed to `Queue::present_after` for each half-step of 2x frame generation on surfaces
/// with hardware display-compositor timing (Metal `presentDrawable:afterMinimumDuration:` and Vulkan
/// `VK_GOOGLE_display_timing`). Leaves a small VSync snap margin (~6%, clamped to 0.25..0.75 ms) so fixed-refresh
/// 60/120/240 Hz panels never skip a refresh edge on microsecond clock jitter while VRR / ProMotion panels pace
/// continuously at half the effective rendered period.
fn hardware_half_present_duration(target_period: f64, smooth_dt: f32) -> Duration {
    let effective_period = target_period.max(smooth_dt.max(0.0) as f64);
    let half = 0.5 * effective_period;
    let margin = (0.06 * half).clamp(0.00025, 0.00075);
    Duration::from_secs_f64((half - margin).max(0.001))
}

/// The surface's texture to draw this frame on, each answer of `get_current_texture` taken as wgpu says. None when
/// there is nothing to draw on for now: the window has no pixels (minimised) or is covered, or its surface was no
/// longer the window's and is configured again (made again, if lost) for the next frame. Said once when a window
/// that was drawn no longer is: a driver that waits for a snapshot of a covered window sees why none comes.
fn acquire_surface(
    surface: &mut wgpu::Surface<'static>,
    config: &wgpu::SurfaceConfiguration,
    window: &Arc<Window>,
    device: &wgpu::Device,
    instance: &wgpu::Instance,
    shown: &mut bool,
) -> Result<Option<wgpu::SurfaceTexture>> {
    use wgpu::CurrentSurfaceTexture as T;
    let size = window.inner_size();
    let (tex, why) = if size.width == 0 || size.height == 0 {
        (None, "no pixels")
    } else {
        match surface.get_current_texture() {
            // (Suboptimal: another size, which `fit` configures before the next frame.)
            T::Success(t) | T::Suboptimal(t) => (Some(t), ""),
            T::Timeout => (None, "timeout"),
            T::Occluded => (None, "occluded"),
            T::Outdated => {
                surface.configure(device, config);
                (None, "outdated")
            }
            T::Lost => {
                *surface = instance.create_surface(window.clone())?;
                surface.configure(device, config);
                (None, "lost")
            }
            T::Validation => return Err(anyhow::anyhow!("surface: a validation error")),
        }
    };
    if *shown && tex.is_none() {
        eprintln!("view: nothing to draw on ({why})");
    }
    *shown = tex.is_some();
    Ok(tex)
}

fn acquire(s: &mut State) -> Result<Option<wgpu::SurfaceTexture>> {
    acquire_surface(&mut s.surface, &s.config, &s.window, &s.core.g.device, &s.core.g.instance, &mut s.shown)
}

fn write_blit_size(
    q: &wgpu::Queue,
    blit_size: &wgpu::Buffer,
    vw: u32,
    vh: u32,
    sw: u32,
    sh: u32,
    hw: u32,
    hh: u32,
    hud_on: bool,
) {
    q.write_buffer(
        blit_size,
        0,
        bytemuck::cast_slice(&[
            vw as f32,
            vh as f32,
            sw as f32,
            sh as f32,
            hw as f32,
            hh as f32,
            if hud_on { 1.0 } else { 0.0 },
            0.0f32,
        ]),
    );
}

/// Whether a HUD description (`packages/gameplay/src/hud.ts`) has anything `canvas2d::render_hud` draws: items, a
/// crosshair, or a message with a title.
fn hud_has_items(hud: &serde_json::Value) -> bool {
    hud["items"].as_array().is_some_and(|a| !a.is_empty())
        || hud["crosshair"].is_object()
        || hud["message"]["title"].as_str().is_some_and(|t| !t.is_empty())
}

fn refresh_hud(s: &mut State) {
    if std::env::var("THREERT_HUD").is_ok_and(|v| v == "0") {
        s.hud_on = false;
        write_blit_size(&s.core.g.queue, &s.blit_size, s.core.w, s.core.h, s.config.width, s.config.height, s.hud_size.0, s.hud_size.1, false);
        return;
    }
    let Some(hud) = s.last_hud.as_ref().filter(|h| hud_has_items(h)) else {
        s.hud_on = false;
        write_blit_size(&s.core.g.queue, &s.blit_size, s.core.w, s.core.h, s.config.width, s.config.height, s.hud_size.0, s.hud_size.1, false);
        return;
    };
    let (hw, hh) = (s.config.width.max(1), s.config.height.max(1));
    let scale = (s.window.scale_factor() as f32).max(1.0);
    let rgba = crate::canvas2d::render_hud(hw, hh, scale, hud);
    if rgba.len() > s.hud_cap {
        let cap = rgba.len().max(16);
        s.hud_buf = s.core.g.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("blit hud"),
            size: cap as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        s.hud_cap = cap;
        s.blit_bg = blit_bind_group(&s.core.g.device, &s.blit_layout, &s.core.targets.out, &s.blit_size, &s.hud_buf);
        s.blit_interp_bg = None;
    }
    s.core.g.queue.write_buffer(&s.hud_buf, 0, &rgba);
    s.hud_size = (hw, hh);
    s.hud_on = true;
    write_blit_size(&s.core.g.queue, &s.blit_size, s.core.w, s.core.h, s.config.width, s.config.height, hw, hh, true);
}

fn blit_bind_group(
    d: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    out: &wgpu::Buffer,
    size: &wgpu::Buffer,
    hud: &wgpu::Buffer,
) -> wgpu::BindGroup {
    d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("blit"),
        layout,
        entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: out.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: size.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 2, resource: hud.as_entire_binding() },
        ],
    })
}

fn frame(s: &mut State, cmds: &mpsc::Receiver<Cmd>, services: &mut dyn HostServices, args: &ViewArgs, fps: u32) -> Result<()> {
    let resized = fit(s);
    let target_period = 1.0 / fps.max(1) as f64;
    let elapsed = s.last.elapsed();
    // Content runs at `fps` regardless of the display's refresh rate; fast-GPU 2x frame generation wakes once at the
    // temporal midpoint to present `pending_real`, while idle panels sleep instead of flooding the swapchain.
    let render_new = !s.rendered_once
        || resized
        || elapsed + Duration::from_micros(500) >= Duration::from_secs_f64(target_period);
    if !render_new {
        if s.pending_real {
            if let Some(mid) = pending_mid_offset(target_period, s.core.gpu_ms) {
                if elapsed + Duration::from_micros(500) >= Duration::from_secs_f64(mid) {
                    return reshow(s);
                }
            }
        } else if !s.shown {
            return reshow(s);
        }
        return Ok(());
    }
    // Wait for an available GPU frame-in-flight slot BEFORE measuring `dt` and sampling player input so GPU fence
    // waits never add an extra frame of input latency or inject stall jitter into simulation `dt`.
    s.core.wait_for_frame_slot();
    let now = Instant::now();
    let raw_dt = if s.rendered_once {
        now.duration_since(s.last).as_secs_f32().clamp(1.0 / 240.0, 0.1)
    } else {
        target_period as f32
    };
    s.last = now;
    s.rendered_once = true;
    let clamped_raw = raw_dt.clamp(s.smooth_dt * 0.5, s.smooth_dt * 1.5);
    s.smooth_dt += (clamped_raw - s.smooth_dt) * 0.35;
    let dt = s.smooth_dt;
    while let Ok(c) = cmds.try_recv() {
        match c {
            Cmd::Camera(c) => s.orbit = Orbit::from_camera(&c),
            Cmd::Status(t) => s.status = t,
            Cmd::Snapshot(p, _, _, _) => s.snapshot = Some(p),
            Cmd::Sync(..) | Cmd::Lockstep(_) => {}
            Cmd::Step { cam, snapshot, .. } => {
                if let Some(c) = cam {
                    s.orbit = Orbit::from_camera(&c);
                }
                if let Some(p) = snapshot {
                    s.snapshot = Some(p);
                }
            }
            Cmd::Reset => s.core.reset_history(),
            Cmd::Time(t) => s.core.set_time(t),
            Cmd::Mode(m) => s.core.view_mode = m,
            Cmd::Bounces(b) => {
                s.max_bounces = b;
                s.core.bounces = b;
            }
            Cmd::SppCap(n) => s.spp_cap = n,
            Cmd::Rendering(r) => s.core.set_rendering(r),
            Cmd::Scale(v) => s.core.set_scale(v),
            Cmd::Resize(w, h) => {
                // The window's size; the view follows it (`fit`).
                if s.retina {
                    let _ = s.window.request_inner_size(PhysicalSize::new(w, h));
                } else {
                    let _ = s.window.request_inner_size(LogicalSize::new(w, h));
                }
            }
            Cmd::Event(kind, payload) => {
                let cam = s.core.scene_camera();
                s.game.event(&mut s.core, &kind, payload)?;
                follow_game_camera(s, cam);
            }
            Cmd::Click(u, v) => {
                let cam = s.core.scene_camera();
                s.game.click(&mut s.core, u, v)?;
                follow_game_camera(s, cam);
            }
            Cmd::Host(messages) => {
                let cam = s.core.scene_camera();
                s.game.host_messages(&mut s.core, &messages)?;
                follow_game_camera(s, cam);
            }
            Cmd::Quit => {
                s.keys.insert("__quit".into());
            }
        }
    }
    // WASD / QE fly: move the orbit target in the view plane (the keys of a game that reads input are its own).
    if s.input.is_none() {
        let speed = s.orbit.dist * 0.8 * dt;
        let fwd = Vec3::new(-s.orbit.yaw.sin(), 0.0, -s.orbit.yaw.cos());
        let right = Vec3::new(s.orbit.yaw.cos(), 0.0, -s.orbit.yaw.sin());
        for (k, dir) in [("W", fwd), ("S", -fwd), ("D", right), ("A", -right), ("E", Vec3::Y), ("Q", -Vec3::Y)] {
            if s.keys.contains(k) {
                s.orbit.target += dir * speed;
            }
        }
    }
    let cam = s.core.scene_camera();
    s.core.advance_time(dt);
    // The host channel, app to game, before the frame script: the frame's input (for a game that reads it), then
    // what the services have (a batch of each socket's messages, answers to requests). One entry for all of it.
    let mut messages: Vec<serde_json::Value> = s.input.as_mut().map(|i| i.message()).into_iter().collect();
    messages.extend(services.poll());
    if let Err(e) = s.game.host_messages(&mut s.core, &messages) {
        eprintln!("game: host messages: {e:#}");
    }
    if let Err(e) = s.game.frame(&mut s.core, dt) {
        eprintln!("game: frame script: {e:#}");
    }
    // Game to app: what the game posted in this frame's entries (events among them).
    let posts = s.game.take_posts();
    let mut hud_changed = false;
    for p in &posts {
        #[cfg(feature = "audio")]
        if s.audio.post(p) {
            continue;
        }
        services.post(p);
        if p["t"] == "hud" {
            // (Drawn again only when it differs: a paint fills and uploads the whole window's pixels.)
            if s.last_hud.as_ref() != Some(&p["hud"]) {
                s.last_hud = Some(p["hud"].clone());
                hud_changed = true;
            }
            if args.hud_log {
                eprintln!("hud: {}", p["hud"]);
                for (item, title, rows) in crate::host::hud_selectables(&p["hud"]) {
                    eprintln!("hud: selectable table {item} \"{title}\", {rows} rows: choose one with {}", serde_json::json!({ "cmd": "host", "messages": [crate::host::hud_choose_message(&item, 0)] }));
                }
            }
        }
    }
    if hud_changed {
        refresh_hud(s);
    }
    if !posts.is_empty() {
        // (A file the game stores is its length here, not tens of megabytes of base64.)
        emit(serde_json::json!({ "type": "host", "messages": posts.iter().map(crate::userfiles::without_payload).collect::<Vec<_>>() }));
    }
    // A game that reads input has the camera to itself (the view follows it with every commit); any other game is
    // looked at through the window's orbit camera, which follows the game's when a handler moves it.
    if s.input.is_none() {
        follow_game_camera(s, cam);
        s.core.set_camera(s.orbit.camera(s.tan));
    }
    #[cfg(feature = "audio")]
    {
        let c = s.core.cam;
        s.audio.listener(c.pos, c.fwd, c.right);
        for (level, text) in s.audio.take_log() {
            eprintln!("audio: {level}: {text}");
        }
    }

    // When `pending_real` is still queued (GPU-bound 2x frame generation), present `targets.out` halfway through this
    // frame's GPU path-trace submissions so the hardware command queue spaces the real frame and the next generated
    // midpoint frame evenly, while holding at most one swapchain drawable at any instant (safe on 2-image swapchains).
    let need_mid_present = std::mem::replace(&mut s.pending_real, false);
    let mut pre_tex = if need_mid_present {
        None
    } else {
        let Some(tex) = acquire(s)? else {
            return Ok(());
        };
        Some(tex)
    };
    let device = s.core.g.device.clone();
    let instance = s.core.g.instance.clone();
    let snap = s.snapshot.take().map(|p| {
        let buf = device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (s.core.w * s.core.h * 4) as u64, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        (p, buf)
    });
    let mut presented_interp = false;
    let mut final_tex: Option<wgpu::SurfaceTexture> = None;
    let surface_err = {
        let surf = std::cell::RefCell::new((&mut s.surface, &mut s.shown, &mut s.frames, None::<anyhow::Error>));
        let (config, window, blit, layout, blit_size, hud_buf, bg, interp_cache) = (
            &s.config,
            &s.window,
            &s.blit,
            &s.blit_layout,
            &s.blit_size,
            &s.hud_buf,
            &s.blit_bg,
            &mut s.blit_interp_bg,
        );
        let mut mid_cb = |g: &gpu::Gpu| {
            let (surface, shown, frames, err_slot) = &mut *surf.borrow_mut();
            match acquire_surface(surface, config, window, &g.device, &g.instance, shown) {
                Ok(Some(mid_tex)) => {
                    let mid_view = mid_tex.texture.create_view(&Default::default());
                    let mut me = g.device.create_command_encoder(&Default::default());
                    {
                        let mut rp = me.begin_render_pass(&wgpu::RenderPassDescriptor {
                            label: Some("reshow"),
                            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                                view: &mid_view,
                                depth_slice: None,
                                resolve_target: None,
                                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                            })],
                            depth_stencil_attachment: None,
                            timestamp_writes: None,
                            occlusion_query_set: None,
                            multiview_mask: None,
                        });
                        rp.set_pipeline(blit);
                        rp.set_bind_group(0, bg, &[]);
                        rp.draw(0..3, 0..1);
                    }
                    g.queue.submit([me.finish()]);
                    window.pre_present_notify();
                    g.queue.present(mid_tex);
                    **frames += 1;
                }
                Ok(None) => {}
                Err(err) => *err_slot = Some(err),
            }
        };
        let mid_opt: Option<&mut dyn FnMut(&gpu::Gpu)> = if need_mid_present { Some(&mut mid_cb) } else { None };
        s.core.render_present_paced(s.spp, mid_opt, |e, out, interp| {
            let acquired = match pre_tex.take() {
                Some(t) => Some(t),
                None => {
                    let (surface, shown, _, err_slot) = &mut *surf.borrow_mut();
                    match acquire_surface(surface, config, window, &device, &instance, shown) {
                        Ok(t) => t,
                        Err(err) => {
                            if err_slot.is_none() {
                                *err_slot = Some(err);
                            }
                            None
                        }
                    }
                }
            };
            if let Some(tex) = acquired {
                let view = tex.texture.create_view(&Default::default());
                let chosen = if let Some(ibuf) = interp {
                    let key = std::ptr::from_ref(ibuf) as usize;
                    if interp_cache.as_ref().is_none_or(|(k, _)| *k != key) {
                        *interp_cache = Some((key, blit_bind_group(&device, layout, ibuf, blit_size, hud_buf)));
                    }
                    presented_interp = true;
                    &interp_cache.as_ref().unwrap().1
                } else {
                    bg
                };
                let mut rp = e.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("blit"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(blit);
                rp.set_bind_group(0, chosen, &[]);
                rp.draw(0..3, 0..1);
                final_tex = Some(tex);
            }
            if let Some((_, buf)) = &snap {
                e.copy_buffer_to_buffer(out, 0, buf, 0, buf.size());
            }
        });
        surf.into_inner().3
    };
    if let Some(err) = surface_err {
        return Err(err);
    }
    if let Some(tex) = final_tex {
        if presented_interp && s.surface.supports_timed_present() {
            // Display-compositor timed presentation (Metal `presentDrawable:afterMinimumDuration:` / Vulkan
            // `VK_GOOGLE_display_timing`): schedule both the generated midpoint frame F_{k-0.5} and the rendered
            // frame F_k back-to-back at exact hardware scanout half-intervals without splitting the path-trace submission
            // or waking the CPU mid-frame.
            let half_dur = hardware_half_present_duration(target_period, s.smooth_dt);
            s.window.pre_present_notify();
            s.core.g.queue.present_after(tex, half_dur);
            s.frames += 1;
            s.pending_real = true;
            reshow_after(s, Some(half_dur))?;
        } else {
            s.pending_real = presented_interp;
            s.window.pre_present_notify();
            s.core.g.queue.present(tex);
            s.frames += 1;
        }
    }
    if let Some((path, buf)) = snap {
        buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        s.core.g.device.poll(wgpu::PollType::wait_indefinitely())?;
        let px = buf.slice(..).get_mapped_range()?.to_vec();
        save_bgra(&path, &px, s.core.w, s.core.h);
        emit(serde_json::json!({ "type": "snapshot", "path": path }));
    }
    // Frame governor (UE dynamic resolution first): render scale toward the budget; full resolution before extra
    // samples per frame; at the lowest scale and 1 spp still over budget, trade bounces (and give them back later).
    s.core.govern_resolution(fps);
    s.spp = if s.core.render_scale < 1.0 { 1 } else { next_spp(s.spp, s.core.gpu_ms, fps).min(s.spp_cap) };
    if s.core.frame % 15 == 4 {
        let budget = 1000.0 / fps as f32;
        let lowest = !s.core.dynamic_res || s.core.render_scale <= s.core.min_scale;
        if s.spp == 1 && lowest && s.core.gpu_ms > budget * 0.92 && s.core.bounces > 2 {
            s.core.bounces -= 1;
        } else if s.core.gpu_ms < budget * 0.55 && s.core.bounces < s.max_bounces {
            s.core.bounces += 1;
        }
    }
    if s.stats_t.elapsed() >= Duration::from_millis(500) {
        s.fps = s.frames as f32 / s.stats_t.elapsed().as_secs_f32();
        s.frames = 0;
        s.stats_t = Instant::now();
        let conv = if s.core.history_len >= 4096.0 { "converged".to_string() } else { format!("history {:.0}", s.core.history_len) };
        let g = &s.game;
        let status = [s.status.as_str(), g.status.as_str()].iter().filter(|t| !t.is_empty()).map(|t| format!("{t} · ")).collect::<String>() + &format!("frame script {:.2} ms", g.frame_ms);
        let fg = s.core.frame_generation_status();
        let fg_tag = if fg.active != "off" { format!(" · FG {}", fg.active) } else { String::new() };
        s.window.set_title(&format!(
            "ThreeRT live · {:.0} fps · {} spp/frame · GPU {:.1} ms · {} @ {:.0}%{fg_tag} · {conv}{}",
            s.fps,
            s.spp,
            s.core.gpu_ms,
            reconstruction_label(&s.core.reconstruction_status()),
            s.core.render_scale * 100.0,
            if status.is_empty() { String::new() } else { format!(" · {status}") }
        ));
        let mut st = s.core.meta();
        st["type"] = "stats".into();
        st["fps"] = s.fps.into();
        st["spp"] = s.spp.into();
        emit(st);
    }
    Ok(())
}

/// A handler moved the game camera (e.g. a viewpoint switch): the viewer's orbit follows it.
fn follow_game_camera(s: &mut State, before: Camera) {
    let c = s.core.scene_camera();
    if c != before {
        s.home = Orbit::from_camera(&c);
        s.orbit = s.home;
        s.tan = c.tan_half_fov;
    }
}

/// Present the queued rendered frame after its generated midpoint (`pending_real`), or re-present the last rendered
/// image on refreshes between content frames.
fn reshow(s: &mut State) -> Result<()> {
    reshow_after(s, None)
}

fn reshow_after(s: &mut State, min_duration: Option<Duration>) -> Result<()> {
    let Some(tex) = acquire(s)? else {
        s.pending_real = false;
        return Ok(());
    };
    let view = tex.texture.create_view(&Default::default());
    let mut e = s.core.g.device.create_command_encoder(&Default::default());
    {
        let mut rp = e.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("reshow"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &view, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        rp.set_pipeline(&s.blit);
        rp.set_bind_group(0, &s.blit_bg, &[]);
        rp.draw(0..3, 0..1);
    }
    s.core.g.queue.submit([e.finish()]);
    s.window.pre_present_notify();
    match min_duration {
        Some(dur) => s.core.g.queue.present_after(tex, dur),
        None => s.core.g.queue.present(tex),
    }
    if s.pending_real {
        s.pending_real = false;
        s.frames += 1;
    }
    Ok(())
}

const BLIT: &str = r#"
struct Size { view: vec2<f32>, surface: vec2<f32>, hud: vec2<f32>, hud_on: f32, pad: f32 }
@group(0) @binding(0) var<storage, read> px: array<u32>;
@group(0) @binding(1) var<uniform> size: Size;
@group(0) @binding(2) var<storage, read> hud_px: array<u32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn texel(x: i32, y: i32) -> vec4<f32> {
    let c = px[u32(clamp(y, 0, i32(size.view.y) - 1)) * u32(size.view.x) + u32(clamp(x, 0, i32(size.view.x) - 1))];
    return vec4<f32>(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u), 255.0) / 255.0;
}

@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    // 1 : 1 texels when the view matches the surface; bilinear upscale onto a Retina swapchain or when a view could
    // not take the window's size (`fit`).
    let q = p.xy / size.surface * size.view - 0.5;
    let f = fract(q);
    let i = vec2<i32>(floor(q));
    let a = mix(texel(i.x, i.y), texel(i.x + 1, i.y), f.x);
    let b = mix(texel(i.x, i.y + 1), texel(i.x + 1, i.y + 1), f.x);
    var out = mix(a, b, f.y);
    if (size.hud_on > 0.5 && size.hud.x >= 1.0 && size.hud.y >= 1.0) {
        let hx = u32(clamp(i32(p.x / size.surface.x * size.hud.x), 0, i32(size.hud.x) - 1));
        let hy = u32(clamp(i32(p.y / size.surface.y * size.hud.y), 0, i32(size.hud.y) - 1));
        let h = hud_px[hy * u32(size.hud.x) + hx];
        let ha = f32((h >> 24u) & 255u) / 255.0;
        if (ha > 0.0) {
            let hrgb = vec3<f32>(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0;
            out = vec4<f32>(mix(out.rgb, hrgb, ha), 1.0);
        }
    }
    return out;
}
"#;

/// Opens the window. `services`: what the app answers the game's posts with (`host::NoServices`: nothing).
pub fn run(args: ViewArgs, services: Box<dyn HostServices>) -> Result<()> {
    crate::script::set_asset_root(&args.assets);
    let (tx, rx) = mpsc::channel::<Cmd>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let cmd = serde_json::from_str::<serde_json::Value>(&line).ok().and_then(|v| match v["cmd"].as_str() {
                Some("status") => Some(Cmd::Status(v["text"].as_str().unwrap_or_default().to_string())),
                _ => parse_cmd(&line),
            });
            if let Some(c) = cmd {
                if tx.send(c).is_err() {
                    break;
                }
            }
        }
    });
    let el = EventLoop::new()?;
    let mut app = App { args, services, cmds: rx, state: None, error: None };
    el.run_app(&mut app)?;
    if let Some(e) = app.error {
        return Err(e);
    }
    Ok(())
}

pub fn parse_args(args: &[String], presets: &Path) -> Result<ViewArgs> {
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let num = |name: &str, d: u32| flag(name).and_then(|v| v.parse().ok()).unwrap_or(d);
    Ok(ViewArgs {
        rendering: crate::live::RenderingRequest::from_flags(&flag)?,
        bundle: PathBuf::from(args.get(2).filter(|a| !a.starts_with("--")).ok_or_else(|| anyhow::anyhow!("game bundle required"))?),
        assets: PathBuf::from(flag("--assets").unwrap_or_else(|| ".".into())),
        room: flag("--room").unwrap_or_else(|| "local".into()),
        presets: presets.to_path_buf(),
        width: num("--width", 1280),
        height: num("--height", 720),
        fps: num("--fps", 60),
        bounces: num("--bounces", 4),
        scale: parse_scale(flag("--scale").as_deref(), None)?,
        launch: crate::live::parse_launch(flag("--launch").as_deref())?,
        hud_log: args.iter().any(|a| a == "--hud-log"),
        sensitivity: flag("--sensitivity").map(|v| v.parse::<f32>()).transpose()?.filter(|v| v.is_finite()).unwrap_or(1.0),
        store: flag("--store").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(flag("--assets").unwrap_or_else(|| ".".into())).join(".threert/store")),
        pick: flag("--pick").map(|p| p.split(',').filter(|p| !p.is_empty()).map(PathBuf::from).collect()).unwrap_or_default(),
        retina: args.iter().any(|a| a == "--retina") || std::env::var("THREERT_RETINA").is_ok_and(|v| v == "1"),
    })
}

/// The title's reconstruction: the method that ran, and the one asked for when it did not.
fn reconstruction_label(r: &crate::live::ReconstructionStatus) -> String {
    let active = r.active.as_deref().unwrap_or("builtin");
    match r.skipped.first() {
        Some((m, why, _)) if r.fallback.is_some() => format!("{active} ({m} {})", why.name()),
        _ => active.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_name_resolves_digits_numpad_letters_and_function_keys() {
        assert_eq!(key_name(KeyCode::Digit4).as_deref(), Some("4"));
        assert_eq!(key_name(KeyCode::Numpad4).as_deref(), Some("4"));
        assert_eq!(key_name(KeyCode::Numpad0).as_deref(), Some("0"));
        assert_eq!(key_name(KeyCode::Numpad9).as_deref(), Some("9"));
        assert_eq!(key_name(KeyCode::NumpadEnter).as_deref(), Some("Enter"));
        assert_eq!(key_name(KeyCode::NumpadAdd), None);
        assert_eq!(key_name(KeyCode::KeyC).as_deref(), Some("C"));
        assert_eq!(key_name(KeyCode::F4).as_deref(), Some("F4"));
    }

    #[test]
    fn logical_point_view_size_avoids_hidpi_pixel_inflation_unless_retina_opted_in() {
        assert_eq!(view_size(PhysicalSize::new(2560, 1440), 2.0, false), (1280, 720, 1.0));
        assert_eq!(view_size(PhysicalSize::new(3840, 2160), 3.0, false), (1280, 720, 1.0));
        assert_eq!(view_size(PhysicalSize::new(1280, 720), 1.0, false), (1280, 720, 1.0));
        assert_eq!(view_size(PhysicalSize::new(2560, 1440), 2.0, true), (2560, 1440, 2.0));
        let args = |extra: &[&str]| {
            let v: Vec<String> = ["threert-render", "play", "game.js"].iter().chain(extra).map(|s| s.to_string()).collect();
            parse_args(&v, Path::new(".")).unwrap()
        };
        if std::env::var("THREERT_RETINA").is_err() {
            assert!(!args(&[]).retina);
        }
        assert!(args(&["--retina"]).retina);
    }

    #[test]
    fn midpoint_present_offset_hands_off_cleanly_between_idle_and_gpu_bound_regimes() {
        let period = 1.0 / 60.0;
        // Fast GPU (4 ms at 60 fps cap): standalone midpoint present wakes at 8.33 ms + 4.0 ms = 12.33 ms,
        // placing the real frame 8.33 ms after F_{k-0.5} (4.0 ms) and 8.33 ms before F_{k+0.5} (20.67 ms).
        let mid_fast = pending_mid_offset(period, 4.0).expect("fast GPU schedules idle midpoint present");
        assert!((mid_fast - (0.5 * period + 0.004)).abs() < 1e-6);
        // GPU-bound (12 ms or 35 ms at 60 fps cap): returns None so `render_present_paced` splits the hardware queue.
        assert_eq!(pending_mid_offset(period, 12.0), None);
        assert_eq!(pending_mid_offset(period, 35.0), None);
    }

    #[test]
    fn hardware_half_present_duration_leaves_vsync_margin_across_refresh_rates() {
        // 60 rendered fps -> 120 Hz display (8.333 ms VSync): strictly below 8.333 ms so fixed-refresh panels never
        // skip a refresh edge, while above 7.5 ms so VRR / ProMotion holds the previous frame across the half-period.
        let d120 = hardware_half_present_duration(1.0 / 60.0, 1.0 / 60.0).as_secs_f64();
        assert!(d120 > 0.0075 && d120 < 1.0 / 120.0, "120 Hz half-duration: {d120:.6}s");
        // 120 rendered fps -> 240 Hz display (4.167 ms VSync).
        let d240 = hardware_half_present_duration(1.0 / 120.0, 1.0 / 120.0).as_secs_f64();
        assert!(d240 > 0.0038 && d240 < 1.0 / 240.0, "240 Hz half-duration: {d240:.6}s");
        // GPU-bound at 32 ms (31.25 rendered fps -> 16.0 ms displayed half-period) under a 60 fps cap.
        let d_gpu = hardware_half_present_duration(1.0 / 60.0, 0.032).as_secs_f64();
        assert!(d_gpu > 0.0150 && d_gpu < 0.0160, "GPU-bound half-duration: {d_gpu:.6}s");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_surface_supports_hardware_timed_double_present_with_three_drawables() {
        use std::ffi::{c_char, c_void};
        unsafe extern "C" {
            fn objc_getClass(name: *const c_char) -> *mut c_void;
            fn sel_registerName(name: *const c_char) -> *mut c_void;
            fn objc_msgSend();
            fn CFRelease(cf: *const c_void);
        }
        let Ok(g) = gpu::Gpu::new() else { return };
        if g.adapter_info.backend != wgpu::Backend::Metal {
            return;
        }
        let layer = unsafe {
            let cls = objc_getClass(c"CAMetalLayer".as_ptr());
            assert!(!cls.is_null());
            let new_sel = sel_registerName(c"new".as_ptr());
            let send_new: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            send_new(cls, new_sel)
        };
        assert!(!layer.is_null());
        let surface = unsafe {
            g.instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer))
                .expect("CAMetalLayer surface")
        };
        assert!(!surface.supports_timed_present(), "unconfigured surface must report false");
        let caps = surface.get_capabilities(&g.adapter);
        let format = caps.formats.iter().copied().find(|f| !f.is_srgb()).unwrap_or(caps.formats[0]);
        let mut cfg = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: 64,
            height: 64,
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 1,
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            color_space: Default::default(),
        };
        surface.configure(&g.device, &cfg);
        assert!(
            !surface.supports_timed_present(),
            "2-drawable swapchain (latency=1) cannot double-queue timed presents without stalling"
        );
        cfg.desired_maximum_frame_latency = 2;
        surface.configure(&g.device, &cfg);
        assert!(
            surface.supports_timed_present(),
            "3-drawable CAMetalLayer swapchain must enable hardware timed presentation"
        );
        // Back-to-back hardware-timed presents `[F_{k-0.5}, F_k]` execute cleanly through `present_after`.
        let half = hardware_half_present_duration(1.0 / 60.0, 1.0 / 60.0);
        for _ in 0..2 {
            let tex = match surface.get_current_texture() {
                wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
                other => panic!("expected drawable from CAMetalLayer, got {other:?}"),
            };
            let view = tex.texture.create_view(&Default::default());
            let mut e = g.device.create_command_encoder(&Default::default());
            drop(e.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("timed present test"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            }));
            g.queue.submit([e.finish()]);
            g.queue.present_after(tex, half);
        }
        let _ = g.device.poll(wgpu::PollType::wait_indefinitely());
        drop(surface);
        unsafe { CFRelease(layer) };
    }

    #[test]
    fn a_hud_with_items_a_crosshair_or_a_message_is_drawn() {
        assert!(!hud_has_items(&serde_json::json!({})));
        assert!(!hud_has_items(&serde_json::json!({ "items": [], "message": { "title": "" } })));
        assert!(hud_has_items(&serde_json::json!({ "items": [{ "type": "text", "anchor": "top-left", "text": "214 km/h" }] })));
        assert!(hud_has_items(&serde_json::json!({ "crosshair": { "style": "cross", "gap": 0.2 } })));
        assert!(hud_has_items(&serde_json::json!({ "message": { "title": "LAP 2 / 3" } })));
    }
}

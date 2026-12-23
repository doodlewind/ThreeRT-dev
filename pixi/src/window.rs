//! The interactive window: the page's canvas is the window's surface, its input the page's.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{ElementState, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::keyboard::{Key, ModifiersState, NamedKey, PhysicalKey};
use winit::window::{Window, WindowId};

use crate::realm::{self, Realm};
use crate::{open, Opts};

struct App {
    opts: Opts,
    // (In the order they go: the page's textures, the surface, the window.)
    page: Option<Realm>,
    surface: Option<(wgpu::Surface<'static>, wgpu::SurfaceConfiguration)>,
    window: Option<Arc<Window>>,
    cursor: (f64, f64),
    buttons: u32,
    mods: ModifiersState,
    code: i32,
}

pub fn run(opts: Opts) -> i32 {
    let el = match EventLoop::new() {
        Ok(el) => el,
        Err(e) => {
            eprintln!("threert-pixi: no event loop: {e}");
            return 1;
        }
    };
    let mut app = App { opts, page: None, surface: None, window: None, cursor: (0.0, 0.0), buttons: 0, mods: ModifiersState::empty(), code: 0 };
    if let Err(e) = el.run_app(&mut app) {
        eprintln!("threert-pixi: {e}");
        return 1;
    }
    app.code
}

impl App {
    fn start(&mut self, el: &ActiveEventLoop) -> Result<(), String> {
        let attrs = Window::default_attributes().with_title("ThreeRT × PixiJS 3D").with_inner_size(LogicalSize::new(self.opts.width, self.opts.height));
        let window = Arc::new(el.create_window(attrs).map_err(|e| format!("window: {e}"))?);
        let dpr = window.scale_factor();
        open(&self.opts, dpr)?;
        let surface = webgpu::instance().create_surface(window.clone()).map_err(|e| format!("surface: {e}"))?;
        let caps = surface.get_capabilities(webgpu::adapter());
        let format = caps.formats.iter().copied().find(|f| !f.has_srgb_suffix()).unwrap_or(caps.formats[0]);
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
        surface.configure(webgpu::device(), &config);
        let logical = size.to_logical::<f64>(dpr);
        // (The page reads its canvas' size as it starts, before a frame has a target.)
        webgpu::set_optional_window_surface((config.width, config.height), (logical.width, logical.height), format, || Ok(None));
        (self.opts.width, self.opts.height) = (logical.width as u32, logical.height as u32);
        self.page = Some(Realm::new(&self.opts, dpr)?);
        self.surface = Some((surface, config));
        window.request_redraw();
        self.window = Some(window);
        Ok(())
    }

    fn draw(&mut self) {
        let (Some(window), Some(page), Some((surface, config))) = (&self.window, &self.page, &self.surface) else { return };
        page.turn();
        if !realm::wants_frame() {
            return;
        }
        let frame = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => return surface.configure(webgpu::device(), config),
            _ => return,
        };
        let logical = window.inner_size().to_logical::<f64>(window.scale_factor());
        webgpu::set_window_target(&frame.texture, logical.width, logical.height);
        page.frame();
        let drew = webgpu::end_window_frame().drew;
        webgpu::clear_window_target();
        if drew {
            window.pre_present_notify();
            webgpu::queue().present(frame);
        }
    }

    fn keys(&self) -> serde_json::Value {
        json!({ "ctrlKey": self.mods.control_key(), "shiftKey": self.mods.shift_key(), "altKey": self.mods.alt_key(), "metaKey": self.mods.super_key() })
    }

    fn input(&self, kind: &str, mut payload: serde_json::Value) {
        let Some(page) = &self.page else { return };
        payload.as_object_mut().unwrap().append(self.keys().as_object_mut().unwrap());
        page.input(kind, payload);
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.window.is_none() {
            if let Err(e) = self.start(el) {
                eprintln!("threert-pixi: {e}");
                self.code = 1;
                el.exit();
            }
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(window) = self.window.clone() else { return };
        let dpr = window.scale_factor();
        match event {
            WindowEvent::CloseRequested => el.exit(),
            WindowEvent::RedrawRequested => {
                self.draw();
                if let Some(code) = realm::exit_code() {
                    self.code = code;
                    el.exit();
                }
            }
            WindowEvent::Resized(size) if size.width > 0 && size.height > 0 => {
                if let Some((surface, config)) = &mut self.surface {
                    (config.width, config.height) = (size.width, size.height);
                    surface.configure(webgpu::device(), config);
                }
                self.input("resize", json!({ "width": (size.width as f64 / dpr).round(), "height": (size.height as f64 / dpr).round(), "dpr": dpr }));
                window.request_redraw();
            }
            WindowEvent::ModifiersChanged(m) => self.mods = m.state(),
            WindowEvent::CursorMoved { position, .. } => {
                let (x, y) = (position.x / dpr, position.y / dpr);
                let (dx, dy) = (x - self.cursor.0, y - self.cursor.1);
                self.cursor = (x, y);
                self.input("pointermove", json!({ "x": x, "y": y, "dx": dx, "dy": dy, "button": -1, "buttons": self.buttons }));
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let (button, bit) = match button {
                    MouseButton::Middle => (1, 4),
                    MouseButton::Right => (2, 2),
                    _ => (0, 1),
                };
                let down = state == ElementState::Pressed;
                self.buttons = if down { self.buttons | bit } else { self.buttons & !bit };
                self.input(if down { "pointerdown" } else { "pointerup" }, json!({ "x": self.cursor.0, "y": self.cursor.1, "button": button, "buttons": self.buttons }));
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (dx, dy) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (-x as f64 * 40.0, -y as f64 * 40.0),
                    MouseScrollDelta::PixelDelta(p) => (-p.x / dpr, -p.y / dpr),
                };
                self.input("wheel", json!({ "x": self.cursor.0, "y": self.cursor.1, "dx": dx, "dy": dy }));
            }
            WindowEvent::KeyboardInput { event, .. } => {
                let down = event.state == ElementState::Pressed;
                if down && event.logical_key == Key::Named(NamedKey::Escape) {
                    return el.exit();
                }
                if event.repeat {
                    return;
                }
                let key = match &event.logical_key {
                    Key::Character(s) => s.to_string(),
                    Key::Named(NamedKey::Space) => " ".into(),
                    Key::Named(n) => format!("{n:?}"),
                    _ => String::new(),
                };
                let code = match event.physical_key {
                    PhysicalKey::Code(k) => format!("{k:?}"),
                    _ => String::new(),
                };
                self.input(if down { "keydown" } else { "keyup" }, json!({ "key": key, "code": code }));
            }
            _ => {}
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let (Some(window), Some(page)) = (&self.window, &self.page) else { return };
        page.turn();
        el.set_control_flow(if realm::wants_frame() {
            window.request_redraw();
            ControlFlow::Wait
        } else {
            // (Loading: finished work has no wake of its own here.)
            let ms = (realm::wake_at() - realm::now()).clamp(1.0, 8.0);
            ControlFlow::WaitUntil(Instant::now() + Duration::from_secs_f64(ms / 1000.0))
        });
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        self.page = None;
        self.surface = None;
        self.window = None;
    }
}

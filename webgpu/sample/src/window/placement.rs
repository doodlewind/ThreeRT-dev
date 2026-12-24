//! Where the window opens, and how a page measures it. As in browsers a page's pixel ratio is its monitor's scale,
//! unless `--size WxH@D` or a test fixes it.
use crate::Opts;
use std::sync::Arc;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize, Size};
use winit::event_loop::ActiveEventLoop;
use winit::window::Window;

/// A window as its page knows it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Viewport {
    pub(super) size: PhysicalSize<u32>,
    /// `devicePixelRatio`.
    pub(super) scale: f64,
}

impl Viewport {
    /// `innerWidth` and `innerHeight`, which are whole numbers in browsers.
    pub(super) fn logical(&self) -> (f64, f64) {
        let whole = |pixels: u32| (pixels as f64 / self.scale).round().max(1.);
        (whole(self.size.width), whole(self.size.height))
    }
}

fn follows(opts: &Opts) -> bool {
    opts.dpr.is_none() && opts.demo.attended()
}

/// The page's pixel ratio on a monitor of this scale.
pub(super) fn page_scale(opts: &Opts, monitor: f64) -> f64 {
    if follows(opts) { monitor } else { opts.dpr.unwrap_or(1.) }
}

/// A hidden window. It shows once its page has run.
pub(super) fn open(opts: &Opts, el: &ActiveEventLoop) -> Result<Arc<Window>, String> {
    let follow = follows(opts);
    let page = LogicalSize::new(opts.width as f64, opts.height as f64);
    let size: Size = if follow { page.into() } else { page.to_physical::<u32>(page_scale(opts, 1.)).into() };
    let attrs = Window::default_attributes().with_inner_size(size).with_resizable(true).with_visible(false);
    // WS_CLIPCHILDREN excludes the entire WebView2 rectangle from
    // presentation, including its transparent pixels. The swapchain
    // must paint the full client area underneath the overlay.
    #[cfg(target_os = "windows")]
    let attrs = winit::platform::windows::WindowAttributesExtWindows::with_clip_children(attrs, false);
    let window = Arc::new(el.create_window(attrs).map_err(|e| e.to_string())?);
    if follow && let (Some(area), Ok(at)) = (work_area(&window), window.outer_position()) {
        let (inner, outer) = (window.inner_size(), window.outer_size());
        let (to, size) = fit(at, outer, area);
        if size != outer {
            let _ = window.request_inner_size(PhysicalSize::new(
                inner.width.saturating_sub(outer.width - size.width),
                inner.height.saturating_sub(outer.height - size.height),
            ));
        }
        if to != at {
            window.set_outer_position(to);
        }
    }
    Ok(window)
}

/// A window no larger than the monitor's free area, and all of it there.
fn fit(at: PhysicalPosition<i32>, size: PhysicalSize<u32>, area: Area) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let axis = |at: i32, size: u32, (from, to): (i32, i32)| {
        let size = size.min((to - from).max(1) as u32);
        (at.clamp(from, to - size as i32), size)
    };
    let (x, width) = axis(at.x, size.width, area.x);
    let (y, height) = axis(at.y, size.height, area.y);
    (PhysicalPosition::new(x, y), PhysicalSize::new(width, height))
}

struct Area {
    x: (i32, i32),
    y: (i32, i32),
}

/// What the taskbar leaves of the window's monitor. (Elsewhere the system itself keeps a new window on the screen.)
#[cfg(windows)]
fn work_area(window: &Window) -> Option<Area> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow};
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let RawWindowHandle::Win32(handle) = window.window_handle().ok()?.as_raw() else { return None };
    let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
    // SAFETY: the window is alive, and `info` says how large it is.
    let known = unsafe {
        GetMonitorInfoW(MonitorFromWindow(HWND(handle.hwnd.get() as _), MONITOR_DEFAULTTONEAREST), &mut info).as_bool()
    };
    let area = info.rcWork;
    known.then_some(Area { x: (area.left, area.right), y: (area.top, area.bottom) })
}

#[cfg(not(windows))]
fn work_area(_: &Window) -> Option<Area> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_opens_inside_the_free_area() {
        let area = || Area { x: (0, 1920), y: (0, 1032) };
        let fitted = |x, y, w, h| {
            let (at, size) = fit(PhysicalPosition::new(x, y), PhysicalSize::new(w, h), area());
            (at.x, at.y, size.width, size.height)
        };
        assert_eq!(fitted(100, 50, 800, 600), (100, 50, 800, 600));
        assert_eq!(fitted(100, 50, 1942, 1256), (0, 0, 1920, 1032));
        assert_eq!(fitted(1500, 700, 800, 600), (1120, 432, 800, 600));
        // (A monitor to the left of the main one.)
        let left = Area { x: (-2560, 0), y: (-200, 1360) };
        let (at, _) = fit(PhysicalPosition::new(-300, -500), PhysicalSize::new(800, 600), left);
        assert_eq!((at.x, at.y), (-800, -200));
    }

    #[test]
    fn a_page_measures_in_its_own_pixels() {
        let logical = |w, h, scale| Viewport { size: PhysicalSize::new(w, h), scale }.logical();
        assert_eq!(logical(1920, 1200, 1.5), (1280., 800.));
        assert_eq!(logical(2560, 1600, 1.5), (1707., 1067.));
    }
}

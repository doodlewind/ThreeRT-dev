//! The window fills the screen while the page shows an element so (runtime/dom/fullscreen.ts), and Escape ends that.
use super::Preview;
use std::time::{Duration, Instant};
use winit::dpi::PhysicalSize;
use winit::window::Fullscreen;

/// How long Escape is held to leave the full screen of a page that has the key.
const HOLD: Duration = Duration::from_millis(1500);
/// How long a window may take to its new size, where the system moves it there. It can also be the one it had.
const SETTLE: Duration = Duration::from_secs(1);

#[derive(Default)]
pub(super) struct Screen {
    pub(super) active: bool,
    /// Since when the window is on its way, and from which size. None: it is there already.
    settling: Option<(Option<PhysicalSize<u32>>, Instant)>,
    escape_down: Option<Instant>,
    escape_taken: bool,
}

impl Preview<'_> {
    fn tell_fullscreen(&self, name: &str) {
        let c = self.ctx;
        let callback = self.sys.get(c, name);
        if callback.is_function(c)
            && let Err(e) = c.call(callback, Some(self.sys), &[c.bool(self.screen.active)])
        {
            eprintln!("[hybrid] {name}: {e}");
        }
    }

    pub(super) fn surface_size(&self) -> PhysicalSize<u32> {
        self.config.as_ref().map_or_else(Default::default, |c| PhysicalSize::new(c.width, c.height))
    }

    fn set_fullscreen(&mut self, on: bool) {
        let Some(window) = &self.window else { return };
        if on != self.screen.active {
            window.set_fullscreen(on.then_some(Fullscreen::Borderless(None)));
            self.screen.active = on;
            self.screen.settling = Some((Some(self.surface_size()), Instant::now()));
        }
        self.tell_fullscreen("fullscreenChanged");
        if self.screen.settling.is_none() {
            self.tell_fullscreen("fullscreenSettled");
        }
    }

    pub(super) fn sync_fullscreen(&mut self) {
        if let Some(on) = self.page.fullscreen.take() {
            self.set_fullscreen(on);
        }
        if self.screen.escape_down.is_some_and(|at| at.elapsed() >= HOLD) {
            self.screen.escape_down = None;
            self.release_pointer_lock();
            self.set_fullscreen(false);
        }
        let Some(window) = &self.window else { return };
        let Some((before, since)) = self.screen.settling else {
            // The player can also leave by the system's own control, which says so once the window has its size.
            if self.screen.active && window.fullscreen().is_none() {
                self.screen.active = false;
                self.screen.settling = Some((None, Instant::now()));
                self.tell_fullscreen("fullscreenChanged");
            }
            return;
        };
        // The page hears of the change once it knows the new size.
        let size = window.inner_size();
        if (Some(size) != before && size == self.surface_size()) || since.elapsed() >= SETTLE {
            self.screen.settling = None;
            self.tell_fullscreen("fullscreenSettled");
        }
    }

    /// Whether the host keeps this press of Escape from the page. As in browsers, one press ends pointer lock and the
    /// full screen together, and the page does not see it. At any other time the key is the page's.
    pub(super) fn escape(&mut self, pressed: bool, repeat: bool) -> bool {
        if !pressed {
            self.screen.escape_down = None;
            return std::mem::take(&mut self.screen.escape_taken);
        }
        if repeat {
            return self.screen.escape_taken;
        }
        if self.screen.active && self.page.keeps_escape.get() {
            self.screen.escape_down = Some(Instant::now());
            return false;
        }
        let locked = self.release_pointer_lock();
        let shown = self.screen.active || self.page.fullscreen.take() == Some(true);
        if shown {
            self.set_fullscreen(false);
        }
        self.screen.escape_taken = locked || shown;
        self.screen.escape_taken
    }

    /// The page goes, and what it asked of the window with it.
    /// Leaves the full screen. Returns whether the window has its own size again.
    pub(super) fn windowed(&mut self) -> bool {
        self.page.fullscreen.take();
        self.forget_escape();
        if self.screen.active {
            self.set_fullscreen(false);
        }
        self.screen.settling.is_none()
    }

    pub(super) fn forget_escape(&mut self) {
        self.screen.escape_down = None;
        self.screen.escape_taken = false;
    }
}

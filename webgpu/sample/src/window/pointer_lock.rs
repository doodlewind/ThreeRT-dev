//! Apply requests outside JavaScript and WebView callbacks. Only a successful
//! native grab enables device motion. Escape and focus loss always win.
use super::Preview;
use winit::window::CursorGrabMode;

#[derive(Default)]
pub(super) struct PointerLock {
    pub(super) active: bool,
}

impl Preview<'_> {
    fn notify_pointer_lock(&self, locked: bool) {
        let c = self.ctx;
        let callback = self.sys.get(c, "pointerLockChanged");
        if let Err(e) = c.call(callback, Some(self.sys), &[c.bool(locked)]) {
            eprintln!("[hybrid] pointer lock callback: {e}");
        }
    }

    fn grab_pointer(&self) -> Result<(), Box<dyn std::error::Error>> {
        let window = self.window.as_ref().ok_or("missing window")?;
        if !self.has_focus() {
            return Err("window is not focused".into());
        }
        // Move focus out of WebView2 first. Win32 applies ClipCursor to
        // the active native window only.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        self.hud.pointer_lock(true)?;
        window
            .set_cursor_grab(CursorGrabMode::Locked)
            .or_else(|_| window.set_cursor_grab(CursorGrabMode::Confined))?;
        window.set_cursor_visible(false);
        Ok(())
    }

    fn ungrab_pointer(&mut self) {
        self.pointer_lock.active = false;
        // The next free move establishes a new absolute origin.
        self.cursor = None;
        self.buttons = 0;
        if let Some(window) = &self.window {
            let _ = window.set_cursor_grab(CursorGrabMode::None);
            window.set_cursor_visible(true);
        }
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Err(e) = self.hud.pointer_lock(false) {
            eprintln!("[hybrid] restore DOM input: {e}");
        }
    }

    pub(super) fn sync_pointer_lock(&mut self) {
        match self.page.grab.take() {
            Some(true) => {
                if !self.pointer_lock.active {
                    match self.grab_pointer() {
                        Ok(()) => self.pointer_lock.active = true,
                        Err(e) => {
                            eprintln!("[hybrid] pointer lock denied: {e}");
                            self.ungrab_pointer();
                        }
                    }
                }
                self.notify_pointer_lock(self.pointer_lock.active);
            }
            Some(false) if self.pointer_lock.active => self.ungrab_pointer(),
            _ => {}
        }
    }

    pub(super) fn release_pointer_lock(&mut self) -> bool {
        let requested = self.page.grab.take() == Some(true);
        if !requested && !self.pointer_lock.active {
            return false;
        }
        if self.pointer_lock.active {
            self.ungrab_pointer();
        }
        self.notify_pointer_lock(false);
        true
    }
}

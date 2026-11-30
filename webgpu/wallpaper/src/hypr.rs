//! Event-driven Hyprland occlusion & DPMS watcher.
//!
//! Listens on `$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket2.sock` (zero polling
//! while idle) and pauses rendering whenever the wallpaper on the target output is fully covered
//! by a fullscreen or tiled opaque window, or when DPMS turns the display off.
use std::io::{BufRead, BufReader};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use serde_json::Value;

pub struct OcclusionState {
    pub occluded: AtomicBool,
    pub stop: AtomicBool,
    pub wake_lock: Mutex<u64>,
    pub wake_cv: Condvar,
}

impl OcclusionState {
    pub fn new(initial_occluded: bool) -> Arc<Self> {
        Arc::new(Self {
            occluded: AtomicBool::new(initial_occluded),
            stop: AtomicBool::new(false),
            wake_lock: Mutex::new(0),
            wake_cv: Condvar::new(),
        })
    }

    pub fn set_occluded(&self, v: bool) {
        let prev = self.occluded.swap(v, Ordering::SeqCst);
        if prev != v {
            let mut g = self.wake_lock.lock().unwrap_or_else(|e| e.into_inner());
            *g = g.wrapping_add(1);
            self.wake_cv.notify_all();
        }
    }

    pub fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let mut g = self.wake_lock.lock().unwrap_or_else(|e| e.into_inner());
        *g = g.wrapping_add(1);
        self.wake_cv.notify_all();
    }

    pub fn is_occluded(&self) -> bool {
        self.occluded.load(Ordering::SeqCst)
    }

    pub fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Block with zero CPU wakeups while occluded (until uncovered, stopped, or `max_wait` elapses).
    pub fn wait_while_occluded(&self, max_wait: std::time::Duration) {
        let mut g = self.wake_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.is_occluded() && !self.is_stopped() {
            let (guard, _) = self.wake_cv.wait_timeout(g, max_wait).unwrap_or_else(|e| e.into_inner());
            g = guard;
        }
        drop(g);
    }
}

fn hypr_socket2_path() -> Option<PathBuf> {
    let runtime = std::env::var("XDG_RUNTIME_DIR").ok()?;
    let sig = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok()?;
    if runtime.is_empty() || sig.is_empty() {
        return None;
    }
    let p = PathBuf::from(runtime).join("hypr").join(sig).join(".socket2.sock");
    p.exists().then_some(p)
}

fn hyprctl_json(args: &[&str]) -> Option<Value> {
    let out = Command::new("hyprctl").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice(&out.stdout).ok()
}

/// Query the target monitor's fractional scale factor from Hyprland (defaults to `1.0`).
pub fn monitor_scale(target_output: Option<&str>) -> f64 {
    let Some(mons) = hyprctl_json(&["monitors", "-j"]).and_then(|v| v.as_array().cloned()) else {
        return 1.0;
    };
    let picked = target_output
        .and_then(|name| mons.iter().find(|m| m.get("name").and_then(|v| v.as_str()) == Some(name)))
        .or_else(|| mons.iter().find(|m| m.get("focused").and_then(|v| v.as_bool()) == Some(true)))
        .or_else(|| mons.first());
    picked
        .and_then(|m| m.get("scale").and_then(|v| v.as_f64()))
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0)
}

/// Determine if the wallpaper on `target_output` (or the focused monitor) is currently obscured
/// by a fullscreen window, a tiled window covering the workspace, or DPMS-off.
pub fn compute_occluded(target_output: Option<&str>) -> bool {
    let Some(mons) = hyprctl_json(&["monitors", "-j"]).and_then(|v| v.as_array().cloned()) else {
        return false;
    };
    let Some(mon) = target_output
        .and_then(|name| mons.iter().find(|m| m.get("name").and_then(|v| v.as_str()) == Some(name)))
        .or_else(|| mons.iter().find(|m| m.get("focused").and_then(|v| v.as_bool()) == Some(true)))
        .or_else(|| mons.first())
    else {
        return false;
    };

    if mon.get("dpmsStatus").and_then(|v| v.as_bool()) == Some(false) {
        return true;
    }
    let Some(ws_id) = mon.pointer("/activeWorkspace/id").and_then(|v| v.as_i64()) else {
        return false;
    };
    let scale = mon.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0).max(0.1);
    let mon_w = mon.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0) / scale;
    let mon_h = mon.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0) / scale;
    let mon_area = (mon_w * mon_h).max(1.0);

    let Some(clients) = hyprctl_json(&["clients", "-j"]).and_then(|v| v.as_array().cloned()) else {
        return false;
    };
    let mut covered_area = 0.0f64;
    for c in &clients {
        if c.get("mapped").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        if c.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        if c.pointer("/workspace/id").and_then(|v| v.as_i64()) != Some(ws_id) {
            continue;
        }
        let fs = c.get("fullscreen").and_then(|v| v.as_i64()).unwrap_or(0);
        if fs > 0 {
            return true;
        }
        let floating = c.get("floating").and_then(|v| v.as_bool()).unwrap_or(false);
        if !floating {
            if let Some(sz) = c.get("size").and_then(|v| v.as_array()) {
                let w = sz.first().and_then(|v| v.as_f64()).unwrap_or(0.0);
                let h = sz.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0);
                covered_area += (w * h).max(0.0);
            }
        }
    }
    // Tiled windows on Hyprland leave small gaps/bar reservation (~85-92% of total monitor area).
    covered_area / mon_area >= 0.80
}

fn is_occlusion_event(line: &str) -> bool {
    let prefix = line.split(">>").next().unwrap_or("");
    matches!(
        prefix,
        "workspace"
            | "workspacev2"
            | "focusedmon"
            | "focusedmonv2"
            | "fullscreen"
            | "openwindow"
            | "closewindow"
            | "movewindow"
            | "movewindowv2"
            | "changefloatingmode"
            | "activewindowv2"
            | "activespecial"
            | "activespecialv2"
            | "monitoraddedv2"
            | "monitorremovedv2"
    )
}

/// Spawn the event-driven Hyprland IPC watcher thread. Returns `false` if Hyprland is not running.
pub fn spawn_watcher(state: Arc<OcclusionState>, target_output: Option<String>) -> bool {
    let Some(sock_path) = hypr_socket2_path() else {
        return false;
    };
    state.set_occluded(compute_occluded(target_output.as_deref()));
    let _ = thread::Builder::new().name("hypr-occlusion".into()).spawn(move || {
        while !state.is_stopped() {
            let Ok(stream) = UnixStream::connect(&sock_path) else {
                thread::sleep(std::time::Duration::from_secs(2));
                continue;
            };
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            loop {
                if state.is_stopped() {
                    return;
                }
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if is_occlusion_event(&line) {
                            let occ = compute_occluded(target_output.as_deref());
                            state.set_occluded(occ);
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    });
    true
}

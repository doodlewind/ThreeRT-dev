//! Windows: the WinUI 3 shell in windows/app drives the page through the C ABI in
//! ios.rs (the same calls the iOS and macOS shells make), all on the UI thread.
//! The `layer` it passes is its SwapChainPanel's ISwapChainPanelNative, so the
//! page draws with DirectX 12 (ray queries where the GPU and DXC have them).
//!
//! What differs from the Apple shells lives here: a GUI process has no stderr,
//! so the log goes to the file the shell names in THREERT_LOG.
use std::io::Write;
use std::sync::Mutex;

static LOG: Mutex<Option<std::fs::File>> = Mutex::new(None);

pub fn init() {
    jsc::limit_heap();
    // A SwapChainPanel takes a DirectX 12 swap chain only: never pick a Vulkan
    // adapter for its ray queries. WGPU_BACKEND, if set, still narrows the choice.
    if std::env::var_os("WGPU_BACKEND").is_none() {
        // SAFETY: Windows' environment block is process-wide and locked by the OS;
        // this runs once, before wgpu or any of our threads read it.
        unsafe { std::env::set_var("WGPU_BACKEND", "dx12") };
    }
    if let Some(path) = std::env::var_os("THREERT_LOG").filter(|p| !p.is_empty())
        && let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(path)
    {
        *LOG.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
    }
}

pub fn log_line(line: &str) {
    let mut log = LOG.lock().unwrap_or_else(|e| e.into_inner());
    match log.as_mut() {
        Some(file) => {
            let _ = writeln!(file, "{line}");
        }
        None => eprintln!("{line}"),
    }
}

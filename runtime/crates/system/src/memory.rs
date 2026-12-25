//! How much memory this process takes, as the system itself counts it (`ThreeRT.memory`, docs/CAPABILITIES.md).

/// What the number has in it (`MemoryFeature`, runtime/js/core/capabilities.ts). The contracts in hosts/ say the same.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub const FEATURES: &[&str] = &["footprint", "gpu"];
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub const FEATURES: &[&str] = &["footprint"];

/// The number of Activity Monitor, and the one that iOS holds against an app's limit. The GPU's textures and buffers are
/// in it, and pages that are compressed.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn footprint() -> Option<u64> {
    unsafe extern "C" {
        static mach_task_self_: u32;
        fn task_info(task: u32, flavor: u32, info: *mut i32, count: *mut u32) -> i32;
    }
    // <mach/task_info.h>: task_vm_info up to its first revision, whose last field is phys_footprint.
    const TASK_VM_INFO: u32 = 22;
    const PHYS_FOOTPRINT: usize = 18;
    let mut info = [0u64; PHYS_FOOTPRINT + 1];
    let words = (size_of_val(&info) / 4) as u32;
    let mut count = words;
    // SAFETY: the kernel writes no more than `count` words of four bytes, and says how many it wrote.
    let error = unsafe { task_info(mach_task_self_, TASK_VM_INFO, info.as_mut_ptr().cast(), &mut count) };
    (error == 0 && count >= words).then_some(info[PHYS_FOOTPRINT])
}

/// The private bytes of the process. What the GPU holds is not among them.
#[cfg(target_os = "windows")]
pub fn footprint() -> Option<u64> {
    use windows_sys::Win32::System::{ProcessStatus::*, Threading::GetCurrentProcess};
    let mut m = PROCESS_MEMORY_COUNTERS::default();
    let size = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // SAFETY: `m` has the size it is told to have.
    (unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut m, size) } != 0).then_some(m.PagefileUsage as u64)
}

/// Private pages, resident and swapped. What the GPU holds is not among them.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub fn footprint() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kib = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)?.trim().strip_suffix("kB")?.trim().parse::<u64>().ok());
    Some((kib("RssAnon:")? + kib("VmSwap:").unwrap_or(0)) * 1024)
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "windows", target_os = "linux", target_os = "android")))]
pub fn footprint() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn it_grows_with_what_the_process_takes() {
        const TAKEN: usize = 256 << 20;
        let before = super::footprint().unwrap();
        // Other than zero, and not all alike: pages are only counted once written, and may be compressed.
        let taken: Vec<u32> = (0..TAKEN as u32 / 4).map(|i| i.wrapping_mul(2654435761)).collect();
        let after = super::footprint().unwrap();
        assert!(after > before + TAKEN as u64 * 9 / 10, "{before} {after}");
        assert!(after < before + TAKEN as u64 * 2, "{before} {after}");
        std::hint::black_box(taken);
    }
}

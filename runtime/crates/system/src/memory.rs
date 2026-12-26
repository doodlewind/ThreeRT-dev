//! How much memory this process takes, and how much more it can take, as the system itself counts them (`ThreeRT.memory`,
//! docs/CAPABILITIES.md). What the GPU has left is the renderer's to say (webgpu/src/memory.rs).

/// What is told here (`MemoryFeature`, runtime/js/core/capabilities.ts). The contracts in hosts/ say the same.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub const FEATURES: &[&str] = &["footprint", "gpu", "available"];
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub const FEATURES: &[&str] = &["footprint", "available"];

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

/// What the app's limit leaves it. (A simulator has no limit, and answers zero.)
#[cfg(target_os = "ios")]
pub fn available() -> Option<u64> {
    unsafe extern "C" {
        fn os_proc_available_memory() -> usize;
    }
    // SAFETY: it takes nothing and only answers.
    Some(unsafe { os_proc_available_memory() } as u64).filter(|&bytes| bytes > 0)
}

/// Pages that are free, that only keep files, or that their programs have given up. The kernel's own counters: what Mach
/// tells of the same (`host_statistics64`) can be a second old.
#[cfg(target_os = "macos")]
pub fn available() -> Option<u64> {
    use std::ffi::{CStr, c_char, c_void};
    unsafe extern "C" {
        static vm_kernel_page_size: usize;
        fn sysctlbyname(name: *const c_char, old: *mut c_void, old_len: *mut usize, new: *mut c_void, new_len: usize) -> i32;
    }
    let count = |name: &CStr| {
        let (mut n, mut size) = (0u64, size_of::<u64>());
        // SAFETY: the kernel writes no more than `size` bytes. (Some counters are of four: the lower ones, then.)
        let error = unsafe { sysctlbyname(name.as_ptr(), (&raw mut n).cast(), &mut size, std::ptr::null_mut(), 0) };
        (error == 0).then_some(n)
    };
    let pages = count(c"vm.page_free_count")? + count(c"vm.page_pageable_external_count")? + count(c"vm.page_purgeable_count")?;
    // SAFETY: it is set before the program starts, and never again.
    Some(pages * unsafe { vm_kernel_page_size } as u64)
}

/// Physical memory that is free or only keeps files, and no more than the page file can still promise.
#[cfg(target_os = "windows")]
pub fn available() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::*;
    let mut m = MEMORYSTATUSEX { dwLength: size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: `m` has the size it says it has.
    (unsafe { GlobalMemoryStatusEx(&mut m) } != 0).then_some(m.ullAvailPhys.min(m.ullAvailPageFile))
}

/// The kernel's own estimate of what a program can take without swapping.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub fn available() -> Option<u64> {
    let all = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kib = all.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?.trim().strip_suffix("kB")?;
    Some(kib.trim().parse::<u64>().ok()? * 1024)
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "windows", target_os = "linux", target_os = "android")))]
pub fn available() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn one_grows_and_the_other_shrinks_with_what_the_process_takes() {
        const TAKEN: usize = 512 << 20;
        let (before, left) = (super::footprint().unwrap(), super::available().unwrap());
        // Other than zero, and not all alike: pages are only counted once written, and may be compressed.
        let taken: Vec<u32> = (0..TAKEN as u32 / 4).map(|i| i.wrapping_mul(2654435761)).collect();
        let after = super::footprint().unwrap();
        assert!(after > before + TAKEN as u64 * 9 / 10, "{before} {after}");
        assert!(after < before + TAKEN as u64 * 2, "{before} {after}");
        // Other programs take and give back at the same time.
        let less = left.saturating_sub(super::available().unwrap());
        assert!(less > TAKEN as u64 / 4, "{left} {less}");
        std::hint::black_box(taken);
    }
}

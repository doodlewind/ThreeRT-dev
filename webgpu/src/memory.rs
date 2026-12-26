//! How much more the GPU takes before it has to move something out (`ThreeRT.memory.availableGpu`, docs/CAPABILITIES.md).
//! The driver's budget is what it lets this program have. Vulkan's goes down as other programs take memory; DXGI's
//! stayed the same on an RTX 5070 while another one held 6.5 GB, so on Windows a full card can say more than there is.
//! Where the GPU has no memory of its own, what is left of the machine's (threert-system) is a limit too: the driver does
//! not see what the processor's side has taken.

/// Bytes, or nothing where the driver does not tell.
pub fn available() -> Option<u64> {
    let g = crate::gpu()?;
    let shared = g.adapter.get_info().device_type == wgpu::DeviceType::IntegratedGpu;
    [budget(&g.adapter, &g.device), shared.then(system::memory::available).flatten()].into_iter().flatten().min()
}

/// What Metal recommends one program should hold, less what this one does.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn budget(_: &wgpu::Adapter, device: &wgpu::Device) -> Option<u64> {
    use objc2_metal::MTLDevice;
    // SAFETY: the device is only asked for two numbers.
    let device = unsafe { device.as_hal::<wgpu::hal::api::Metal>() }?;
    let raw = device.raw_device();
    Some(raw.recommendedMaxWorkingSetSize().saturating_sub(raw.currentAllocatedSize() as u64))
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn budget(_adapter: &wgpu::Adapter, device: &wgpu::Device) -> Option<u64> {
    #[cfg(windows)]
    // SAFETY: the adapter is only asked for two numbers.
    if let Some(adapter) = unsafe { _adapter.as_hal::<wgpu::hal::api::Dx12>() } {
        // (The default is the first adapter's local memory: the graphics card's own.)
        let info = adapter.raw_adapter().query_video_memory_info(Default::default()).ok()?;
        return Some(info.Budget.saturating_sub(info.CurrentUsage));
    }
    vulkan(device)
}

/// The largest of the GPU's own heaps: a small one beside it is a window that the processor writes through.
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn vulkan(device: &wgpu::Device) -> Option<u64> {
    use ash::vk;
    // SAFETY: wgpu holds the instance and the physical device for as long as the guard lives. Both only answer.
    let device = unsafe { device.as_hal::<wgpu::hal::api::Vulkan>() }?;
    let (instance, physical) = (device.shared_instance(), device.raw_physical_device());
    let raw = instance.raw_instance();
    let version = instance.instance_api_version().min(unsafe { raw.get_physical_device_properties(physical) }.api_version);
    if version < vk::API_VERSION_1_1 || !device.enabled_device_extensions().contains(&ash::ext::memory_budget::NAME) {
        return None;
    }
    let mut budget = vk::PhysicalDeviceMemoryBudgetPropertiesEXT::default();
    let mut memory = vk::PhysicalDeviceMemoryProperties2::default().push_next(&mut budget);
    unsafe { raw.get_physical_device_memory_properties2(physical, &mut memory) };
    let heaps = memory.memory_properties;
    let own = |&i: &usize| heaps.memory_heaps[i].flags.contains(vk::MemoryHeapFlags::DEVICE_LOCAL);
    let i = (0..heaps.memory_heap_count as usize).filter(own).max_by_key(|&i| heaps.memory_heaps[i].size)?;
    Some(budget.heap_budget[i].saturating_sub(budget.heap_usage[i]))
}

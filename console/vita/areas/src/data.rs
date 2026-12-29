//! The files, and what is in them. All parsing happens in cached memory: what the GPU reads is slow to read back.
use vitasdk_sys as v;

pub const FILES: &str = "ux0:/data/pocket-runtime/area-";

/// The parts of a file, which may be on the card in volumes: `NAME.000` and on.
fn volumes(name: &str) -> Vec<(String, usize)> {
    let mut all: Vec<_> = (0..).map(|n| format!("{FILES}{name}.{n:03}")).map_while(|p| std::fs::metadata(&p).ok().map(|m| (p, m.len() as usize))).collect();
    if all.is_empty() {
        all.extend(std::fs::metadata(format!("{FILES}{name}")).ok().map(|m| (format!("{FILES}{name}"), m.len() as usize)));
    }
    all
}
/// A file in memory of its own, given back when it is dropped. The heap is the app's, and small.
pub struct Asset {
    id: i32,
    base: *mut u8,
    bytes: usize,
}
impl std::ops::Deref for Asset {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.base, self.bytes) }
    }
}
impl Drop for Asset {
    fn drop(&mut self) {
        unsafe { v::sceKernelFreeMemBlock(self.id) };
    }
}
pub fn asset(name: &str) -> Result<Asset, String> {
    let parts = volumes(name);
    if parts.is_empty() {
        return Err(format!("{name} is not on the card"));
    }
    let bytes: usize = parts.iter().map(|p| p.1).sum();
    let mut base = std::ptr::null_mut();
    let id = unsafe { v::sceKernelAllocMemBlock(c"asset".as_ptr(), v::SCE_KERNEL_MEMBLOCK_TYPE_USER_RW, bytes.max(1).next_multiple_of(4096) as u32, std::ptr::null_mut()) };
    if id < 0 {
        return Err(format!("no room for the {bytes} bytes of {name}"));
    }
    unsafe { v::sceKernelGetMemBlockBase(id, &mut base) };
    let all = Asset { id, base: base.cast(), bytes };
    let mut rest = unsafe { std::slice::from_raw_parts_mut(all.base, bytes) };
    for (path, bytes) in parts {
        let (now, then) = rest.split_at_mut(bytes);
        std::fs::File::open(&path).and_then(|mut f| std::io::Read::read_exact(&mut f, now)).map_err(|e| format!("{path}: {e}"))?;
        rest = then;
    }
    Ok(all)
}
/// One record. `T` has no padding and any bits are a value of it.
pub fn pod<T: Copy>(b: &[u8]) -> T {
    assert!(b.len() >= std::mem::size_of::<T>());
    unsafe { std::ptr::read_unaligned(b.as_ptr().cast()) }
}
pub fn words<'a, T: Copy + 'a>(b: &'a [u8]) -> impl Iterator<Item = T> + 'a {
    b.chunks_exact(std::mem::size_of::<T>()).map(pod)
}
pub fn part<T: Copy>(b: &[u8]) -> Vec<T> {
    words(b).collect()
}
pub fn name(b: &[u8]) -> String {
    String::from_utf8_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())]).into_owned()
}

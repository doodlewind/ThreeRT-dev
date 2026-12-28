//! Optional USB-only movie recorder. No storage or USB work during a take.
//! Each source frame has cleared the GXM display queue and is confirmed by
//! sceDisplayGetFrameBuf. Keep original vertical blank ticks for muxing.
use crate::dev::Reply;
use pocketjs_vita::frame_timing::now_us;
use serde_json::json;
use std::{
    ffi::c_void,
    ptr,
    sync::mpsc::{sync_channel, Receiver, SyncSender},
    thread,
};
use vita2d_sys as g;
use vitasdk_sys as v;

const W: usize = 960;
const H: usize = 544;
const SLOTS: usize = 4;
const GROUP: usize = 20;
const LIMIT: usize = 32 * 1024 * 1024;
// The scene remains resident. Leave a margin in each Vita pool even on
// the longest take. The first 44 frames are charged to newlib's heap.
const HEAP_FRAMES: usize = 44;
const MAIN_FRAMES: usize = 28;
pub const MAX: usize = HEAP_FRAMES + MAIN_FRAMES + 8;
const PLANAR: usize = W * H * 3 / 2;

#[link(name = "SceKernelDmacMgr_stub", kind = "static")]
extern "C" {
    fn sceDmacMemcpy(dst: *mut c_void, src: *const c_void, len: u32) -> i32;
}

// Keep both ends of a DMA transaction on whole cache lines. Capture is just
// a colour conversion and a DMA transfer. Compression runs after the take.
#[repr(align(256))]
struct Page([u8; 256]);
enum Frame {
    Heap(Vec<Page>),
    Memory { uid: i32, address: usize },
}
impl Frame {
    unsafe fn allocate(index: usize) -> Result<Self, String> {
        if index < HEAP_FRAMES {
            let mut data: Vec<Page> = Vec::new();
            data.try_reserve_exact(PLANAR / 256)
                .map_err(|_| "Clip RAM exhausted")?;
            return Ok(Self::Heap(data));
        }
        let (kind, size) = if index < HEAP_FRAMES + MAIN_FRAMES {
            (
                v::SCE_KERNEL_MEMBLOCK_TYPE_USER_RW_UNCACHE,
                PLANAR.next_multiple_of(4096),
            )
        } else {
            (
                v::SCE_KERNEL_MEMBLOCK_TYPE_USER_MAIN_PHYCONT_NC_RW,
                1024 * 1024,
            )
        };
        let uid = v::sceKernelAllocMemBlock(
            c"edinburgh-yuv".as_ptr(),
            kind,
            size as u32,
            ptr::null_mut(),
        );
        checked("Capture buffer", uid)?;
        let mut base = ptr::null_mut();
        if v::sceKernelGetMemBlockBase(uid, &mut base) < 0 || base.is_null() {
            v::sceKernelFreeMemBlock(uid);
            return Err("Planar buffer".into());
        }
        Ok(Self::Memory {
            uid,
            address: base as usize,
        })
    }
    unsafe fn store(&mut self, src: *mut u8) -> Result<(), String> {
        let dst = match self {
            Self::Heap(pages) => pages.as_mut_ptr().cast(),
            Self::Memory { address, .. } => *address as *mut c_void,
        };
        checked(
            "Save planar image",
            sceDmacMemcpy(dst, src.cast(), PLANAR as u32),
        )?;
        if let Self::Heap(pages) = self {
            pages.set_len(PLANAR / 256);
        }
        Ok(())
    }
    unsafe fn fetch(self, dst: *mut u8) -> Result<(), String> {
        let src = match &self {
            Self::Heap(pages) => pages[0].0.as_ptr().cast(),
            Self::Memory { address, .. } => *address as *const c_void,
        };
        checked(
            "Load planar image",
            sceDmacMemcpy(dst.cast(), src, PLANAR as u32),
        )
    }
}
impl Drop for Frame {
    fn drop(&mut self) {
        if let Self::Memory { uid, .. } = self {
            unsafe {
                v::sceKernelFreeMemBlock(*uid);
            }
        }
    }
}
const FORMAT: g::SceGxmTransferFormat =
    g::SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_U8U8U8U8_ABGR;
const LINEAR: g::SceGxmTransferType = g::SceGxmTransferType_SCE_GXM_TRANSFER_LINEAR;

fn checked(label: &str, result: i32) -> Result<(), String> {
    if result < 0 {
        Err(format!("{label}: {result:08x}"))
    } else {
        Ok(())
    }
}

// Both sides of the hardware colour conversion use physically contiguous
// pages. They are separate from the game heap and from the display surfaces.
struct Slot {
    uid: i32,
    base: *mut c_void,
}
impl Slot {
    unsafe fn new() -> Result<Self, String> {
        const BYTES: u32 = 2 * 1024 * 1024;
        let uid = v::sceKernelAllocMemBlock(
            c"edinburgh-frame".as_ptr(),
            v::SCE_KERNEL_MEMBLOCK_TYPE_USER_MAIN_PHYCONT_NC_RW,
            BYTES,
            ptr::null_mut(),
        );
        checked("Frame allocation", uid)?;
        let mut base = ptr::null_mut();
        let attrs = g::SceGxmMemoryAttribFlags_SCE_GXM_MEMORY_ATTRIB_READ
            | g::SceGxmMemoryAttribFlags_SCE_GXM_MEMORY_ATTRIB_WRITE;
        if v::sceKernelGetMemBlockBase(uid, &mut base) < 0
            || base.is_null()
            || g::sceGxmMapMemory(base, BYTES, attrs) < 0
        {
            v::sceKernelFreeMemBlock(uid);
            return Err("Frame mapping".into());
        }
        Ok(Self { uid, base })
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        unsafe {
            g::sceGxmUnmapMemory(self.base);
            v::sceKernelFreeMemBlock(self.uid);
        }
    }
}

struct Encoder {
    uid: i32,
    ctx: Vec<u64>,
    ready: bool,
    pixels: *mut u8,
}
impl Encoder {
    unsafe fn new() -> Result<Self, String> {
        let bytes = v::sceJpegEncoderGetContextSize();
        if !(4..1024 * 1024).contains(&bytes) {
            return Err(format!("Encoder size {bytes}"));
        }
        let uid = v::sceKernelAllocMemBlock(
            c"edinburgh-jpeg".as_ptr(),
            v::SCE_KERNEL_MEMBLOCK_TYPE_USER_MAIN_PHYCONT_NC_RW,
            4 * 1024 * 1024,
            ptr::null_mut(),
        );
        checked("JPEG allocation", uid)?;
        let mut e = Self {
            uid,
            ctx: vec![0; (bytes as usize).div_ceil(8)],
            ready: false,
            pixels: ptr::null_mut(),
        };
        let mut base = ptr::null_mut();
        checked("JPEG data", v::sceKernelGetMemBlockBase(uid, &mut base))?;
        e.pixels = base.cast();
        let cfg = v::SceJpegEncoderInitParam {
            size: std::mem::size_of::<v::SceJpegEncoderInitParam>() as u32,
            inWidth: W as i32,
            inHeight: H as i32,
            pixelFormat: (v::SCE_JPEGENC_PIXELFORMAT_YCBCR420
                | v::SCE_JPEGENC_PIXELFORMAT_CSC_ARGB_YCBCR) as i32,
            outBuffer: e.pixels.add(2 * 1024 * 1024).cast(),
            outSize: 2 * 1024 * 1024,
            option: v::SCE_JPEGENC_INIT_PARAM_OPTION_LPDDR2_MEMORY as i32,
        };
        checked(
            "JPEG init",
            v::sceJpegEncoderInitWithParam(e.ctx.as_mut_ptr().cast(), &cfg),
        )?;
        e.ready = true;
        checked(
            "JPEG quality",
            v::sceJpegEncoderSetCompressionRatio(e.ctx.as_mut_ptr().cast(), 48),
        )?;
        Ok(e)
    }
    unsafe fn capture(&mut self, address: usize, frame: &mut Frame) -> Result<(), String> {
        let ctx = self.ctx.as_mut_ptr().cast();
        checked(
            "YUV",
            v::sceJpegEncoderCsc(
                ctx,
                self.pixels.cast(),
                address as *const c_void,
                W as i32,
                v::SCE_JPEGENC_PIXELFORMAT_ARGB8888,
            ),
        )?;
        frame.store(self.pixels)
    }
    unsafe fn compress(&mut self, frame: Frame) -> Result<Vec<u8>, String> {
        frame.fetch(self.pixels)?;
        let n = v::sceJpegEncoderEncode(self.ctx.as_mut_ptr().cast(), self.pixels.cast());
        checked("JPEG", n)?;
        if !(64..=2 * 1024 * 1024).contains(&n) {
            return Err("JPEG size".into());
        }
        let data = std::slice::from_raw_parts(self.pixels.add(2 * 1024 * 1024), n as usize);
        if !data.starts_with(&[255, 216]) {
            return Err("JPEG header".into());
        }
        Ok(data.to_vec())
    }
}
impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe {
            if self.ready {
                v::sceJpegEncoderEnd(self.ctx.as_mut_ptr().cast());
            }
            v::sceKernelFreeMemBlock(self.uid);
        }
    }
}

enum Event {
    Saved(usize, u64),
    Compressed(Vec<u8>, u64),
}
type Output = Result<Event, String>;
pub struct Clip {
    blocks: Vec<Slot>,
    available: Vec<usize>,
    pending: Option<usize>,
    worker: Option<thread::JoinHandle<()>>,
    submit: Option<SyncSender<(usize, usize)>>,
    done: Receiver<Output>,
    target: usize,
    stamps: Vec<(u32, u32, u64)>,
    encoded: Vec<Vec<u8>>,
    bytes: usize,
    cost: u64,
    capture_us: u64,
    saved: usize,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    error: Option<String>,
}

impl Clip {
    pub unsafe fn new(frames: usize) -> Result<Self, String> {
        if !(1..=MAX).contains(&frames) {
            return Err("Invalid movie length".into());
        }
        let (send, take) = sync_channel::<(usize, usize)>(SLOTS);
        let (put, receive) = std::sync::mpsc::channel::<Output>();
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut movie = (0..frames)
            .map(|i| Frame::allocate(i))
            .collect::<Result<Vec<_>, _>>()?;
        // Keep enough free heap for the UI, USB protocol and runtime.
        let mut reserve: Vec<u8> = Vec::new();
        reserve
            .try_reserve_exact(12 * 1024 * 1024)
            .map_err(|_| "Shorten the clip to leave runtime memory")?;
        drop(reserve);
        let mut clip = Self {
            blocks: Vec::new(),
            available: (0..SLOTS).collect(),
            pending: None,
            worker: None,
            submit: Some(send),
            done: receive,
            target: frames,
            stamps: Vec::with_capacity(frames),
            encoded: Vec::with_capacity(frames),
            bytes: 0,
            cost: 0,
            capture_us: 0,
            saved: 0,
            cancel: cancel.clone(),
            error: None,
        };
        for _ in 0..SLOTS {
            clip.blocks.push(Slot::new()?)
        }
        clip.worker = Some(
            thread::Builder::new()
                .name("Vita clip".into())
                .stack_size(512 * 1024)
                .spawn(move || {
                    let mut enc = match Encoder::new() {
                        Ok(e) => e,
                        Err(e) => {
                            let _ = put.send(Err(e));
                            return;
                        }
                    };
                    for frame in &mut movie {
                        let Ok((slot, address)) = take.recv() else {
                            return;
                        };
                        let t = now_us();
                        let result = enc
                            .capture(address, frame)
                            .map(|_| Event::Saved(slot, now_us() - t));
                        let fail = result.is_err();
                        if put.send(result).is_err() || fail {
                            return;
                        }
                    }
                    for frame in movie {
                        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                            return;
                        }
                        let t = now_us();
                        let result = enc
                            .compress(frame)
                            .map(|data| Event::Compressed(data, now_us() - t));
                        let fail = result.is_err();
                        if put.send(result).is_err() || fail {
                            return;
                        }
                    }
                })
                .map_err(|e| e.to_string())?,
        );
        Ok(clip)
    }

    unsafe fn advance(
        &mut self,
        flipped: bool,
        frame: u32,
        vblank: u32,
        end: u64,
    ) -> Result<(), String> {
        for result in self.done.try_iter() {
            match result? {
                Event::Saved(slot, us) => {
                    self.available.push(slot);
                    self.capture_us += us;
                    self.saved += 1;
                }
                Event::Compressed(bytes, us) => {
                    self.bytes += bytes.len();
                    if self.bytes > LIMIT {
                        return Err("Movie memory limit".into());
                    }
                    self.cost += us;
                    self.encoded.push(bytes);
                }
            }
        }
        if let Some(i) = self.pending.take() {
            checked("Frame transfer", g::sceGxmTransferFinish())?;
            self.submit
                .as_ref()
                .unwrap()
                .try_send((i, self.blocks[i].base as usize))
                .map_err(|_| "Worker busy")?;
        }
        if self.stamps.len() >= self.target {
            return Ok(());
        }
        if !flipped {
            return Err("Unconfirmed movie source".into());
        }
        let i = self.available.pop().ok_or_else(|| {
            format!(
                "Capture queue full after {} frames, {} us/frame",
                self.saved,
                self.capture_us / self.saved.max(1) as u64
            )
        })?;
        checked(
            "GXM transfer",
            g::sceGxmTransferCopy(
                W as u32,
                H as u32,
                0,
                0,
                g::SceGxmTransferColorKeyMode_SCE_GXM_TRANSFER_COLORKEY_NONE,
                FORMAT,
                LINEAR,
                g::vita2d_get_current_fb().cast(),
                0,
                0,
                (W * 4) as i32,
                FORMAT,
                LINEAR,
                self.blocks[i].base.cast(),
                0,
                0,
                (W * 4) as i32,
                ptr::null_mut(),
                0,
                ptr::null(),
            ),
        )?;
        self.pending = Some(i);
        self.stamps.push((frame, vblank, end));
        Ok(())
    }

    pub unsafe fn push(&mut self, flipped: bool, frame: u32, vblank: u32, end: u64) {
        if self.error.is_some() || self.encoded.len() == self.target {
            return;
        }
        if let Err(e) = self.advance(flipped, frame, vblank, end) {
            self.error = Some(e);
        }
    }

    pub fn status(&self) -> serde_json::Value {
        json!({"frames":self.encoded.len(),"target":self.target,"groups":self.target.div_ceil(GROUP),
            "captured":self.saved,"captureUs":self.capture_us/self.saved.max(1) as u64,"bytes":self.bytes,"encodeUs":self.cost/self.encoded.len().max(1)as u64,"error":self.error})
    }
    pub unsafe fn read(&self, group: usize) -> Result<Reply, String> {
        if self.encoded.len() != self.target || group >= self.target.div_ceil(GROUP) {
            return Err("Movie range".into());
        }
        let from = group * GROUP;
        let to = (from + GROUP).min(self.target);
        let frames = &self.encoded[from..to];
        let sizes: Vec<usize> = frames.iter().map(Vec::len).collect();
        Ok(Reply {
            result: Ok(
                json!({"frames":frames.len(),"group":group,"width":W,"height":H,"lengths":sizes,
                "format":"mjpeg","source":"GXM-copy","nativeBuild":crate::dev::NATIVE_BUILD,
                "stamps":&self.stamps[from..to]}),
            ),
            pixels: Some(frames.concat()),
        })
    }
}
impl Drop for Clip {
    fn drop(&mut self) {
        unsafe {
            g::sceGxmTransferFinish();
            self.cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
            drop(self.submit.take());
            if let Some(handle) = self.worker.take() {
                let _ = handle.join();
            }
            self.blocks.clear();
        }
    }
}

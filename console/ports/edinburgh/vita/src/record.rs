//! Optional development capture. Read only the displayed framebuffer, using
//! GXM transfers, and delay all storage and USB traffic until playback ends.
use crate::dev::Reply;
use pocket_vita_gxm::mem::{Block, Kind};
use serde_json::json;
use std::ptr;
use vita2d_sys as g;

const W: usize = 960;
const H: usize = 544;
const GROUP: usize = 4;
pub const MAX: usize = 16;
const RGB: g::SceGxmTransferFormat = g::SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_U8U8U8_BGR;
const STRIDE: usize = W * 3;
const LINEAR: g::SceGxmTransferType = g::SceGxmTransferType_SCE_GXM_TRANSFER_LINEAR;
const FORMAT: g::SceGxmTransferFormat =
    g::SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_U8U8U8U8_ABGR;

pub struct Clip {
    buffers: Vec<Block>,
    target: usize,
    stamps: Vec<(u32, u32, u64)>,
    error: Option<String>,
}

impl Clip {
    pub unsafe fn new(frames: usize) -> Result<Self, String> {
        // 16 full-resolution RGB frames occupy 23.91 MiB of mapped RAM.
        // Allocate before timing so the transfer queue never waits for USB.
        if !(1..=MAX).contains(&frames) {
            return Err("record limit exceeded".into());
        }
        let mut c = Self {
            buffers: Vec::new(),
            target: frames,
            stamps: Vec::with_capacity(frames),
            error: None,
        };
        for _ in 0..frames.div_ceil(GROUP) {
            c.buffers.push(Block::new(Kind::Main, H * STRIDE * GROUP)?);
        }
        Ok(c)
    }

    pub unsafe fn push(&mut self, flipped: bool, frame: u32, vblank: u32, end: u64) {
        let i = self.stamps.len();
        if i >= self.target || self.error.is_some() {
            return;
        }
        if !flipped {
            self.error = Some("unconfirmed display buffer".into());
            return;
        }
        let fb = g::vita2d_get_current_fb();
        let dst = self.buffers[i / GROUP].base().add(STRIDE * H * (i % GROUP));
        let r = g::sceGxmTransferCopy(
            W as u32,
            H as u32,
            0,
            0,
            g::SceGxmTransferColorKeyMode_SCE_GXM_TRANSFER_COLORKEY_NONE,
            FORMAT,
            LINEAR,
            fb.cast(),
            0,
            0,
            W as i32 * 4,
            RGB,
            LINEAR,
            dst.cast(),
            0,
            0,
            STRIDE as i32,
            ptr::null_mut(),
            0,
            ptr::null(),
        );
        if r < 0 {
            self.error = Some(format!("GXM capture 0x{r:08x}"));
            return;
        }
        self.stamps.push((frame, vblank, end));
    }

    pub fn status(&self) -> serde_json::Value {
        json!({"frames":self.stamps.len(),"target":self.target,"groups":self.buffers.len(),"error":self.error})
    }

    pub unsafe fn read(&self, group: usize) -> Result<Reply, String> {
        if self.stamps.len() != self.target {
            return Err("recording incomplete".into());
        }
        let block = self.buffers.get(group).ok_or("bad capture group")?;
        let start = group * GROUP;
        let n = (self.target - start).min(GROUP);
        if g::sceGxmTransferFinish() < 0 {
            return Err("transfer failed".into());
        }
        let pixels = std::slice::from_raw_parts(block.base(), n * STRIDE * H).to_vec();
        Ok(Reply {
            result: Ok(json!({"frames":n,"group":group,"width":W,"height":H,
                "format":"rgb24","source":"GXM-copy","nativeBuild":crate::dev::NATIVE_BUILD,
                "stamps":&self.stamps[start..start+n]})),
            pixels: Some(pixels),
        })
    }
}

impl Drop for Clip {
    fn drop(&mut self) {
        unsafe {
            g::sceGxmTransferFinish();
            for block in self.buffers.drain(..) {
                block.free();
            }
        }
    }
}

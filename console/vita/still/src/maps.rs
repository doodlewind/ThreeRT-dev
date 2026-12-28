//! The map of a surface, as console/still/app/dress.py makes it and tools/still.py compresses it: width, height, count of
//! levels, then the levels in blocks of DXT1, or with PLAIN in four bytes a texel.
use crate::data::Reader;
use pocket_vita_gxm::mem::{Arena, Block, Kind};
use std::ptr;
use vita2d_sys::{self as g, *};

/// Without anisotropic filtering, paving that runs away from the eye needs a finer level. In levels.
const SHARPER: f32 = -0.35;

/// With the count of levels (dress.py).
const PLAIN: u32 = 1 << 16;

/// The GPU sorts the blocks of a level as it samples them. `staging` is memory for one map at a time.
pub unsafe fn load(data: &[u8], vram: &mut Arena, staging: &mut Block) -> Result<g::SceGxmTexture, String> {
    let mut r = Reader(data);
    let (w, h, count) = (r.word()?, r.word()?, r.word()?);
    let (levels, kind) = (count & !PLAIN, count & PLAIN);
    if ![w, h].iter().all(|n| n.is_power_of_two() && *n <= 4096) || !(1..=12).contains(&levels) {
        return Err("a map of an unknown size".into());
    }
    // What the GPU moves at once: a block of 4x4 texels, or one texel.
    let (side, bytes, raw, format) = if kind == 0 {
        (4, 8, SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW64, SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC1_ABGR)
    } else {
        (1, 4, SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW32, SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR)
    };
    let from = staging.alloc(r.0.len(), 16).ok_or("a map larger than its staging memory")?;
    ptr::copy_nonoverlapping(r.0.as_ptr(), from, r.0.len());
    let base = vram.alloc(r.0.len(), 512)?;
    let mut at = 0;
    for level in 0..levels {
        let [bw, bh] = [w, h].map(|n| (n >> level).max(1).div_ceil(side));
        let stride = bw as usize * bytes;
        r.take(stride * bh as usize)?;
        let rc = sceGxmTransferCopy(
            bw,
            bh,
            0,
            0,
            SceGxmTransferColorKeyMode_SCE_GXM_TRANSFER_COLORKEY_NONE,
            raw,
            SceGxmTransferType_SCE_GXM_TRANSFER_LINEAR,
            from.add(at).cast(),
            0,
            0,
            stride as i32,
            raw,
            SceGxmTransferType_SCE_GXM_TRANSFER_SWIZZLED,
            base.add(at).cast(),
            0,
            0,
            stride as i32,
            ptr::null_mut(),
            0,
            ptr::null_mut(),
        );
        if rc < 0 {
            return Err(format!("level {level} of {bw}x{bh}: {rc:08x}"));
        }
        at += stride * bh as usize;
    }
    r.finish()?;
    sceGxmTransferFinish();
    staging.reset();
    let mut texture: SceGxmTexture = std::mem::zeroed();
    let rc = sceGxmTextureInitSwizzled(&mut texture, base.cast(), format, w, h, levels);
    if rc < 0 {
        return Err(format!("texture {rc:08x}"));
    }
    let linear = SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR;
    sceGxmTextureSetMinFilter(&mut texture, linear);
    sceGxmTextureSetMagFilter(&mut texture, linear);
    sceGxmTextureSetMipFilter(&mut texture, SceGxmTextureMipFilter_SCE_GXM_TEXTURE_MIP_FILTER_ENABLED);
    let again = SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_REPEAT;
    sceGxmTextureSetUAddrMode(&mut texture, again);
    sceGxmTextureSetVAddrMode(&mut texture, again);
    // 31 is no bias, in steps of an eighth.
    sceGxmTextureSetLodBias(&mut texture, (31. + SHARPER * 8.).round() as u32);
    Ok(texture)
}
/// Memory for the largest map.
pub unsafe fn staging(bytes: usize) -> Result<Block, String> {
    Block::new(Kind::Main, bytes.next_multiple_of(1 << 20))
}

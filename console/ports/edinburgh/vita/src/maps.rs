//! The materials' maps, in the formats the console samples: `edrt-maps*.bin`.
use crate::data::{asset, Reader};
use pocket_vita_gxm::mem::{Arena, Block, Kind};
use std::collections::HashMap;
use std::ptr;
use vita2d_sys as g;

pub struct Maps(HashMap<String, g::SceGxmTexture>);

/// The materials choose a coarser level with a bias of their own. Without
/// anisotropic filtering, paving that runs away from the eye needs a finer one.
const SHARPER: f32 = -0.35;

struct Shape {
    format: g::SceGxmTextureFormat,
    raw: g::SceGxmTransferFormat,
    /// Bytes of a block, or of a texel.
    unit: usize,
    side: u32,
}
fn shape(kind: u32) -> Option<Shape> {
    use g::*;
    // A normal's x is in the first channel and its y in the last, where the
    // compiler reads the two of a stone.
    let (format, raw, unit, side) = match kind {
        0 => return None,
        1 => (
            SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC1_ABGR,
            SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW64,
            8,
            4,
        ),
        2 => (
            SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC3_ABGR,
            SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW128,
            16,
            4,
        ),
        3 => (
            SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC4_1RRR,
            SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW64,
            8,
            4,
        ),
        4 => (
            SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC5_GRRR,
            SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW128,
            16,
            4,
        ),
        _ => (
            SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U5U6U5_BGR,
            SceGxmTransferFormat_SCE_GXM_TRANSFER_FORMAT_RAW16,
            2,
            1,
        ),
    };
    Some(Shape {
        format,
        raw,
        unit,
        side,
    })
}

struct Staging {
    block: Block,
    pending: bool,
}
impl Staging {
    unsafe fn put(&mut self, data: &[u8]) -> Result<*mut u8, String> {
        let at = match self.block.alloc(data.len(), 16) {
            Some(at) => at,
            None => {
                self.finish();
                let fresh = self.block.alloc(data.len(), 16);
                fresh.ok_or("a map's level is larger than its staging memory")?
            }
        };
        ptr::copy_nonoverlapping(data.as_ptr(), at, data.len());
        self.pending = true;
        Ok(at)
    }
    unsafe fn finish(&mut self) {
        if self.pending {
            g::sceGxmTransferFinish();
            self.pending = false;
        }
        self.block.reset();
    }
}

impl Maps {
    /// `aside` names the maps that can live in system memory.
    pub unsafe fn load(
        vram: &mut Arena,
        ram: &mut Arena,
        aside: &[&str],
    ) -> Result<Self, String> {
        let mut staging = Staging {
            block: Block::new(Kind::Main, 4 * 1024 * 1024)?,
            pending: false,
        };
        let mut maps = HashMap::new();
        let mut part = 0;
        loop {
            let data = asset(&format!("maps{part}"))?;
            let mut r = Reader(&data);
            r.version(b"EMP2")?;
            let (parts, count) = (r.word()?, r.word()?);
            for _ in 0..count {
                let name = r.take(16)?;
                let end = name.iter().position(|&c| c == 0).unwrap_or(16);
                let name = String::from_utf8_lossy(&name[..end]).into_owned();
                let arena = if aside.contains(&name.as_str()) {
                    &mut *ram
                } else {
                    &mut *vram
                };
                let map = Self::map(&mut r, &name, arena, &mut staging)
                    .map_err(|e| format!("map {name}: {e}"))?;
                maps.insert(name, map);
            }
            r.finish()?;
            staging.finish();
            part += 1;
            if part >= parts {
                break;
            }
        }
        staging.block.free();
        Ok(Self(maps))
    }
    unsafe fn map(
        r: &mut Reader,
        name: &str,
        arena: &mut Arena,
        staging: &mut Staging,
    ) -> Result<g::SceGxmTexture, String> {
        let (kind, w, h, levels, size) =
            (r.word()?, r.word()?, r.word()?, r.word()?, r.word()? as usize);
        if ![w, h].iter().all(|n| n.is_power_of_two() && *n <= 4096) || !(1..=12).contains(&levels)
        {
            return Err("dimensions".into());
        }
        let data = r.take(size)?;
        let base = arena.alloc(size, 512)?;
        let mut texture: g::SceGxmTexture = std::mem::zeroed();
        let rc = if let Some(s) = shape(kind) {
            let mut at = 0;
            for level in 0..levels {
                let [bw, bh] = [w, h].map(|n| (n >> level).max(1).div_ceil(s.side));
                let stride = bw as usize * s.unit;
                let bytes = data
                    .get(at..at + stride * bh as usize)
                    .ok_or("level out of the file")?;
                let from = staging.put(bytes)?;
                let rc = g::sceGxmTransferCopy(
                    bw,
                    bh,
                    0,
                    0,
                    g::SceGxmTransferColorKeyMode_SCE_GXM_TRANSFER_COLORKEY_NONE,
                    s.raw,
                    g::SceGxmTransferType_SCE_GXM_TRANSFER_LINEAR,
                    from.cast(),
                    0,
                    0,
                    stride as i32,
                    s.raw,
                    g::SceGxmTransferType_SCE_GXM_TRANSFER_SWIZZLED,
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
                at += bytes.len();
            }
            g::sceGxmTextureInitSwizzled(&mut texture, base.cast(), s.format, w, h, levels)
        } else {
            if levels != 1 || size != (w * h * 4) as usize {
                return Err("a linear map has one level".into());
            }
            ptr::copy_nonoverlapping(data.as_ptr(), base, size);
            g::sceGxmTextureInitLinear(
                &mut texture,
                base.cast(),
                g::SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR,
                w,
                h,
                1,
            )
        };
        if rc < 0 {
            return Err(format!("texture {rc:08x}"));
        }
        use g::*;
        let linear = SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR;
        sceGxmTextureSetMinFilter(&mut texture, linear);
        sceGxmTextureSetMagFilter(&mut texture, linear);
        sceGxmTextureSetMipFilter(
            &mut texture,
            if levels > 1 {
                SceGxmTextureMipFilter_SCE_GXM_TEXTURE_MIP_FILTER_ENABLED
            } else {
                SceGxmTextureMipFilter_SCE_GXM_TEXTURE_MIP_FILTER_DISABLED
            },
        );
        let once = matches!(name, "basin" | "bed" | "dome" | "metal") || name.starts_with("cloth");
        let mode = |clamp: bool| {
            if clamp {
                SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP
            } else {
                SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_REPEAT
            }
        };
        sceGxmTextureSetUAddrMode(&mut texture, mode(once));
        sceGxmTextureSetVAddrMode(&mut texture, mode(once || name == "clouds"));
        // 31 is no bias, in steps of an eighth.
        sceGxmTextureSetLodBias(&mut texture, (31. + SHARPER * 8.).round() as u32);
        Ok(texture)
    }
    pub fn get(&self, name: &str) -> Option<g::SceGxmTexture> {
        self.0.get(name).copied()
    }
}

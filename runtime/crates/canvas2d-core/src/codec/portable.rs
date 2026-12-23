//! Pure-Rust image decoding/encoding (`image` crate) and base64 for data URLs.
use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
#[cfg(target_os = "android")]
use image::codecs::png::{CompressionType, FilterType};
use image::{ColorType, ImageEncoder};

/// Premultiplied RGBA8, rows top-down, stride = width × 4.
pub struct Decoded {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub enum Format {
    Png,
    Jpeg(f64),
}

impl Format {
    pub fn from_mime(mime: &str, quality: Option<f64>) -> Self {
        if mime.eq_ignore_ascii_case("image/jpeg") {
            let q = quality.filter(|q| q.is_finite() && (0.0..=1.0).contains(q)).unwrap_or(0.92);
            Format::Jpeg(q)
        } else {
            Format::Png
        }
    }
    pub fn mime(self) -> &'static str {
        match self {
            Format::Png => "image/png",
            Format::Jpeg(_) => "image/jpeg",
        }
    }
}

#[inline]
pub fn premul(c: u8, a: u8) -> u8 {
    ((c as u16 * a as u16 + 127) / 255) as u8
}

#[inline]
pub fn unpremul(c: u8, a: u8) -> u8 {
    if a == 0 {
        0
    } else if a == 255 {
        c
    } else {
        ((c as u32 * 255 + a as u32 / 2) / a as u32).min(255) as u8
    }
}

/// Decode PNG / JPEG / GIF / WebP into premultiplied RGBA8, top-down.
pub fn decode(bytes: &[u8]) -> Result<Decoded, String> {
    if bytes.is_empty() {
        return Err("empty image data".into());
    }
    let img = image::load_from_memory(bytes).map_err(|e| format!("decode image: {e}"))?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 || w > 32767 || h > 32767 || (w as u64) * (h as u64) > 268_435_456 {
        return Err("image dimensions out of range".into());
    }
    let mut data = rgba.into_raw();
    for px in data.chunks_exact_mut(4) {
        let a = px[3];
        if a != 255 {
            px[0] = premul(px[0], a);
            px[1] = premul(px[1], a);
            px[2] = premul(px[2], a);
        }
    }
    Ok(Decoded { width: w, height: h, data })
}

/// Encode RGBA8 (top-down) into PNG or JPEG.
pub fn encode(w: u32, h: u32, src: &[u8], premultiplied: bool, format: Format) -> Option<Vec<u8>> {
    let need = (w as usize).checked_mul(h as usize)?.checked_mul(4)?;
    if w == 0 || h == 0 || src.len() < need {
        return None;
    }
    let src = &src[..need];
    let mut out = Vec::new();
    match format {
        Format::Png => {
            // Only the Android host trades PNG size for lower encoding latency.
            #[cfg(target_os = "android")]
            let enc = PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::NoFilter);
            #[cfg(not(target_os = "android"))]
            let enc = PngEncoder::new(&mut out);
            if premultiplied {
                let mut pixels = src.to_vec();
                for p in pixels.chunks_exact_mut(4) {
                    let a = p[3];
                    if a != 255 {
                        p[0] = unpremul(p[0], a);
                        p[1] = unpremul(p[1], a);
                        p[2] = unpremul(p[2], a);
                    }
                }
                enc.write_image(&pixels, w, h, ColorType::Rgba8.into()).ok()?;
            } else {
                enc.write_image(src, w, h, ColorType::Rgba8.into()).ok()?;
            }
        }
        Format::Jpeg(q) => {
            let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
            for p in src.chunks_exact(4) {
                if premultiplied {
                    rgb.extend_from_slice(&[p[0], p[1], p[2]]);
                } else {
                    let a = p[3];
                    rgb.extend_from_slice(&[premul(p[0], a), premul(p[1], a), premul(p[2], a)]);
                }
            }
            let quality = (q * 100.0).round().clamp(1.0, 100.0) as u8;
            let mut cursor = Cursor::new(&mut out);
            let enc = JpegEncoder::new_with_quality(&mut cursor, quality);
            enc.write_image(&rgb, w, h, ColorType::Rgb8.into()).ok()?;
        }
    }
    Some(out)
}

// ------------------------------------------------------------------------------------- base64

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode_into(out: &mut String, bytes: &[u8]) {
    out.reserve(bytes.len().div_ceil(3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for c in &mut chunks {
        let n = (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(B64[(n >> 6) as usize & 63] as char);
        out.push(B64[n as usize & 63] as char);
    }
    match chunks.remainder() {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(B64[(n >> 18) as usize & 63] as char);
            out.push(B64[(n >> 12) as usize & 63] as char);
            out.push_str("==");
        }
        [a, b] => {
            let n = (*a as u32) << 16 | (*b as u32) << 8;
            out.push(B64[(n >> 18) as usize & 63] as char);
            out.push(B64[(n >> 12) as usize & 63] as char);
            out.push(B64[(n >> 6) as usize & 63] as char);
            out.push('=');
        }
        _ => {}
    }
}

pub fn base64_decode(s: &[u16]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for &c in s {
        let v = match c {
            0x41..=0x5A => c - 0x41,
            0x61..=0x7A => c - 0x61 + 26,
            0x30..=0x39 => c - 0x30 + 52,
            0x2B | 0x2D => 62,
            0x2F | 0x5F => 63,
            0x3D => break,
            0x20 | 0x09 | 0x0A | 0x0C | 0x0D => continue,
            _ => return None,
        } as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

pub fn parse_data_url(url: &[u16]) -> Option<(String, Vec<u8>)> {
    let comma = url.iter().position(|&c| c == b',' as u16)?;
    let head = String::from_utf16_lossy(&url[..comma]);
    let head = head.trim();
    let meta = head.get(..5).filter(|p| p.eq_ignore_ascii_case("data:")).map(|_| &head[5..])?;
    let body = &url[comma + 1..];
    let is_b64 = meta.to_ascii_lowercase().split(';').any(|p| p.trim() == "base64");
    let mime = meta.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let bytes = if is_b64 {
        base64_decode(body)?
    } else {
        let s = String::from_utf16_lossy(body);
        let mut out = Vec::with_capacity(s.len());
        let b = s.as_bytes();
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'%' && i + 2 < b.len() {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
            out.push(b[i]);
            i += 1;
        }
        out
    };
    Some((mime, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn b64_roundtrip() {
        for n in 0..20 {
            let v: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            let mut s = String::new();
            base64_encode_into(&mut s, &v);
            let u: Vec<u16> = s.encode_utf16().collect();
            assert_eq!(base64_decode(&u).unwrap(), v);
        }
    }
    #[test]
    fn png_matches_platform_encoder() {
        // The gradient distinguishes adaptive filtering from the Android path.
        let mut pixels = Vec::new();
        for y in 0..128u8 {
            for x in 0..=255u8 {
                pixels.extend_from_slice(&[x, y, x ^ y, 255]);
            }
        }
        let mut expected = Vec::new();
        #[cfg(target_os = "android")]
        let encoder = PngEncoder::new_with_quality(&mut expected, CompressionType::Fast, FilterType::NoFilter);
        #[cfg(not(target_os = "android"))]
        let encoder = PngEncoder::new(&mut expected);
        encoder.write_image(&pixels, 256, 128, ColorType::Rgba8.into()).unwrap();
        for premultiplied in [false, true] {
            assert_eq!(encode(256, 128, &pixels, premultiplied, Format::Png).unwrap(), expected);
        }
    }
    #[test]
    fn png_roundtrip_exact() {
        let (w, h) = (7u32, 5u32);
        let mut px = vec![0u8; 7 * 5 * 4];
        for (i, p) in px.chunks_exact_mut(4).enumerate() {
            let a = (i * 23 % 256) as u8;
            p[3] = a;
            p[0] = premul((i * 7) as u8, a);
            p[1] = premul((i * 13) as u8, a);
            p[2] = premul((i * 29) as u8, a);
        }
        let png = encode(w, h, &px, true, Format::Png).unwrap();
        let d = decode(&png).unwrap();
        assert_eq!((d.width, d.height), (w, h));
        assert_eq!(d.data, px);
    }
}

//! `decodeAudioData`: encoded bytes → an AudioBuffer at the contexts' rate. Runs on a worker thread.
//!
//! WAV (PCM 8/16/24/32-bit and 32/64-bit float, plain or WAVE_FORMAT_EXTENSIBLE) is parsed here. Everything else goes
//! to the system's decoder where there is one that reads from memory (Core Audio on macOS and iOS, MediaCodec on
//! Android) and to Symphonia (MP3, Ogg Vorbis, FLAC, AAC and ALAC in MP4): Core Audio is asked first, MediaCodec only
//! for what it does better. The result is brought to the contexts' rate with `resample`.

use std::sync::{Arc, OnceLock};

use web_audio_api::AudioBuffer;

use crate::resample::resample;
use crate::stream::Compressed;

/// The most channels an AudioBuffer may have.
pub const MAX_CHANNELS: usize = 32;
/// The most samples one file may decode to (256 MiB).
const MAX_SAMPLES: usize = 64 * 1024 * 1024;
/// The platform has a decoder of its own, which reads more than the library does.
pub const SYSTEM: bool = cfg!(any(target_os = "macos", target_os = "ios", target_os = "android"));

/// Sample rate and one plane per channel.
type Planes = (f64, Vec<Vec<f32>>);

/// Decode `bytes` and bring them to `rate` Hz.
pub fn decode(bytes: &Arc<[u8]>, rate: f64) -> Result<AudioBuffer, String> {
    let (from, planes) = decode_planes(bytes)?;
    let frames = planes.first().map_or(0, Vec::len);
    if frames == 0 {
        return Err("the file has no audio frames".into());
    }
    if !(3000.0..=768_000.0).contains(&from) || frames as f64 * planes.len() as f64 * rate / from > MAX_SAMPLES as f64 {
        return Err("unsupported sample rate, or more than 256 MiB of audio".into());
    }
    let planes = if (from - rate).abs() < 1e-9 { planes } else { planes.iter().map(|p| resample(p, from, rate)).collect() };
    Ok(AudioBuffer::from(planes, rate as f32))
}

/// The whole of a file at its own rate, by whichever decoder of this platform reads it.
pub fn decode_planes(bytes: &Arc<[u8]>) -> Result<Planes, String> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    return match wav(bytes) {
        Some(Ok(planes)) => Ok(planes),
        Some(Err(e)) => coreaudio::decode(bytes).map_err(|_| e),
        None => coreaudio::decode(bytes).or_else(|first| compressed(bytes.clone()).map_err(|_| first)),
    };
    #[cfg(target_os = "android")]
    return match wav(bytes) {
        Some(result) => result,
        None if prefers_mediacodec(bytes) => mediacodec::decode(bytes),
        None => compressed(bytes.clone()).or_else(|first| mediacodec::decode(bytes).map_err(|_| first)),
    };
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    wav(bytes).unwrap_or_else(|| compressed(bytes.clone()))
}

/// Whether this platform reads what the library does not, and a system's own decoder may: Opus in Ogg ("opus") or in WebM
/// ("webm"), where the answer is what comes of a file of 20 ms, and the upper half of high-efficiency AAC ("he-aac").
pub fn reads(format: &str) -> bool {
    static OPUS: OnceLock<bool> = OnceLock::new();
    static WEBM: OnceLock<bool> = OnceLock::new();
    let tried = |file: &[u8]| decode_planes(&file.into()).is_ok();
    match format {
        "opus" => *OPUS.get_or_init(|| tried(include_bytes!("probe/opus.ogg"))),
        "webm" => *WEBM.get_or_init(|| tried(include_bytes!("probe/opus.webm"))),
        "he-aac" => SYSTEM,
        _ => false,
    }
}

#[cfg(target_os = "android")]
fn prefers_mediacodec(b: &[u8]) -> bool {
    (b.len() >= 36 && &b[0..4] == b"OggS" && b[24..b.len().min(64)].windows(8).any(|w| w == b"OpusHead"))
        || (b.len() >= 4 && &b[0..4] == b"\x1a\x45\xdf\xa3") // WebM / Matroska
        || (b.len() >= 8 && &b[4..8] == b"ftyp") // MP4 / M4A AAC
}

/// Everything Symphonia reads, at the file's own rate.
fn compressed(bytes: Arc<[u8]>) -> Result<Planes, String> {
    let mut file = Compressed::open(bytes)?;
    let mut planes = vec![Vec::new(); file.channels];
    while let Some(piece) = file.read()? {
        if (planes[0].len() + piece[0].len()) * planes.len() > MAX_SAMPLES {
            return Err("more than 256 MiB of audio".into());
        }
        for (plane, piece) in planes.iter_mut().zip(piece) {
            plane.extend_from_slice(piece);
        }
    }
    Ok((file.rate, planes))
}

fn u16le(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// A RIFF/WAVE file: `None` when `b` is not one, `Some(Err)` when it is one this parser cannot read.
pub fn wav(b: &[u8]) -> Option<Result<Planes, String>> {
    Some(Wav::find(b)?.and_then(|w| {
        if w.frames.saturating_mul(w.channels) > MAX_SAMPLES {
            return Err("WAV exceeds 256 MiB after decoding".into());
        }
        let mut planes = vec![Vec::new(); w.channels];
        w.read(b, 0, w.frames, &mut planes);
        Ok((w.rate, planes))
    }))
}

/// Where the samples of a WAV file are, and how to read one.
pub struct Wav {
    pub rate: f64,
    pub channels: usize,
    pub frames: usize,
    data: usize,
    align: usize,
    sample: usize,
    convert: fn(&[u8]) -> f32,
}

impl Wav {
    /// `None` when `b` is not a WAV file, `Some(Err)` when it is one this parser cannot read.
    pub fn find(b: &[u8]) -> Option<Result<Self, String>> {
        (b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE").then(|| Self::parse(b))
    }

    /// Append `count` frames from `first` on to each channel; `b` is the file it was found in.
    pub fn read(&self, b: &[u8], first: usize, count: usize, planes: &mut [Vec<f32>]) {
        planes.iter_mut().for_each(|plane| plane.reserve(count));
        for frame in b[self.data + first * self.align..].chunks_exact(self.align).take(count) {
            for (c, plane) in planes.iter_mut().enumerate() {
                plane.push((self.convert)(&frame[c * self.sample..]));
            }
        }
    }

    fn parse(b: &[u8]) -> Result<Self, String> {
        let mut at = 12;
        let mut fmt: Option<(u16, usize, u32, usize, usize)> = None; // format, channels, rate, block align, bits
        while at + 8 <= b.len() {
            let id = &b[at..at + 4];
            let size = u32le(b, at + 4) as usize;
            let body = at + 8;
            // a data chunk of unknown size (streamed) runs to the end of the file
            let end = body.saturating_add(size).min(b.len());
            match id {
                b"fmt " => {
                    if end - body < 16 {
                        return Err("WAV: short fmt chunk".into());
                    }
                    let mut format = u16le(b, body);
                    let channels = u16le(b, body + 2) as usize;
                    let rate = u32le(b, body + 4);
                    let align = u16le(b, body + 12) as usize;
                    let bits = u16le(b, body + 14) as usize;
                    if format == 0xFFFE && end - body >= 26 {
                        format = u16le(b, body + 24); // the sub-format GUID starts with the format tag
                    }
                    fmt = Some((format, channels, rate, align, bits));
                }
                b"data" => {
                    let Some((format, channels, rate, align, bits)) = fmt else { return Err("WAV: data before fmt".into()) };
                    if channels == 0 || channels > MAX_CHANNELS {
                        return Err(format!("WAV: {channels} channels"));
                    }
                    if rate == 0 {
                        return Err("WAV: sample rate 0".into());
                    }
                    let sample = bits.div_ceil(8);
                    let convert: fn(&[u8]) -> f32 = match (format, bits) {
                        (1, 8) => |s| (s[0] as f32 - 128.0) / 128.0,
                        (1, 16) => |s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
                        (1, 24) => |s| (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0,
                        (1, 32) => |s| (i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64 / 2_147_483_648.0) as f32,
                        (3, 32) => |s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                        (3, 64) => |s| f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]) as f32,
                        _ => return Err(format!("WAV: format {format} at {bits} bits")),
                    };
                    let align = align.max(sample * channels);
                    return Ok(Self { rate: rate as f64, channels, frames: (end - body) / align, data: body, align, sample, convert });
                }
                _ => {}
            }
            at = body.saturating_add(size).saturating_add(size & 1);
        }
        Err("WAV: no data chunk".into())
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub mod coreaudio {
    //! AudioToolbox decoding from memory.
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct StreamDescription {
        rate: f64,
        format: u32,
        flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels: u32,
        bits: u32,
        reserved: u32,
    }
    #[repr(C)]
    struct Buffer {
        channels: u32,
        size: u32,
        data: *mut c_void,
    }
    #[repr(C)]
    struct BufferList {
        count: u32,
        buffers: [Buffer; 1],
    }

    type ReadProc = unsafe extern "C" fn(*mut c_void, i64, u32, *mut c_void, *mut u32) -> i32;
    type GetSizeProc = unsafe extern "C" fn(*mut c_void) -> i64;

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioFileOpenWithCallbacks(client: *mut c_void, read: ReadProc, write: *const c_void, get_size: GetSizeProc, set_size: *const c_void, hint: u32, out: *mut *mut c_void) -> i32;
        fn AudioFileClose(file: *mut c_void) -> i32;
        fn ExtAudioFileWrapAudioFileID(file: *mut c_void, for_writing: u8, out: *mut *mut c_void) -> i32;
        fn ExtAudioFileGetProperty(f: *mut c_void, id: u32, size: *mut u32, data: *mut c_void) -> i32;
        fn ExtAudioFileSetProperty(f: *mut c_void, id: u32, size: u32, data: *const c_void) -> i32;
        fn ExtAudioFileRead(f: *mut c_void, frames: *mut u32, data: *mut BufferList) -> i32;
        fn ExtAudioFileDispose(f: *mut c_void) -> i32;
    }

    const fn fourcc(s: &[u8; 4]) -> u32 {
        (s[0] as u32) << 24 | (s[1] as u32) << 16 | (s[2] as u32) << 8 | s[3] as u32
    }

    struct Source<'a>(&'a [u8]);

    unsafe extern "C" fn read(client: *mut c_void, pos: i64, count: u32, buf: *mut c_void, actual: *mut u32) -> i32 {
        unsafe {
            let src = &*(client as *const Source);
            let len = src.0.len() as i64;
            let start = pos.clamp(0, len) as usize;
            let n = (count as usize).min(src.0.len() - start);
            std::ptr::copy_nonoverlapping(src.0.as_ptr().add(start), buf.cast::<u8>(), n);
            *actual = n as u32;
        }
        0
    }

    unsafe extern "C" fn size(client: *mut c_void) -> i64 {
        let src = unsafe { &*(client as *const Source) };
        src.0.len() as i64
    }

    /// File type hints from the first bytes; AudioFile also sniffs on its own (hint 0).
    fn hints(b: &[u8]) -> Vec<u32> {
        let mut h = Vec::new();
        let starts = |m: &[u8]| b.starts_with(m);
        if starts(b"ID3") {
            h.push(fourcc(b"MPG3"));
        } else if b.len() > 2 && b[0] == 0xFF && b[1] & 0xE0 == 0xE0 {
            // MPEG audio sync: layer bits 00 are ADTS AAC
            h.push(if b[1] & 0x06 == 0 { fourcc(b"adts") } else { fourcc(b"MPG3") });
        } else if b.len() > 8 && &b[4..8] == b"ftyp" {
            h.extend([fourcc(b"m4af"), fourcc(b"mp4f")]);
        } else if starts(b"fLaC") {
            h.push(fourcc(b"flac"));
        } else if starts(b"caff") {
            h.push(fourcc(b"caff"));
        } else if starts(b"FORM") && b.len() > 12 {
            h.push(if &b[8..12] == b"AIFC" { fourcc(b"AIFC") } else { fourcc(b"AIFF") });
        } else if starts(b"RIFF") {
            h.push(fourcc(b"WAVE"));
        } else if starts(b"#!AMR") {
            h.push(fourcc(b"amrf"));
        }
        h.push(0);
        h
    }

    /// Decode with AudioToolbox: (rate, channels) at the file's rate.
    pub fn decode(bytes: &[u8]) -> Result<(f64, Vec<Vec<f32>>), String> {
        let src = Source(bytes);
        let client = &src as *const Source as *mut c_void;
        let mut file: *mut c_void = std::ptr::null_mut();
        let mut status = -1;
        for hint in hints(bytes) {
            status = unsafe { AudioFileOpenWithCallbacks(client, read, std::ptr::null(), size, std::ptr::null(), hint, &mut file) };
            if status == 0 {
                break;
            }
        }
        if status != 0 || file.is_null() {
            return Err(format!("unsupported or damaged audio file (AudioFile error {})", fourcc_or_num(status)));
        }
        let mut ext: *mut c_void = std::ptr::null_mut();
        let result = (|| unsafe {
            let st = ExtAudioFileWrapAudioFileID(file, 0, &mut ext);
            if st != 0 {
                return Err(format!("ExtAudioFile error {}", fourcc_or_num(st)));
            }
            let mut fmt = StreamDescription::default();
            let mut sz = size_of::<StreamDescription>() as u32;
            let st = ExtAudioFileGetProperty(ext, fourcc(b"ffmt"), &mut sz, (&mut fmt as *mut StreamDescription).cast());
            if st != 0 {
                return Err(format!("ExtAudioFile format error {}", fourcc_or_num(st)));
            }
            let channels = fmt.channels as usize;
            if channels == 0 || channels > super::MAX_CHANNELS || !(fmt.rate > 0.0) {
                return Err(format!("unsupported audio layout ({channels} channels at {} Hz)", fmt.rate));
            }
            // interleaved float32 at the file's rate
            let client_fmt = StreamDescription {
                rate: fmt.rate,
                format: fourcc(b"lpcm"),
                flags: 1 | 8, // float, packed
                bytes_per_packet: 4 * channels as u32,
                frames_per_packet: 1,
                bytes_per_frame: 4 * channels as u32,
                channels: channels as u32,
                bits: 32,
                reserved: 0,
            };
            let st = ExtAudioFileSetProperty(ext, fourcc(b"cfmt"), size_of::<StreamDescription>() as u32, (&client_fmt as *const StreamDescription).cast());
            if st != 0 {
                return Err(format!("ExtAudioFile client format error {}", fourcc_or_num(st)));
            }
            let mut total: i64 = 0;
            let mut sz = 8u32;
            let _ = ExtAudioFileGetProperty(ext, fourcc(b"#frm"), &mut sz, (&mut total as *mut i64).cast());
            let mut out: Vec<Vec<f32>> = vec![Vec::with_capacity(total.clamp(0, 1 << 28) as usize); channels];
            const CHUNK: usize = 8192;
            let mut tmp = vec![0f32; CHUNK * channels];
            loop {
                let mut frames = CHUNK as u32;
                let mut list = BufferList { count: 1, buffers: [Buffer { channels: channels as u32, size: (tmp.len() * 4) as u32, data: tmp.as_mut_ptr().cast() }] };
                let st = ExtAudioFileRead(ext, &mut frames, &mut list);
                if st != 0 {
                    if out[0].is_empty() {
                        return Err(format!("decode error {}", fourcc_or_num(st)));
                    }
                    break; // keep what decoded before a damaged tail
                }
                if frames == 0 {
                    break;
                }
                for f in tmp[..frames as usize * channels].chunks_exact(channels) {
                    for (o, s) in out.iter_mut().zip(f) {
                        o.push(*s);
                    }
                }
            }
            Ok((fmt.rate, out))
        })();
        unsafe {
            if !ext.is_null() {
                ExtAudioFileDispose(ext);
            }
            AudioFileClose(file);
        }
        result
    }

    fn fourcc_or_num(st: i32) -> String {
        let b = (st as u32).to_be_bytes();
        if b.iter().all(|c| c.is_ascii_graphic() || *c == b' ') { format!("'{}'", String::from_utf8_lossy(&b)) } else { st.to_string() }
    }
}

/// A 16-bit PCM or 32-bit float WAV of planar channels (tests, and the hosts' capture hooks).
pub fn encode_wav(rate: u32, channels: &[Vec<f32>], float: bool) -> Vec<u8> {
    let nch = channels.len().max(1);
    let frames = channels.first().map_or(0, Vec::len);
    let bytes = if float { 4 } else { 2 };
    let data_len = frames * nch * bytes;
    let mut w = Vec::with_capacity(44 + data_len);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&(if float { 3u16 } else { 1u16 }).to_le_bytes());
    w.extend_from_slice(&(nch as u16).to_le_bytes());
    w.extend_from_slice(&rate.to_le_bytes());
    w.extend_from_slice(&(rate * (nch * bytes) as u32).to_le_bytes());
    w.extend_from_slice(&((nch * bytes) as u16).to_le_bytes());
    w.extend_from_slice(&((bytes * 8) as u16).to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(data_len as u32).to_le_bytes());
    for f in 0..frames {
        for c in channels {
            let s = c[f];
            if float {
                w.extend_from_slice(&s.to_le_bytes());
            } else {
                w.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
            }
        }
    }
    w
}

#[cfg(target_os = "android")]
mod mediacodec {
    use super::MAX_CHANNELS;
    use std::ffi::{CStr, c_char, c_void};
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::ptr;

    type AMediaExtractor = c_void;
    type AMediaFormat = c_void;
    type AMediaCodec = c_void;

    #[repr(C)]
    struct AMediaCodecBufferInfo {
        offset: i32,
        size: i32,
        presentation_time_us: i64,
        flags: u32,
    }

    const BUFFER_FLAG_EOS: u32 = 4;
    const INFO_OUTPUT_FORMAT_CHANGED: isize = -2;

    #[link(name = "mediandk")]
    unsafe extern "C" {
        fn AMediaExtractor_new() -> *mut AMediaExtractor;
        fn AMediaExtractor_delete(ex: *mut AMediaExtractor) -> i32;
        fn AMediaExtractor_setDataSourceFd(ex: *mut AMediaExtractor, fd: i32, offset: i64, length: i64) -> i32;
        fn AMediaExtractor_getTrackCount(ex: *mut AMediaExtractor) -> usize;
        fn AMediaExtractor_getTrackFormat(ex: *mut AMediaExtractor, idx: usize) -> *mut AMediaFormat;
        fn AMediaExtractor_selectTrack(ex: *mut AMediaExtractor, idx: usize) -> i32;
        fn AMediaExtractor_readSampleData(ex: *mut AMediaExtractor, buf: *mut u8, capacity: usize) -> isize;
        fn AMediaExtractor_getSampleTime(ex: *mut AMediaExtractor) -> i64;
        fn AMediaExtractor_advance(ex: *mut AMediaExtractor) -> bool;

        fn AMediaFormat_delete(fmt: *mut AMediaFormat) -> i32;
        fn AMediaFormat_getInt32(fmt: *mut AMediaFormat, name: *const c_char, out: *mut i32) -> bool;
        fn AMediaFormat_getString(fmt: *mut AMediaFormat, name: *const c_char, out: *mut *const c_char) -> bool;

        fn AMediaCodec_createDecoderByType(mime_type: *const c_char) -> *mut AMediaCodec;
        fn AMediaCodec_delete(codec: *mut AMediaCodec) -> i32;
        fn AMediaCodec_configure(
            codec: *mut AMediaCodec,
            format: *const AMediaFormat,
            surface: *mut c_void,
            crypto: *mut c_void,
            flags: u32,
        ) -> i32;
        fn AMediaCodec_start(codec: *mut AMediaCodec) -> i32;
        fn AMediaCodec_stop(codec: *mut AMediaCodec) -> i32;
        fn AMediaCodec_dequeueInputBuffer(codec: *mut AMediaCodec, timeout_us: i64) -> isize;
        fn AMediaCodec_getInputBuffer(codec: *mut AMediaCodec, idx: usize, out_size: *mut usize) -> *mut u8;
        fn AMediaCodec_queueInputBuffer(
            codec: *mut AMediaCodec,
            idx: usize,
            offset: i32,
            size: usize,
            time: u64,
            flags: u32,
        ) -> i32;
        fn AMediaCodec_dequeueOutputBuffer(
            codec: *mut AMediaCodec,
            info: *mut AMediaCodecBufferInfo,
            timeout_us: i64,
        ) -> isize;
        fn AMediaCodec_getOutputBuffer(codec: *mut AMediaCodec, idx: usize, out_size: *mut usize) -> *mut u8;
        fn AMediaCodec_getOutputFormat(codec: *mut AMediaCodec) -> *mut AMediaFormat;
        fn AMediaCodec_releaseOutputBuffer(codec: *mut AMediaCodec, idx: usize, render: bool) -> i32;
    }

    struct Extractor(*mut AMediaExtractor);
    impl Drop for Extractor {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { AMediaExtractor_delete(self.0); }
            }
        }
    }

    struct Format(*mut AMediaFormat);
    impl Drop for Format {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { AMediaFormat_delete(self.0); }
            }
        }
    }

    struct Codec {
        ptr: *mut AMediaCodec,
        started: bool,
    }
    impl Drop for Codec {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe {
                    if self.started {
                        AMediaCodec_stop(self.ptr);
                    }
                    AMediaCodec_delete(self.ptr);
                }
            }
        }
    }

    fn memfd(bytes: &[u8]) -> Result<std::fs::File, String> {
        let raw = unsafe { libc::syscall(libc::SYS_memfd_create, c"trt_audio".as_ptr(), libc::MFD_CLOEXEC) as i32 };
        if raw < 0 {
            return Err("memfd_create unavailable".into());
        }
        let mut file = std::fs::File::from(unsafe { OwnedFd::from_raw_fd(raw) });
        file.write_all(bytes).map_err(|e| e.to_string())?;
        Ok(file)
    }

    pub fn decode(bytes: &[u8]) -> Result<(f64, Vec<Vec<f32>>), String> {
        if bytes.is_empty() || bytes.len() > 64 * 1024 * 1024 {
            return Err("invalid audio size".into());
        }
        let file = memfd(bytes)?;
        let ex = Extractor(unsafe { AMediaExtractor_new() });
        if ex.0.is_null() {
            return Err("AMediaExtractor unavailable".into());
        }
        if unsafe { AMediaExtractor_setDataSourceFd(ex.0, file.as_raw_fd(), 0, bytes.len() as i64) } != 0 {
            return Err("unsupported audio container".into());
        }
        let track_count = unsafe { AMediaExtractor_getTrackCount(ex.0) };
        let mut selected: Option<(Format, *const c_char)> = None;
        for i in 0..track_count {
            let fmt = Format(unsafe { AMediaExtractor_getTrackFormat(ex.0, i) });
            if fmt.0.is_null() {
                continue;
            }
            let mut mime_ptr: *const c_char = ptr::null();
            if unsafe { AMediaFormat_getString(fmt.0, c"mime".as_ptr(), &mut mime_ptr) } && !mime_ptr.is_null() {
                let mime = unsafe { CStr::from_ptr(mime_ptr) }.to_bytes();
                if mime.starts_with(b"audio/") {
                    if unsafe { AMediaExtractor_selectTrack(ex.0, i) } != 0 {
                        return Err("could not select audio track".into());
                    }
                    selected = Some((fmt, mime_ptr));
                    break;
                }
            }
        }
        let Some((track_fmt, mime_ptr)) = selected else {
            return Err("no audio track".into());
        };
        let mut rate = 48_000i32;
        let mut channels = 0i32;
        let mut pcm_encoding = 2i32; // AudioFormat.ENCODING_PCM_16BIT
        unsafe {
            let _ = AMediaFormat_getInt32(track_fmt.0, c"sample-rate".as_ptr(), &mut rate);
            let _ = AMediaFormat_getInt32(track_fmt.0, c"channel-count".as_ptr(), &mut channels);
        }
        let mut codec = Codec {
            ptr: unsafe { AMediaCodec_createDecoderByType(mime_ptr) },
            started: false,
        };
        if codec.ptr.is_null() {
            return Err("unsupported audio codec".into());
        }
        if unsafe { AMediaCodec_configure(codec.ptr, track_fmt.0, ptr::null_mut(), ptr::null_mut(), 0) } != 0 {
            return Err("AMediaCodec configure failed".into());
        }
        if unsafe { AMediaCodec_start(codec.ptr) } != 0 {
            return Err("AMediaCodec start failed".into());
        }
        codec.started = true;

        let mut planes: Vec<Vec<f32>> = Vec::new();
        let mut input_eos = false;
        let mut output_eos = false;
        let mut idle_spins = 0u32;

        while !output_eos {
            let mut made_progress = false;
            if !input_eos {
                let in_idx = unsafe { AMediaCodec_dequeueInputBuffer(codec.ptr, 4_000) };
                if in_idx >= 0 {
                    made_progress = true;
                    let mut cap = 0usize;
                    let dst = unsafe { AMediaCodec_getInputBuffer(codec.ptr, in_idx as usize, &mut cap) };
                    if dst.is_null() || cap == 0 {
                        return Err("AMediaCodec null input buffer".into());
                    }
                    let n = unsafe { AMediaExtractor_readSampleData(ex.0, dst, cap) };
                    if n < 0 {
                        let _ = unsafe { AMediaCodec_queueInputBuffer(codec.ptr, in_idx as usize, 0, 0, 0, BUFFER_FLAG_EOS) };
                        input_eos = true;
                    } else {
                        let pts = unsafe { AMediaExtractor_getSampleTime(ex.0) }.max(0) as u64;
                        if unsafe { AMediaCodec_queueInputBuffer(codec.ptr, in_idx as usize, 0, n as usize, pts, 0) } != 0 {
                            return Err("AMediaCodec queueInputBuffer failed".into());
                        }
                        unsafe { AMediaExtractor_advance(ex.0); }
                    }
                }
            }

            let mut info = AMediaCodecBufferInfo { offset: 0, size: 0, presentation_time_us: 0, flags: 0 };
            let out_idx = unsafe { AMediaCodec_dequeueOutputBuffer(codec.ptr, &mut info, 4_000) };
            if out_idx == INFO_OUTPUT_FORMAT_CHANGED {
                made_progress = true;
                let out_fmt = Format(unsafe { AMediaCodec_getOutputFormat(codec.ptr) });
                if !out_fmt.0.is_null() {
                    unsafe {
                        let _ = AMediaFormat_getInt32(out_fmt.0, c"sample-rate".as_ptr(), &mut rate);
                        let _ = AMediaFormat_getInt32(out_fmt.0, c"channel-count".as_ptr(), &mut channels);
                        let _ = AMediaFormat_getInt32(out_fmt.0, c"pcm-encoding".as_ptr(), &mut pcm_encoding);
                    }
                }
            } else if out_idx >= 0 {
                made_progress = true;
                let nch = channels as usize;
                if !(1..=MAX_CHANNELS).contains(&nch) || !(8_000..=384_000).contains(&rate) {
                    unsafe { AMediaCodec_releaseOutputBuffer(codec.ptr, out_idx as usize, false); }
                    return Err("unsupported decoded audio format".into());
                }
                if planes.is_empty() {
                    planes.resize_with(nch, Vec::new);
                } else if planes.len() != nch {
                    unsafe { AMediaCodec_releaseOutputBuffer(codec.ptr, out_idx as usize, false); }
                    return Err("channel count changed midstream".into());
                }
                if info.size > 0 && info.offset >= 0 {
                    let mut out_cap = 0usize;
                    let src_ptr = unsafe { AMediaCodec_getOutputBuffer(codec.ptr, out_idx as usize, &mut out_cap) };
                    let start = info.offset as usize;
                    let end = start.saturating_add(info.size as usize);
                    if !src_ptr.is_null() && end <= out_cap {
                        let raw = unsafe { std::slice::from_raw_parts(src_ptr.add(start), end - start) };
                        if pcm_encoding == 4 {
                            let frames = raw.len() / (4 * nch);
                            if (planes[0].len() + frames) * nch > 64 * 1024 * 1024 {
                                unsafe { AMediaCodec_releaseOutputBuffer(codec.ptr, out_idx as usize, false); }
                                return Err("decoded audio exceeds 256 MiB".into());
                            }
                            for f in 0..frames {
                                let base = f * nch * 4;
                                for ch in 0..nch {
                                    let o = base + ch * 4;
                                    planes[ch].push(f32::from_ne_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]));
                                }
                            }
                        } else {
                            let frames = raw.len() / (2 * nch);
                            if (planes[0].len() + frames) * nch > 64 * 1024 * 1024 {
                                unsafe { AMediaCodec_releaseOutputBuffer(codec.ptr, out_idx as usize, false); }
                                return Err("decoded audio exceeds 256 MiB".into());
                            }
                            for f in 0..frames {
                                let base = f * nch * 2;
                                for ch in 0..nch {
                                    let o = base + ch * 2;
                                    let s = i16::from_ne_bytes([raw[o], raw[o + 1]]) as f32 * (1.0 / 32768.0);
                                    planes[ch].push(s);
                                }
                            }
                        }
                    }
                }
                unsafe { AMediaCodec_releaseOutputBuffer(codec.ptr, out_idx as usize, false); }
                if (info.flags & BUFFER_FLAG_EOS) != 0 {
                    output_eos = true;
                }
            }

            if made_progress {
                idle_spins = 0;
            } else {
                idle_spins += 1;
                if idle_spins > 750 {
                    return Err("AMediaCodec timed out".into());
                }
            }
        }

        if planes.is_empty() || planes[0].is_empty() {
            return Err("no audio frames".into());
        }
        Ok((rate as f64, planes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_stereo_mp3_and_rejects_malformed_input() {
        // Six silent MPEG-1 Layer III frames, 128 kbps at 44.1 kHz, no padding.
        let mut frame = vec![0u8; 417];
        frame[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
        let (rate, planes) = compressed(frame.repeat(6).into()).unwrap();
        assert_eq!(rate, 44100.0);
        assert_eq!(planes.len(), 2);
        assert_eq!(planes[0].len(), 6 * 1152);
        assert!(planes.iter().flatten().all(|&v| v == 0.));
        assert!(compressed(b"not audio".to_vec().into()).is_err());
    }

    fn tone(n: usize, f: f32, rate: f32) -> Vec<f32> {
        (0..n).map(|i| 0.5 * (std::f32::consts::TAU * f * i as f32 / rate).sin()).collect()
    }

    /// A WAV with a given sample format, written by hand.
    fn wav_with(format: u16, bits: u16, extensible: bool, rate: u32, chans: &[Vec<f32>]) -> Vec<u8> {
        let nch = chans.len();
        let bytes = (bits / 8) as usize;
        let mut data = Vec::new();
        for f in 0..chans[0].len() {
            for c in chans {
                let s = c[f] as f64;
                match (format, bits) {
                    (1, 8) => data.push(((s * 128.0).round() + 128.0).clamp(0.0, 255.0) as u8),
                    (1, 16) => data.extend_from_slice(&((s * 32767.0).round() as i16).to_le_bytes()),
                    (1, 24) => data.extend_from_slice(&((s * 8_388_607.0).round() as i32).to_le_bytes()[..3]),
                    (1, 32) => data.extend_from_slice(&((s * 2_147_483_647.0).round() as i32).to_le_bytes()),
                    (3, 32) => data.extend_from_slice(&(s as f32).to_le_bytes()),
                    (3, 64) => data.extend_from_slice(&s.to_le_bytes()),
                    _ => unreachable!(),
                }
            }
        }
        let mut fmt = Vec::new();
        fmt.extend_from_slice(&(if extensible { 0xFFFEu16 } else { format }).to_le_bytes());
        fmt.extend_from_slice(&(nch as u16).to_le_bytes());
        fmt.extend_from_slice(&rate.to_le_bytes());
        fmt.extend_from_slice(&(rate * (nch * bytes) as u32).to_le_bytes());
        fmt.extend_from_slice(&((nch * bytes) as u16).to_le_bytes());
        fmt.extend_from_slice(&bits.to_le_bytes());
        if extensible {
            fmt.extend_from_slice(&22u16.to_le_bytes());
            fmt.extend_from_slice(&bits.to_le_bytes());
            fmt.extend_from_slice(&3u32.to_le_bytes());
            fmt.extend_from_slice(&format.to_le_bytes());
            fmt.extend_from_slice(&[0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71]);
        }
        let mut w = Vec::new();
        w.extend_from_slice(b"RIFF");
        w.extend_from_slice(&((4 + 8 + fmt.len() + 8 + 6 + 8 + data.len()) as u32).to_le_bytes());
        w.extend_from_slice(b"WAVEfmt ");
        w.extend_from_slice(&(fmt.len() as u32).to_le_bytes());
        w.extend_from_slice(&fmt);
        // an odd-sized chunk to skip, padded
        w.extend_from_slice(b"LIST");
        w.extend_from_slice(&5u32.to_le_bytes());
        w.extend_from_slice(b"abcde\0");
        w.extend_from_slice(b"data");
        w.extend_from_slice(&(data.len() as u32).to_le_bytes());
        w.extend_from_slice(&data);
        w
    }

    #[test]
    fn wav_formats() {
        let l = tone(1000, 440.0, 48000.0);
        let r = tone(1000, 660.0, 48000.0);
        for (format, bits, tol) in [(1u16, 8u16, 1.0 / 64.0), (1, 16, 1e-4), (1, 24, 1e-6), (1, 32, 1e-6), (3, 32, 0.0), (3, 64, 1e-7)] {
            for ext in [false, true] {
                let bytes = wav_with(format, bits, ext, 48000, &[l.clone(), r.clone()]);
                let (rate, ch) = wav(&bytes).unwrap().unwrap();
                assert_eq!(rate, 48000.0);
                assert_eq!(ch.len(), 2);
                assert_eq!(ch[0].len(), 1000);
                let err = ch[0].iter().zip(&l).chain(ch[1].iter().zip(&r)).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
                assert!(err <= tol, "format {format}/{bits} ext {ext}: {err}");
            }
        }
        assert!(wav(b"not a wav").is_none());
        assert!(wav(&wav_with(1, 16, false, 0, &[l.clone()])).unwrap().is_err());
    }

    #[test]
    fn decode_resamples() {
        let x = tone(22050, 1000.0, 44100.0);
        let d = decode(&encode_wav(44100, &[x.clone(), x], true).into(), 48000.0).unwrap();
        assert_eq!(d.sample_rate(), 48000.0);
        assert_eq!(d.number_of_channels(), 2);
        assert_eq!(d.length(), 24000);
        let want = tone(24000, 1000.0, 48000.0);
        let err = d.get_channel_data(1)[300..23700].iter().zip(&want[300..]).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
        assert!(err < 2e-3, "{err}");
        assert!(decode(&b"garbage that is no audio file at all".to_vec().into(), 48000.0).is_err());
    }

    /// AIFF (big-endian PCM) and a WAV forced through AudioToolbox, from memory.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    #[test]
    fn coreaudio_from_memory() {
        let x = tone(4800, 440.0, 48000.0);
        let (rate, ch) = coreaudio::decode(&encode_wav(48000, &[x.clone()], false)).unwrap();
        assert_eq!((rate, ch.len(), ch[0].len()), (48000.0, 1, 4800));
        assert!(ch[0].iter().zip(&x).all(|(a, b)| (a - b).abs() < 1e-4));

        // AIFF: FORM/AIFF, COMM (channels, frames, bits, 80-bit rate), SSND
        let mut comm = Vec::new();
        comm.extend_from_slice(&2u16.to_be_bytes());
        comm.extend_from_slice(&4800u32.to_be_bytes());
        comm.extend_from_slice(&16u16.to_be_bytes());
        comm.extend_from_slice(&[0x40, 0x0E, 0xBB, 0x80, 0, 0, 0, 0, 0, 0]); // 48000 as an 80-bit float
        let mut ssnd = vec![0u8; 8];
        for s in &x {
            let v = ((s * 32767.0).round() as i16).to_be_bytes();
            ssnd.extend_from_slice(&v);
            ssnd.extend_from_slice(&(-(s * 32767.0).round() as i16).to_be_bytes());
        }
        let mut aiff = b"FORM\0\0\0\0AIFF".to_vec();
        aiff.extend_from_slice(b"COMM");
        aiff.extend_from_slice(&(comm.len() as u32).to_be_bytes());
        aiff.extend_from_slice(&comm);
        aiff.extend_from_slice(b"SSND");
        aiff.extend_from_slice(&(ssnd.len() as u32).to_be_bytes());
        aiff.extend_from_slice(&ssnd);
        let n = (aiff.len() - 8) as u32;
        aiff[4..8].copy_from_slice(&n.to_be_bytes());
        let d = decode(&aiff.into(), 44100.0).unwrap();
        assert_eq!(d.number_of_channels(), 2);
        assert_eq!(d.length(), 4410);
        let peak = d.get_channel_data(1)[100..4300].iter().fold(0f32, |a, s| a.max(s.abs()));
        assert!((peak - 0.5).abs() < 0.01, "{peak}");
        assert!(d.get_channel_data(0)[1000] + d.get_channel_data(1)[1000] < 1e-3);

        assert!(coreaudio::decode(b"definitely not audio, just some text bytes").is_err());
    }
}

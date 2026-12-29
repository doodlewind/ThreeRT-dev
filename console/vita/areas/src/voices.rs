//! Sound: console/ps3/native/voices.h for the Vita. sounds.pak has recordings; the app says every frame which of them play,
//! how loud, how fast and through what, and a thread mixes them.
use crate::data::{asset, name, pod, words};
use std::{f32::consts::PI, sync::Mutex};
use vitasdk_sys as v;

const RATE: f32 = 48000.;
const GRAIN: usize = 512;
const ECHO: usize = 16384;
const BLOCK: usize = 256;
const MOST: usize = 48;
/// A few hundredths of a second.
const EASE: f32 = 0.0016;

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq)]
struct Filter {
    kind: f32,
    frequency: f32,
    q: f32,
    gain: f32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Voice {
    id: f32,
    sound: f32,
    bus: f32,
    loops: f32,
    left: f32,
    right: f32,
    rate: f32,
    from: f32,
    filter: Filter,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Bus {
    gain: f32,
    echo: f32,
    delay: f32,
    pad: f32,
    filter: [Filter; 3],
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Frame {
    gain: f32,
    pad: [f32; 3],
    bus: [Bus; 4],
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Entry {
    name: [u8; 24],
    rate: u32,
    channels: u32,
    frames: u32,
    offset: u32,
    bytes: u32,
    adpcm: u32,
}
static ASKED: Mutex<(Option<Frame>, Vec<Voice>)> = Mutex::new((None, Vec::new()));
/// Microseconds of a processor's core that the last grain took, of the 10667 it lasts.
pub static BUSY: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
/// What the app recorded itself and the mixer has not seen: its number is the next one after those there are.
static MADE: Mutex<Vec<Recording>> = Mutex::new(Vec::new());
static COMING: Mutex<[f32; 4]> = Mutex::new([0.; 4]);
type Recording = (Entry, &'static [u8]);
static NEXT: Mutex<Option<Frame>> = Mutex::new(None);

pub fn frame(data: &[u8]) {
    if data.len() >= std::mem::size_of::<Frame>() {
        *NEXT.lock().unwrap() = Some(pod(data));
    }
}
pub fn play(data: &[u8]) {
    let mut asked = ASKED.lock().unwrap();
    asked.0 = *NEXT.lock().unwrap();
    asked.1.clear();
    asked.1.extend(words::<Voice>(data).take(MOST));
}

/// SOUND_RECORDING: first what it is, then its samples.
pub fn record(data: &[u8], step: i32) {
    let mut coming = COMING.lock().unwrap();
    if step == 0 {
        if data.len() >= 16 {
            *coming = pod(data);
        }
        return;
    }
    let [_, rate, channels, frames] = coming.map(|x| x as u32);
    let bytes = frames * channels * 2;
    let ok = (1..=2).contains(&channels) && frames > 0 && data.len() >= bytes as usize;
    if !ok {
        crate::usb::log("voices: a recording cannot be used");
    }
    // One that is empty keeps the numbers of those behind it right.
    let own: &'static [u8] = if ok { Box::leak(data[..bytes as usize].into()) } else { &[] };
    MADE.lock().unwrap().push((Entry { name: [0; 24], rate, channels, frames: if ok { frames } else { 0 }, offset: 0, bytes, adpcm: 0 }, own));
}

#[derive(Clone, Copy, Default)]
struct Biquad([f32; 5]);
impl Biquad {
    fn design(f: &Filter) -> Self {
        let kind = f.kind as i32;
        if kind == 0 {
            return Self([1., 0., 0., 0., 0.]);
        }
        let w = 2. * PI * f.frequency.clamp(10., RATE * 0.48) / RATE;
        let (s, c) = w.sin_cos();
        let (b, a0, a1, a2);
        if kind == 4 {
            let a = 10f32.powf(f.gain / 40.);
            let k = s * std::f32::consts::FRAC_1_SQRT_2 * 2. * a.sqrt();
            a0 = (a + 1.) - (a - 1.) * c + k;
            b = [a * ((a + 1.) + (a - 1.) * c + k), -2. * a * ((a - 1.) + (a + 1.) * c), a * ((a + 1.) + (a - 1.) * c - k)];
            (a1, a2) = (2. * ((a - 1.) - (a + 1.) * c), (a + 1.) - (a - 1.) * c - k);
        } else {
            // Web Audio's Q is in decibels for the low and the high pass.
            let k = s / (2. * if kind == 3 { f.q.max(0.01) } else { 10f32.powf(f.q / 20.) });
            a0 = 1. + k;
            (a1, a2) = (-2. * c, 1. - k);
            b = match kind {
                1 => [(1. - c) / 2., 1. - c, (1. - c) / 2.],
                2 => [(1. + c) / 2., -1. - c, (1. + c) / 2.],
                _ => [k, 0., -k],
            };
        }
        Self([b[0] / a0, b[1] / a0, b[2] / a0, a1 / a0, a2 / a0])
    }
    #[inline(always)]
    fn pass(&self, m: &mut [f32; 4], x: f32) -> f32 {
        let q = &self.0;
        // The tiny number keeps silence out of what the VFP is slow at.
        let y = q[0] * x + q[1] * m[0] + q[2] * m[1] - q[3] * m[2] - q[4] * m[3] + 1e-20;
        *m = [x, m[0], y, m[2]];
        y
    }
}
#[derive(Clone)]
struct Heard {
    now: Voice,
    left: f32,
    right: f32,
    rate: f32,
    at: u32,
    part: f32,
    leaving: bool,
    over: bool,
    filter: Biquad,
    past: [[f32; 4]; 2],
    block: u32,
    unpacked: [[i16; BLOCK]; 2],
}
struct Line {
    filter: [(bool, Biquad); 3],
    asked: [Filter; 3],
    past: [[[f32; 4]; 2]; 3],
    gain: f32,
    echo: f32,
    line: Vec<f32>,
    head: usize,
}

const STEPS: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
    598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635,
    13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
struct Mixer {
    entries: Vec<Recording>,
    heard: Vec<Heard>,
    lines: Vec<Line>,
    frame: Frame,
    master: f32,
}
fn unpack(samples: &[u8], e: &Entry, h: &mut Heard, block: u32) {
    let size = 4 + BLOCK / 2;
    for c in 0..e.channels as usize {
        let at = (block as usize * e.channels as usize + c) * size;
        let p = &samples[at..at + size];
        let (mut value, mut index) = (i16::from_be_bytes([p[0], p[1]]) as i32, p[2] as i32);
        for i in 0..BLOCK {
            let n = if i & 1 == 1 { p[4 + i / 2] >> 4 } else { p[4 + i / 2] & 15 };
            let step = STEPS[index as usize];
            let mut d = step >> 3;
            if n & 4 != 0 {
                d += step;
            }
            if n & 2 != 0 {
                d += step >> 1;
            }
            if n & 1 != 0 {
                d += step >> 2;
            }
            value = (value + if n & 8 != 0 { -d } else { d }).clamp(-32768, 32767);
            index = (index + [-1, -1, -1, -1, 2, 4, 6, 8][(n & 7) as usize]).clamp(0, 88);
            h.unpacked[c][i] = value as i16;
        }
    }
    h.block = block;
}
#[inline(always)]
fn sample(samples: &[u8], e: &Entry, h: &mut Heard, at: u32) -> [f32; 2] {
    let two = e.channels > 1;
    if e.adpcm == 0 {
        let read = |c: u32| {
            let k = ((at * e.channels + c) * 2) as usize;
            i16::from_le_bytes([samples[k], samples[k + 1]]) as f32
        };
        let x = read(0);
        return [x, if two { read(1) } else { x }];
    }
    let block = at / BLOCK as u32;
    if block != h.block {
        unpack(samples, e, h, block);
    }
    let k = at as usize % BLOCK;
    let x = h.unpacked[0][k] as f32;
    [x, if two { h.unpacked[1][k] as f32 } else { x }]
}
impl Mixer {
    /// Which voices there are changes between grains only.
    fn listen(&mut self) {
        let Ok(asked) = ASKED.lock() else { return };
        let Some(frame) = asked.0 else { return };
        self.frame = frame;
        if let Ok(mut made) = MADE.lock() {
            self.entries.append(&mut made);
        }
        self.heard.iter_mut().for_each(|h| h.leaving = true);
        for now in &asked.1 {
            let h = match self.heard.iter_mut().position(|h| h.now.id == now.id) {
                Some(k) => &mut self.heard[k],
                None => {
                    let Some((e, _)) = self.entries.get(now.sound as usize).filter(|(e, _)| e.frames > 0 && self.heard.len() < MOST) else { continue };
                    let at = (now.from * e.rate as f32) as u32 % e.frames.max(1);
                    self.heard.push(Heard {
                        now: *now, left: 0., right: 0., rate: now.rate, at, part: 0., leaving: false, over: false,
                        filter: Biquad::design(&now.filter), past: [[0.; 4]; 2], block: u32::MAX, unpacked: [[0; BLOCK]; 2],
                    });
                    continue;
                }
            };
            if h.now.filter != now.filter {
                h.filter = Biquad::design(&now.filter);
            }
            h.leaving = false;
            h.now = *now;
        }
        for (line, bus) in self.lines.iter_mut().zip(&self.frame.bus) {
            for k in 0..3 {
                if line.asked[k] != bus.filter[k] {
                    line.asked[k] = bus.filter[k];
                    line.filter[k] = (bus.filter[k].kind > 0., Biquad::design(&bus.filter[k]));
                }
            }
        }
    }
    fn mix(&mut self, out: &mut [i16]) {
        let mut sum = [[[0f32; 2]; GRAIN]; 4];
        let mut used = [false; 4];
        self.heard.retain(|h| !(h.leaving && (h.over || h.left + h.right < 1e-9)));
        for h in &mut self.heard {
            if h.over {
                continue;
            }
            let (e, samples) = self.entries[h.now.sound as usize];
            let [left, right] = if h.leaving { [0.; 2] } else { [h.now.left / 32768., h.now.right / 32768.] };
            let (bus, base, loops, filtered) = (h.now.bus as usize & 3, e.rate as f32 / RATE, h.now.loops > 0., h.now.filter.kind > 0.);
            used[bus] = true;
            for to in &mut sum[bus] {
                h.left += (left - h.left) * EASE;
                h.right += (right - h.right) * EASE;
                h.rate += (h.now.rate - h.rate) * EASE;
                let [mut x, mut y] = sample(samples, &e, h, h.at);
                let then = h.at + 1;
                // Not over the edge of a block, which would unpack both again and again.
                if then < e.frames && (e.adpcm == 0 || then % BLOCK as u32 != 0) {
                    let [x2, y2] = sample(samples, &e, h, then);
                    x += (x2 - x) * h.part;
                    y += (y2 - y) * h.part;
                }
                if filtered {
                    x = h.filter.pass(&mut h.past[0], x);
                    y = if e.channels > 1 { h.filter.pass(&mut h.past[1], y) } else { x };
                }
                to[0] += x * h.left;
                to[1] += y * h.right;
                h.part += h.rate * base;
                let whole = h.part as u32;
                h.part -= whole as f32;
                h.at += whole;
                if h.at >= e.frames {
                    if loops {
                        h.at %= e.frames;
                    } else {
                        h.over = true;
                        break;
                    }
                }
            }
        }
        let mut all = [[0f32; 2]; GRAIN];
        for (b, line) in self.lines.iter_mut().enumerate() {
            let s = &self.frame.bus[b];
            if !used[b] && line.echo < 1e-4 {
                continue;
            }
            let back = (s.delay.clamp(0.001, 0.33) * RATE) as usize;
            for (to, from) in all.iter_mut().zip(&sum[b]) {
                line.gain += (s.gain - line.gain) * EASE;
                line.echo += (s.echo - line.echo) * EASE;
                let [mut x, mut y] = *from;
                for ((on, q), past) in line.filter.iter().zip(&mut line.past) {
                    if *on {
                        x = q.pass(&mut past[0], x);
                        y = q.pass(&mut past[1], y);
                    }
                }
                x *= line.gain;
                y *= line.gain;
                let old = line.line[line.head.wrapping_sub(back) & (ECHO - 1)] * line.echo;
                line.line[line.head & (ECHO - 1)] = (x + y) * 0.5;
                line.head = line.head.wrapping_add(1);
                to[0] += x + old;
                to[1] += y + old;
            }
        }
        for (to, from) in out.chunks_exact_mut(2).zip(&all) {
            self.master += (self.frame.gain - self.master) * EASE;
            for k in 0..2 {
                // Straight up to two thirds, and then it bends.
                let x = from[k] * self.master;
                let a = x.abs();
                to[k] = ((if a < 0.64 { x } else { (0.64 + 0.22 * ((a - 0.64) / 0.22).tanh()).copysign(x) }) * 32767.) as i16;
            }
        }
    }
}
/// A title may be silent.
pub fn open() -> Result<usize, String> {
    let data: &'static [u8] = Box::leak(Box::new(asset("sounds.pak")?));
    let [magic, count]: [u32; 2] = pod(data.get(..8).ok_or("sounds.pak is empty")?);
    let start = 8 + count as usize * 48;
    if magic != 0x534f_554e || data.len() < start {
        return Err("sounds.pak is not one of ours".into());
    }
    let entries: Vec<Entry> = words(&data[8..start]).collect();
    if let Some(e) = entries.iter().find(|e| start + (e.offset + e.bytes) as usize > data.len()) {
        return Err(format!("sounds.pak ends inside {}", name(&e.name)));
    }
    let entries: Vec<Recording> = entries.into_iter().map(|e| (e, &data[start + e.offset as usize..start + (e.offset + e.bytes) as usize])).collect();
    let line = || Line { filter: Default::default(), asked: Default::default(), past: Default::default(), gain: 0., echo: 0., line: vec![0.; ECHO], head: 0 };
    let mut mixer = Mixer { entries, heard: Vec::with_capacity(MOST), lines: (0..4).map(|_| line()).collect(), frame: Frame::default(), master: 0. };
    std::thread::Builder::new()
        .name("voices".into())
        .stack_size(256 << 10)
        .spawn(move || unsafe {
            // Before the others: a picture may be late, a sound may not.
            v::sceKernelChangeThreadPriority(v::sceKernelGetThreadId(), 64);
            let port = v::sceAudioOutOpenPort(v::SCE_AUDIO_OUT_PORT_TYPE_MAIN, GRAIN as i32, RATE as i32, v::SCE_AUDIO_OUT_MODE_STEREO);
            if port < 0 {
                return crate::usb::log(&format!("voices: no port {port:08x}"));
            }
            let mut out = [[0i16; GRAIN * 2]; 2];
            let mut k = 0;
            loop {
                let t = pocketjs_vita::frame_timing::now_us();
                mixer.listen();
                mixer.mix(&mut out[k]);
                BUSY.store((pocketjs_vita::frame_timing::now_us() - t) as u32, std::sync::atomic::Ordering::Relaxed);
                v::sceAudioOutOutput(port, out[k].as_ptr().cast());
                k ^= 1;
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(count as usize)
}

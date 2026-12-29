//! Worlds that do not fit into memory at once: console/ps3/native/areas.h for the Vita. areas0.pak to areas7.pak, in volumes
//! of 8 MiB, have them in pieces. The app says every frame which it wants, the first ones most; a thread fetches
//! them while the game goes on, and what nobody wants gives its place up. This half knows nothing of drawing.
use crate::data::{part, pod, words, FILES};
use pocket_vita_gxm::mem::{Block, Kind};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::mpsc::{channel, Receiver, Sender},
};

pub const STEP: usize = 8192;
const COUNT: usize = 8;
const VOLUME: u64 = 8 << 20;
/// Pictures that the GPU may still draw.
const LATE: u32 = 4;
/// Pieces on their way at once.
const QUEUE: usize = 24;

#[repr(C)]
#[derive(Clone, Copy)]
struct Header {
    magic: u32,
    areas: u32,
    materials: u32,
    layouts: u32,
    directory_at: u32,
    materials_at: u32,
    layouts_at: u32,
    pad: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Material {
    pub vertex: [u8; 16],
    pub fragment: [u8; 16],
    pub flags: u32,
    pub layout: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Layout {
    pub count: u32,
    pub stride: u32,
    /// Register, offset, size, type.
    pub attribute: [[u8; 4]; 12],
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Entry {
    block: u32,
    pub head: u32,
    video: u32,
    parts: u32,
    textures: u32,
    pad: u32,
    pub low: [f32; 3],
    pub high: [f32; 3],
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Texture {
    pub format: u8,
    pub mips: u8,
    pub wrap: u8,
    pub aniso: u8,
    pub gamma: u8,
    pub dimension: u8,
    pub depth: u8,
    pad: u8,
    pub width: u16,
    pub height: u16,
    pub offset: u32,
    pitch: u32,
}
impl Texture {
    /// Format, levels, wrap, aniso, gamma, dimension; width, height.
    pub fn new([format, mips, wrap, aniso, gamma, dimension]: [u8; 6], [width, height]: [u16; 2]) -> Self {
        Self { format, mips, wrap, aniso, gamma, dimension, depth: 1, pad: 0, width, height, offset: 0, pitch: 0 }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Part {
    pub origin: [f32; 3],
    pub unit: f32,
    pub center: [f32; 3],
    pub half: [f32; 3],
    pub value: [[f32; 4]; 2],
    pub material: u32,
    pub vertices: u32,
    pub indices: u32,
    pub count: u32,
    pub texture: [i16; 4],
}
/// `scene_area` of areas.h.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Want {
    pub area: f32,
    pub instead: f32,
    pub at: [f32; 3],
    pub hidden: f32,
    pub unit: f32,
    pub last: f32,
}

pub struct Source {
    pub entries: Vec<Entry>,
    pub materials: Vec<Material>,
    pub layouts: Vec<Layout>,
    /// The slot of a piece that is held.
    place: Vec<Option<u16>>,
}
pub struct Held<T> {
    pub area: usize,
    at: u32,
    bytes: u32,
    used: u32,
    rank: usize,
    here: bool,
    dropped: bool,
    alone: bool,
    pub parts: Vec<Part>,
    pub textures: Vec<T>,
    pub base: *mut u8,
}
struct Order {
    slot: usize,
    file: usize,
    at: u64,
    head: usize,
    video: usize,
    to: usize,
}
struct Room {
    base: *mut u8,
    bytes: u32,
    used: u32,
    /// Slots by their place.
    order: Vec<usize>,
    /// The stretch that is being cleared for a piece no gap was wide enough for.
    plan: Option<(usize, u32, u32)>,
    searched: bool,
    search_from: usize,
}
#[derive(PartialEq)]
enum When {
    Never,
    Later,
    Now,
}

pub struct Store<T> {
    pub files: Vec<Option<Source>>,
    rooms: [Room; 2],
    /// Which room the pieces of a file are in.
    of: [usize; COUNT],
    pub held: Vec<Option<Held<T>>>,
    pub wanted: Vec<Want>,
    make: fn(&Texture, *mut u8) -> Result<T, String>,
    ask: Sender<Order>,
    got: Receiver<(usize, Result<Vec<u8>, String>, f32)>,
    coming: usize,
    pub frame: u32,
    pub missing: u32,
    pub lost: u32,
    pub fetch_ms: f32,
    pub read_mib: f32,
    pub error: Option<String>,
}

/// A file in volumes, `NAME.000` and on.
struct Volumes {
    open: Vec<(usize, u64, File)>,
}
impl Volumes {
    fn read(&mut self, file: usize, mut at: u64, mut to: &mut [u8]) -> Result<(), String> {
        while !to.is_empty() {
            let (volume, from) = (at / VOLUME, at % VOLUME);
            let n = to.len().min((VOLUME - from) as usize);
            let k = match self.open.iter().position(|o| (o.0, o.1) == (file, volume)) {
                Some(k) => k,
                None => {
                    let path = format!("{FILES}areas{file}.pak.{volume:03}");
                    let f = File::open(&path).map_err(|e| format!("{path}: {e}"))?;
                    if self.open.len() == 40 {
                        self.open.remove(0);
                    }
                    self.open.push((file, volume, f));
                    self.open.len() - 1
                }
            };
            let used = self.open.remove(k);
            self.open.push(used);
            let f = &mut self.open.last_mut().unwrap().2;
            let (now, rest) = to.split_at_mut(n);
            f.seek(SeekFrom::Start(from)).and_then(|_| f.read_exact(now)).map_err(|e| format!("areas{file}.pak.{volume:03}: {e}"))?;
            to = rest;
            at += n as u64;
        }
        Ok(())
    }
}
fn fetch(orders: Receiver<Order>, done: Sender<(usize, Result<Vec<u8>, String>, f32)>) {
    let (mut volumes, mut stage) = (Volumes { open: Vec::new() }, vec![0u8; 512 << 10]);
    for o in orders {
        let t = pocketjs_vita::frame_timing::now_us();
        let mut one = || -> Result<Vec<u8>, String> {
            let mut head = Vec::with_capacity(o.head);
            // The rest begins with the next page. All of it in as few reads as there can be: the card takes a while for each.
            let (from, end) = (o.head.next_multiple_of(4096), if o.video > 0 { o.head.next_multiple_of(4096) + o.video } else { o.head });
            for at in (0..end).step_by(stage.len()) {
                let n = stage.len().min(end - at);
                volumes.read(o.file, o.at + at as u64, &mut stage[..n])?;
                if at < o.head {
                    head.extend_from_slice(&stage[..n.min(o.head - at)]);
                }
                let skip = from.saturating_sub(at);
                if skip < n {
                    // Read into memory with a cache first: the card's driver does not take what only the GPU has mapped.
                    unsafe { std::ptr::copy_nonoverlapping(stage.as_ptr().add(skip), (o.to + at + skip - from) as *mut u8, n - skip) };
                }
            }
            Ok(head)
        };
        let result = one();
        if done.send((o.slot, result, (pocketjs_vita::frame_timing::now_us() - t) as f32 * 1e-3)).is_err() {
            return;
        }
    }
}

impl Source {
    fn open(file: usize) -> Result<Self, String> {
        let mut v = Volumes { open: Vec::new() };
        let mut take = |at: u32, bytes: usize| -> Result<Vec<u8>, String> {
            let mut b = vec![0u8; bytes];
            v.read(file, at as u64, &mut b)?;
            Ok(b)
        };
        let h: Header = pod(&take(0, 32)?);
        if h.magic != 0x4152_4541 || h.areas as usize > STEP {
            return Err(format!("areas{file}.pak is not one of ours"));
        }
        Ok(Self {
            entries: part(&take(h.directory_at, h.areas as usize * 48)?),
            materials: part(&take(h.materials_at, h.materials as usize * 40)?),
            layouts: part(&take(h.layouts_at, h.layouts as usize * 56)?),
            place: vec![None; h.areas as usize],
        })
    }
}

impl<T> Store<T> {
    /// `rooms`: bytes of video memory and of main memory, and `of`, which of the two each file's pieces are in.
    pub unsafe fn open(rooms: [Block; 2], of: [usize; COUNT], make: fn(&Texture, *mut u8) -> Result<T, String>) -> Result<Self, String> {
        let files: Vec<_> = (0..COUNT).map(|n| if std::path::Path::new(&format!("{FILES}areas{n}.pak.000")).exists() { Source::open(n).map(Some) } else { Ok(None) }).collect::<Result<_, _>>()?;
        let ((ask, orders), (done, got)) = (channel(), channel());
        std::thread::Builder::new().name("areas".into()).stack_size(128 << 10).spawn(move || fetch(orders, done)).map_err(|e| e.to_string())?;
        let rooms = rooms.map(|b| {
            let room = Room { base: b.base(), bytes: b.size() as u32, used: 0, order: Vec::new(), plan: None, searched: false, search_from: 0 };
            // For as long as the process runs.
            std::mem::forget(b);
            room
        });
        Ok(Self { files, rooms, of, held: Vec::new(), wanted: Vec::new(), make, ask, got, coming: 0, frame: 0, missing: 0, lost: 0, fetch_ms: 0., read_mib: 0., error: None })
    }
    pub fn want(&mut self, data: &[u8]) {
        self.wanted.clear();
        self.wanted.extend(words::<Want>(data).filter(|w| w.area.is_finite()));
    }
    pub fn entry(&self, area: f32) -> Option<&Entry> {
        if area < 0. {
            return None;
        }
        self.files.get(area as usize / STEP)?.as_ref()?.entries.get(area as usize % STEP).filter(|e| e.head > 0)
    }
    fn slot(&self, area: f32) -> Option<usize> {
        if area < 0. {
            return None;
        }
        self.files.get(area as usize / STEP)?.as_ref()?.place.get(area as usize % STEP).copied().flatten().map(usize::from)
    }
    pub fn ready(&self, area: f32) -> Option<usize> {
        self.slot(area).filter(|&n| self.held[n].as_ref().is_some_and(|h| h.here && !h.dropped))
    }
    fn give_up(&mut self, slot: usize) {
        let Some(h) = self.held[slot].take() else { return };
        let room = &mut self.rooms[self.of[h.area / STEP]];
        room.order.retain(|&n| n != slot);
        room.used -= h.bytes;
        if let Some(f) = &mut self.files[h.area / STEP] {
            f.place[h.area % STEP] = None;
        }
    }
    fn gone(&self, slot: usize) -> bool {
        self.held[slot].as_ref().is_some_and(|h| h.here && self.frame - h.used > LATE)
    }
    fn span(&self, slot: usize) -> (u32, u32) {
        self.held[slot].as_ref().map_or((0, 0), |h| (h.at, h.at + h.bytes))
    }
    /// The narrowest gap that is wide enough, and which place in the order it has. Large ones stand at the low end, small
    /// ones at the high one.
    fn gap(&self, room: usize, area: usize, bytes: u32) -> Option<(u32, usize)> {
        let r = &self.rooms[room];
        let (mut best, mut found) = (u32::MAX, None);
        for k in 0..=r.order.len() {
            let mut from = if k > 0 { self.span(r.order[k - 1]).1 } else { 0 };
            let mut to = if k < r.order.len() { self.span(r.order[k]).0 } else { r.bytes };
            if let Some((_, at, n)) = r.plan.filter(|p| p.0 != area && from < p.1 + p.2 && to > p.1) {
                let (low, high) = (at.saturating_sub(from), to.saturating_sub(at + n));
                if low >= high { to = from + low } else { from = to - high }
            }
            let wide = to.saturating_sub(from);
            if wide >= bytes && wide < best {
                best = wide;
                found = Some((if bytes >= 256 << 10 { from } else { to - bytes }, k));
            }
        }
        found
    }
    /// Finds the stretch whose pieces are worth the least, and lets go of those.
    fn clear_for(&mut self, room: usize, area: usize, bytes: u32, rank: usize) -> When {
        let r = &self.rooms[room];
        let (mut least, mut first) = (1e30f32, None);
        for k in 0..=r.order.len() {
            let from = if k > 0 { self.span(r.order[k - 1]).1 } else { 0 };
            if from + bytes > r.bytes {
                break;
            }
            let (mut cost, mut j, mut fine) = (0f32, k, true);
            while j < r.order.len() && self.span(r.order[j]).0 < from + bytes && cost < least {
                let h = self.held[r.order[j]].as_ref().unwrap();
                let age = self.frame - h.used;
                let idle = age > 2 || h.dropped;
                if !h.here || !idle && h.rank <= rank + 8 {
                    fine = false;
                    break;
                }
                cost += if idle { h.bytes as f32 / (age + 64) as f32 } else { h.bytes as f32 * (1. + 400. / (h.rank + 1) as f32) + if h.alone { 1e9 } else { 0. } };
                j += 1;
            }
            if fine && cost < least {
                least = cost;
                first = Some((k, j, from));
            }
        }
        let Some((k, j, from)) = first else { return When::Never };
        let list: Vec<usize> = r.order[k..j].to_vec();
        self.rooms[room].plan = Some((area, from, bytes));
        let mut left = false;
        for slot in list {
            let frame = self.frame;
            let h = self.held[slot].as_mut().unwrap();
            self.lost += u32::from(h.alone && frame - h.used <= 2);
            h.dropped = true;
            if self.gone(slot) { self.give_up(slot) } else { left = true }
        }
        if left { When::Later } else { When::Now }
    }
    fn hold(&mut self, area: usize, rank: usize) -> When {
        let e = *self.entry(area as f32).unwrap();
        let (room, bytes) = (self.of[area / STEP], e.video.max(1).next_multiple_of(4096));
        if bytes > self.rooms[room].bytes {
            return When::Never;
        }
        let mut place = self.gap(room, area, bytes);
        if place.is_none() {
            let r = &mut self.rooms[room];
            if r.plan.is_some() || r.searched || rank < r.search_from {
                return When::Later;
            }
            r.searched = true;
            r.search_from = rank + 1;
            let when = self.clear_for(room, area, bytes, rank);
            if when != When::Never {
                self.rooms[room].search_from = 0;
            }
            if when != When::Now {
                return when;
            }
            place = self.gap(room, area, bytes);
        }
        let Some((at, k)) = place else { return When::Later };
        let r = &mut self.rooms[room];
        if r.plan.is_some_and(|p| p.0 == area) {
            r.plan = None;
        }
        let slot = self.held.iter().position(|h| h.is_none()).unwrap_or_else(|| {
            self.held.push(None);
            self.held.len() - 1
        });
        r.order.insert(k, slot);
        r.used += bytes;
        let base = unsafe { r.base.add(at as usize) };
        self.held[slot] = Some(Held { area, at, bytes, used: self.frame, rank, here: false, dropped: false, alone: false, parts: Vec::new(), textures: Vec::new(), base });
        self.files[area / STEP].as_mut().unwrap().place[area % STEP] = Some(slot as u16);
        self.coming += 1;
        let _ = self.ask.send(Order { slot, file: area / STEP, at: e.block as u64 * 4096, head: e.head as usize, video: e.video as usize, to: base as usize });
        When::Now
    }
    fn keep(&mut self, slot: Option<usize>, rank: usize, alone: bool) {
        let frame = self.frame;
        let Some(h) = slot.and_then(|n| self.held[n].as_mut()).filter(|h| !h.dropped) else { return };
        h.alone = alone || h.used == frame && h.alone;
        if h.used != frame || rank < h.rank {
            h.rank = rank;
        }
        h.used = frame;
    }
    fn arrive(&mut self, slot: usize, head: Vec<u8>) -> Result<(), String> {
        let h = self.held[slot].as_mut().ok_or("a piece that nobody waits for")?;
        let e = &self.files[h.area / STEP].as_ref().unwrap().entries[h.area % STEP];
        let parts = e.parts as usize * 96;
        h.here = true;
        self.read_mib += e.video as f32 / 1048576.;
        h.parts = part(head.get(..parts).ok_or("a piece's head is short")?);
        for t in part::<Texture>(&head[parts..parts + e.textures as usize * 20]) {
            h.textures.push((self.make)(&t, unsafe { h.base.add(t.offset as usize) })?);
        }
        Ok(())
    }
    /// Before a frame's drawing: takes what has arrived, asks for more.
    pub fn step(&mut self) {
        self.frame += 1;
        while let Ok((slot, head, ms)) = self.got.try_recv() {
            self.coming -= 1;
            self.fetch_ms += (ms - self.fetch_ms) * 0.1;
            let done = head.and_then(|head| self.arrive(slot, head));
            if let Err(e) = done {
                if let Some(h) = self.held[slot].as_mut() {
                    h.here = true;
                }
                self.error.get_or_insert(e);
            }
        }
        for i in 0..self.wanted.len() {
            let w = self.wanted[i];
            let drawn = w.hidden <= 0.;
            let (last, stands) = (self.slot(w.last - 1.), self.ready(w.last - 1.).is_some());
            let other = self.ready(w.instead).is_some();
            self.keep(self.slot(w.area), i, drawn && !other && !stands);
            self.keep(last, i, true);
            if self.ready(w.area).is_none() {
                self.keep(self.slot(w.instead), i, drawn && !stands);
            }
        }
        for slot in 0..self.held.len() {
            if self.held[slot].as_ref().is_some_and(|h| h.dropped) && self.gone(slot) {
                self.give_up(slot);
            }
        }
        self.missing = 0;
        let mut planned = [false; 2];
        self.rooms.iter_mut().for_each(|r| r.searched = false);
        for i in 0..self.wanted.len() {
            let w = self.wanted[i];
            if self.entry(w.area).is_none() {
                continue;
            }
            let area = w.area as usize;
            let room = self.of[area / STEP];
            planned[room] |= self.rooms[room].plan.is_some_and(|p| p.0 == area);
            if self.slot(w.area).is_none() && (self.coming >= QUEUE || self.hold(area, i) != When::Never) {
                self.missing += u32::from(w.hidden <= 0.);
            }
        }
        for (r, planned) in self.rooms.iter_mut().zip(planned) {
            if !r.searched {
                r.search_from = 0;
            }
            if !planned {
                r.plan = None;
            }
        }
    }
    pub fn rooms(&self) -> [[u32; 2]; 2] {
        [0, 1].map(|n| [self.rooms[n].used >> 20, self.rooms[n].bytes >> 20])
    }
}
pub const ROOMS: [Kind; 2] = [Kind::Cdram, Kind::Main];

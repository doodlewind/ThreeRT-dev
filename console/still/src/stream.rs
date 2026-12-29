//! For a device without room for the whole scene. `pack.py` wrote it in small
//! portions then. A thread reads the lists of the places the renderer asks for,
//! and those portions of vertices that they need. What nobody needs any more
//! makes room.
use crate::{Entry, Key, List, Still, BEHIND};
use std::{
    collections::HashMap,
    io,
    ops::Deref,
    sync::{Arc, Condvar, Mutex},
    thread::JoinHandle,
    time::Duration,
};

/// Where a portion begins in the file: at multiples of this.
const PAGE: u64 = 4096;

/// A file in the address space, whose pages come as they are read and go when
/// memory is short: the indices of the portions stay there.
pub trait Source: Deref<Target = [u8]> + Send + 'static {}
impl<T: Deref<Target = [u8]> + Send + 'static> Source for T {}

/// Memory that the GPU reads, in slots of one size for each of the two.
pub trait Memory: Send + 'static {
    /// The vertices of a portion.
    fn vertices(&mut self, slot: usize, bytes: &[u8]);
    /// The indices of a place, for all of its views.
    fn indices(&mut self, slot: usize, indices: &[u16]);
}
struct Portion {
    slot: usize,
}
/// What shows from one place, with all it needs in memory. It stays there for as
/// long as somebody has this.
pub struct Place {
    /// A row (`Still::row`) and the number of a set of views.
    pub key: Key,
    /// For each view of the set. They share a buffer.
    pub lists: Vec<List>,
    slot: usize,
    held: HashMap<u32, Arc<Portion>>,
}
impl Place {
    /// The slot that has the vertices of a part (`Block::part`).
    pub fn vertices(&self, part: u32) -> Option<usize> {
        self.held.get(&part).map(|p| p.slot)
    }
}

#[derive(Default)]
struct Shared {
    /// Places to have, the most urgent first.
    wanted: Vec<Key>,
    /// Changes with `wanted`.
    wish: usize,
    ready: HashMap<Key, Arc<Place>>,
    failed: Option<String>,
    over: bool,
    told: Report,
}
#[derive(Clone, Copy, Default, Debug)]
pub struct Report {
    /// Places made, and bytes read for them.
    pub made: usize,
    pub read: usize,
    /// Pictures with what shows from the place beside theirs.
    pub lent: usize,
}
impl Shared {
    /// Lets go of the place that is wanted least, if it is wanted less than `key`
    /// and nobody has it.
    fn drop_below(&mut self, key: Key) -> Option<Arc<Place>> {
        let rank = |k: &Key| self.wanted.iter().position(|w| w == k).unwrap_or(usize::MAX);
        let found = self.ready.iter().filter(|(_, p)| Arc::strong_count(p) == 1).map(|(k, _)| *k).max_by_key(rank).filter(|k| rank(k) > rank(&key))?;
        self.ready.remove(&found)
    }
}

enum Made {
    Place(Place),
    Later,
    NoRoom,
}
struct Loader<M, F> {
    still: Arc<Still>,
    sets: Vec<Vec<usize>>,
    file: F,
    lists: Vec<F>,
    memory: M,
    /// Slots that are free, for vertices and for indices.
    free: [Vec<usize>; 2],
    portions: HashMap<u32, (Arc<Portion>, u64)>,
    /// Where each begins in the file, and bytes of its vertices.
    starts: Vec<(u64, usize)>,
    clock: u64,
    indices: Vec<u16>,
    read: usize,
    /// Places of the present wish that have no room beside those before them.
    full: Vec<Key>,
}
fn piece(file: &[u8], at: u64, size: usize) -> Result<&[u8], String> {
    file.get(at as usize..).and_then(|rest| rest.get(..size)).ok_or_else(|| "a file of the scene is too short".into())
}
/// Where they are. The files have the low byte first, as every device with this
/// loader.
#[allow(unsafe_code)]
fn numbers(bytes: &[u8]) -> Option<&[u16]> {
    // Any two bytes are a number.
    let (odd, numbers, _) = unsafe { bytes.align_to() };
    odd.is_empty().then_some(numbers)
}
impl Still {
    /// Where the vertices of each portion are, and how many bytes.
    fn starts(&self) -> Vec<(u64, usize)> {
        let mut next = 0;
        let mut out: Vec<_> = Vec::with_capacity(self.parts.len());
        for &size in &self.parts {
            out.push((next, size as usize));
            next = (next + size as u64).next_multiple_of(PAGE);
        }
        for b in &self.blocks {
            let size = &mut out[b.part as usize].1;
            *size = (*size).min(b.indices as usize);
        }
        out
    }
    /// Bytes that a slot for the vertices of a portion needs.
    pub fn portion(&self) -> usize {
        self.starts().iter().map(|s| s.1).max().unwrap_or(0)
    }
    /// Indices that a slot for a place needs, with views in these sets.
    pub fn place(&self, sets: &[&[usize]]) -> usize {
        let rows = self.entries.len() / self.views.len().max(1);
        let size = |row: usize, set: &[usize]| set.iter().filter_map(|&view| self.entry((row, view))).map(|e| (e.triangles as usize * 3).next_multiple_of(8)).sum();
        (0..rows).flat_map(|row| sets.iter().map(move |set| size(row, set))).max().unwrap_or(0)
    }
}
impl<M: Memory, F: Source> Loader<M, F> {
    fn list(&self, entry: &Entry) -> Result<&[u8], String> {
        piece(self.lists.get(entry.file as usize).ok_or("a file of lists is missing")?, entry.at as u64, entry.bytes as usize)
    }
    /// None when places in memory hold all there is.
    fn portion(&mut self, part: u32) -> Result<Option<Arc<Portion>>, String> {
        self.clock += 1;
        if let Some((portion, used)) = self.portions.get_mut(&part) {
            *used = self.clock;
            return Ok(Some(portion.clone()));
        }
        let slot = match self.free[0].pop() {
            Some(slot) => slot,
            None => {
                // The one that nothing holds and that was not asked for longest.
                let Some((&old, _)) = self.portions.iter().filter(|(_, (p, _))| Arc::strong_count(p) == 1).min_by_key(|(_, (_, used))| *used) else { return Ok(None) };
                self.portions.remove(&old).unwrap().0.slot
            }
        };
        let ((at, vertices), size) = (self.starts[part as usize], self.still.parts[part as usize] as usize);
        self.memory.vertices(slot, &piece(&self.file, at, size)?[..vertices]);
        let portion = Arc::new(Portion { slot });
        self.portions.insert(part, (portion.clone(), self.clock));
        self.read += size;
        Ok(Some(portion))
    }
    /// `room` lets go of a place that matters less, `stop` says that something
    /// else became more urgent.
    fn place(&mut self, key: Key, slot: usize, room: impl Fn() -> Option<Arc<Place>>, stop: impl Fn() -> bool) -> Result<Made, String> {
        let still = self.still.clone();
        let (mut lists, mut held, mut at) = (Vec::new(), HashMap::<u32, Arc<Portion>>::new(), 0);
        for view in self.sets[key.1].clone() {
            let entry = still.entry((key.0, view)).ok_or("no such place")?;
            for k in 0..entry.runs as usize {
                let n = &self.list(entry)?[k * 4..][..4];
                let run = still.runs.get((u32::from_le_bytes(n.try_into().unwrap()) & !BEHIND) as usize).ok_or("a list with a run that is not there")?;
                let part = still.blocks[run.block as usize].part;
                if held.contains_key(&part) {
                    continue;
                }
                if stop() {
                    return Ok(Made::Later);
                }
                let portion = loop {
                    if let Some(portion) = self.portion(part)? {
                        break portion;
                    }
                    // The room for its indices is free with it.
                    let Some(old) = room() else { return Ok(Made::NoRoom) };
                    self.free[1].push(old.slot);
                };
                held.insert(part, portion);
            }
            let size = entry.triangles as usize * 3;
            let mut indices = std::mem::take(&mut self.indices);
            indices.resize(at + size, 0);
            let corners = |block: u32| {
                let b = &still.blocks[block as usize];
                let (at, size) = (self.starts[b.part as usize].0, still.parts[b.part as usize]);
                numbers(piece(&self.file, at, size as usize).ok()?.get(b.indices as usize..)?)
            };
            lists.push(still.unpack((key.0, view), slot, self.list(entry)?, corners, &mut indices, at)?);
            self.indices = indices;
            at = (at + size).next_multiple_of(8);
        }
        self.memory.indices(slot, &self.indices);
        Ok(Made::Place(Place { key, lists, slot, held }))
    }
    /// Makes the first place that is wanted and not there. False when there is no
    /// more to do for now.
    fn step(&mut self, shared: &Mutex<Shared>) -> Result<bool, String> {
        let key = {
            let s = shared.lock().unwrap();
            let Some(key) = s.wanted.iter().copied().find(|k| !s.ready.contains_key(k) && !self.full.contains(k)) else { return Ok(false) };
            key
        };
        let room = || shared.lock().unwrap().drop_below(key);
        let slot = match self.free[1].pop() {
            Some(slot) => slot,
            None => match room() {
                Some(old) => old.slot,
                None => return Ok(false),
            },
        };
        // The first is what the camera needs now, and nothing else may delay it.
        let made = self.place(key, slot, room, || {
            let s = shared.lock().unwrap();
            s.over || s.wanted.first().is_some_and(|first| *first != key && !s.ready.contains_key(first))
        });
        let mut s = shared.lock().unwrap();
        s.told.read = self.read;
        if let Ok(Made::Place(place)) = made {
            s.told.made += 1;
            s.ready.insert(key, Arc::new(place));
            return Ok(true);
        }
        self.free[1].push(slot);
        match made? {
            Made::NoRoom if s.wanted.first() == Some(&key) => {
                // A frame on its way still holds the last place.
                if s.ready.values().all(|p| Arc::strong_count(p) == 1) {
                    return Err("what shows from a place does not fit in the memory for it".into());
                }
                Ok(false)
            }
            Made::NoRoom => {
                self.full.push(key);
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}

/// Reads places on a thread of its own.
pub struct Stream {
    shared: Arc<(Mutex<Shared>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}
impl Stream {
    /// `file` has the portions, and `lists` the lists in the order of their files.
    /// `sets` are the views that one picture needs, as that of wet ground and its
    /// mirror. `slots`: how many `memory` has of `Still::portion` bytes, and of
    /// `Still::place` indices.
    pub fn new<F: Source>(still: Arc<Still>, file: F, lists: Vec<F>, sets: &[&[usize]], memory: impl Memory, slots: [usize; 2]) -> io::Result<Self> {
        if !still.portions || sets.iter().any(|set| set.iter().any(|&v| v >= still.views.len())) {
            return Err(io::Error::other("a prepared scene for a device that has all of it in memory, or without these views"));
        }
        let shared = Arc::new((Mutex::new(Shared::default()), Condvar::new()));
        let (starts, free) = (still.starts(), slots.map(|n| (0..n).rev().collect()));
        let sets = sets.iter().map(|s| s.to_vec()).collect();
        let mut loader = Loader { still, sets, file, lists, memory, free, portions: HashMap::new(), starts, clock: 0, indices: Vec::new(), read: 0, full: Vec::new() };
        let theirs = shared.clone();
        let worker = std::thread::Builder::new().name("scene".into()).spawn(move || {
            let (lock, bell) = &*theirs;
            let mut wish = 0;
            loop {
                let now = lock.lock().unwrap().wish;
                if now != wish {
                    wish = now;
                    loader.full.clear();
                }
                match loader.step(lock) {
                    Ok(true) => bell.notify_all(),
                    Ok(false) => {
                        let shared = lock.lock().unwrap();
                        // A new wish, or a frame that lets go of a place.
                        if !shared.over && shared.wish == wish {
                            drop(bell.wait_timeout(shared, Duration::from_millis(30)).unwrap());
                        }
                    }
                    Err(error) => {
                        lock.lock().unwrap().failed = Some(error);
                        return bell.notify_all();
                    }
                }
                if lock.lock().unwrap().over {
                    return;
                }
            }
        })?;
        Ok(Self { shared, worker: Some(worker) })
    }
    /// The first of the wanted places, or while that is on its way the one that
    /// is there and has the least of `far`; none: it will not do. Waits only when
    /// there is neither, and then for memory too: places that somebody holds fill
    /// it, so another thread than the caller's has to let go of them.
    pub fn place(&self, wanted: &[Key], far: impl Fn(Key) -> Option<f32>) -> io::Result<Arc<Place>> {
        let (lock, bell) = &*self.shared;
        let mut shared = lock.lock().unwrap();
        if shared.wanted != wanted {
            shared.wanted = wanted.to_vec();
            shared.wish += 1;
            bell.notify_all();
        }
        let first = wanted.first().ok_or_else(|| io::Error::other("no place is wanted"))?;
        loop {
            if let Some(error) = shared.failed.take() {
                return Err(io::Error::other(error));
            }
            if let Some(place) = shared.ready.get(first) {
                return Ok(place.clone());
            }
            let near = shared.ready.iter().filter_map(|(k, p)| Some((far(*k)?, p))).min_by(|a, b| a.0.total_cmp(&b.0));
            if let Some((_, place)) = near {
                let place = place.clone();
                shared.told.lent += 1;
                return Ok(place);
            }
            shared = bell.wait(shared).unwrap();
        }
    }
    pub fn report(&self) -> Report {
        self.shared.0.lock().unwrap().told
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.shared.0.lock().unwrap().over = true;
        self.shared.1.notify_all();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

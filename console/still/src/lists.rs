//! What shows from each place, as `look/` found it.
use crate::{Choice, Still, Vec3, BEHIND};
use std::{
    io::{self, Read, Seek, SeekFrom},
    sync::{Arc, Condvar, Mutex},
    thread::JoinHandle,
};

/// A row (`Still::row`) and the number of a view.
pub type Key = (usize, usize);

/// The triangles that show from one place in one view, as indices in memory of
/// the renderer's. They count from the first vertex of their block.
pub struct List {
    pub key: Key,
    /// The buffer that has the indices.
    pub slot: usize,
    pub triangles: u32,
    /// Runs, by block, with their first index in the buffer and how many. Those
    /// with BEHIND come after all others.
    runs: Vec<(u32, u32, u32)>,
}

impl Still {
    /// The indices that lists refer to, by block: for memory that is fast to
    /// read. The renderer gives each part once.
    pub fn corners(&self) -> Vec<Vec<u16>> {
        vec![Vec::new(); self.blocks.len()]
    }
    pub fn take_corners(&self, part: usize, data: &[u8], out: &mut [Vec<u16>]) {
        let mut most = vec![0; self.blocks.len()];
        for r in &self.runs {
            // What shows from nowhere is in no list.
            let end = if r.shown > 0 { r.first + r.shown * 3 } else { 0 };
            most[r.block as usize] = end.max(most[r.block as usize]);
        }
        for ((b, out), most) in self.blocks.iter().zip(out).zip(most).filter(|((b, _), _)| b.part as usize == part) {
            *out = data[b.indices as usize..][..most as usize * 2].chunks_exact(2).map(|i| u16::from_le_bytes([i[0], i[1]])).collect();
        }
    }
    /// Indices of the longest list.
    pub fn longest(&self) -> usize {
        self.entries.iter().map(|e| e.triangles as usize * 3).max().unwrap_or(0)
    }
    /// How many files have lists.
    pub fn list_files(&self) -> usize {
        self.entries.iter().map(|e| e.file as usize + 1).max().unwrap_or(0)
    }
    pub(crate) fn entry(&self, (row, view): Key) -> Option<&crate::Entry> {
        self.entries.get(row * self.views.len() + view).filter(|_| view < self.views.len())
    }
    /// Writes the triangles of a list to `out`, from index `at` on. `corners` has
    /// the indices of a block.
    pub(crate) fn unpack<'a>(&self, key: Key, slot: usize, bytes: &[u8], corners: impl Fn(u32) -> Option<&'a [u16]>, out: &mut [u16], mut at: usize) -> Result<List, String> {
        let bad = || format!("the list of place {key:?} is broken");
        let e = self.entry(key).ok_or_else(bad)?;
        let (numbers, mut masks) = bytes.split_at_checked(e.runs as usize * 4).ok_or_else(bad)?;
        let mut list = List { key, slot, triangles: e.triangles, runs: Vec::with_capacity(e.runs as usize) };
        for n in numbers.chunks_exact(4) {
            let n = u32::from_le_bytes(n.try_into().unwrap());
            let r = self.runs.get((n & !BEHIND) as usize).ok_or_else(bad)?;
            let (mask, rest) = masks.split_at_checked(r.shown.div_ceil(8) as usize).ok_or_else(bad)?;
            masks = rest;
            let own = corners(r.block).ok_or_else(bad)?.get(r.first as usize..(r.first + r.shown * 3) as usize).ok_or_else(bad)?;
            let first = at;
            for (byte, eight) in mask.iter().zip(own.chunks(24)) {
                if *byte == 255 && eight.len() == 24 {
                    out.get_mut(at..at + 24).ok_or_else(bad)?.copy_from_slice(eight);
                    at += 24;
                    continue;
                }
                let mut left = *byte;
                while left != 0 {
                    let k = left.trailing_zeros() as usize * 3;
                    out.get_mut(at..at + 3).ok_or_else(bad)?.copy_from_slice(eight.get(k..k + 3).ok_or_else(bad)?);
                    at += 3;
                    left &= left - 1;
                }
            }
            if at > first {
                list.runs.push((n, first as u32, (at - first) as u32));
            }
        }
        Ok(list)
    }
    /// What of a list is in the picture: draws whose first index is in the list's
    /// buffer.
    pub fn pick(&self, list: &List, planes: &[[f32; 4]], at: Vec3, out: &mut Choice) {
        out.draws.clear();
        out.triangles = 0;
        for &(n, first, count) in &list.runs {
            let r = &self.runs[(n & !BEHIND) as usize];
            if r.shows(planes) {
                out.add(r, first, count, r.away(at), n & BEHIND != 0);
            }
        }
    }
}

#[derive(Default)]
struct Shared {
    /// What the renderer would have, the most urgent first.
    wanted: Vec<Key>,
    ready: Vec<Arc<List>>,
    failed: Option<String>,
    over: bool,
}
/// Reads lists on a thread of its own.
pub struct Lists {
    shared: Arc<(Mutex<Shared>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}
impl Lists {
    /// `files` have the lists, in their order. `slots` are buffers of `Still::longest` indices that the GPU reads. Each
    /// holds one list, for as long as somebody has it or wants it.
    pub fn new(still: Arc<Still>, mut files: Vec<impl Read + Seek + Send + 'static>, corners: Vec<Vec<u16>>, mut slots: Vec<&'static mut [u16]>) -> io::Result<Self> {
        let shared = Arc::new((Mutex::new(Shared::default()), Condvar::new()));
        let own = shared.clone();
        let worker = std::thread::Builder::new().name("lists".into()).stack_size(128 << 10).spawn(move || {
            let (state, change) = &*own;
            let (mut free, mut bytes): (Vec<usize>, Vec<u8>) = ((0..slots.len()).collect(), Vec::new());
            loop {
                let (key, slot) = {
                    let mut s = state.lock().unwrap();
                    loop {
                        if s.over {
                            return;
                        }
                        let next = s.wanted.iter().copied().find(|k| s.ready.iter().all(|l| l.key != *k));
                        if let Some(key) = next {
                            // The place of one that nobody has or wants, or of one that is wanted less.
                            let rank = |l: &Arc<List>| s.wanted.iter().position(|k| *k == l.key).unwrap_or(usize::MAX);
                            let mine = s.wanted.iter().position(|k| *k == key).unwrap();
                            let old = || s.ready.iter().enumerate().filter(|(_, l)| Arc::strong_count(l) == 1 && rank(l) > mine).max_by_key(|(_, l)| rank(l)).map(|(n, _)| n);
                            if let Some(slot) = free.pop() {
                                break (key, slot);
                            }
                            if let Some(n) = old() {
                                break (key, s.ready.swap_remove(n).slot);
                            }
                        }
                        s = change.wait(s).unwrap();
                    }
                };
                let made = still.entry(key).ok_or_else(|| "no such place".to_string()).and_then(|e| {
                    bytes.resize(e.bytes as usize, 0);
                    let file = files.get_mut(e.file as usize).ok_or("a file of lists is missing")?;
                    file.seek(SeekFrom::Start(e.at as u64)).and_then(|_| file.read_exact(&mut bytes)).map_err(|e| e.to_string())?;
                    still.unpack(key, slot, &bytes, |block| corners.get(block as usize).map(Vec::as_slice), slots[slot], 0)
                });
                let mut s = state.lock().unwrap();
                match made {
                    Ok(list) => s.ready.push(Arc::new(list)),
                    Err(e) => {
                        s.failed = Some(e);
                        return;
                    }
                }
            }
        })?;
        Ok(Self { shared, worker: Some(worker) })
    }
    /// What to have next, the most urgent first. No more than there are slots, less those that the GPU still draws.
    pub fn want(&self, keys: &[Key]) -> Result<(), String> {
        let (state, change) = &*self.shared;
        let mut s = state.lock().unwrap();
        if let Some(e) = &s.failed {
            return Err(e.clone());
        }
        if s.wanted != keys {
            s.wanted.clear();
            s.wanted.extend_from_slice(keys);
        }
        // A list may have been let go of since.
        change.notify_one();
        Ok(())
    }
    /// A list, once it is there. Keep it for as long as the GPU draws from it.
    pub fn get(&self, key: Key) -> Option<Arc<List>> {
        self.shared.0.lock().unwrap().ready.iter().find(|l| l.key == key).cloned()
    }
}
impl Drop for Lists {
    fn drop(&mut self) {
        self.shared.0.lock().unwrap().over = true;
        self.shared.1.notify_one();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

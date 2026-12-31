//! Which copies of large instanced meshes are in the ray scene, when there are more of them than it has room for.
//!
//! The copies of a mesh are sorted into the cells of a grid. A cell counts for as large as its largest copy would look from
//! the nearest point of the cell, wherever the camera turns to. The cells that look largest are in with all of their
//! copies, and how small they may get follows from the room there is. So a frame costs by the number of cells, and by the
//! copies that come, go or are written to, and not by how many there are.
//!
//! Those that are in have a place each in arrays of their own. A copy keeps its place for as long as it stays, and what
//! has moved, come or gone is told as ranges, as with every other mesh.
use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::hash::{BuildHasherDefault, Hasher};

const NONE: u32 = u32::MAX;
/// How many copies a cell has, about.
const FULL: usize = 192;
/// The most steps of a grid along its longest side when it is made. Copies can move out of it.
const STEPS: usize = 256;
/// Cells come in until one in so many of the places is left, and go when there is none. So what is in between stays as it is.
const SPARE: usize = 20;
/// Copies that come or go in one frame, at least. The more there are to change, the more of them do so at once.
const PACE: usize = 4096;
/// Ranges to tell of, at most.
pub const RANGES: usize = 1024;
/// The number of a copy without a place says so, and which of the 64 rows that all of them share it has.
/// Paired with `MAX_ROWS` in packages/three/src/hybrid/tables/motion.ts.
const OUTSIDE: u32 = 1 << 22;

pub fn number_outside(copy: usize) -> u32 {
    OUTSIDE | (copy % 64) as u32
}

type Matrix = [f32; 16];
type Tint = [f32; 3];
type Key = [i32; 3];

#[derive(Default)]
struct Mix(u64);

impl Hasher for Mix {
    fn finish(&self) -> u64 {
        self.0 ^ self.0 >> 32
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.write_u64(b.into());
        }
    }
    fn write_i32(&mut self, i: i32) {
        self.write_u64(i as u32 as u64);
    }
    fn write_usize(&mut self, i: usize) {
        self.write_u64(i as u64);
    }
    fn write_u64(&mut self, i: u64) {
        self.0 = (self.0.rotate_left(26) ^ i).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
}

#[derive(Clone, Copy)]
struct Grid {
    from: [f32; 3],
    step: f32,
}

impl Grid {
    fn key(&self, center: [f32; 3]) -> Key {
        std::array::from_fn(|k| ((center[k] - self.from[k]) / self.step).floor() as i32)
    }
}

#[derive(Default)]
struct Cell {
    key: Key,
    copies: Vec<u32>,
    /// The radius of its largest copy, in the space of the mesh.
    reach: f32,
    /// That by its distance, for this frame's camera, and its number among all cells of the frame below. No two are the same.
    looks: u64,
    wanted: bool,
    inside: bool,
}

#[derive(Clone, Copy)]
struct Home {
    /// None for a copy without a size.
    cell: u32,
    /// Its place among the copies of the cell.
    at: u32,
    /// Its place among those that are in.
    place: u32,
}

const NOWHERE: Home = Home { cell: NONE, at: 0, place: NONE };

/// Where the camera is in the space of a mesh, and how long the axes of the mesh are in the world.
#[derive(Clone, Copy, PartialEq)]
pub struct Eye {
    pub at: [f64; 3],
    pub scale: [f64; 3],
}

#[derive(Default)]
pub struct Crowd {
    grid: Option<Grid>,
    cells: Vec<Cell>,
    /// Cells without copies.
    spare: Vec<u32>,
    by_key: HashMap<Key, u32, BuildHasherDefault<Mix>>,
    copies: Vec<Home>,
    /// How many copies are in a cell, and how many cells there were for each when the grid was made.
    sorted: usize,
    density: f64,
    sphere: [f32; 4],
    eye: Option<Eye>,
    first: usize,
    /// The cells are not those that were chosen from.
    changed: bool,
    /// Nobody has chosen from it yet.
    fresh: bool,

    /// Places that nobody has, the lowest first, and those that were given up in the last frame. The ray scene has to see
    /// them empty for a frame. It would take the next copy there for the one that has gone.
    free: BinaryHeap<Reverse<u32>>,
    left: Vec<u32>,
    /// The first place after all that someone has or had in the last frame.
    end: u32,
    used: usize,
    /// Cells that have come in or gone.
    turned: Vec<u32>,
    /// Copies that may not be where their cell is.
    moved: Vec<u32>,
    /// Copies that there are no more, and their places.
    gone: Vec<[u32; 2]>,
}

/// Where someone has written to an array, as the first and the one after the last.
pub type Range = [u32; 2];

/// What an array has for all copies, and for those that are in at their places.
pub struct Values<'a, T> {
    pub all: &'a [T],
    pub inside: &'a mut [T],
    /// None: anything can have changed.
    pub written: Option<&'a [Range]>,
}

pub struct Taken {
    /// The places from here on are free.
    pub end: u32,
    pub used: usize,
    pub come: usize,
    /// Which places have another copy or other values, and which copies have another number.
    pub places: Vec<Range>,
    pub numbers: Vec<Range>,
}

/// The ball around a copy. None: it has no size, or is nowhere.
fn ball(m: &Matrix, [x, y, z, radius]: [f32; 4]) -> Option<([f32; 3], f32)> {
    let center = std::array::from_fn(|k| m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k]);
    let long = |c: usize| m[c] * m[c] + m[c + 1] * m[c + 1] + m[c + 2] * m[c + 2];
    let radius = radius * long(0).max(long(4)).max(long(8)).sqrt();
    (radius > 0.0 && radius.is_finite() && center.iter().all(|c: &f32| c.is_finite())).then_some((center, radius))
}

/// The finest grid that does not have too few copies in its cells.
fn grid(matrices: &[Matrix], sphere: [f32; 4]) -> Grid {
    let centers = || matrices.iter().filter_map(|m| ball(m, sphere)).map(|(center, _)| center);
    let (mut low, mut high, mut count) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3], 0);
    for c in centers() {
        count += 1;
        for k in 0..3 {
            low[k] = low[k].min(c[k]);
            high[k] = high[k].max(c[k]);
        }
    }
    let side = (0..3).map(|k| high[k] - low[k]).fold(0.0, f32::max);
    if !(side > 0.0 && side.is_finite()) {
        return Grid { from: if count > 0 { low } else { [0.0; 3] }, step: 1.0 };
    }
    let mut steps = (2 * count / FULL).next_power_of_two().clamp(1, STEPS);
    let mut step = side * 1.0001 / steps as f32;
    let finest = Grid { from: low, step };
    let mut filled = vec![0u64; steps.pow(3).div_ceil(64)];
    for c in centers() {
        let [x, y, z] = finest.key(c).map(|v| (v.max(0) as usize).min(steps - 1));
        let bit = (z * steps + y) * steps + x;
        filled[bit / 64] |= 1 << (bit % 64);
    }
    while filled.iter().map(|w| w.count_ones() as usize).sum::<usize>() * FULL > count && steps > 1 {
        let half = steps / 2;
        let mut next = vec![0u64; half.pow(3).div_ceil(64)];
        for (i, &word) in filled.iter().enumerate() {
            let mut left = word;
            while left != 0 {
                let bit = 64 * i + left.trailing_zeros() as usize;
                left &= left - 1;
                let (x, y, z) = (bit % steps / 2, bit / steps % steps / 2, bit / (steps * steps) / 2);
                let up = (z * half + y) * half + x;
                next[up / 64] |= 1 << (up % 64);
            }
        }
        (filled, steps, step) = (next, half, 2.0 * step);
    }
    Grid { from: low, step }
}

/// Puts numbers in order and joins those that are not far from each other. Few ranges with something in between that has
/// not changed cost less than many without.
fn ranges(mut numbers: Vec<u32>, mut gap: u32) -> Vec<Range> {
    numbers.sort_unstable();
    let mut found: Vec<Range> = Vec::new();
    for i in numbers {
        match found.last_mut() {
            Some([_, end]) if i <= end.saturating_add(gap) => *end = (*end).max(i + 1),
            _ => found.push([i, i + 1]),
        }
    }
    while found.len() > RANGES {
        gap = 4 * gap + 1;
        let mut joined: Vec<Range> = Vec::new();
        for [start, end] in found {
            match joined.last_mut() {
                Some(last) if start <= last[1].saturating_add(gap) => last[1] = end,
                _ => joined.push([start, end]),
            }
        }
        found = joined;
    }
    found
}

impl Crowd {
    pub fn new() -> Self {
        Self { fresh: true, ..Default::default() }
    }

    /// Where the copies are now. `written` says which of them can be elsewhere than at the last look.
    pub fn look(&mut self, matrices: &[Matrix], sphere: [f32; 4], written: Option<&[Range]>) {
        let (before, count) = (self.copies.len(), matrices.len());
        // Their largest copy may have gone or have become smaller.
        let mut open = Vec::new();
        for i in count..before {
            open.push(self.copies[i].cell);
            self.unlink(i);
            let place = self.copies[i].place;
            if place != NONE {
                self.gone.push([i as u32, place]);
            }
        }
        self.copies.resize(count, NOWHERE);
        let all = written.is_none() || self.sphere != sphere || self.grid.is_none();
        self.sphere = sphere;
        if all {
            self.changed = true;
            for cell in &mut self.cells {
                cell.reach = 0.0;
            }
        }
        if all {
            self.link(matrices, 0, count, None);
        } else {
            for &[start, end] in written.unwrap_or_default() {
                self.link(matrices, start as usize, (end as usize).min(before), Some(&mut open));
            }
            self.link(matrices, before.min(count), count, None);
            open.sort_unstable();
            open.dedup();
            for cell in open {
                let Some(cell) = self.cells.get_mut(cell as usize) else { continue };
                cell.reach = cell.copies.iter().filter_map(|&i| ball(&matrices[i as usize], sphere)).fold(0.0, |most, (_, r)| most.max(r));
            }
        }
        // They have spread out or come together since the grid was made.
        let density = self.density();
        if self.grid.is_none() && self.sorted > 0 || density > 4.0 * self.density || 4.0 * density < self.density {
            self.sort(matrices);
        }
    }

    fn density(&self) -> f64 {
        self.sorted as f64 / (self.cells.len() - self.spare.len()).max(1) as f64
    }

    /// Makes another grid for all copies. Those that are in stay in, as long as most of their new cell is.
    fn sort(&mut self, matrices: &[Matrix]) {
        self.grid = Some(grid(matrices, self.sphere));
        self.cells.clear();
        self.spare.clear();
        self.by_key.clear();
        self.turned.clear();
        self.sorted = 0;
        for copy in &mut self.copies {
            copy.cell = NONE;
        }
        self.link(matrices, 0, matrices.len(), None);
        for cell in &mut self.cells {
            let inside = cell.copies.iter().filter(|&&i| self.copies[i as usize].place != NONE).count();
            cell.inside = 2 * inside > cell.copies.len();
            cell.wanted = cell.inside;
            if inside != if cell.inside { cell.copies.len() } else { 0 } {
                self.moved.extend(&cell.copies);
            }
        }
        self.density = self.density();
        self.changed = true;
    }

    /// Puts copies into their cells. `open` gets the cells whose largest copy may be another one.
    fn link(&mut self, matrices: &[Matrix], start: usize, end: usize, mut open: Option<&mut Vec<u32>>) {
        let mut reopen = |cell: u32| {
            if let Some(open) = &mut open {
                open.push(cell);
            }
        };
        // Copies often come cell by cell.
        let mut last = NONE;
        for (i, m) in matrices.iter().enumerate().take(end).skip(start) {
            let old = self.copies[i].cell;
            let Some((center, radius)) = ball(m, self.sphere) else {
                if old != NONE {
                    reopen(old);
                    self.unlink(i);
                    self.moved.push(i as u32);
                }
                continue;
            };
            // Without a grid all are together until the first one is made.
            let key = self.grid.map_or([0; 3], |grid| grid.key(center));
            let is = |cells: &[Cell], cell: u32| cell != NONE && cells[cell as usize].key == key;
            if is(&self.cells, old) {
                let reach = &mut self.cells[old as usize].reach;
                if radius < *reach {
                    reopen(old);
                } else if radius > *reach {
                    *reach = radius;
                    self.changed = true;
                }
                continue;
            }
            if old != NONE {
                reopen(old);
                self.unlink(i);
            }
            if !is(&self.cells, last) {
                last = self.cell(key);
            }
            let cell = &mut self.cells[last as usize];
            cell.reach = cell.reach.max(radius);
            let copy = &mut self.copies[i];
            (copy.cell, copy.at) = (last, cell.copies.len() as u32);
            cell.copies.push(i as u32);
            self.sorted += 1;
            self.changed = true;
            if cell.inside != (copy.place != NONE) {
                self.moved.push(i as u32);
            }
        }
    }

    fn cell(&mut self, key: Key) -> u32 {
        *self.by_key.entry(key).or_insert_with(|| {
            let cell = Cell { key, ..Default::default() };
            if let Some(i) = self.spare.pop() {
                self.cells[i as usize] = cell;
                return i;
            }
            self.cells.push(cell);
            self.cells.len() as u32 - 1
        })
    }

    fn unlink(&mut self, i: usize) {
        let Home { cell: id, at, .. } = self.copies[i];
        if id == NONE {
            return;
        }
        let cell = &mut self.cells[id as usize];
        cell.copies.swap_remove(at as usize);
        if let Some(&other) = cell.copies.get(at as usize) {
            self.copies[other as usize].at = at;
        }
        self.copies[i].cell = NONE;
        self.sorted -= 1;
        self.changed = true;
        if cell.copies.is_empty() {
            (cell.reach, cell.looks, cell.wanted, cell.inside) = (0.0, 0, false, false);
            self.by_key.remove(&cell.key);
            // No place of a grid has this key.
            cell.key = [i32::MIN; 3];
            self.spare.push(id);
        }
    }

    /// Finds how large the cells look. `first` is the number of the first one.
    fn measure(&mut self, eye: Eye, first: usize) {
        let Some(Grid { from, step }) = self.grid else { return };
        let long = eye.scale.into_iter().fold(0.0, f64::max);
        for (i, cell) in self.cells.iter_mut().enumerate() {
            let square: f64 = (0..3)
                .map(|k| {
                    let low = f64::from(from[k]) + f64::from(cell.key[k]) * f64::from(step);
                    ((low - eye.at[k]).max(eye.at[k] - low - f64::from(step)).max(0.0) * eye.scale[k]).powi(2)
                })
                .sum();
            let looks = f64::from(cell.reach) * long / square.sqrt();
            // Where the camera is in there, or nowhere.
            let looks = if looks.is_nan() { 0.0 } else { looks.min(f32::MAX.into()) as f32 };
            cell.looks = u64::from(looks.to_bits()) << 32 | (first + i) as u64;
        }
        self.eye = Some(eye);
        self.first = first;
        self.changed = false;
    }

    /// Whether `take` has something to do even if nobody has written to an array.
    pub fn waits(&self) -> bool {
        !(self.turned.is_empty() && self.moved.is_empty() && self.gone.is_empty() && self.left.is_empty())
    }

    /// Hands out and takes back places, and brings the arrays of those that are in up to date. No more than `most` come in.
    pub fn take(
        &mut self,
        mut matrices: Values<Matrix>,
        mut tints: Option<Values<Tint>>,
        copies: &mut [u32],
        mut numbers: Option<&mut [u32]>,
        most: usize,
    ) -> Taken {
        let (mut places, mut renumbered, mut late) = (Vec::new(), Vec::new(), Vec::new());
        let mut come = 0;
        self.free.extend(self.left.drain(..).map(Reverse));
        let end = copies[..self.end as usize].iter().rposition(|&copy| copy != NONE).map_or(0, |last| last as u32 + 1);
        if end < self.end {
            self.end = end;
            self.free.retain(|place| place.0 < end);
        }
        let mut leave = |place: u32, left: &mut Vec<u32>| {
            matrices.inside[place as usize] = [0.0; 16];
            copies[place as usize] = NONE;
            places.push(place);
            left.push(place);
        };
        for [i, place] in std::mem::take(&mut self.gone) {
            leave(place, &mut self.left);
            self.used -= 1;
            renumbered.push(i);
            if let Some(numbers) = &mut numbers {
                numbers[i as usize] = number_outside(i as usize);
            }
        }
        let mut coming = Vec::new();
        let turned = std::mem::take(&mut self.turned);
        let moved = std::mem::take(&mut self.moved);
        let of_cells = turned.iter().flat_map(|&cell| self.cells[cell as usize].copies.iter().copied());
        for i in of_cells.chain(moved) {
            // It may have moved before there were fewer of them.
            let Some(copy) = self.copies.get_mut(i as usize) else { continue };
            let inside = copy.cell != NONE && self.cells[copy.cell as usize].inside;
            if inside && copy.place == NONE {
                coming.push(i);
            } else if !inside && copy.place != NONE {
                leave(copy.place, &mut self.left);
                copy.place = NONE;
                self.used -= 1;
                renumbered.push(i);
                if let Some(numbers) = &mut numbers {
                    numbers[i as usize] = number_outside(i as usize);
                }
            }
        }
        for i in coming {
            let copy = &mut self.copies[i as usize];
            if copy.place != NONE {
                continue;
            }
            let place = if come == most {
                None
            } else if let Some(Reverse(place)) = self.free.pop() {
                Some(place)
            } else if (self.end as usize) < copies.len() {
                self.end += 1;
                Some(self.end - 1)
            } else {
                None
            };
            let Some(place) = place else {
                late.push(i);
                continue;
            };
            come += 1;
            copy.place = place;
            copies[place as usize] = i;
            matrices.inside[place as usize] = matrices.all[i as usize];
            if let Some(tints) = &mut tints {
                tints.inside[place as usize] = tints.all[i as usize];
            }
            if let Some(numbers) = &mut numbers {
                numbers[i as usize] = place;
            }
            places.push(place);
            renumbered.push(i);
        }
        self.used += come;
        self.moved = late;
        let mut everywhere = self.follow(&mut matrices, copies, &mut places);
        if let Some(tints) = &mut tints {
            everywhere |= self.follow(tints, copies, &mut places);
        }
        // Every fourth number costs as much as all of them.
        let all = numbers.map_or(self.copies.len(), |numbers| numbers.len());
        let most_of = |numbers: &[u32], count: usize| 4 * numbers.len() > count;
        Taken {
            end: self.end,
            used: self.used,
            come,
            places: if everywhere || most_of(&places, self.end as usize) { vec![[0, self.end]] } else { ranges(places, 16) },
            numbers: if most_of(&renumbered, all) { vec![[0, all as u32]] } else { ranges(renumbered, 1024) },
        }
    }

    /// Copies what was written of those that are in. True: anywhere.
    fn follow<T: Copy>(&self, values: &mut Values<T>, copies: &[u32], places: &mut Vec<u32>) -> bool {
        let Some(written) = values.written else {
            for (&copy, to) in copies[..self.end as usize].iter().zip(values.inside.iter_mut()) {
                if copy != NONE {
                    *to = values.all[copy as usize];
                }
            }
            return true;
        };
        for &[start, end] in written {
            for i in start as usize..(end as usize).min(self.copies.len()) {
                let place = self.copies[i].place;
                if place != NONE {
                    values.inside[place as usize] = values.all[i];
                    places.push(place);
                }
            }
        }
        false
    }
}

/// The highest bits of a size: 64 bins for every doubling.
const BIN: u32 = 32 + 17;

/// How large a cell has to look so that there is `room` for it and for all that look larger.
fn bound(crowds: &[&mut Crowd], bins: &[usize], room: usize) -> u64 {
    let (mut fits, mut bin) = (0, bins.len());
    while bin > 0 && fits + bins[bin - 1] <= room {
        bin -= 1;
        fits += bins[bin];
    }
    if bin == 0 {
        return 0;
    }
    // From here on one after the other. From far away many look alike.
    let cells = crowds.iter().flat_map(|c| &c.cells).filter(|cell| (cell.looks >> BIN) as usize == bin - 1);
    let mut last: Vec<_> = cells.map(|cell| (cell.looks, cell.copies.len())).collect();
    last.sort_unstable();
    let mut least = (bin as u64) << BIN;
    while let Some((looks, count)) = last.pop() {
        fits += count;
        if fits > room {
            break;
        }
        least = looks;
    }
    least
}

/// All crowds of a thread.
#[derive(Default)]
pub struct Crowds {
    last: u32,
    crowds: HashMap<u32, Crowd, BuildHasherDefault<Mix>>,
}

impl Crowds {
    pub fn add(&mut self) -> u32 {
        self.last += 1;
        self.crowds.insert(self.last, Crowd::new());
        self.last
    }

    pub fn get(&mut self, id: u32) -> Option<&mut Crowd> {
        self.crowds.get_mut(&id)
    }

    pub fn remove(&mut self, id: u32) {
        self.crowds.remove(&id);
    }

    /// Finds the cells of these crowds for which there is room, together for `room` copies, and has some of the others go and
    /// some of them come. Returns how many copies are to be in when it is done.
    pub fn choose(&mut self, views: &[(u32, Eye)], room: usize) -> usize {
        let mut crowds: Vec<&mut Crowd> = Vec::with_capacity(views.len());
        let mut cells = 0;
        // Each is there once.
        let mut found: HashMap<u32, &mut Crowd, BuildHasherDefault<Mix>> = self.crowds.iter_mut().map(|(&id, crowd)| (id, crowd)).collect();
        for &(id, eye) in views {
            let Some(crowd) = found.remove(&id) else { continue };
            if crowd.changed || crowd.eye != Some(eye) || crowd.first != cells {
                crowd.measure(eye, cells);
            }
            cells += crowd.cells.len();
            crowds.push(crowd);
        }
        let mut bins = vec![0usize; (u64::from(f32::MAX.to_bits()) << 32 >> BIN) as usize + 1];
        for cell in crowds.iter().flat_map(|c| &c.cells) {
            bins[(cell.looks >> BIN) as usize] += cell.copies.len();
        }
        let (least, enter) = (bound(&crowds, &bins, room), bound(&crowds, &bins, room - room / SPARE));
        let (mut wanted, mut inside) = (0, 0);
        let (mut come, mut go) = (Vec::new(), Vec::new());
        let (mut comes, mut goes) = (0, 0);
        for (n, crowd) in crowds.iter_mut().enumerate() {
            for (i, cell) in crowd.cells.iter_mut().enumerate() {
                let count = cell.copies.len();
                cell.wanted = count > 0 && (cell.looks >= enter || cell.wanted && cell.looks >= least);
                wanted += if cell.wanted { count } else { 0 };
                if cell.inside {
                    inside += count;
                }
                if cell.wanted == cell.inside {
                    continue;
                }
                let (list, sum) = if cell.wanted { (&mut come, &mut comes) } else { (&mut go, &mut goes) };
                list.push((cell.looks, n, i));
                *sum += count;
            }
        }
        go.sort_unstable();
        come.sort_unstable_by(|a, b| b.cmp(a));
        for (list, all) in [(go, goes), (come, comes)] {
            let mut left = PACE.max(all / 32);
            for (_, n, i) in list {
                let Crowd { cells, turned, fresh, .. } = &mut *crowds[n];
                let cell = &mut cells[i];
                let count = cell.copies.len();
                // Those for which there is no room any more go at once.
                if !*fresh && (cell.wanted || inside <= room) {
                    if left == 0 {
                        continue;
                    }
                    left = left.saturating_sub(count);
                }
                if cell.wanted {
                    if inside + count > room {
                        continue;
                    }
                    inside += count;
                } else {
                    inside -= count;
                }
                cell.inside = cell.wanted;
                turned.push(i as u32);
            }
        }
        for crowd in crowds {
            crowd.fresh = false;
        }
        wanted
    }
}

thread_local!(static CROWDS: RefCell<Crowds> = RefCell::default());

pub fn with<R>(f: impl FnOnce(&mut Crowds) -> R) -> R {
    CROWDS.with_borrow_mut(f)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Random(u64);
    impl Random {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            self.0 >> 33
        }
        fn upto(&mut self, n: usize) -> usize {
            self.next() as usize % n
        }
        fn unit(&mut self) -> f32 {
            self.next() as f32 / 0x8000_0000u32 as f32
        }
    }

    const BALL: [f32; 4] = [0.0, 1.0, 0.0, 1.5];

    fn at(x: f32, y: f32, z: f32, size: f32) -> Matrix {
        [size, 0., 0., 0., 0., size, 0., 0., 0., 0., size, 0., x, y, z, 1.]
    }

    /// A mesh with everything that the page keeps of it.
    struct Mesh {
        id: u32,
        crowd: Crowds,
        matrices: Vec<Matrix>,
        tints: Vec<Tint>,
        near: Vec<Matrix>,
        near_tints: Vec<Tint>,
        copies: Vec<u32>,
        numbers: Vec<u32>,
        used: usize,
    }

    impl Mesh {
        fn new(matrices: Vec<Matrix>, room: usize) -> Self {
            let n = matrices.len();
            let mut crowd = Crowds::default();
            Mesh {
                id: crowd.add(),
                crowd,
                tints: (0..n).map(|i| [i as f32, 1.0, 2.0]).collect(),
                matrices,
                near: vec![[0.0; 16]; room],
                near_tints: vec![[0.0; 3]; room],
                copies: vec![NONE; room],
                numbers: (0..n).map(number_outside).collect(),
                used: 0,
            }
        }

        fn crowd(&mut self) -> &mut Crowd {
            self.crowd.get(self.id).unwrap()
        }

        /// One frame with the first `count` copies, and what has to be true after each. Returns how many have come or gone.
        fn frame(&mut self, count: usize, eye: [f64; 3], room: usize, written: Option<&[Range]>) -> usize {
            let (near, numbers, copies) = (self.near.clone(), self.numbers.clone(), self.copies.clone());
            let Self { id, crowd, .. } = self;
            crowd.get(*id).unwrap().look(&self.matrices[..count], BALL, written);
            crowd.choose(&[(*id, Eye { at: eye, scale: [1.0; 3] })], room);
            let taken = crowd.get(*id).unwrap().take(
                Values { all: &self.matrices, inside: &mut self.near, written },
                Some(Values { all: &self.tints, inside: &mut self.near_tints, written }),
                &mut self.copies,
                Some(&mut self.numbers),
                room - self.used,
            );
            self.used = taken.used;
            assert_eq!(self.copies.iter().filter(|&&c| c != NONE).count(), taken.used);
            assert!(taken.used <= room);
            for (place, &copy) in self.copies.iter().enumerate() {
                if copy == NONE {
                    assert_eq!(self.near[place], [0.0; 16]);
                    continue;
                }
                assert!((copy as usize) < count && place < taken.end as usize);
                assert_eq!(self.numbers[copy as usize], place as u32);
                assert_eq!(self.near[place], self.matrices[copy as usize]);
                assert_eq!(self.near_tints[place], self.tints[copy as usize]);
                assert!(copies[place] == copy || copies[place] == NONE, "a place changes hands without a frame between");
            }
            let outside = (0..count).filter(|&i| self.numbers[i] == number_outside(i)).count();
            assert_eq!(outside + taken.used, count);
            let told = |ranges: &[Range], i: usize| ranges.iter().any(|&[start, end]| start as usize <= i && i < end as usize);
            assert!(taken.places.len() <= RANGES && taken.numbers.len() <= RANGES);
            assert!((0..near.len()).all(|i| near[i] == self.near[i] || told(&taken.places, i)));
            assert!((0..numbers.len()).all(|i| numbers[i] == self.numbers[i] || told(&taken.numbers, i)));
            copies.iter().zip(&self.copies).filter(|(a, b)| a != b).count()
        }

        fn settle(&mut self, count: usize, eye: [f64; 3], room: usize) {
            for _ in 0..200 {
                if self.frame(count, eye, room, Some(&[])) == 0 && self.frame(count, eye, room, Some(&[])) == 0 {
                    return;
                }
            }
            panic!("it goes on and on");
        }

        /// Each cell with whether it is in, how large it looks by all of its copies, and how many it has.
        fn cells(&mut self, count: usize, eye: [f64; 3]) -> Vec<(bool, f32, usize)> {
            let matrices = self.matrices.clone();
            let crowd = self.crowd();
            let grid = crowd.grid.unwrap();
            let mut all: HashMap<Key, (bool, f32, usize)> = HashMap::new();
            for (i, m) in matrices[..count].iter().enumerate() {
                let Some((center, radius)) = ball(m, BALL) else { continue };
                let inside = crowd.copies[i].place != NONE;
                let cell = all.entry(grid.key(center)).or_insert((inside, 0.0, 0));
                assert_eq!(cell.0, inside, "a cell is in as a whole");
                *cell = (inside, cell.1.max(radius), cell.2 + 1);
            }
            all.into_iter()
                .map(|(key, (inside, reach, n))| {
                    let far: f64 = (0..3)
                        .map(|k| {
                            let low = f64::from(grid.from[k]) + f64::from(key[k]) * f64::from(grid.step);
                            (low - eye[k]).max(eye[k] - low - f64::from(grid.step)).max(0.0).powi(2)
                        })
                        .sum();
                    (inside, (f64::from(reach) / far.sqrt()).min(f32::MAX.into()) as f32, n)
                })
                .collect()
        }
    }

    fn field(n: usize, side: f32, random: &mut Random) -> Vec<Matrix> {
        (0..n).map(|_| at(side * random.unit(), 4.0 * random.unit(), side * random.unit(), 0.5 + random.unit())).collect()
    }

    #[test]
    fn those_that_look_largest_are_in() {
        let mut random = Random(5);
        let (n, room) = (60_000, 20_000);
        let mut mesh = Mesh::new(field(n, 1000.0, &mut random), room);
        // The first time all come at once.
        assert!(mesh.frame(n, [500.0, 2.0, 500.0], room, None) > room * 9 / 10);
        for eye in [[500.0, 2.0, 500.0], [900.0, 2.0, 100.0], [-3000.0, 400.0, 500.0], [500.0, 1e6, 500.0]] {
            mesh.settle(n, eye, room);
            let cells = mesh.cells(n, eye);
            assert!((100..600).contains(&cells.len()), "{} cells", cells.len());
            let smallest = cells.iter().filter(|c| c.0).map(|c| c.1).fold(f32::INFINITY, f32::min);
            let largest = cells.iter().filter(|c| !c.0).map(|c| c.1).fold(0.0, f32::max);
            assert!(largest < 1.1 * smallest, "{largest} stays out and {smallest} is in");
            assert!(mesh.used > room * 9 / 10, "{} in", mesh.used);
        }
    }

    #[test]
    fn nothing_comes_or_goes_while_the_camera_only_trembles() {
        let mut random = Random(6);
        let (n, room) = (60_000, 20_000);
        let mut mesh = Mesh::new(field(n, 1000.0, &mut random), room);
        mesh.settle(n, [500.0, 2.0, 500.0], room);
        let mut changed = 0;
        for i in 0..100 {
            changed += mesh.frame(n, [500.0 + 0.5 * f64::from(i).sin(), 2.0, 500.0], room, Some(&[]));
        }
        assert!(changed < 2000, "{changed}");
        // It keeps to its pace when the camera is suddenly somewhere else.
        let most = (0..20).map(|_| mesh.frame(n, [0.0, 2.0, 0.0], room, Some(&[]))).max().unwrap();
        assert!(most > 0 && most < 3 * PACE, "{most}");
    }

    #[test]
    fn all_are_in_when_there_is_room() {
        let mut random = Random(7);
        let mut mesh = Mesh::new(field(5000, 100.0, &mut random), 6000);
        mesh.matrices[17] = [0.0; 16];
        mesh.frame(5000, [0.0; 3], 6000, None);
        assert_eq!(mesh.used, 4999);
        // Fewer and more again.
        mesh.frame(3000, [0.0; 3], 6000, Some(&[]));
        assert_eq!(mesh.used, 2999);
        mesh.settle(5000, [0.0; 3], 6000);
        assert_eq!(mesh.used, 4999);
        // They are gone, and one frame later their places are too.
        mesh.frame(0, [0.0; 3], 6000, Some(&[]));
        assert!(mesh.crowd().waits() && mesh.crowd().end >= 4999);
        mesh.frame(0, [0.0; 3], 6000, Some(&[]));
        assert!(!mesh.crowd().waits() && mesh.crowd().end == 0 && mesh.crowd().free.is_empty());
        mesh.settle(5000, [0.0; 3], 6000);
        assert_eq!((mesh.used, mesh.crowd().end), (4999, 4999));
    }

    #[test]
    fn whatever_happens_the_arrays_are_right() {
        let mut random = Random(8);
        let (n, room) = (20_000, 6000);
        let mut mesh = Mesh::new(field(n, 500.0, &mut random), room);
        let (mut count, mut eye) = (n, [250.0, 2.0, 250.0]);
        mesh.frame(count, eye, room, None);
        for step in 0..400 {
            let mut written = Vec::new();
            for _ in 0..random.upto(30) {
                let start = random.upto(n);
                let end = (start + 1 + random.upto(if step % 50 == 0 { 3000 } else { 20 })).min(n);
                for i in start..end {
                    let size = [0.0, 0.2, 1.0, 1.0, 1.0, 3.0][random.upto(6)];
                    let far = if random.upto(40) == 0 { 20.0 } else { 1.0 };
                    mesh.matrices[i] = at(far * 500.0 * random.unit(), 0.0, 500.0 * random.unit(), size);
                    mesh.tints[i] = [random.unit(); 3];
                }
                written.push([start as u32, end as u32]);
            }
            if step % 7 == 0 {
                count = n - random.upto(n / 2);
            }
            eye[0] += 3.0;
            // Nobody has told of the copies that were not drawn, but they come as new ones.
            mesh.frame(count, eye, room, if step % 31 == 0 { None } else { Some(&written) });
        }
        mesh.settle(count, eye, room);
        // Each cell knows its largest copy, also after that one has left.
        let expected: Vec<f32> = mesh.cells(count, eye).iter().map(|c| c.1).collect();
        let mut found: Vec<f32> = mesh.crowd().cells.iter().filter(|c| !c.copies.is_empty()).map(|c| f32::from_bits((c.looks >> 32) as u32)).collect();
        let mut expected = expected;
        expected.sort_by(f32::total_cmp);
        found.sort_by(f32::total_cmp);
        assert_eq!(expected.len(), found.len());
        for (a, b) in expected.iter().zip(&found) {
            assert!(a == b || (a - b).abs() < 1e-3 * a, "{a} {b}");
        }
    }

    #[test]
    fn a_grid_follows_the_copies_that_spread_out() {
        let mut random = Random(9);
        let n = 30_000;
        let mut mesh = Mesh::new(vec![at(0.0, 0.0, 0.0, 1.0); n], 10_000);
        mesh.frame(n, [0.0; 3], 10_000, None);
        assert_eq!(mesh.crowd().cells.len(), 1);
        // One cell has no room, so none of them is in.
        assert_eq!(mesh.used, 0);
        mesh.matrices = field(n, 1000.0, &mut random);
        mesh.frame(n, [500.0, 0.0, 500.0], 10_000, None);
        let cells = mesh.crowd().cells.len();
        assert!((50..400).contains(&cells), "{cells}");
        mesh.settle(n, [500.0, 0.0, 500.0], 10_000);
        assert!(mesh.used > 9000);
    }

    #[test]
    fn crowds_share_the_room() {
        let mut random = Random(10);
        let mut crowds = Crowds::default();
        let (near, far) = (field(20_000, 200.0, &mut random), field(20_000, 200.0, &mut random));
        let (a, b) = (crowds.add(), crowds.add());
        crowds.get(a).unwrap().look(&near, BALL, None);
        crowds.get(b).unwrap().look(&far, BALL, None);
        let eye = |x: f64| Eye { at: [x, 0.0, 100.0], scale: [1.0; 3] };
        let views = [(a, eye(100.0)), (b, eye(5000.0))];
        let wanted = crowds.choose(&views, 25_000);
        assert!(wanted > 20_000 && wanted <= 25_000);
        let inside = |c: &Crowd| c.cells.iter().filter(|c| c.inside).map(|c| c.copies.len()).sum::<usize>();
        assert_eq!(inside(crowds.get(a).unwrap()), 20_000);
        assert!(inside(crowds.get(b).unwrap()) < 5000);
        // Something else needs the room.
        crowds.choose(&views, 1000);
        assert!(inside(crowds.get(a).unwrap()) + inside(crowds.get(b).unwrap()) <= 1000);
    }

    #[test]
    fn ranges_are_few_and_have_everything() {
        assert_eq!(ranges(vec![7, 3, 4, 9, 40], 1), [[3, 5], [7, 10], [40, 41]]);
        let numbers: Vec<u32> = (0..50_000).map(|i| i * 37).collect();
        let found = ranges(numbers.clone(), 0);
        assert!(found.len() <= RANGES);
        assert!(numbers.iter().all(|&i| found.iter().any(|&[a, b]| a <= i && i < b)));
    }
}

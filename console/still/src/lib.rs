//! Chooses what to draw of a prepared scene (docs/PREPARE.md), for renderers in
//! Rust that draw ranges of an index buffer. It draws nothing itself and knows
//! neither the scene nor the device: `pack.py` wrote the file, the renderer
//! brings the camera and what it can afford, and gets ranges back.
//!
//! ```text
//! let still = Still::read(&bytes)?;          // blocks, runs, groups, squares
//! let mut eye = still.eye();                 // what changes from frame to frame
//! still.stand(&mut eye, camera.eye);         // how fine everything has to be from here
//! still.choose(&eye, &view, &mut choice);    // for the view, and again for a mirror
//! for d in &choice.draws { /* block, first index, count */ }
//! ```
#![forbid(unsafe_code)]

pub type Vec3 = [f32; 3];

const MAGIC: [u8; 4] = *b"STL1";
/// No group.
const NONE: u32 = u32::MAX;
/// A run of which something right over it hides so much, of 255, is `buried`.
const BURIED: u8 = 192;

/// Vertices with one origin, and the indices that count from their first.
#[derive(Clone, Debug)]
pub struct Block {
    pub origin: Vec3,
    /// Metres of a position's step.
    pub unit: f32,
    /// A number in `Still::materials`.
    pub material: u32,
    /// The file it is in, and bytes to its vertices and indices there.
    pub part: u32,
    pub vertices: u32,
    pub indices: u32,
    pub count: u32,
}
#[derive(Clone, Debug)]
struct Run {
    /// The group that made it and the one that replaces it.
    made: u32,
    into: u32,
    block: u32,
    material: u32,
    first: u32,
    count: u32,
    center: Vec3,
    half: Vec3,
    under: u8,
}
/// The box around what a group replaces, and its error in metres.
#[derive(Clone, Debug)]
struct Group {
    low: Vec3,
    high: Vec3,
    error: f32,
}

/// A prepared scene, without its vertices and indices.
pub struct Still {
    pub materials: Vec<String>,
    pub blocks: Vec<Block>,
    /// Bytes of a vertex.
    pub stride: u32,
    /// Bytes of each file with vertices and indices.
    pub parts: Vec<u32>,
    /// The error that this share was cut for, in radians.
    pub radians: f32,
    /// By block, those of a block that belong together one after the other.
    runs: Vec<Run>,
    groups: Vec<Group>,
    /// Pairs of groups: what the second replaces was made by the first.
    links: Vec<[u32; 2]>,
    /// From the scene to the ground of the world, x and z.
    ground: [[f32; 4]; 2],
    square: f32,
    from: [f32; 2],
    size: [u32; 2],
    /// The row of each square, from 1 on.
    table: Vec<u32>,
    /// A bit for each run in each row: it can be seen from there.
    seen: Vec<u32>,
}

/// What is known from one place.
#[derive(Default)]
pub struct Eye {
    at: Vec3,
    /// The square of the angle under which a group's error is seen, or that of
    /// one it stands on.
    error: Vec<f32>,
    row: Option<usize>,
}
impl Eye {
    pub fn at(&self) -> Vec3 {
        self.at
    }
    /// Whether it is known from here what can be seen.
    pub fn known(&self) -> bool {
        self.row.is_some()
    }
}

/// A picture to choose for.
pub struct View<'a> {
    /// Its edges: `x a + y b + z c + d` is at least 0 for what is inside.
    pub planes: &'a [[f32; 4]],
    /// The error that may show, in radians.
    pub radians: f32,
    /// Triangles. Where there are more, a larger error may show.
    pub budget: u32,
    /// Materials that this picture does without, by their numbers. May be shorter.
    pub without: &'a [bool],
}

/// Indices of a block to draw.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Draw {
    pub block: u32,
    pub first: u32,
    pub count: u32,
    /// Square of the distance to the nearest of it.
    pub near: f32,
    /// Something right over it hides the most of it. A GPU that shades what it
    /// does not show had better draw these last.
    pub buried: bool,
}
#[derive(Default)]
pub struct Choice {
    /// By material, then by block.
    pub draws: Vec<Draw>,
    pub triangles: u32,
    /// The error that shows now. It grows at once when the budget asks for it
    /// and shrinks slowly, so that a picture that is right at its budget rests.
    pub radians: f32,
    found: Vec<(u32, f32, f32, f32)>,
}

/// Steps of the error to try: sixteen for twice as much.
const STEP: u32 = 1 << 20;
/// The first step that is at least this square of an angle.
fn step(v: f32) -> usize {
    (v.to_bits().saturating_add(STEP - 1) / STEP) as usize
}
fn at(step: usize) -> f32 {
    f32::from_bits((step as u32).min(f32::INFINITY.to_bits() / STEP) * STEP)
}
const STEPS: usize = (f32::INFINITY.to_bits() / STEP) as usize + 1;

impl Still {
    pub fn read(bytes: &[u8]) -> Result<Self, String> {
        let mut r = Reader(bytes);
        if r.take(4)? != MAGIC {
            return Err("not a prepared scene of this version".into());
        }
        let [stride, radians] = [r.word()?, r.word()?];
        let count = r.list(1, 1)?;
        let mut materials = Vec::new();
        for _ in 0..count {
            let n = r.word()? as usize;
            let text = r.take(n.next_multiple_of(4))?.get(..n).ok_or("short")?;
            materials.push(String::from_utf8(text.to_vec()).map_err(|e| e.to_string())?);
        }
        let count = r.list(4, 1)?;
        let parts = (0..count).map(|_| r.word()).collect::<Result<_, _>>()?;
        let count = r.list(36, 1)?;
        let mut blocks = Vec::with_capacity(count);
        for _ in 0..count {
            blocks.push(Block { origin: r.vec3()?, unit: r.float()?, material: r.word()?, part: r.word()?, vertices: r.word()?, indices: r.word()?, count: r.word()? });
        }
        let count = r.list(48, 1)?;
        let mut runs = Vec::with_capacity(count);
        for _ in 0..count {
            let [made, into, block, first, many] = [r.word()?, r.word()?, r.word()?, r.word()?, r.word()?];
            let material = blocks.get(block as usize).ok_or("a run in no block")?.material;
            runs.push(Run { made, into, block, material, first, count: many, center: r.vec3()?, half: r.vec3()?, under: r.word()? as u8 });
        }
        let count = r.list(28, 0)?;
        let mut groups = Vec::with_capacity(count);
        for _ in 0..count {
            groups.push(Group { low: r.vec3()?, high: r.vec3()?, error: r.float()? });
        }
        let count = r.list(8, 0)?;
        let mut links = Vec::with_capacity(count);
        for _ in 0..count {
            links.push([r.word()?, r.word()?]);
        }
        let mut ground = [[0.0; 4]; 2];
        for v in ground.as_flattened_mut() {
            *v = r.float()?;
        }
        let (square, from, size) = (r.float()?, [r.float()?, r.float()?], [r.word()?, r.word()?]);
        let count = r.list(4, 0)?;
        let table: Vec<u32> = (0..count).map(|_| r.word()).collect::<Result<_, _>>()?;
        let count = r.list(4, 0)?;
        let seen: Vec<u32> = (0..count).map(|_| r.word()).collect::<Result<_, _>>()?;
        let still = Self { materials, blocks, stride, parts, radians: f32::from_bits(radians), runs, groups, links, ground, square, from, size, table, seen };
        still.check().then_some(still).ok_or_else(|| "a prepared scene with numbers that lead nowhere".into())
    }
    fn check(&self) -> bool {
        let groups = self.groups.len() as u32;
        let group = |g: u32| g == NONE || g < groups;
        let words = self.runs.len().div_ceil(32);
        self.stride > 0
            && self.square > 0.0
            && self.blocks.iter().all(|b| {
                let end = b.vertices as u64 + b.count as u64 * self.stride as u64;
                (b.material as usize) < self.materials.len() && b.count > 0 && b.count <= 65536 && self.parts.get(b.part as usize).is_some_and(|&n| end <= n as u64 && b.indices <= n)
            })
            && self.runs.windows(2).all(|w| w[0].block <= w[1].block)
            && self.runs.iter().all(|r| {
                group(r.made) && group(r.into) && self.blocks.get(r.block as usize).is_some_and(|b| b.indices as u64 + (r.first as u64 + r.count as u64) * 2 <= self.parts[b.part as usize] as u64)
            })
            && self.links.iter().flatten().all(|&g| g < groups)
            && self.table.len() == self.size[0] as usize * self.size[1] as usize
            && self.table.iter().all(|&n| n as usize * words <= self.seen.len())
    }
    /// Whether all indices of a file stay inside their blocks. For a loader that
    /// does not trust its card.
    pub fn verify(&self, part: usize, data: &[u8]) -> bool {
        self.parts.get(part).is_some_and(|&n| n as usize == data.len())
            && self.runs.iter().all(|r| {
                let b = &self.blocks[r.block as usize];
                let (start, end) = (b.indices as usize + r.first as usize * 2, b.indices as usize + (r.first + r.count) as usize * 2);
                b.part as usize != part || data[start..end].chunks_exact(2).all(|i| (u16::from_le_bytes([i[0], i[1]]) as u32) < b.count)
            })
    }
    /// How much of each file is seen, over all places: those with the most had
    /// better be in the fastest memory.
    pub fn use_of_parts(&self) -> Vec<u64> {
        let (words, mut out) = (self.runs.len().div_ceil(32), vec![0; self.parts.len()]);
        for (n, r) in self.runs.iter().enumerate() {
            let places = self.seen.iter().skip(n / 32).step_by(words).filter(|&&w| w >> (n % 32) & 1 == 1).count();
            out[self.blocks[r.block as usize].part as usize] += places as u64 * r.count as u64;
        }
        out
    }
    pub fn runs(&self) -> usize {
        self.runs.len()
    }
    /// Triangles on all levels.
    pub fn triangles(&self) -> u32 {
        self.runs.iter().map(|r| r.count / 3).sum()
    }
    /// The box around a block, for lights and the like.
    pub fn bounds(&self) -> Vec<(Vec3, Vec3)> {
        let mut out = vec![([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]); self.blocks.len()];
        for r in &self.runs {
            let (low, high) = &mut out[r.block as usize];
            for k in 0..3 {
                low[k] = low[k].min(r.center[k] - r.half[k]);
                high[k] = high[k].max(r.center[k] + r.half[k]);
            }
        }
        out
    }
    pub fn eye(&self) -> Eye {
        Eye { at: [0.0; 3], error: vec![0.0; self.groups.len()], row: None }
    }

    /// How fine everything has to be, seen from `at`. The same for all pictures
    /// from there.
    pub fn stand(&self, eye: &mut Eye, at: Vec3) {
        eye.at = at;
        eye.row = self.row(at);
        for (e, g) in eye.error.iter_mut().zip(&self.groups) {
            let d: Vec3 = std::array::from_fn(|k| (g.low[k] - at[k]).max(at[k] - g.high[k]).max(0.0));
            let d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
            *e = if g.error <= 0.0 { 0.0 } else { g.error * g.error / d2.max(1e-6) };
        }
        // Nothing is good enough that stands on something that is not.
        for &[a, b] in &self.links {
            eye.error[b as usize] = eye.error[b as usize].max(eye.error[a as usize]);
        }
    }
    fn row(&self, p: Vec3) -> Option<usize> {
        let [x, y] = self.ground.map(|r| r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]);
        let [i, j] = [(x - self.from[0]) / self.square, (y - self.from[1]) / self.square].map(f32::floor);
        if i < 0.0 || j < 0.0 || i >= self.size[0] as f32 || j >= self.size[1] as f32 {
            return None;
        }
        (self.table[j as usize * self.size[0] as usize + i as usize] as usize).checked_sub(1)
    }

    /// The runs whose error is the largest that may show. All of a surface is
    /// there once, whatever the error: a run is drawn if the group that made it
    /// is good enough and the one that replaces it is not.
    pub fn choose(&self, eye: &Eye, view: &View, out: &mut Choice) {
        let least = view.radians * view.radians;
        out.found.clear();
        out.draws.clear();
        let mut consider = |n: usize, r: &Run| {
            if view.without.get(r.material as usize) == Some(&true) {
                return;
            }
            let low = if r.made == NONE { 0.0 } else { eye.error[r.made as usize] };
            let high = if r.into == NONE { f32::INFINITY } else { eye.error[r.into as usize] };
            if high <= least || high <= low {
                return;
            }
            for p in view.planes {
                let far = p[0] * r.center[0] + p[1] * r.center[1] + p[2] * r.center[2] + p[3];
                if far < -(p[0].abs() * r.half[0] + p[1].abs() * r.half[1] + p[2].abs() * r.half[2]) {
                    return;
                }
            }
            let d: Vec3 = std::array::from_fn(|k| ((r.center[k] - eye.at[k]).abs() - r.half[k]).max(0.0));
            out.found.push((n as u32, low, high, d[0] * d[0] + d[1] * d[1] + d[2] * d[2]));
        };
        match eye.row {
            Some(row) => {
                let words = self.runs.len().div_ceil(32);
                for (w, &bits) in self.seen[row * words..][..words].iter().enumerate() {
                    let mut left = bits;
                    while left != 0 {
                        let n = w * 32 + left.trailing_zeros() as usize;
                        if let Some(r) = self.runs.get(n) {
                            consider(n, r);
                        }
                        left &= left - 1;
                    }
                }
            }
            None => self.runs.iter().enumerate().for_each(|(n, r)| consider(n, r)),
        }

        // Each run is there from one error to another. So one pass tells for
        // every error how many triangles it takes.
        let mut may = least;
        let count = |may: f32, found: &[(u32, f32, f32, f32)]| -> u32 { found.iter().filter(|f| f.1 <= may && may < f.2).map(|f| self.runs[f.0 as usize].count / 3).sum() };
        if count(least, &out.found) > view.budget {
            let mut change = [0i32; STEPS + 1];
            let first = step(least).max(1);
            for &(n, low, high, _) in &out.found {
                let triangles = (self.runs[n as usize].count / 3) as i32;
                change[step(low).max(first)] += triangles;
                change[step(high).max(first).min(STEPS)] -= triangles;
            }
            let mut sum = 0i64;
            let enough = (first..STEPS).find(|&k| {
                sum += change[k] as i64;
                sum <= view.budget as i64
            });
            may = at(enough.unwrap_or(STEPS - 1));
        }
        let before = out.radians * out.radians;
        if before > may {
            may = may.max(before * 0.96).max(least);
        }
        out.radians = may.sqrt();
        out.triangles = 0;
        for &(n, low, high, near) in &out.found {
            // What nothing replaces is there however large the error.
            if low > may || (may >= high && high.is_finite()) {
                continue;
            }
            let (r, block) = (&self.runs[n as usize], self.runs[n as usize].block);
            let buried = r.under >= BURIED;
            out.triangles += r.count / 3;
            match out.draws.last_mut() {
                Some(d) if d.block == block && d.first + d.count == r.first && d.buried == buried => {
                    d.count += r.count;
                    d.near = d.near.min(near);
                }
                _ => out.draws.push(Draw { block, first: r.first, count: r.count, near, buried }),
            }
        }
    }
}

/// Little-endian words.
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.0.len() {
            return Err("a prepared scene that ends too early".into());
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Ok(a)
    }
    fn word(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn float(&mut self) -> Result<f32, String> {
        let v = f32::from_bits(self.word()?);
        v.is_finite().then_some(v).ok_or_else(|| "a prepared scene with a number that is none".into())
    }
    fn vec3(&mut self) -> Result<Vec3, String> {
        Ok([self.float()?, self.float()?, self.float()?])
    }
    /// How many follow, of `size` bytes at least.
    fn list(&mut self, size: usize, least: usize) -> Result<usize, String> {
        let n = self.word()? as usize;
        if n < least || n > self.0.len() / size.max(1) {
            return Err("a prepared scene with a list that cannot be".into());
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests;

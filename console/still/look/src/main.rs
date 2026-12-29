//! `threert-look <share> <out> <views.json> [every=n] [near=x,z,metres] [at=pixels] [cast=metres]`: stands where a camera can be in a
//! prepared scene, looks around with the GPU of this machine, and writes which triangles show from there. For devices that
//! cannot leave out by themselves what is hidden: they draw a list for the place they are at, and nothing in it is in vain.
//!
//! `share` is what fit-file.ts made for the device, without its ending. `views.json` says what pictures it draws there:
//!
//! ```json
//! { "radians": 0.0024, "tan": [1.145, 0.649],
//!   "views": [{ "name": "view", "budget": 98000, "without": [] },
//!             { "name": "mirror", "budget": 21000, "without": [3, 7], "mirror": true, "radians": 0.007 }] }
//! ```
//!
//! `radians` is the least error that shows, `tan` half the picture's width and height at a metre, `budget` the most
//! triangles one picture may draw, `without` the numbers of surfaces it leaves out. Where a budget is not enough, the
//! error grows until it is. That should be the exception: a share that has no finer triangles than there is time for
//! (console/still/room.ts) looks far better than a large error. With `at` the error is given and no budget counts: that
//! says what a picture costs.
//!
//! With `"behind": 0.5` it says of each triangle in a list, too, whether less than that share of it shows, over all that the
//! eyes there see: the bed under paving stones, that shows in the joints, or a wall behind its cladding. A GPU that knows
//! only tiles of its depth shades all of that and throws it away, so a renderer draws it when everything else is there.
//!
//! With `cast=metres` it writes instead which triangles throw the shadows of the sun that far around a camera (`cast.rs`).
//!
//! A renderer that chooses while it draws decides about whole groups, so that levels meet without a gap
//! (packages/three/src/prepare/runs.ts), and what is far away stays fine because something in its group is near. A list
//! goes by each few triangles on their own. Where two levels meet both are in it, and what of them is behind goes again.
mod cast;
mod gpu;
use gpu::{Eye, Gpu, Part};
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, ops::Range, time::Instant};

pub type Vec3 = [f32; 3];
pub fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn add(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|k| a[k] + b[k])
}
pub fn sub(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|k| a[k] - b[k])
}
pub fn scale(a: Vec3, b: f32) -> Vec3 {
    a.map(|v| v * b)
}
pub fn cross(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|k| a[(k + 1) % 3] * b[(k + 2) % 3] - a[(k + 2) % 3] * b[(k + 1) % 3])
}

/// Steps of the error, from the least that shows: each is a quarter of an octave.
const STEPS: usize = 40;
fn stretch(step: usize) -> f32 {
    2f32.powf(step as f32 / 4.0)
}
const NONE: u32 = u32::MAX;
/// Eyes that a budget is tried with. More of them see more: the rest of the way is guessed, then measured.
const FEW: usize = 5;
const LESS: f32 = 0.88;
/// How much less of a hole counts than of a triangle.
const HOLE: u32 = 4;
/// Directions that a picture is taken in, and how far it looks down.
const TURNS: usize = 16;
const DOWN: f32 = 0.1;
/// The steepest ground that mirrors, and metres by which a thing may be below it.
const STEEP: f32 = 0.12;
const SUNK: f32 = 0.03;

#[derive(Deserialize, Serialize, Clone)]
struct Ref {
    r#type: String,
    at: usize,
    count: usize,
}
#[derive(Deserialize)]
struct Surface {
    thin: bool,
    position: Ref,
    index: Ref,
    runs: Ref,
    boxes: Ref,
    groups: Ref,
    sides: Ref,
}
#[derive(Deserialize)]
struct Sight {
    square: f32,
    from: [f32; 2],
    size: [usize; 2],
    table: Ref,
    ground: Ref,
    eyes: Option<Ref>,
}
#[derive(Deserialize)]
struct Plan {
    source: String,
    world: [f32; 16],
    surfaces: Vec<Surface>,
    sight: Sight,
    #[serde(default)]
    suns: Vec<Sun>,
}
/// Where the sun was when its light was prepared: towards it, in the world.
#[derive(Deserialize)]
struct Sun {
    towards: Vec3,
}
#[derive(Deserialize, Serialize, Clone)]
struct View {
    name: String,
    budget: usize,
    #[serde(default)]
    without: Vec<usize>,
    #[serde(default)]
    mirror: bool,
    /// The least error that shows in it: that of all views if it says nothing, from the start of `main` on.
    #[serde(default)]
    radians: f32,
}
#[derive(Deserialize)]
struct Views {
    radians: f32,
    tan: [f32; 2],
    /// Pixels of a picture, over all eyes of a place, that make a triangle count.
    #[serde(default = "two")]
    least: f32,
    /// A triangle of which less than this share shows is behind others.
    #[serde(default)]
    behind: f32,
    views: Vec<View>,
}
fn two() -> f32 {
    2.0
}

fn array<T: bytemuck::Pod>(data: &[u8], r: &Ref) -> Vec<T> {
    bytemuck::pod_collect_to_vec(&data[r.at..r.at + r.count * size_of::<T>()])
}

struct Run {
    surface: usize,
    /// The error that it has, and that of what replaces it.
    error: [f32; 2],
    /// The groups that made it and that replaces it, of all surfaces; NOBODY where there is none.
    group: [usize; 2],
    low: Vec3,
    high: Vec3,
    /// Its triangles, then once more, turned, those that are seen from behind too.
    items: Range<u32>,
    /// The first of the boxes around each PART of them.
    parts: usize,
}
/// Triangles that are chosen together.
const PART: usize = 8;
type Around = [Vec3; 2];
/// How far a box is from the nearest of some eyes: its nearest corner or side, and its farthest corner.
fn away([low, high]: &Around, eyes: &[Eye]) -> [f32; 2] {
    let from = |e: &Eye| (0..3).fold([0f32; 2], |[near, far], k| {
        let (a, b) = (low[k] - e.at[k], e.at[k] - high[k]);
        [near + a.max(b).max(0.0).powi(2), far + a.abs().max(b.abs()).powi(2)]
    });
    eyes.iter().map(from).fold([f32::MAX; 2], |a, b| [a[0].min(b[0]), a[1].min(b[1])]).map(f32::sqrt)
}
/// How far a triangle is from an eye: its nearest place, and its farthest corner.
fn reach([a, b, c]: [Vec3; 3], eye: Vec3) -> [f32; 2] {
    let ([a, b, c], length) = ([a, b, c].map(|v| sub(v, eye)), |v: Vec3| dot(v, v).sqrt());
    let edge = |a: Vec3, b: Vec3| { let d = sub(b, a); length(add(a, scale(d, (-dot(a, d) / dot(d, d).max(1e-12)).clamp(0.0, 1.0)))) };
    let normal = cross(sub(b, a), sub(c, a));
    // Right under its middle the plane is nearest, elsewhere an edge is.
    let inside = [[a, b], [b, c], [c, a]].iter().all(|&[p, q]| dot(cross(p, q), normal) >= 0.0);
    let near = if inside && dot(normal, normal) > 0.0 { dot(a, normal).abs() / length(normal) } else { edge(a, b).min(edge(b, c)).min(edge(c, a)) };
    [near, length(a).max(length(b)).max(length(c))]
}
/// Pixels of the cube around an eye that a triangle covers if nothing is before it.
fn covers(corners: [Vec3; 3], eye: &Eye, side: u32) -> f32 {
    let [a, b, c] = corners.map(|v| sub(v, eye.at));
    if dot(cross(sub(b, a), sub(c, a)), a) >= 0.0 {
        return 0.0;
    }
    // What is left of a polygon where something is not negative.
    fn cut(from: &mut Vec<Vec3>, to: &mut Vec<Vec3>, by: impl Fn(Vec3) -> f32) {
        to.clear();
        for (n, &p) in from.iter().enumerate() {
            let (q, at) = (from[(n + 1) % from.len()], by(p));
            let next = by(q);
            if at >= 0.0 {
                to.push(p);
            }
            if (at < 0.0) != (next < 0.0) {
                to.push(add(p, scale(sub(q, p), at / (at - next))));
            }
        }
        std::mem::swap(from, to);
    }
    let (mut all, mut one, mut other) = (0.0, Vec::with_capacity(9), Vec::with_capacity(9));
    for (forward, up) in gpu::AXES {
        let right = cross(forward, up);
        let sides = [sub(forward, right), add(forward, right), sub(forward, up), add(forward, up)];
        if sides.iter().any(|&n| dot(n, a) < 0.0 && dot(n, b) < 0.0 && dot(n, c) < 0.0) {
            continue;
        }
        one.clear();
        one.extend([a, b, c]);
        if let Some([x, y, z, high]) = eye.above {
            cut(&mut one, &mut other, |p| dot(p, [x, y, z]) + high);
        }
        for n in sides {
            cut(&mut one, &mut other, |p| dot(n, p));
        }
        let flat = |p: Vec3| { let far = dot(p, forward).max(1e-9); [dot(p, right) / far, dot(p, up) / far] };
        let twice: f32 = (0..one.len()).map(|n| { let ([ax, ay], [bx, by]) = (flat(one[n]), flat(one[(n + 1) % one.len()])); ax * by - bx * ay }).sum();
        all += twice.abs() / 2.0;
    }
    all * (side as f32 / 2.0).powi(2)
}
const NOBODY: usize = usize::MAX;
/// A triangle near the eye may be off by so many times what the picture allows, if the other end of it is far enough away.
/// Where a budget lets errors grow, this grows as much again: ruling out what is coarse asks for larger errors, and they
/// rule out more.
const REACH: f32 = 1.5;
struct Scene {
    runs: Vec<Run>,
    groups: usize,
    thin: Vec<bool>,
    parts: Vec<Around>,
    positions: Vec<f32>,
    /// Three for each triangle.
    corners: Vec<u32>,
}

fn load(plan: &Plan, data: &[u8]) -> Scene {
    let (mut positions, mut corners, mut runs, mut before) = (Vec::<f32>::new(), Vec::<u32>::new(), Vec::new(), 0);
    for (n, s) in plan.surfaces.iter().enumerate() {
        let (first, groups) = (positions.len() as u32 / 3, array::<f32>(data, &s.groups));
        positions.extend(array::<f32>(data, &s.position));
        let index: Vec<u32> = if s.index.r#type == "u16" { array::<u16>(data, &s.index).into_iter().map(u32::from).collect() } else { array(data, &s.index) };
        let (boxes, sides): (Vec<[f32; 6]>, Vec<u8>) = (bytemuck::cast_slice(&array::<f32>(data, &s.boxes)).to_vec(), array(data, &s.sides));
        for (r, b) in array::<u32>(data, &s.runs).chunks_exact(6).zip(boxes) {
            let (start, own) = (corners.len() as u32 / 3, r[0] as usize / 3..(r[0] + r[1]) as usize / 3);
            let corner = |t: usize, k: usize| index[3 * t + k] + first;
            own.clone().for_each(|t| corners.extend([0, 1, 2].map(|k| corner(t, k))));
            own.filter(|&t| sides[t] == 3).for_each(|t| corners.extend([2, 1, 0].map(|k| corner(t, k))));
            let error = |g: u32, none: f32| if g == NONE { none } else { groups[g as usize * 7 + 6] };
            let group = [r[2], r[3]].map(|g| if g == NONE { NOBODY } else { before + g as usize });
            runs.push(Run { surface: n, error: [error(r[2], 0.0), error(r[3], f32::MAX)], group, low: [b[0], b[1], b[2]], high: [b[3], b[4], b[5]], items: start..corners.len() as u32 / 3, parts: 0 });
        }
        before += groups.len() / 7;
    }
    let mut parts = Vec::new();
    for r in &mut runs {
        r.parts = parts.len();
        parts.extend(corners[r.items.start as usize * 3..r.items.end as usize * 3].chunks(3 * PART).map(|some| {
            let edge = |by: fn(f32, f32) -> f32, from: f32| [0, 1, 2].map(|k| some.iter().map(|&v| positions[v as usize * 3 + k]).fold(from, by));
            [edge(f32::min, f32::MAX), edge(f32::max, f32::MIN)]
        }));
    }
    Scene { runs, groups: before, thin: plan.surfaces.iter().map(|s| s.thin).collect(), parts, positions, corners }
}

/// One picture's edges: normals that look inwards, from the eye.
struct Frame {
    eye: Vec3,
    sides: [Vec3; 5],
}
impl Frame {
    fn shows(&self, r: &Run) -> bool {
        self.sides.iter().all(|&n| (0..3).map(|k| n[k] * (if n[k] > 0.0 { r.high[k] } else { r.low[k] } - self.eye[k])).sum::<f32>() >= 0.0)
    }
}
/// A place and a picture there.
struct Spot {
    eyes: Vec<Eye>,
    frames: Vec<Frame>,
    /// How far each run is, from its nearest place to its farthest.
    away: Vec<[f32; 2]>,
}
struct Shown {
    /// The most that one picture draws.
    most: usize,
    triangles: usize,
    /// Runs, and the items of each that show.
    runs: Vec<(usize, Vec<u32>)>,
    /// Pixels that each item has, over all eyes.
    pixels: Vec<u32>,
}

impl Run {
    /// Whether it is drawn with an error, all or some of it: where it is good enough and what replaces it is not. Of a
    /// box that both are true for, somewhere, neither may be missing.
    fn wanted(&self, [near, far]: [f32; 2], radians: f32) -> bool {
        far * radians >= self.error[0] && near * radians < self.error[1]
    }
    /// As it is if some groups are not to be used: what those made is not drawn, and what they replace is.
    fn within(&self, not: &[bool]) -> Option<Range<f32>> {
        let [made, into] = self.group.map(|g| g != NOBODY && not[g]);
        (!made).then(|| self.error[0]..if into { f32::MAX } else { self.error[1] })
    }
}
impl Scene {
    fn parts(&self, r: &Run) -> &[Around] {
        &self.parts[r.parts..][..r.items.len().div_ceil(PART)]
    }
    fn triangle(&self, t: u32) -> [Vec3; 3] {
        [0, 1, 2].map(|k| { let v = self.corners[3 * t as usize + k] as usize * 3; [0, 1, 2].map(|a| self.positions[v + a]) })
    }
    /// Groups with triangles so long that they are good enough at one end and stand in front of everything at the other. All
    /// that a group made goes together, and with it what was made of that: so no gap opens.
    fn long(&self, spot: &Spot, radians: f32, pixel: f32) -> Vec<bool> {
        let (mut not, more) = (vec![false; self.groups], REACH * radians / pixel);
        for (r, &[near, far]) in self.runs.iter().zip(&spot.away) {
            let reaches = |[near, far]: [f32; 2]| far * radians >= r.error[0] && near * radians * more < r.error[0];
            if r.group[0] != NOBODY && !not[r.group[0]] && reaches([near, far]) {
                // The box around triangles that are chosen together may have the eye in it, and none of them near.
                let long = |some: Range<u32>| spot.eyes.iter().any(|e| {
                    reaches(some.clone().map(|t| reach(self.triangle(t), e.at)).fold([f32::MAX, 0.0], |a, b| [a[0].min(b[0]), a[1].max(b[1])]))
                });
                not[r.group[0]] = self.parts(r).iter().zip(r.items.clone().step_by(PART)).any(|(some, first)| reaches(away(some, &spot.eyes)) && long(first..(first + PART as u32).min(r.items.end)));
            }
        }
        loop {
            let mut more = false;
            // The coarsest come first.
            for r in self.runs.iter().rev().filter(|r| r.group.iter().all(|&g| g != NOBODY)) {
                if not[r.group[0]] && !not[r.group[1]] {
                    not[r.group[1]] = true;
                    more = true;
                }
            }
            if !more { return not }
        }
    }
    /// What is drawn with an error.
    fn cut(&self, spot: &Spot, radians: f32, pixel: f32, without: &[usize]) -> Vec<Part> {
        let (mut out, not) = (Vec::new(), self.long(spot, radians, pixel));
        for (r, &[near, far]) in self.runs.iter().zip(&spot.away) {
            let Some(error) = r.within(&not) else { continue };
            let r = &Run { error: [error.start, error.end], items: r.items.clone(), ..*r };
            if !r.wanted([near, far], radians) || without.contains(&r.surface) {
                continue;
            }
            let mut put = |items: Range<u32>| out.push(Part { low: r.low, high: r.high, items, thin: self.thin[r.surface] });
            // Everywhere, or here and there.
            if r.wanted([near; 2], radians) && r.wanted([far; 2], radians) {
                put(r.items.clone());
                continue;
            }
            for (some, items) in self.parts(r).iter().zip(r.items.clone().step_by(PART)) {
                if r.wanted(away(some, &spot.eyes), radians) {
                    put(items..(items + PART as u32).min(r.items.end));
                }
            }
        }
        out
    }
    /// `mend`: a hole that shows the sky is seen sooner than a wall behind a wall. Whatever closes one is kept, too.
    fn look(&self, gpu: &Gpu, spot: &Spot, eyes: usize, radians: f32, view: &View, least: u32, mend: bool) -> Shown {
        let parts = self.cut(spot, radians, view.radians, &view.without);
        let counts = gpu.look(&spot.eyes[..eyes], &parts);
        let mut kept = vec![0u32; counts.len().div_ceil(32)];
        counts.iter().enumerate().filter(|(_, &c)| c >= least).for_each(|(t, _)| kept[t / 32] |= 1 << (t % 32));
        if mend {
            let most = (least / HOLE).max(1);
            gpu.holes(&spot.eyes[..eyes], &parts, &kept).iter().enumerate().filter(|(_, &c)| c >= most).for_each(|(t, _)| kept[t / 32] |= 1 << (t % 32));
        }
        let shows = |items: &Range<u32>| items.clone().filter(|&t| kept[t as usize / 32] >> (t % 32) & 1 > 0).collect::<Vec<u32>>();
        let runs: Vec<(usize, Vec<u32>)> = self.runs.iter().enumerate().filter(|(n, r)| spot.away[*n][1] * radians >= r.error[0]).map(|(n, r)| (n, shows(&r.items))).filter(|r| !r.1.is_empty()).collect();
        let most = spot.frames.iter().map(|f| runs.iter().filter(|(n, _)| f.shows(&self.runs[*n])).map(|r| r.1.len()).sum()).max().unwrap_or(0);
        Shown { most, triangles: runs.iter().map(|r| r.1.len()).sum(), runs, pixels: counts }
    }
    /// For each run of a list a bit for each of its items, in a row: whether less than `share` of what one would see of it
    /// alone shows. And how much of those it is that does not, as square metres that one sees a metre away.
    fn behind(&self, shown: &Shown, eyes: &[Eye], side: u32, share: f32) -> Vec<(Vec<u8>, f32)> {
        let of = |(r, items): &(usize, Vec<u32>)| {
            let own = &self.runs[*r].items;
            let (mut bits, mut hidden) = (vec![0u8; own.len().div_ceil(8)], 0.0);
            for &t in items {
                let (corners, there) = (self.triangle(t), shown.pixels[t as usize] as f32);
                let all: f32 = eyes.iter().map(|e| covers(corners, e, side)).sum();
                if there < all * share {
                    bits[(t - own.start) as usize / 8] |= 1 << ((t - own.start) % 8);
                    hidden += all - there;
                }
            }
            (bits, hidden / (eyes.len() as f32 * (side as f32 / 2.0).powi(2)))
        };
        let (threads, runs) = (std::thread::available_parallelism().map_or(4, |n| n.get()), &shown.runs);
        // Runs next to each other are alike, and take as long.
        let some: Vec<Vec<(Vec<u8>, f32)>> = std::thread::scope(|s| (0..threads).map(|n| s.spawn(move || runs.iter().skip(n).step_by(threads).map(of).collect())).collect::<Vec<_>>().into_iter().map(|t| t.join().expect("a thread")).collect());
        let mut some: Vec<_> = some.into_iter().map(Vec::into_iter).collect();
        (0..runs.len()).map(|n| some[n % threads].next().expect("one for each run")).collect()
    }
    /// The least step at which a picture keeps to its budget. `guess` is that of the place before.
    fn search(&self, gpu: &Gpu, spot: &Spot, view: &View, least: u32, guess: usize) -> usize {
        let few = FEW.min(spot.eyes.len());
        let fits = |step: usize| self.look(gpu, spot, few, view.radians * stretch(step), view, least, false).most as f32 <= view.budget as f32 * LESS;
        let (mut low, mut high, mut jump) = (0, STEPS, 1);
        // Out from the guess, then halfway between.
        if fits(guess) {
            high = guess;
            while high > low {
                let next = high.saturating_sub(jump).max(low);
                if fits(next) { high = next; jump *= 2 } else { low = next + 1; break }
            }
        } else {
            low = guess + 1;
            while low < high {
                let next = (low + jump - 1).min(high);
                if next == high { break }
                if fits(next) { high = next; break } else { low = next + 1; jump *= 2 }
            }
        }
        while low < high {
            let middle = (low + high) / 2;
            if fits(middle) { high = middle } else { low = middle + 1 }
        }
        high
    }
}

/// The world's coordinates and those of the scene: a turn and a move.
struct World([f32; 16]);
impl World {
    fn turn(&self, v: Vec3) -> Vec3 {
        std::array::from_fn(|k| (0..3).map(|a| self.0[4 * k + a] * v[a]).sum())
    }
    fn place(&self, p: Vec3) -> Vec3 {
        self.turn(std::array::from_fn(|a| p[a] - self.0[12 + a]))
    }
}

struct Ground<'a> {
    sight: &'a Sight,
    table: Vec<u32>,
    heights: Vec<f32>,
}
impl Ground<'_> {
    /// The middles of all squares that one can be in, on the ground, in the world.
    fn places(&self) -> impl Iterator<Item = Vec3> + '_ {
        let [wide, deep] = self.sight.size.map(|v| v as isize);
        (0..deep).flat_map(move |j| (0..wide).map(move |i| (i, j))).filter_map(|(i, j)| {
            let along = |k: usize, n: isize| self.sight.from[k] + (n as f32 + 0.5) * self.sight.square;
            self.height(i, j).map(|y| [along(0, i), y, along(1, j)])
        })
    }
    fn height(&self, i: isize, j: isize) -> Option<f32> {
        let [wide, deep] = self.sight.size.map(|v| v as isize);
        (i >= 0 && j >= 0 && i < wide && j < deep).then(|| self.table[(i + j * wide) as usize] as usize).filter(|&row| row > 0).map(|row| self.heights[row - 1])
    }
    /// The plane that lies in a square: its normal and a place on it, in the world.
    fn plane(&self, i: isize, j: isize) -> (Vec3, Vec3) {
        let slope = |a: Option<f32>, b: Option<f32>| a.zip(b).map_or(0.0, |(a, b)| ((a - b) / (2.0 * self.sight.square)).clamp(-STEEP, STEEP));
        let (x, z) = (slope(self.height(i + 1, j), self.height(i - 1, j)), slope(self.height(i, j + 1), self.height(i, j - 1)));
        let n = [-x, 1.0, -z];
        // The table has the lowest place of the square.
        let y = self.height(i, j).unwrap_or(0.0) + (x.abs() + z.abs()) * self.sight.square / 2.0;
        (scale(n, 1.0 / dot(n, n).sqrt()), [self.sight.from[0] + (i as f32 + 0.5) * self.sight.square, y, self.sight.from[1] + (j as f32 + 0.5) * self.sight.square])
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut next = |what| args.next().unwrap_or_else(|| panic!("threert-look <share> <out> <views.json> [every=n] [near=x,z,metres] [at=pixels] [cast=metres [grid=metres]]: no {what}"));
    let (share, out, views) = (next("share"), next("name for what it writes"), next("views"));
    let (mut every, mut near, mut given, mut shadows, mut grid) = (1, None, None, None, 0.2);
    for arg in args {
        match arg.split_once('=').expect("name=value") {
            ("every", n) => every = n.parse().expect("a number"),
            ("near", list) => near = Some(<[f32; 3]>::try_from(list.split(',').map(|v| v.parse().expect("a number")).collect::<Vec<_>>()).expect("x,z,metres")),
            ("at", n) => given = Some(n.parse::<f32>().expect("a number")),
            ("cast", n) => shadows = Some(n.parse::<f32>().expect("metres")),
            ("grid", n) => grid = n.parse().expect("metres"),
            (name, _) => panic!("no option {name}"),
        }
    }
    let start = Instant::now();
    let plan: Plan = serde_json::from_slice(&fs::read(format!("{share}.json")).expect("the share")).expect("a prepared scene");
    let data = fs::read(format!("{share}.bin")).expect("the share");
    let mut o: Views = serde_json::from_slice(&fs::read(views).expect("the views")).expect("views");
    o.views.iter_mut().filter(|v| v.radians == 0.0).for_each(|v| v.radians = o.radians);
    let scene = load(&plan, &data);
    let sight = &plan.sight;
    let eyes: Vec<[f32; 3]> = bytemuck::cast_slice(&array::<f32>(&data, sight.eyes.as_ref().expect("a file that knows where cameras are: prepare the scene again"))).to_vec();
    let ground = Ground { sight, table: array(&data, &sight.table), heights: array(&data, &sight.ground) };
    let world = World(plan.world);
    let each = eyes.len() / ground.heights.len();
    // A pixel of the cube is no larger than one of the picture, in its middle.
    let side = ((2.0 / o.radians).ceil() as u32).next_multiple_of(256).clamp(256, 4096);
    let gpu = Gpu::new(&scene.positions, &scene.corners, side, each);
    println!("{} runs, {} triangles, {} places with {each} eyes, {side} pixels a side; {:.1} s", scene.runs.len(), scene.corners.len() / 3, ground.heights.len(), start.elapsed().as_secs_f32());

    let spot = |i: usize, j: usize, view: &View| -> Spot {
        let row = ground.table[i + j * sight.size[0]] as usize - 1;
        let own = &eyes[row * each..][..each];
        let (normal, on) = ground.plane(i as isize, j as isize);
        let mirrored = |v: Vec3| sub(v, scale(normal, 2.0 * dot(v, normal)));
        let see = |p: Vec3| if view.mirror { add(mirrored(sub(p, on)), on) } else { p };
        let above = |p: Vec3| { let n = world.turn(normal); [n[0], n[1], n[2], dot(sub(p, on), normal) + SUNK] };
        let seen: Vec<Eye> = own.iter().map(|&p| see(p)).map(|p| Eye { at: world.place(p), above: view.mirror.then(|| above(p)) }).collect();
        let away = scene.runs.iter().map(|r| away(&[r.low, r.high], &seen)).collect();
        let frames = (0..TURNS).map(|n| {
            let ((sy, cy), (sp, cp)) = ((n as f32 / TURNS as f32 * std::f32::consts::TAU).sin_cos(), (-DOWN).sin_cos());
            let (forward, right) = ([cp * cy, sp, cp * sy], [-sy, 0.0, cy]);
            let up = cross(right, forward);
            let sides = [forward, add(scale(forward, o.tan[0]), right), sub(scale(forward, o.tan[0]), right), add(scale(forward, o.tan[1]), up), sub(scale(forward, o.tan[1]), up)];
            Frame { eye: seen[0].at, sides: sides.map(|v| world.turn(if view.mirror { mirrored(v) } else { v })) }
        });
        Spot { frames: frames.collect(), away, eyes: seen }
    };
    let cells: Vec<[usize; 2]> = (0..sight.size[1]).flat_map(|j| (0..sight.size[0]).map(move |i| [i, j])).filter(|&[i, j]| ground.table[i + j * sight.size[0]] > 0).collect();
    let middle = |[i, j]: [usize; 2]| [sight.from[0] + (i as f32 + 0.5) * sight.square, sight.from[1] + (j as f32 + 0.5) * sight.square];
    let chosen: Vec<bool> = cells.iter().enumerate().map(|(n, &c)| n % every == 0 && near.is_none_or(|[x, z, far]: [f32; 3]| (middle(c)[0] - x).hypot(middle(c)[1] - z) < far)).collect();

    // How much of the cube a pixel of a picture is.
    let least = |view: &View| (o.least * (view.radians * side as f32 / 2.0).powi(2)).max(1.0) as u32;
    if let Some(far) = shadows {
        let (view, mut seen) = (&o.views[0], vec![0u32; (scene.corners.len() / 3).div_ceil(32)]);
        for (_, &[i, j]) in cells.iter().enumerate().filter(|(n, _)| chosen[*n]) {
            for (_, items) in scene.look(&gpu, &spot(i, j, view), each, view.radians, view, least(view), false).runs {
                items.iter().for_each(|&t| seen[t as usize / 32] |= 1 << (t % 32));
            }
        }
        println!("{} triangles are seen; {:.0} s", seen.iter().map(|b| b.count_ones()).sum::<u32>(), start.elapsed().as_secs_f32());
        let suns = cast::between(&plan.suns.iter().map(|s| world.turn(s.towards)).collect::<Vec<_>>());
        let corners = cast::casters(&cast::Asked { scene: &scene, gpu: &gpu, ground: &ground, sight, world: &world, seen: &seen, far, grid }, &suns);
        fs::write(format!("{out}.bin"), bytemuck::cast_slice::<f32, u8>(&corners)).expect("the file");
        fs::write(format!("{out}.json"), serde_json::json!({ "source": plan.source, "far": far, "triangles": corners.len() / 9 }).to_string()).expect("the file");
        return;
    }
    // How large an error each place needs for its budgets.
    let kinds = o.views.len();
    let mut steps = vec![[0usize; 1].repeat(kinds); cells.len()];
    let mut last = vec![0; kinds];
    let total = chosen.iter().filter(|&&c| c).count();
    let mut done = 0;
    for (n, &[i, j]) in cells.iter().enumerate().filter(|(n, _)| chosen[*n]) {
        for (k, view) in o.views.iter().enumerate() {
            last[k] = if given.is_some() { 0 } else { scene.search(&gpu, &spot(i, j, view), view, least(view), last[k]) };
            steps[n][k] = last[k];
        }
        done += 1;
        if done % 50 == 0 || done == total {
            println!("budgets of {done} of {total} places; {:.0} s", start.elapsed().as_secs_f32());
        }
    }
    // What changes from one place to the next should not show either: an error falls off slowly.
    let smooth: Vec<Vec<usize>> = cells.iter().map(|&a| (0..kinds).map(|k| {
        cells.iter().enumerate().filter(|(m, _)| chosen[*m]).map(|(m, &b)| steps[m][k].saturating_sub(a[0].abs_diff(b[0]).max(a[1].abs_diff(b[1])))).max().unwrap_or(0)
    }).collect()).collect();

    let (mut starts, mut runs, mut bits, mut radians, mut drawn, mut most) = (vec![0u32], Vec::<u32>::new(), Vec::<u8>::new(), Vec::<f32>::new(), Vec::<u32>::new(), Vec::<u32>::new());
    // Bits as those, and how many of them there are in all.
    let (mut behind, mut saves, mut last) = (Vec::<u8>::new(), Vec::<f32>::new(), 0);
    done = 0;
    for (n, &[i, j]) in cells.iter().enumerate() {
        for (k, view) in o.views.iter().enumerate() {
            let (mut step, finest) = (smooth[n][k], view.radians * given.unwrap_or(1.0));
            if chosen[n] {
                let here = spot(i, j, view);
                let mut shown = scene.look(&gpu, &here, each, finest * stretch(step), view, least(view), true);
                while given.is_none() && shown.most as f32 > view.budget as f32 * 1.03 && step < STEPS {
                    step += 1;
                    shown = scene.look(&gpu, &here, each, finest * stretch(step), view, least(view), true);
                }
                if o.behind > 0.0 {
                    for (some, less) in scene.behind(&shown, &here.eyes, side, o.behind) {
                        last += some.iter().map(|b| b.count_ones() as usize).sum::<usize>();
                        behind.extend(some);
                        saves.push(less);
                    }
                }
                for (r, items) in &shown.runs {
                    let own = &scene.runs[*r].items;
                    let at = bits.len();
                    bits.resize(at + own.len().div_ceil(8), 0);
                    items.iter().map(|t| (t - own.start) as usize).for_each(|t| bits[at + t / 8] |= 1 << (t % 8));
                    runs.push(*r as u32);
                }
                drawn.push(shown.triangles as u32);
                most.push(shown.most as u32);
            } else {
                drawn.push(0);
                most.push(0);
            }
            radians.push(finest * stretch(step));
            starts.push(runs.len() as u32);
        }
        done += chosen[n] as usize;
        if chosen[n] && (done % 50 == 0 || done == total) {
            println!("{done} of {total} places; {:.0} s", start.elapsed().as_secs_f32());
        }
    }
    for (k, view) in o.views.iter().enumerate() {
        let some = |v: &[u32]| -> Vec<u32> { v.iter().skip(k).step_by(kinds).zip(&chosen).filter(|(_, c)| **c).map(|(v, _)| *v).collect() };
        let (all, one) = (some(&drawn), some(&most));
        let mut off: Vec<f32> = radians.iter().skip(k).step_by(kinds).zip(&chosen).filter(|(_, c)| **c).map(|(r, _)| r / view.radians).collect();
        off.sort_by(f32::total_cmp);
        let mean = |v: &[u32]| v.iter().map(|&v| v as usize).sum::<usize>() / v.len().max(1);
        println!("{}: {} triangles around a place, {} in a picture, {} at most; error in pixels: {:.1} in the middle, {:.1} at most", view.name, mean(&all), mean(&one), one.iter().max().unwrap_or(&0), off[off.len() / 2], off[off.len() - 1]);
    }

    if o.behind > 0.0 {
        println!("{:.0} % of all are behind others", 100.0 * last as f32 / drawn.iter().map(|&n| n as f32).sum::<f32>());
    }

    let mut file = Vec::<u8>::new();
    let mut put = |kind: &str, bytes: &[u8], count: usize| {
        file.resize(file.len().next_multiple_of(4), 0);
        let r = Ref { r#type: kind.into(), at: file.len(), count };
        file.extend(bytes);
        r
    };
    let mut head = serde_json::json!({
        "source": plan.source, "square": sight.square, "from": sight.from, "size": sight.size, "places": cells.len(), "tan": o.tan, "views": o.views,
        "table": put("u32", bytemuck::cast_slice(&ground.table), ground.table.len()), "starts": put("u32", bytemuck::cast_slice(&starts), starts.len()),
        "runs": put("u32", bytemuck::cast_slice(&runs), runs.len()), "radians": put("f32", bytemuck::cast_slice(&radians), radians.len()),
        "triangles": put("u32", bytemuck::cast_slice(&drawn), drawn.len()), "most": put("u32", bytemuck::cast_slice(&most), most.len()), "bits": put("u8", &bits, bits.len()),
    });
    if o.behind > 0.0 {
        head["behind"] = serde_json::json!(put("u8", &behind, behind.len()));
        head["saves"] = serde_json::json!(put("f32", bytemuck::cast_slice(&saves), saves.len()));
    }
    fs::File::create(format!("{out}.bin")).and_then(|mut f| f.write_all(&file)).expect("the file");
    fs::write(format!("{out}.json"), head.to_string()).expect("the file");
    println!("{:.1} MB; {:.0} s", file.len() as f32 / 1e6, start.elapsed().as_secs_f32());
}

#[cfg(test)]
mod tests {
    use super::*;
    /// A floor in three levels, each of one row of triangles away from the eye: 40 of a metre, then 4 of ten, then one.
    fn floor() -> Scene {
        let (mut runs, mut parts, mut items, mut positions) = (Vec::new(), Vec::new(), 0, Vec::new());
        for (group, error, count) in [([NOBODY, 0], [0.0, 0.05], 40), ([0, 1], [0.05, 0.2], 4), ([1, NOBODY], [0.2, f32::MAX], 1)] {
            let long = 40.0 / count as f32;
            runs.push(Run { surface: 0, error, group, low: [0.0; 3], high: [1.0, 0.0, 40.0], items: items..items + count, parts: parts.len() });
            let each: Vec<Around> = (0..count).map(|n| [[0.0, 0.0, n as f32 * long], [1.0, 0.0, (n + 1) as f32 * long]]).collect();
            parts.extend(each.chunks(PART).map(|some| [some[0][0], some[some.len() - 1][1]]));
            each.iter().for_each(|[low, high]| positions.extend([*low, [1.0, 0.0, low[2]], [0.0, 0.0, high[2]]].concat()));
            items += count;
        }
        Scene { runs, groups: 2, thin: vec![false], parts, positions, corners: (0..3 * items).collect() }
    }
    fn drawn(eye: Vec3, radians: f32, pixel: f32) -> Vec<Range<u32>> {
        let (scene, eyes) = (floor(), vec![Eye { at: eye, above: None }]);
        let away = scene.runs.iter().map(|r| away(&[r.low, r.high], &eyes)).collect();
        scene.cut(&Spot { eyes, frames: Vec::new(), away }, radians, pixel, &[]).into_iter().map(|p| p.items).collect()
    }
    #[test]
    fn a_triangle_covers_as_much_of_the_cube_as_one_sees_of_it() {
        let eye = Eye { at: [0.0; 3], above: None };
        // Half of a face, and what goes on over its edges: a square of four metres, one metre away, is all of it and a part of four others.
        assert!((covers([[1.0, -1.0, -1.0], [1.0, -1.0, 1.0], [1.0, 1.0, 1.0]], &eye, 100) - 5000.0).abs() < 1.0);
        let [a, b, c, d] = [[1.0, -2.0, -2.0], [1.0, -2.0, 2.0], [1.0, 2.0, 2.0], [1.0, 2.0, -2.0]];
        let all = covers([a, b, c], &eye, 100) + covers([a, c, d], &eye, 100);
        // Of each of those the outer half of one half.
        assert!((all - (10000.0 + 4.0 * 10000.0 / 4.0)).abs() < 2.0, "{all}");
        // From behind there is nothing, and in a mirror only what is above it.
        assert_eq!(covers([a, c, b], &eye, 100), 0.0);
        let half = Eye { above: Some([0.0, 0.0, 1.0, 0.0]), ..eye };
        assert!((covers([a, b, c], &half, 100) + covers([a, c, d], &half, 100) - all / 2.0).abs() < 2.0);
    }
    #[test]
    fn a_triangle_is_as_near_as_its_nearest_place() {
        let t = [[0.0, 0.0, 0.0], [4.0, 0.0, 0.0], [0.0, 0.0, 4.0]];
        assert_eq!(reach(t, [1.0, 2.0, 1.0])[0], 2.0);
        assert_eq!(reach(t, [2.0, 0.0, -3.0]), [3.0, 53f32.sqrt()]);
        assert_eq!(reach(t, [-3.0, 4.0, 0.0])[0], 5.0);
        // In the box around it, but not near.
        assert!((reach(t, [4.0, 0.0, 4.0])[0] - 8f32.sqrt()).abs() < 1e-6);
    }
    #[test]
    fn a_long_triangle_that_is_too_coarse_where_it_is_near_is_not_drawn() {
        // The second level is good enough from 25 m on, but its triangles begin under the eye.
        assert_eq!(drawn([0.5, 1.6, 0.0], 0.002, 0.002), [0..40]);
        // From far away the same are fine.
        assert_eq!(drawn([0.5, 1.6, -30.0], 0.002, 0.002), [40..44]);
        assert_eq!(drawn([0.5, 1.6, -200.0], 0.002, 0.002), [44..45]);
        // With errors twice as large for a budget's sake it has to be nearer to be ruled out, or nothing coarse would be left.
        assert_eq!(drawn([0.5, 1.6, -5.0], 0.004, 0.004), [0..40]);
        assert_eq!(drawn([0.5, 1.6, -5.0], 0.004, 0.002), [0..8, 40..44]);
    }
}

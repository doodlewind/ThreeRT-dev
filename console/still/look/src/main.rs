//! `threert-look <share> <out> <views.json> [every=n] [near=x,z,metres]`: stands where a camera can be in a prepared scene,
//! looks around with the GPU of this machine, and writes which triangles show from there. For devices that cannot leave out
//! by themselves what is hidden: they draw a list for the place they are at, and nothing in it is in vain.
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
//! triangles one picture may draw, `without` the numbers of surfaces it leaves out. The rule for levels is the one of all
//! devices (packages/three/src/prepare/runs.ts): where a budget is not enough, the error grows until it is.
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
}
#[derive(Deserialize, Serialize, Clone)]
struct View {
    name: String,
    budget: usize,
    #[serde(default)]
    without: Vec<usize>,
    #[serde(default)]
    mirror: bool,
    radians: Option<f32>,
}
#[derive(Deserialize)]
struct Views {
    radians: f32,
    tan: [f32; 2],
    /// Pixels of a picture, over all eyes of a place, that make a triangle count.
    #[serde(default = "two")]
    least: f32,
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
    made: u32,
    into: u32,
    low: Vec3,
    high: Vec3,
    /// Its triangles, then once more, turned, those that are seen from behind too.
    items: Range<u32>,
}
struct Group {
    low: Vec3,
    high: Vec3,
    error: f32,
}
struct Scene {
    runs: Vec<Run>,
    groups: Vec<Group>,
    /// Pairs: the second stands on the first.
    links: Vec<[u32; 2]>,
    thin: Vec<bool>,
}

/// Pairs in an order in which nothing is asked about before it is known.
fn upward(runs: &[Run], count: usize) -> Vec<[u32; 2]> {
    let mut pairs: Vec<[u32; 2]> = runs.iter().filter(|r| r.made != NONE && r.into != NONE).map(|r| [r.made, r.into]).collect();
    pairs.sort_unstable();
    pairs.dedup();
    let (mut waits, mut next) = (vec![0u32; count], vec![Vec::new(); count]);
    for &[a, b] in &pairs {
        waits[b as usize] += 1;
        next[a as usize].push(b);
    }
    let mut order: Vec<u32> = (0..count as u32).filter(|&g| waits[g as usize] == 0).collect();
    let (mut place, mut at) = (vec![0; count], 0);
    while at < order.len() {
        place[order[at] as usize] = at;
        for &g in &next[order[at] as usize] {
            waits[g as usize] -= 1;
            if waits[g as usize] == 0 {
                order.push(g);
            }
        }
        at += 1;
    }
    assert_eq!(at, count, "a group stands for itself");
    pairs.sort_by_key(|p| place[p[0] as usize]);
    pairs
}

fn load(plan: &Plan, data: &[u8]) -> (Scene, Vec<f32>, Vec<u32>) {
    let (mut positions, mut corners, mut runs, mut groups) = (Vec::<f32>::new(), Vec::<u32>::new(), Vec::new(), Vec::new());
    for (n, s) in plan.surfaces.iter().enumerate() {
        let (first, base) = (positions.len() as u32 / 3, groups.len() as u32);
        positions.extend(array::<f32>(data, &s.position));
        let index: Vec<u32> = if s.index.r#type == "u16" { array::<u16>(data, &s.index).into_iter().map(u32::from).collect() } else { array(data, &s.index) };
        let (boxes, sides): (Vec<[f32; 6]>, Vec<u8>) = (bytemuck::cast_slice(&array::<f32>(data, &s.boxes)).to_vec(), array(data, &s.sides));
        for (r, b) in array::<u32>(data, &s.runs).chunks_exact(6).zip(boxes) {
            let (start, own) = (corners.len() as u32 / 3, r[0] as usize / 3..(r[0] + r[1]) as usize / 3);
            let corner = |t: usize, k: usize| index[3 * t + k] + first;
            own.clone().for_each(|t| corners.extend([0, 1, 2].map(|k| corner(t, k))));
            own.filter(|&t| sides[t] == 3).for_each(|t| corners.extend([2, 1, 0].map(|k| corner(t, k))));
            let group = |g: u32| if g == NONE { NONE } else { g + base };
            runs.push(Run { surface: n, made: group(r[2]), into: group(r[3]), low: [b[0], b[1], b[2]], high: [b[3], b[4], b[5]], items: start..corners.len() as u32 / 3 });
        }
        groups.extend(array::<f32>(data, &s.groups).chunks_exact(7).map(|g| Group { low: [g[0], g[1], g[2]], high: [g[3], g[4], g[5]], error: g[6] }));
    }
    let links = upward(&runs, groups.len());
    (Scene { runs, groups, links, thin: plan.surfaces.iter().map(|s| s.thin).collect() }, positions, corners)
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
    /// How far each group is at least.
    away: Vec<f32>,
}
struct Shown {
    /// The most that one picture draws.
    most: usize,
    triangles: usize,
    /// Runs, and the items of each that show.
    runs: Vec<(usize, Vec<u32>)>,
}

impl Scene {
    /// The runs of the level that an error allows: as `decide` in runs.ts has it.
    fn cut(&self, spot: &Spot, radians: f32, without: &[usize]) -> Vec<usize> {
        let mut good: Vec<bool> = self.groups.iter().zip(&spot.away).map(|(g, &d)| d * radians >= g.error).collect();
        for &[a, b] in &self.links {
            good[b as usize] &= good[a as usize];
        }
        let is = |g: u32, none: bool| if g == NONE { none } else { good[g as usize] };
        (0..self.runs.len()).filter(|&n| { let r = &self.runs[n]; is(r.made, true) && !is(r.into, false) && !without.contains(&r.surface) }).collect()
    }
    fn look(&self, gpu: &Gpu, spot: &Spot, eyes: usize, radians: f32, view: &View, least: u32) -> Shown {
        let chosen = self.cut(spot, radians, &view.without);
        let parts: Vec<Part> = chosen.iter().map(|&n| { let r = &self.runs[n]; Part { low: r.low, high: r.high, items: r.items.clone(), thin: self.thin[r.surface] } }).collect();
        let counts = gpu.look(&spot.eyes[..eyes], &parts);
        let runs: Vec<(usize, Vec<u32>)> = chosen.into_iter().map(|n| (n, self.runs[n].items.clone().filter(|&t| counts[t as usize] >= least).collect::<Vec<u32>>())).filter(|r| !r.1.is_empty()).collect();
        let most = spot.frames.iter().map(|f| runs.iter().filter(|(n, _)| f.shows(&self.runs[*n])).map(|r| r.1.len()).sum()).max().unwrap_or(0);
        Shown { most, triangles: runs.iter().map(|r| r.1.len()).sum(), runs }
    }
    /// The least step at which a picture keeps to its budget. `guess` is that of the place before.
    fn search(&self, gpu: &Gpu, spot: &Spot, radians: f32, view: &View, least: u32, guess: usize) -> usize {
        let few = FEW.min(spot.eyes.len());
        let fits = |step: usize| self.look(gpu, spot, few, radians * stretch(step), view, least).most as f32 <= view.budget as f32 * LESS;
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
    let mut next = |what| args.next().unwrap_or_else(|| panic!("threert-look <share> <out> <views.json> [every=n] [near=x,z,metres]: no {what}"));
    let (share, out, views) = (next("share"), next("name for what it writes"), next("views"));
    let (mut every, mut near) = (1, None);
    for arg in args {
        match arg.split_once('=').expect("name=value") {
            ("every", n) => every = n.parse().expect("a number"),
            ("near", list) => near = Some(<[f32; 3]>::try_from(list.split(',').map(|v| v.parse().expect("a number")).collect::<Vec<_>>()).expect("x,z,metres")),
            (name, _) => panic!("no option {name}"),
        }
    }
    let start = Instant::now();
    let plan: Plan = serde_json::from_slice(&fs::read(format!("{share}.json")).expect("the share")).expect("a prepared scene");
    let data = fs::read(format!("{share}.bin")).expect("the share");
    let o: Views = serde_json::from_slice(&fs::read(views).expect("the views")).expect("views");
    let (scene, positions, corners) = load(&plan, &data);
    let sight = &plan.sight;
    let eyes: Vec<[f32; 3]> = bytemuck::cast_slice(&array::<f32>(&data, sight.eyes.as_ref().expect("a file that knows where cameras are: prepare the scene again"))).to_vec();
    let ground = Ground { sight, table: array(&data, &sight.table), heights: array(&data, &sight.ground) };
    let world = World(plan.world);
    let each = eyes.len() / ground.heights.len();
    // A pixel of the cube is no larger than one of the picture, in its middle.
    let side = ((2.0 / o.radians).ceil() as u32).next_multiple_of(256).clamp(256, 4096);
    let gpu = Gpu::new(&positions, &corners, side, each);
    println!("{} runs, {} triangles, {} places with {each} eyes, {side} pixels a side; {:.1} s", scene.runs.len(), corners.len() / 3, ground.heights.len(), start.elapsed().as_secs_f32());
    drop((positions, corners));

    let spot = |i: usize, j: usize, view: &View| -> Spot {
        let row = ground.table[i + j * sight.size[0]] as usize - 1;
        let own = &eyes[row * each..][..each];
        let (normal, on) = ground.plane(i as isize, j as isize);
        let mirrored = |v: Vec3| sub(v, scale(normal, 2.0 * dot(v, normal)));
        let see = |p: Vec3| if view.mirror { add(mirrored(sub(p, on)), on) } else { p };
        let above = |p: Vec3| { let n = world.turn(normal); [n[0], n[1], n[2], dot(sub(p, on), normal) + SUNK] };
        let seen: Vec<Eye> = own.iter().map(|&p| see(p)).map(|p| Eye { at: world.place(p), above: view.mirror.then(|| above(p)) }).collect();
        let away = scene.groups.iter().map(|g| seen.iter().map(|e| (0..3).map(|k| (g.low[k] - e.at[k]).max(e.at[k] - g.high[k]).max(0.0).powi(2)).sum::<f32>()).fold(f32::MAX, f32::min).sqrt()).collect();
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
    let least = |view: &View| (o.least * (view.radians.unwrap_or(o.radians) * side as f32 / 2.0).powi(2)).max(1.0) as u32;
    // How large an error each place needs for its budgets.
    let kinds = o.views.len();
    let mut steps = vec![[0usize; 1].repeat(kinds); cells.len()];
    let mut last = vec![0; kinds];
    let total = chosen.iter().filter(|&&c| c).count();
    let mut done = 0;
    for (n, &[i, j]) in cells.iter().enumerate().filter(|(n, _)| chosen[*n]) {
        for (k, view) in o.views.iter().enumerate() {
            last[k] = scene.search(&gpu, &spot(i, j, view), view.radians.unwrap_or(o.radians), view, least(view), last[k]);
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
    done = 0;
    for (n, &[i, j]) in cells.iter().enumerate() {
        for (k, view) in o.views.iter().enumerate() {
            let (mut step, finest) = (smooth[n][k], view.radians.unwrap_or(o.radians));
            if chosen[n] {
                let here = spot(i, j, view);
                let mut shown = scene.look(&gpu, &here, each, finest * stretch(step), view, least(view));
                while shown.most as f32 > view.budget as f32 * 1.03 && step < STEPS {
                    step += 1;
                    shown = scene.look(&gpu, &here, each, finest * stretch(step), view, least(view));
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
        let mut off: Vec<f32> = radians.iter().skip(k).step_by(kinds).zip(&chosen).filter(|(_, c)| **c).map(|(r, _)| r / view.radians.unwrap_or(o.radians)).collect();
        off.sort_by(f32::total_cmp);
        let mean = |v: &[u32]| v.iter().map(|&v| v as usize).sum::<usize>() / v.len().max(1);
        println!("{}: {} triangles around a place, {} in a picture, {} at most; error in pixels: {:.1} in the middle, {:.1} at most", view.name, mean(&all), mean(&one), one.iter().max().unwrap_or(&0), off[off.len() / 2], off[off.len() - 1]);
    }

    let mut file = Vec::<u8>::new();
    let mut put = |kind: &str, bytes: &[u8], count: usize| {
        file.resize(file.len().next_multiple_of(4), 0);
        let r = Ref { r#type: kind.into(), at: file.len(), count };
        file.extend(bytes);
        r
    };
    let head = serde_json::json!({
        "source": plan.source, "square": sight.square, "from": sight.from, "size": sight.size, "places": cells.len(), "tan": o.tan, "views": o.views,
        "table": put("u32", bytemuck::cast_slice(&ground.table), ground.table.len()), "starts": put("u32", bytemuck::cast_slice(&starts), starts.len()),
        "runs": put("u32", bytemuck::cast_slice(&runs), runs.len()), "radians": put("f32", bytemuck::cast_slice(&radians), radians.len()),
        "triangles": put("u32", bytemuck::cast_slice(&drawn), drawn.len()), "most": put("u32", bytemuck::cast_slice(&most), most.len()), "bits": put("u8", &bits, bits.len()),
    });
    fs::File::create(format!("{out}.bin")).and_then(|mut f| f.write_all(&file)).expect("the file");
    fs::write(format!("{out}.json"), head.to_string()).expect("the file");
    println!("{:.1} MB; {:.0} s", file.len() as f32 / 1e6, start.elapsed().as_secs_f32());
}

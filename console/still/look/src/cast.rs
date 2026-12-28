//! `threert-look <share> <out> <views.json> cast=<metres> [grid=metres]`: the few triangles that throw all shadows of the sun,
//! for a device that draws a picture from there.
//!
//! A wall is hundreds of stones, and most are hidden from the sun by one another. Where something seen is not lit, one thing
//! before it is enough. So from every place that the sun goes through, a grid of its rays goes through the scene, and each
//! that is stopped before something seen keeps what stops most others. What is lit has nothing before it, so nothing gets a
//! shadow that has none.
//!
//! The suns are those of the prepared scene, and the way between two that follow. `<out>.bin` has nine numbers for each
//! triangle, along the scene's own axes, and `<out>.json` how many there are.
use crate::{add, cross, dot, gpu::Gpu, gpu::Part, scale, Ground, Scene, Sight, Vec3, World, NOBODY};
use std::{collections::HashMap, time::Instant};

/// Degrees between two suns that are looked from.
const STEP: f32 = 4.0;
/// Metres before something in which it may have what is only its own relief.
const TOUCH: f32 = 0.07;
/// Heights over the ground where bodies are.
const AIR: [f32; 3] = [0.5, 1.1, 1.7];
/// How often rays gather on fewer triangles.
const ROUNDS: usize = 8;
/// A triangle that stops fewer rays than this in the end is not worth its time.
const FEW: u32 = 8;

/// Suns along the way from one to the next.
pub fn between(suns: &[Vec3]) -> Vec<Vec3> {
    let one = |v: Vec3| scale(v, 1.0 / dot(v, v).sqrt());
    let mut all: Vec<Vec3> = suns.iter().take(1).map(|&s| one(s)).collect();
    for two in suns.windows(2) {
        let (a, b) = (one(two[0]), one(two[1]));
        let steps = (dot(a, b).clamp(-1.0, 1.0).acos().to_degrees() / STEP).ceil().max(1.0) as usize;
        all.extend((1..=steps).map(|n| { let t = n as f32 / steps as f32; one(add(scale(a, 1.0 - t), scale(b, t))) }));
    }
    all
}

/// Rays of one direction on a grid: where they begin, and what is across and up.
pub struct Rays {
    pub forward: Vec3,
    pub right: Vec3,
    pub up: Vec3,
    /// Across and up to the middle of the first one, metres from one to the next, and how many.
    pub from: [f32; 2],
    pub grid: f32,
    pub size: [u32; 2],
}
impl Rays {
    /// From a sun, over all of some boxes. `turn` moves the grid by a part of itself, so that not all suns miss the same.
    fn new(sun: Vec3, boxes: &[[Vec3; 2]], grid: f32, turn: usize) -> Self {
        let forward = scale(sun, -1.0);
        let side = cross(forward, if forward[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] });
        let right = scale(side, 1.0 / dot(side, side).sqrt());
        let up = cross(right, forward);
        let (mut low, mut high) = ([f32::MAX; 2], [f32::MIN; 2]);
        for [a, b] in boxes {
            for (k, way) in [right, up].into_iter().enumerate() {
                let (middle, half) = (dot(scale(add(*a, *b), 0.5), way), (0..3).map(|n| (b[n] - a[n]) * 0.5 * way[n].abs()).sum::<f32>());
                (low[k], high[k]) = (low[k].min(middle - half), high[k].max(middle + half));
            }
        }
        let off = |by: f32| (turn as f32 * by).fract() * grid;
        let from = [low[0] - off(0.618_034), low[1] - off(0.754_878)];
        Self { forward, right, up, from, grid, size: [0, 1].map(|k| ((high[k] - from[k]) / grid).ceil().max(1.0) as u32) }
    }
    /// Which rays go through a level square, and how far along.
    fn through(&self, corners: [Vec3; 4], up: Vec3, mut hit: impl FnMut(u32, f32)) {
        let flat = corners.map(|c| [(dot(c, self.right) - self.from[0]) / self.grid, (dot(c, self.up) - self.from[1]) / self.grid]);
        let bound = |k: usize, by: fn(f32, f32) -> f32| flat.iter().map(|c| c[k]).reduce(by).unwrap_or(0.0);
        let range = |k: usize| (bound(k, f32::min).ceil().max(0.0) as u32)..(bound(k, f32::max).ceil().max(0.0) as u32).min(self.size[k]);
        let slope = dot(self.forward, up);
        if slope.abs() < 1e-3 {
            return;
        }
        for y in range(1) {
            for x in range(0) {
                let sides = (0..4).map(|n| { let (a, b) = (flat[n], flat[(n + 1) % 4]); (b[0] - a[0]) * (y as f32 - a[1]) - (b[1] - a[1]) * (x as f32 - a[0]) });
                let (low, high) = sides.fold((f32::MAX, f32::MIN), |(l, h), s| (l.min(s), h.max(s)));
                if low < 0.0 && high > 0.0 {
                    continue;
                }
                let from = add(scale(self.right, self.from[0] + x as f32 * self.grid), scale(self.up, self.from[1] + y as f32 * self.grid));
                hit(x + y * self.size[0], (dot(corners[0], up) - dot(from, up)) / slope);
            }
        }
    }
}

/// For rays that are stopped before something seen: all that stop each.
#[derive(Default)]
struct Stopped {
    starts: Vec<usize>,
    by: Vec<u32>,
}
impl Stopped {
    /// `found`: a ray, how far along it, and what is there; NOTHING for a place where only something seen is.
    fn put(&mut self, mut found: Vec<(u32, f32, u32)>, seen: &[u32], stops: &[u32]) {
        let has = |bits: &[u32], t: u32| t != NOTHING && bits[t as usize / 32] >> (t % 32) & 1 > 0;
        found.sort_unstable_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
        for ray in found.chunk_by(|a, b| a.0 == b.0) {
            // The first that has anything before it: what stops the ray there does so for all behind.
            let before = |far: f32| ray.iter().take_while(move |r| r.1 < far - TOUCH).filter(|r| has(stops, r.2));
            let Some(first) = ray.iter().filter(|r| r.2 == NOTHING || has(seen, r.2)).find(|r| before(r.1).next().is_some()) else { continue };
            self.starts.push(self.by.len());
            self.by.extend(before(first.1).map(|r| r.2));
        }
    }
    fn rays(&self) -> impl Iterator<Item = &[u32]> {
        self.starts.iter().enumerate().map(|(n, &start)| &self.by[start..self.starts.get(n + 1).copied().unwrap_or(self.by.len())])
    }
    /// How many rays each triangle holds in the end.
    fn held(&self, triangles: usize) -> Vec<u32> {
        let mut busy = vec![0u32; triangles];
        self.by.iter().for_each(|&t| busy[t as usize] += 1);
        for _ in 0..ROUNDS {
            let mut held = vec![0u32; triangles];
            self.rays().filter_map(|ray| ray.iter().max_by_key(|&&t| (busy[t as usize], t))).for_each(|&t| held[t as usize] += 1);
            busy = held;
        }
        busy
    }
}
/// A place in the air where a body may be.
const NOTHING: u32 = u32::MAX;

pub struct Asked<'a> {
    pub scene: &'a Scene,
    pub gpu: &'a Gpu,
    pub ground: &'a Ground<'a>,
    pub sight: &'a Sight,
    pub world: &'a World,
    /// Bits of the triangles that are seen from anywhere.
    pub seen: &'a [u32],
    /// How far shadows are drawn, and how fine the grid is.
    pub far: f32,
    pub grid: f32,
}

/// The corners of the triangles, nine numbers each.
pub fn casters(a: &Asked, suns: &[Vec3]) -> Vec<f32> {
    let (scene, start) = (a.scene, Instant::now());
    // A run is as fine as it gets if nothing was made into it.
    let made: std::collections::HashSet<usize> = scene.runs.iter().map(|r| r.group[1]).filter(|&g| g != NOBODY).collect();
    let mut stops = vec![0u32; a.seen.len()];
    scene.runs.iter().filter(|r| !scene.thin[r.surface] && (r.group[0] == NOBODY || !made.contains(&r.group[0]))).flat_map(|r| r.items.clone()).for_each(|t| stops[t as usize / 32] |= 1 << (t % 32));
    let places: Vec<Vec3> = a.ground.places().map(|p| a.world.place(p)).collect();
    let near = |r: &&crate::Run| places.iter().any(|p| (0..3).map(|k| (r.low[k] - p[k]).max(p[k] - r.high[k]).max(0.0).powi(2)).sum::<f32>() < a.far * a.far);
    let some = |bits: &[u32], r: &crate::Run| r.items.clone().any(|t| bits[t as usize / 32] >> (t % 32) & 1 > 0);
    let boxes: Vec<[Vec3; 2]> = scene.runs.iter().filter(|r| some(a.seen, r)).filter(near).map(|r| [r.low, r.high]).collect();
    let parts: Vec<Part> = scene.runs.iter().filter(|r| !scene.thin[r.surface] && (some(&stops, r) || some(a.seen, r))).map(|r| Part { low: r.low, high: r.high, items: r.items.clone(), thin: false }).collect();
    let layers = a.gpu.layers();
    let mut all = Stopped::default();
    let up = a.world.turn([0.0, 1.0, 0.0]);
    for (n, &sun) in suns.iter().enumerate() {
        let rays = Rays::new(sun, &boxes, a.grid, n);
        let mut found = a.gpu.through(&layers, &rays, &parts);
        for p in a.ground.places() {
            let half = a.sight.square / 2.0;
            for high in AIR {
                let corners = [[-half, -half], [half, -half], [half, half], [-half, half]].map(|[x, z]| a.world.place([p[0] + x, p[1] + high, p[2] + z]));
                rays.through(corners, up, |ray, far| found.push((ray, far, NOTHING)));
            }
        }
        all.put(found, a.seen, &stops);
    }
    let held = all.held(scene.corners.len() / 3);
    // What a triangle saves when it goes, and what it costs.
    println!("{} suns, {} rays stopped; {:.0} s", suns.len(), all.starts.len(), start.elapsed().as_secs_f32());
    for few in [1, 2, 4, 8, 16, 32] {
        let lost = all.rays().filter(|ray| !ray.iter().any(|&t| held[t as usize] >= few)).count();
        println!("  {} triangles stop at least {few}: {:.2} % go on", held.iter().filter(|&&h| h >= few).count(), lost as f32 / all.starts.len().max(1) as f32 * 100.0);
    }
    let kept: Vec<u32> = (0..held.len() as u32).filter(|&t| held[t as usize] >= FEW).collect();
    // One that is seen from both sides is there twice.
    let mut once = HashMap::new();
    kept.iter().for_each(|&t| { let mut key = scene.triangle(t).map(|v| v.map(f32::to_bits)); key.sort_unstable(); once.entry(key).or_insert(t); });
    let mut last: Vec<u32> = once.into_values().collect();
    last.sort_unstable();
    last.iter().flat_map(|&t| scene.triangle(t)).flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suns_are_close_together() {
        let all = between(&[[0.0, 0.0, 2.0], [1.0, 0.0, 1.0], [1.0, 0.0, 0.0]]);
        assert_eq!(all.len(), 1 + 12 + 12);
        assert!(all.windows(2).all(|p| dot(p[0], p[1]) > (STEP * 1.3).to_radians().cos()));
    }
    #[test]
    fn what_stops_most_rays_is_kept_alone() {
        let (seen, stops) = (vec![0b1000u32], vec![0b0111u32]);
        let mut all = Stopped::default();
        // Two rays with the first and the second before a floor, one with the first and the third, and one that gets there.
        all.put(vec![(0, 1.0, 0), (0, 2.0, 1), (0, 5.0, 3), (1, 1.0, 0), (1, 2.0, 1), (1, 5.0, 3), (2, 3.0, 2), (2, 1.0, 0), (2, 5.0, 3), (3, 5.0, 3), (3, 6.0, 1)], &seen, &stops);
        assert_eq!(all.starts.len(), 3);
        assert_eq!(all.held(4), [3, 0, 0, 0]);
    }
    #[test]
    fn its_own_relief_is_no_shadow_and_a_body_in_the_air_gets_one() {
        let mut all = Stopped::default();
        all.put(vec![(0, 4.95, 0), (0, 5.0, 3), (1, 1.0, 1), (1, 4.0, NOTHING)], &[0b1000], &[0b0111]);
        assert_eq!(all.rays().map(<[u32]>::to_vec).collect::<Vec<_>>(), [[1]]);
    }
    #[test]
    fn rays_go_through_a_level_square() {
        let rays = Rays::new([0.0, 0.0, 1.0], &[[[0.0, 0.0, 0.0], [4.0, 4.0, 1.0]]], 1.0, 0);
        let mut hits = Vec::new();
        rays.through([[1.5, 1.5, 2.0], [3.5, 1.5, 2.0], [3.5, 3.5, 2.0], [1.5, 3.5, 2.0]], [0.0, 0.0, 1.0], |ray, far| hits.push((ray, far)));
        assert_eq!(hits.len(), 4);
        assert!(hits.iter().all(|h| h.1 == -2.0));
    }
}

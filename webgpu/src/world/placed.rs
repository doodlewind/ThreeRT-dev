//! Copies placed by the GPU. The script gives their poses, and what follows from these for the rays and for the view is
//! worked out where it is needed (`ray/placing.rs`). The GPU keeps both from frame to frame, so only the copies that have
//! moved or come to rest are told to it. Of the others the script hears that is to know something: a copy that comes or
//! goes, or that has another colour.
use super::*;

/// Rows of an affine transform.
type Rows = [f32; 12];

/// Where the object of a batch stands, and what is to be added to that for the last frame.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Parent {
    now: Rows,
    back: Rows,
}

/// A copy in its batch, now and in the last frame.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Copy {
    now: Rows,
    before: Rows,
    slot: u32,
    batch: u32,
    index: u32,
    /// 0: it has just come to rest.
    moves: u32,
}

const _: () = assert!(size_of::<Parent>() == 96 && size_of::<Copy>() == 112);

/// What the GPU has to know of this frame.
#[derive(Default)]
pub struct Placed {
    /// The copies of each batch: the first one, and how many move.
    batches: Vec<(usize, usize)>,
    parents: Vec<Parent>,
    copies: Vec<Copy>,
}

fn bytes<T>(all: &[T]) -> &[u8] {
    // Sound: only for the two structs above, which are `repr(C)` and without padding.
    unsafe { std::slice::from_raw_parts(all.as_ptr().cast(), size_of_val(all)) }
}

impl Placed {
    pub(super) fn clear(&mut self) {
        self.batches.clear();
        self.parents.clear();
        self.copies.clear();
    }

    pub fn copies(&self) -> usize {
        self.copies.len()
    }

    /// How many of them have moved, of one batch or of all.
    pub fn moved(&self, batch: Option<usize>) -> usize {
        batch.map_or_else(|| self.batches.iter().map(|b| b.1).sum(), |b| self.batches[b].1)
    }

    pub fn batches(&self) -> usize {
        self.batches.len()
    }

    /// Adds the places where the copies of a batch that move are and were to those near which the light of earlier frames
    /// counts for little: `MotionRegions` in packages/three/src/hybrid/tables/motion.ts, for all of them at once. `balls` has
    /// the one around the shape, or one for each copy. False: there is no room for all.
    pub fn regions(&self, batch: usize, balls: &[[f32; 4]], regions: &mut Vec<Ball>, most: usize) -> bool {
        let Parent { now: parent, back } = self.parents[batch];
        let end = self.batches.get(batch + 1).map_or(self.copies.len(), |next| next.0);
        let copies = || self.copies[self.batches[batch].0..end].iter().filter(|copy| copy.moves != 0);
        let around = |copy: &Copy| balls.get(if balls.len() > 1 { copy.index as usize } else { 0 }).map_or([0.; 4], |b| b.map(f64::from));
        let last: Rows = std::array::from_fn(|i| parent[i] + back[i]);
        let stretch = |m: &Rows| (0..3).map(|c| [m[c], m[c + 4], m[c + 8]].iter().map(|v| f64::from(v * v)).sum::<f64>()).fold(0., f64::max);
        let (wide, was_wide) = (stretch(&parent).sqrt(), stretch(&last).sqrt());
        // The surfaces around something that moves are part of it.
        const NEAR: f64 = 1.5;

        // Most of the time a region has them all already.
        let (mut low, mut high, mut reach) = ([f64::MAX; 3], [f64::MIN; 3], 0f64);
        for copy in copies() {
            let ball = around(copy);
            let extent = ball[3] * NEAR + distance([ball[0], ball[1], ball[2]], [0.; 3]);
            for m in [&copy.now, &copy.before] {
                for (k, v) in [m[3], m[7], m[11]].into_iter().enumerate() {
                    low[k] = low[k].min(v.into());
                    high[k] = high[k].max(v.into());
                }
                reach = reach.max(stretch(m) * extent * extent);
            }
        }
        if low[0] > high[0] {
            return true;
        }
        let middle: [f64; 3] = std::array::from_fn(|k| (low[k] + high[k]) / 2.);
        let reach = distance(low, high) / 2. + reach.sqrt();
        let all = [Ball { center: at(&parent, middle), radius: reach * wide }, Ball { center: at(&last, middle), radius: reach * was_wide }];
        if regions.iter().any(|r| all.iter().all(|b| distance(r.center, b.center) + b.radius <= r.radius)) {
            return true;
        }

        let mut fits = true;
        for copy in copies() {
            let [x, y, z, radius] = around(copy);
            let (shape, radius) = ([x, y, z], radius * NEAR);
            let mut old = Ball { center: at(&last, at(&copy.before, shape)), radius: radius * was_wide * stretch(&copy.before).sqrt() };
            let new = Ball { center: at(&parent, at(&copy.now, shape)), radius: radius * wide * stretch(&copy.now).sqrt() };
            if distance(old.center, new.center) <= old.radius + new.radius {
                old.unite(new);
                fits &= include(regions, old, most);
            } else {
                fits &= include(regions, old, most);
                fits &= include(regions, new, most);
            }
        }
        fits
    }

    pub fn parent_bytes(&self) -> &[u8] {
        bytes(&self.parents)
    }

    pub fn copy_bytes(&self) -> &[u8] {
        bytes(&self.copies)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ball {
    pub center: [f64; 3],
    pub radius: f64,
}

fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    let [x, y, z] = std::array::from_fn(|k| a[k] - b[k]);
    (x * x + y * y + z * z).sqrt()
}

fn at(m: &Rows, p: [f64; 3]) -> [f64; 3] {
    std::array::from_fn(|r| {
        let [x, y, z, w] = std::array::from_fn(|c| f64::from(m[4 * r + c]));
        x * p[0] + y * p[1] + z * p[2] + w
    })
}

impl Ball {
    /// The smallest around both.
    fn unite(&mut self, other: Self) {
        let apart = distance(self.center, other.center);
        if apart + other.radius <= self.radius {
            return;
        }
        if apart + self.radius <= other.radius {
            *self = other;
            return;
        }
        let radius = (apart + self.radius + other.radius) / 2.;
        let share = (radius - self.radius) / apart;
        self.center = std::array::from_fn(|k| self.center[k] + (other.center[k] - self.center[k]) * share);
        self.radius = radius;
    }
}

fn include(regions: &mut Vec<Ball>, ball: Ball, most: usize) -> bool {
    if !(ball.radius > 0. && ball.radius.is_finite() && ball.center.iter().all(|v| v.is_finite())) {
        return false;
    }
    if let Some(near) = regions.iter_mut().find(|r| distance(r.center, ball.center) < r.radius.max(ball.radius)) {
        near.unite(ball);
    } else if regions.len() < most {
        regions.push(ball);
    } else {
        return false;
    }
    true
}

fn volume(m: [f64; 9]) -> f64 {
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6])
}

/// The rows of a copy's own matrix.
#[inline]
fn rows(m: &[u32; 16]) -> Rows {
    [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14].map(|i| f32::from_bits(m[i]))
}

impl RetainedWorld {
    pub fn placed(&self) -> &Placed {
        &self.placed
    }

    /// Which batch of [`Self::placed`] it is, if anything of it is there.
    pub fn placed_batch(&self, id: PrimitiveId) -> Option<usize> {
        let (epoch, batch) = self.prims.shadow[self.prims.resolve(id)?].listed;
        (epoch == self.epoch && epoch != 0).then_some(batch)
    }

    /// Brings a batch up to date whose slots have been bound. Returns what `sync_primitive_transforms_packed` does, with
    /// [`RAY_BATCH_PLACED`], or `None` if the script has to give each copy to the ray scene.
    pub(super) fn place(
        &mut self, idx: usize, flags: u32, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>, out: &mut [u32],
    ) -> Option<u32> {
        let count = self.prims.instance_count[idx] as usize;
        let base = self.prims.instance_offset[idx] as usize;
        let shadow = &mut self.prims.shadow[idx];
        let slots = &self.prims.ray_slots[idx];
        if slots.is_empty() || !shadow.has_world || shadow.local_bits.len() != count * 16 {
            return None;
        }
        let records = &mut self.instances.records[base..base + count];
        let (local, _) = local[..count * 16].as_chunks::<16>();
        let (last, _) = shadow.local_bits.as_chunks_mut::<16>();
        let before = self.prims.world_matrix[idx];
        let turned = before != *parent;
        let size = volume([0, 4, 8, 1, 5, 9, 2, 6, 10].map(|i| parent[i]));
        let stands = parent.iter().all(|v| (*v as f32).is_finite());
        let had_colors = !shadow.color_bits.is_empty();
        let same = flags & (SYNC_UNWRITTEN | SYNC_FORCE_ALL) == SYNC_UNWRITTEN && !turned && had_colors == colors.is_some();
        let some = shadow.again.take().filter(|_| same).map(|mut copies| {
            copies.sort_unstable();
            copies.dedup();
            copies
        });
        let mut again = Vec::new();
        shadow.color_bits.resize(if colors.is_some() { count * 3 } else { 0 }, 0);

        let placed = &mut self.placed;
        let (first, batch) = (placed.copies.len(), placed.batches.len());
        let (mut emitted, mut moved, mut edits) = (0, 0, false);
        let look = |i: usize| {
            let (now, was) = (&local[i], &mut last[i]);
            let slot = slots.get(i).copied().unwrap_or(u32::MAX);
            let lived = slot != u32::MAX;
            let known = shadow.has_prev[i] && shadow.valid[i] == lived;
            let mut tinted = false;
            if let Some(all) = colors {
                let (src, dst) = (&all[i * 3..i * 3 + 3], &mut shadow.color_bits[i * 3..i * 3 + 3]);
                if !had_colors || !known || src != dst {
                    dst.copy_from_slice(src);
                    let [r, g, b] = [src[0], src[1], src[2]].map(f32::from_bits);
                    records[i].tint = [r, g, b, 1.];
                    tinted = true;
                }
            } else if had_colors {
                records[i].tint = [1.; 4];
                tinted = true;
            }
            let moves = turned || !known || now != was;
            let mut lives = lived;
            if moves {
                let pose = rows(now);
                let inside = volume([0, 1, 2, 4, 5, 6, 8, 9, 10].map(|i| f64::from(pose[i])));
                lives = stands && pose.iter().all(|v| v.is_finite()) && inside * size != 0.;
                if lived && lives {
                    placed.copies.push(Copy { now: pose, before: rows(was), slot, batch: batch as u32, index: i as u32, moves: 1 });
                    moved += 1;
                }
                *was = *now;
                edits = true;
            } else if lived && shadow.was_moving[i] {
                let pose = rows(now);
                placed.copies.push(Copy { now: pose, before: pose, slot, batch: batch as u32, index: i as u32, moves: 0 });
            }
            shadow.was_moving[i] = moves && lived && lives;
            shadow.has_prev[i] = true;
            shadow.valid[i] = lives;

            let comes = lives && !lived;
            let mut dirty = if lives { DIRTY_VALID } else { 0 };
            if tinted { dirty |= DIRTY_COLOR; }
            if comes { dirty |= DIRTY_TRANSFORM; }
            let told = if lives {
                comes || tinted || flags & SYNC_FORCE_ALL != 0 || moves && flags & SYNC_POSES != 0
            } else {
                records[i] = GpuInstance { world_3x4: [0.; 12], motion_3x4: IDENTITY_3X4, meta: [0; 4], ..records[i] };
                lived || !known
            };
            if told {
                let entry = &mut out[emitted * WORLD_SYNC_STRIDE..][..WORLD_SYNC_STRIDE];
                (entry[0], entry[1]) = (i as u32, dirty);
                if comes || lives && flags & SYNC_POSES != 0 {
                    let pose = col_major_to_row_major_3x4(&compose_instance(parent, now).map(|v| v as f32));
                    entry[2..14].copy_from_slice(&pose.map(f32::to_bits));
                    entry[14..].copy_from_slice(&IDENTITY_3X4.map(f32::to_bits));
                }
                emitted += 1;
            }
            // It has to be told that it rests, and after a frame without it that it is there.
            if moves || told {
                again.push(i as u32);
            }
        };
        match some {
            Some(copies) => copies.into_iter().map(|i| i as usize).take_while(|&i| i < count).for_each(look),
            None => (0..count).for_each(look),
        }

        // The records have the poses of the last frame that the GPU did not place.
        shadow.away |= edits;
        shadow.ray_epoch = 0;
        shadow.ray_moves.clear();
        let mut result = emitted as u32 | RAY_BATCH_READY | RAY_BATCH_PLACED;
        let listed = placed.copies.len() - first;
        shadow.again = Some(again);
        if listed > 0 {
            shadow.listed = (self.epoch, batch);
            placed.batches.push((first, moved));
            let back: [f64; 16] = std::array::from_fn(|i| before[i] - parent[i]);
            placed.parents.push(Parent {
                now: col_major_to_row_major_3x4(&parent.map(|v| v as f32)),
                back: col_major_to_row_major_3x4(&back.map(|v| v as f32)),
            });
            if moved > 0 { result |= RAY_BATCH_MOVED; }
            if listed > moved { result |= RAY_BATCH_STOPPED; }
        }
        if turned {
            let depth_center = self.meshes.get(self.prims.mesh[idx].0).map_or([0.; 3], |m| m.depth_center);
            self.prims.world_matrix[idx] = *parent;
            self.prims.world_sphere[idx] = transform_sphere_f64(parent, self.prims.local_cull_sphere[idx]);
            self.prims.depth_point[idx] = transform_point_f64(parent, depth_center);
        }
        Some(result)
    }

    /// Where the copies of a batch stood when it was last brought up to date, as matrices in columns. Leaves out those that
    /// were not there. False: it has none.
    pub fn poses(&self, id: PrimitiveId, out: &mut [f32]) -> bool {
        let Some(idx) = self.prims.resolve(id) else { return false };
        let (shadow, parent) = (&self.prims.shadow[idx], &self.prims.world_matrix[idx]);
        let copies = shadow.local_bits.as_chunks::<16>().0.iter().zip(&shadow.valid);
        for ((local, _), to) in copies.zip(out.as_chunks_mut::<16>().0).filter(|((_, valid), _)| **valid) {
            *to = compose_instance(parent, local).map(|v| v as f32);
        }
        shadow.has_world && !shadow.local_bits.is_empty()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const COUNT: usize = 100;
    pub(crate) const ABSENT: usize = 7;

    /// A batch, and its slots as the script gives them out. `poses` has the matrices of a frame.
    pub(crate) struct Wood {
        pub world: RetainedWorld,
        pub id: PrimitiveId,
        pub entries: Vec<u32>,
        pub slots: Vec<u32>,
        next: u32,
    }

    pub(crate) fn poses(time: f32, far: f32) -> Vec<u32> {
        let mut all = Vec::new();
        for i in 0..COUNT {
            let (turn, size) = (time * 0.01 + i as f32, 0.5 + i as f32 * 0.02);
            let (s, c) = turn.sin_cos();
            let size = if i == ABSENT { 0. } else { size };
            let m = [c * size, 0., -s * size, 0., 0.02 * time, size, 0., 0., s * size, 0., c * size, 0., far + i as f32, time * 0.001, -far, 1.];
            all.extend(m.map(f32::to_bits));
        }
        all
    }

    impl Wood {
        pub fn new(parent: &[f64; 16], first: &[u32]) -> Self {
            let mut world = RetainedWorld::new();
            let mesh = world.insert_mesh(super::super::tests::unit_mesh()).unwrap();
            let material = world.insert_material(super::super::tests::std_material()).unwrap();
            let id = world.insert_primitive(Self::describe(mesh, material, COUNT)).unwrap();
            let mut wood = Self { world, id, entries: vec![0; COUNT * WORLD_SYNC_STRIDE], slots: vec![u32::MAX; COUNT], next: 0 };
            assert_eq!(wood.frame(SYNC_FORCE_ALL, parent, first, None), COUNT as u32);
            wood.commit(COUNT);
            wood
        }

        fn describe(mesh: MeshId, material: MaterialId, count: usize) -> PrimitiveDesc {
            PrimitiveDesc {
                object_id: 1, flags: PrimFlags::VISIBLE, layers: 1, rt_mask: 7, mesh, material, group_order: 0., render_order: 0.,
                instance_count: count as u32, local_cull_sphere: None,
            }
        }

        pub fn resize(&mut self, count: usize) {
            let idx = self.world.prims.resolve(self.id).unwrap();
            assert!(self.world.update_primitive(self.id, Self::describe(self.world.prims.mesh[idx], self.world.prims.material[idx], count)));
            self.slots.resize(count, u32::MAX);
        }

        pub fn frame(&mut self, flags: u32, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>) -> u32 {
            self.world.begin_frame();
            self.world.sync_primitive_transforms_packed(self.id, flags, parent, Some(local), colors, &mut self.entries).unwrap()
        }

        /// The ray scene has been built, with the first `n` entries.
        pub fn commit(&mut self, n: usize) {
            for entry in self.entries.chunks(WORLD_SYNC_STRIDE).take(n) {
                let slot = &mut self.slots[entry[0] as usize];
                if entry[1] & DIRTY_VALID == 0 {
                    *slot = u32::MAX;
                } else if *slot == u32::MAX {
                    *slot = 2 * self.next;
                    self.next += 1;
                }
            }
            self.world.commit_ray_frame();
            assert!(self.world.bind_ray_slots(self.id, self.slots.clone()));
        }

        /// The same, but the host hears only of the copies that have come or gone.
        fn commit_changes(&mut self, n: usize) {
            let mut changed = Vec::new();
            for entry in self.entries.chunks(WORLD_SYNC_STRIDE).take(n) {
                let (copy, slot) = (entry[0], &mut self.slots[entry[0] as usize]);
                if entry[1] & DIRTY_VALID == 0 {
                    *slot = u32::MAX;
                } else if *slot == u32::MAX {
                    *slot = 2 * self.next;
                    self.next += 1;
                } else {
                    continue;
                }
                changed.push((copy, *slot));
            }
            self.world.commit_ray_frame();
            assert!(!self.world.rebind_ray_slots(self.id, &[(COUNT as u32, 0)]));
            assert!(changed.first().is_none_or(|&(copy, slot)| !self.world.rebind_ray_slots(self.id, &[(copy, if slot == u32::MAX { 0 } else { u32::MAX })])));
            assert!(self.world.rebind_ray_slots(self.id, &changed));
        }

        /// A frame of copies that the GPU places: what the host says of all, the copies and flags of the entries, and those
        /// of the GPU.
        fn placed(&mut self, flags: u32, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>) -> (u32, Vec<[u32; 2]>, Vec<[u32; 2]>) {
            let got = self.frame(SYNC_PLACE | flags, parent, local, colors);
            let n = (got & 0xffff) as usize;
            assert_eq!(got & (RAY_BATCH_PLACED | RAY_BATCH_READY), RAY_BATCH_PLACED | RAY_BATCH_READY);
            let copies = &self.world.placed.copies;
            assert!(copies.iter().all(|c| c.slot == self.slots[c.index as usize]));
            let copies = copies.iter().map(|c| [c.index, c.moves]).collect();
            self.commit(n);
            (got & (RAY_BATCH_MOVED | RAY_BATCH_STOPPED), self.entries.chunks(WORLD_SYNC_STRIDE).take(n).map(|e| [e[0], e[1]]).collect(), copies)
        }

        pub fn records(&self) -> &[GpuInstance] {
            let idx = self.world.prims.resolve(self.id).unwrap();
            &self.world.instances.records[self.world.prims.instance_offset[idx] as usize..][..self.world.prims.instance_count[idx] as usize]
        }
    }

    fn moving(but: &[usize]) -> Vec<[u32; 2]> {
        (0..COUNT).filter(|i| *i != ABSENT && !but.contains(i)).map(|i| [i as u32, 1]).collect()
    }

    const HERE: [f64; 16] = [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.];

    #[test]
    fn the_gpu_hears_of_copies_that_move_and_the_script_of_those_that_change_otherwise() {
        const COLOR: u32 = DIRTY_VALID | DIRTY_COLOR;
        const COMES: u32 = DIRTY_VALID | DIRTY_TRANSFORM;
        let mut wood = Wood::new(&HERE, &poses(0., 5.));
        let mut local = poses(1., 5.);
        assert_eq!(wood.placed(0, &HERE, &local, None), (RAY_BATCH_MOVED, vec![], moving(&[])));
        // One of them goes on, and the others are told once that they rest.
        local[12] = 9f32.to_bits();
        let (said, entries, copies) = wood.placed(0, &HERE, &local, None);
        assert_eq!((said, entries, copies.len()), (RAY_BATCH_MOVED | RAY_BATCH_STOPPED, vec![], COUNT - 1));
        assert!(copies.iter().all(|&[i, moves]| moves == u32::from(i == 0)));
        assert_eq!(wood.placed(0, &HERE, &local, None), (RAY_BATCH_STOPPED, vec![], vec![[0, 0]]));
        assert_eq!(wood.placed(0, &HERE, &local, None), (0, vec![], vec![]));

        // Colours, for all and for one. A move does not matter to them.
        let mut colors = vec![1f32.to_bits(); COUNT * 3];
        assert_eq!(wood.placed(0, &HERE, &local, Some(&colors)).1.len(), COUNT - 1);
        colors[3 * 20] = 0;
        local[20 * 16 + 12] = 3f32.to_bits();
        assert_eq!(wood.placed(0, &HERE, &local, Some(&colors)), (RAY_BATCH_MOVED, vec![[20, COLOR]], vec![[20, 1]]));
        // All of them look different, as the script knows.
        let (said, entries, copies) = wood.placed(SYNC_FORCE_ALL, &HERE, &local, Some(&colors));
        assert!(said == RAY_BATCH_STOPPED && entries.len() == COUNT - 1 && entries.iter().all(|e| e[1] == DIRTY_VALID) && copies == [[20, 0]]);

        // One goes while another one comes and the rest moves.
        let mut local = poses(2., 5.);
        local[30 * 16..30 * 16 + 11].fill(0);
        local[ABSENT * 16..][..16].copy_from_slice(&IDENTITY_4X4.map(f32::to_bits));
        let (said, entries, copies) = wood.placed(0, &HERE, &local, Some(&colors));
        assert_eq!((said, entries, copies), (RAY_BATCH_MOVED, vec![[ABSENT as u32, COMES], [30, 0]], moving(&[30])));
        assert_eq!(wood.entries[2..14], IDENTITY_3X4.map(f32::to_bits));
        assert_eq!(wood.placed(0, &HERE, &local, Some(&colors)).2.len(), COUNT - 2);

        // More and fewer of them.
        wood.resize(40);
        assert_eq!(wood.placed(0, &HERE, &local[..40 * 16], Some(&colors)), (0, vec![], vec![]));
        wood.resize(COUNT);
        let (said, entries, copies) = wood.placed(0, &HERE, &local, Some(&colors));
        assert!(said == 0 && copies.is_empty() && entries.iter().map(|e| e[0]).eq(40..COUNT as u32) && entries.iter().all(|e| e[1] == COMES | DIRTY_COLOR));

        // The parent moves all, and hides all.
        let mut there = HERE;
        there[12] = 2.;
        assert_eq!(wood.placed(0, &there, &local, Some(&colors)).2.len(), COUNT - 1);
        let (_, entries, copies) = wood.placed(0, &[0.; 16], &local, Some(&colors));
        assert!(entries.len() == COUNT - 1 && entries.iter().all(|e| e[1] == 0) && copies.is_empty());
        assert_eq!(wood.placed(0, &there, &local, Some(&colors)).1.len(), COUNT - 1);

        // Who has to know where they are gets it.
        local[12] = 4f32.to_bits();
        let (_, entries, _) = wood.placed(SYNC_POSES, &there, &local, Some(&colors));
        assert_eq!((entries, f32::from_bits(wood.entries[5])), (vec![[0, DIRTY_VALID]], 6.));
        let mut known = vec![0f32; COUNT * 16];
        assert!(wood.world.poses(wood.id, &mut known) && known[12] == 6. && known[30 * 16 + 15] == 0.);
    }

    /// Nobody reads the matrices of a batch that rests until someone has written to them, or what else it depends on changes.
    #[test]
    fn a_batch_that_rests_costs_nothing() {
        const SAID: u32 = RAY_BATCH_READY | RAY_BATCH_PLACED;
        let mut wood = Wood::new(&HERE, &poses(0., 5.));
        let mut local = poses(1., 5.);
        let quiet = SYNC_PLACE | SYNC_UNWRITTEN;
        let frame = |wood: &mut Wood, flags, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>| {
            let said = wood.frame(flags, parent, local, colors);
            wood.world.commit_ray_frame();
            (said, wood.world.placed.copies.len())
        };
        // They have moved, and have to be told once that they rest, whoever says that nothing was written.
        assert_eq!(frame(&mut wood, SYNC_PLACE, &HERE, &local, None), (SAID | RAY_BATCH_MOVED, COUNT - 1));
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID | RAY_BATCH_STOPPED, COUNT - 1));
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID, 0));
        // From here on the matrices are not read.
        local[12] = 9f32.to_bits();
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID, 0));
        assert_eq!(frame(&mut wood, SYNC_PLACE, &HERE, &local, None), (SAID | RAY_BATCH_MOVED, 1));
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID | RAY_BATCH_STOPPED, 1));
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID, 0));
        assert_eq!(frame(&mut wood, quiet, &HERE, &local, None), (SAID, 0));
        // The parent, colors, and who asks for all.
        let mut there = HERE;
        there[12] = 2.;
        assert_eq!(frame(&mut wood, quiet, &there, &local, None), (SAID | RAY_BATCH_MOVED, COUNT - 1));
        for _ in 0..3 { frame(&mut wood, quiet, &there, &local, None); }
        let colors = vec![0; COUNT * 3];
        assert_eq!(frame(&mut wood, quiet, &there, &local, Some(&colors)), (SAID | (COUNT - 1) as u32, 0));
        for _ in 0..3 { assert_eq!(frame(&mut wood, quiet, &there, &local, Some(&colors)), (SAID, 0)); }
        assert_eq!(frame(&mut wood, quiet | SYNC_FORCE_ALL, &there, &local, Some(&colors)), (SAID | (COUNT - 1) as u32, 0));
        // Fewer of them, and other slots.
        wood.resize(40);
        assert_eq!(frame(&mut wood, SYNC_PLACE, &there, &local[..40 * 16], Some(&colors)), (SAID, 0));
        local[0] = 0;
        assert_eq!(frame(&mut wood, quiet, &there, &local[..40 * 16], Some(&colors)), (SAID, 0));
        assert!(wood.world.bind_ray_slots(wood.id, wood.slots.clone()));
        assert_eq!(frame(&mut wood, quiet, &there, &local[..40 * 16], Some(&colors)), (SAID | RAY_BATCH_MOVED, 1));
    }

    /// Who tells which copies it has written to hears the same of all as who has every one of them looked at.
    #[test]
    fn copies_that_are_told_of_are_as_good_as_all() {
        let [mut told, mut all] = [0; 2].map(|_| Wood::new(&HERE, &poses(0., 5.)));
        let (mut local, mut colors, mut parent, mut seed) = (poses(0., 5.), vec![1f32.to_bits(); COUNT * 3], HERE, 7u32);
        let mut random = |n: u32| {
            seed = (u64::from(seed) * 48271 % 0x7fff_ffff) as u32;
            seed % n
        };
        let mut looked = 0;
        for step in 0..400 {
            let mut ranges = Vec::new();
            for _ in 0..random(4) {
                let first = random(COUNT as u32) as usize;
                let end = (first + 1 + random(3) as usize).min(COUNT);
                for i in first..end {
                    match random(4) {
                        0 => local[16 * i..][..11].fill(0),
                        1 => local[16 * i..][..16].copy_from_slice(&IDENTITY_4X4.map(f32::to_bits)),
                        2 => local[16 * i + 12] = (random(50) as f32).to_bits(),
                        _ => colors[3 * i] = random(9),
                    }
                }
                // The array has more places than there are copies.
                let past = if end == COUNT { random(5) } else { 0 };
                ranges.push([first as u32, end as u32 + past]);
            }
            if random(20) == 0 { parent[12] = f64::from(random(9)); }
            // A frame that is given up has read some of them, and the next one does not know that.
            let lost = random(15) == 0;
            let force = if lost || random(20) == 0 { SYNC_FORCE_ALL } else { 0 };
            told.world.written(told.id, &ranges);
            looked += told.world.prims.shadow[told.world.prims.resolve(told.id).unwrap()].again.as_ref().map_or(COUNT, Vec::len);
            let hear = |wood: &mut Wood, flags| {
                let said = wood.frame(SYNC_PLACE | force | flags, &parent, &local, Some(&colors));
                let n = (said & 0xffff) as usize;
                let copies: Vec<_> = wood.world.placed.copies.clone();
                (said, wood.entries[..n * WORLD_SYNC_STRIDE].to_vec(), copies)
            };
            let (a, b) = (hear(&mut told, SYNC_UNWRITTEN), hear(&mut all, 0));
            assert_eq!(a, b, "step {step}");
            told.commit_changes((a.0 & 0xffff) as usize);
            all.commit((a.0 & 0xffff) as usize);
            assert_eq!(told.slots, all.slots);
        }
        assert!(looked < 400 * COUNT / 4, "{looked}");
        assert_eq!(told.records().iter().map(|r| r.tint).collect::<Vec<_>>(), all.records().iter().map(|r| r.tint).collect::<Vec<_>>());
    }

    /// After any changes, the script can take a batch back as if the GPU had never had it.
    #[test]
    fn a_batch_comes_back_from_the_gpu_whole() {
        let [mut wood, mut plain] = [0; 2].map(|_| Wood::new(&HERE, &poses(0., 5.)));
        let mut colors = vec![1f32.to_bits(); COUNT * 3];
        for step in 1..5 {
            let mut local = poses(step as f32, 5.);
            local[step * 16..step * 16 + 11].fill(0);
            colors[step * 30] = 0;
            for (wood, place) in [(&mut wood, SYNC_PLACE), (&mut plain, 0)] {
                let n = wood.frame(place, &HERE, &local, Some(&colors)) & 0xffff;
                wood.commit(n as usize);
            }
        }
        assert_ne!(wood.records(), plain.records());
        let local = poses(6., 5.);
        for wood in [&mut wood, &mut plain] {
            assert_eq!(wood.frame(0, &HERE, &local, Some(&colors)), COUNT as u32);
        }
        assert_eq!(wood.records(), plain.records());
        assert_eq!(wood.entries, plain.entries);
    }

    #[test]
    fn regions_cover_what_moves_and_stay_few() {
        let mut wood = Wood::new(&HERE, &poses(0., 5.));
        let mut step = |time: f32| {
            let (said, ..) = wood.placed(0, &HERE, &poses(time, 5.), None);
            (said, std::mem::take(&mut wood.world.placed))
        };
        let ball = [[0., 0.5, 0., 1.]];
        let (said, placed) = step(1.);
        assert_eq!((said, placed.moved(None), placed.moved(Some(0))), (RAY_BATCH_MOVED, COUNT - 1, COUNT - 1));
        let mut regions = Vec::new();
        assert!(placed.regions(0, &ball, &mut regions, 16) && regions.len() < 16);
        for copy in &placed.copies {
            let center = [f64::from(copy.now[3]), 0.5, -5.];
            assert!(regions.iter().any(|b| distance(b.center, center) <= b.radius), "copy {} in {regions:?}", copy.index);
        }
        // Something that has them all is left as it is.
        let all = vec![Ball { center: [50., 0., 0.], radius: 500. }];
        let mut known = all.clone();
        assert!(placed.regions(0, &ball, &mut known, 16));
        assert_eq!(known, all);
        assert!(!placed.regions(0, &[[0., 0., 0., 0.01]], &mut Vec::new(), 2));
        // Each with a shape of its own: one of them reaches far.
        let mut balls = [[0f32, 0., 0., 0.01]; COUNT];
        balls[0][3] = 400.;
        let mut regions = Vec::new();
        assert!(placed.regions(0, &balls, &mut regions, 16) && regions.len() == 1 && regions[0].radius >= 300.);
        // While they rest, nothing moves.
        let (said, placed) = step(1.);
        assert_eq!((said, placed.moved(None)), (RAY_BATCH_STOPPED, 0));
        let mut none = Vec::new();
        assert!(placed.regions(0, &ball, &mut none, 16) && none.is_empty());
    }
}

//! The camera, and what of the street it needs. The street comes with lists of
//! what shows from each place a walker can be at, in the view and in its mirror
//! image (ThreeRT's console/still).
use crate::data::{asset, file};
use crate::walk::Pose;
use std::sync::Arc;
use threert_still::{Choice, Eye, Key, List, Lists, Still, View};

pub const WALK_BUDGET: u32 = 98_000;
pub const AIR_BUDGET: u32 = 99_000;
/// Pixels by which the street may be off, before the budget has a say.
pub const ERROR: f32 = 1.;
pub type Vec3 = [f32; 3];

pub fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn mul(a: Vec3, b: f32) -> Vec3 {
    [a[0] * b, a[1] * b, a[2] * b]
}

pub struct Camera {
    pub eye: Vec3,
    pub axes: [Vec3; 3],
    pub tan: [f32; 2],
    planes: [Vec3; 5],
}

impl Camera {
    pub fn new(p: Pose) -> Self {
        let (sy, cy) = p.yaw.sin_cos();
        let (sp, cp) = p.pitch.sin_cos();
        let x = [sy, -cy, 0.];
        let y = [-sp * cy, -sp * sy, cp];
        let f = [cp * cy, cp * sy, sp];
        let ty = (p.fov.to_radians() * 0.5).tan();
        let tx = ty * 960. / 544.;
        let axes = [mul(x, 1. / tx), mul(y, 1. / ty), f];
        let planes = [
            f,
            sub(f, axes[0]),
            sub(f, mul(axes[0], -1.)),
            sub(f, axes[1]),
            sub(f, mul(axes[1], -1.)),
        ];
        Self {
            eye: p.eye,
            axes,
            tan: [tx, ty],
            planes,
        }
    }

    pub fn mirror(&self, [sx, sy, z]: Vec3) -> Self {
        let n = [-sx, -sy, 1.];
        let k = 2. / dot(n, n);
        let reflect = |a: Vec3| sub(a, mul(n, k * dot(a, n)));
        let eye = sub(self.eye, mul(n, k * (self.eye[2] - z)));
        Self {
            eye,
            axes: self.axes.map(reflect),
            planes: self.planes.map(reflect),
            tan: self.tan,
        }
    }

    /// z in clip space is the first times w plus the second. The street ends at
    /// 0.998 of the depth range; the dome is behind it.
    const DEPTH: [f32; 2] = {
        let (near, far) = (0.125, 790.);
        [
            0.998 * (far + near) / (far - near),
            -0.998 * 2. * near * far / (far - near),
        ]
    };
    /// A frame with these columns, `offset` from the eye, to clip space.
    pub fn place(&self, columns: [Vec3; 3], offset: Vec3) -> [f32; 16] {
        let [x, y, f] = self.axes;
        let [a, b] = Self::DEPTH;
        let row = |v: Vec3, more: f32| {
            let [p, q, r] = columns.map(|c| dot(v, c));
            [p, q, r, dot(v, offset) + more]
        };
        let rows = [row(x, 0.), row(y, 0.), row(mul(f, a), b), row(f, 0.)];
        std::array::from_fn(|n| rows[n / 4][n % 4])
    }
    // Fold the millimetre decode into the matrix. Subtract the eye from
    // the batch origin before applying projection to keep small details stable.
    pub fn matrix(&self, origin: Vec3, unit: f32) -> [f32; 16] {
        let columns = [[unit, 0., 0.], [0., unit, 0.], [0., 0., unit]];
        self.place(columns, sub(origin, self.eye))
    }

    pub fn sees(&self, center: Vec3, radius: f32) -> bool {
        let d = sub(center, self.eye);
        self.planes
            .iter()
            .all(|&n| dot(n, d) >= -radius * dot(n, n).sqrt())
    }
}

/// Bytes of a vertex: position, directions to the lamps, map, colour and light.
pub const STRIDE: usize = 20;
/// Lines of the picture.
const LINES: f32 = 544.;

/// Lists in memory at once: those of the view and the mirror from here, from
/// where the camera is going, and what the GPU still draws.
pub const SLOTS: usize = 8;

/// The street as ThreeRT prepared it for every device (tools/still/street.py),
/// in what this one has room for.
pub struct City {
    pub still: Arc<Still>,
    /// The box around each block, for the light map.
    pub bounds: Vec<(Vec3, Vec3)>,
    /// Materials without a mirror image of their own: the ground, that has it.
    pub ground: Vec<bool>,
    water: Vec<bool>,
    /// The numbers of the views that there are lists for: dry, wet, mirror.
    views: [usize; 3],
}

#[derive(Default)]
pub struct Draws {
    pub choice: Choice,
    /// Of the lists' buffers, the one that the draws' indices are in. None: those
    /// of the blocks.
    pub slot: Option<usize>,
}
impl Draws {
    pub fn clear(&mut self) {
        self.choice.draws.clear();
        self.choice.triangles = 0;
    }
}

/// What shows from where the camera is. The lists of the next places come
/// before it is there.
pub struct Around {
    lists: Lists,
    eye: Eye,
    /// For the view and for the mirror, each with where it was right.
    now: [Option<(Arc<List>, Vec3)>; 2],
    /// Those that the GPU may still draw from.
    before: [[Option<Arc<List>>; 2]; 3],
    last: Vec3,
    /// Metres a second.
    pace: Vec3,
    keys: Vec<Key>,
    /// Pictures that had to be chosen here, for want of a list.
    pub missed: u32,
}
impl Around {
    /// A list is good for so many metres beyond its place.
    const NEAR: f32 = 4.;
    pub fn new(city: &City, corners: Vec<Vec<u16>>, slots: Vec<&'static mut [u16]>) -> Result<Self, String> {
        let files = (0..city.still.list_files()).map(|n| file(&format!("still-lists{n}"))).collect::<Result<_, _>>()?;
        let lists = Lists::new(city.still.clone(), files, corners, slots).map_err(|e| e.to_string())?;
        Ok(Self { lists, eye: city.still.eye(), now: [None, None], before: Default::default(), last: [0.; 3], pace: [0.; 3], keys: Vec::new(), missed: 0 })
    }
    /// The camera moved.
    pub fn go(&mut self, city: &City, eye: Vec3, wet: bool, mirror: bool, dt: f32) -> Result<(), String> {
        let step = sub(eye, self.last);
        // A jump is no speed.
        let far = dot(step, step) > 9.;
        self.pace = std::array::from_fn(|k| if far { 0. } else { self.pace[k] + (step[k] / dt - self.pace[k]) * (4. * dt).min(1.) });
        self.last = eye;
        self.before.rotate_right(1);
        self.before[0] = self.now.each_ref().map(|list| list.as_ref().map(|(list, _)| list.clone()));
        let [dry, soaked, reflected] = city.views;
        let views = [Some(if wet { soaked } else { dry }), mirror.then_some(reflected)];
        self.keys.clear();
        for ahead in [0., 0.5, 1.1] {
            if let Some(row) = city.still.row(std::array::from_fn(|k| eye[k] + self.pace[k] * ahead)) {
                for key in views.iter().flatten().map(|&v| (row, v)) {
                    if !self.keys.contains(&key) {
                        self.keys.push(key);
                    }
                }
            }
        }
        self.lists.want(&self.keys)?;
        let here = city.still.row(eye);
        for (now, view) in self.now.iter_mut().zip(views) {
            let fresh = here.zip(view).and_then(|key| self.lists.get(key));
            if let Some(list) = fresh {
                *now = Some((list, eye));
            } else if now.as_ref().is_some_and(|(list, at)| {
                let d = sub(eye, *at);
                // The view of dry ground does for wet ground until its own is there.
                view.is_none() || here.is_none() || dot(d, d) > Self::NEAR * Self::NEAR || (list.key.1 == reflected) != (view == Some(reflected))
            }) {
                *now = None;
            }
        }
        Ok(())
    }
}

impl City {
    pub fn load() -> Result<Self, String> {
        let still = Still::read(&asset("still")?)?;
        if still.blocks.iter().any(|b| b.stride as usize != STRIDE) || still.parts.len() > 16 {
            return Err("a street for another console".into());
        }
        let named = |names: &[&str]| still.materials.iter().map(|m| names.contains(&m.as_str())).collect();
        let view = |name: &str| still.views.iter().position(|v| v == name).ok_or_else(|| format!("no lists for {name}"));
        Ok(Self {
            bounds: still.bounds(),
            ground: named(&["road", "flags", "paving", "water"]),
            water: named(&["water"]),
            views: [view("dry")?, view("wet")?, view("mirror")?],
            still: Arc::new(still),
        })
    }
    fn view(cam: &Camera) -> [[f32; 4]; 5] {
        cam.planes.map(|n| [n[0], n[1], n[2], -dot(n, cam.eye)])
    }
    /// What the camera sees. `error` in pixels and `budget` count where there is
    /// no list, as from high above.
    pub fn select(&self, cam: &Camera, around: &mut Around, draws: &mut Draws, budget: u32, error: f32, wet: bool) {
        if let Some((list, _)) = &around.now[0] {
            draws.slot = Some(list.slot);
            return self.still.pick(list, &Self::view(cam), cam.eye, &mut draws.choice);
        }
        draws.slot = None;
        around.missed += 1;
        self.still.stand(&mut around.eye, cam.eye);
        let radians = 2. * cam.tan[1] / LINES * error;
        // There are no puddles on dry ground.
        let without: &[bool] = if wet { &[] } else { &self.water };
        self.still.choose(&around.eye, &View { planes: &Self::view(cam), radians, budget, without }, &mut draws.choice);
    }
    /// What the ground mirrors: nothing until its list is there.
    pub fn reflections(&self, cam: &Camera, around: &Around, draws: &mut Draws) {
        draws.clear();
        if let Some((list, _)) = &around.now[1] {
            draws.slot = Some(list.slot);
            self.still.pick(list, &Self::view(cam), cam.eye, &mut draws.choice);
        }
    }
}

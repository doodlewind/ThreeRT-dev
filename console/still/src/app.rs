//! What a script says of a picture, for renderers in Rust: the channels of
//! `console/ps3/native/scene.h` that a still scene needs. The script is
//! TypeScript that tsn compiled, such as `app/walk.ts`; it runs without a change on
//! every console, and this is where its numbers arrive.
use crate::{Vec3, GLANCE};

const NAMES: i32 = 0;
const VIEW: i32 = 1;
const PARAMS: i32 = 2;
const NODES: i32 = 4;
const QUADS: i32 = 5;
const MODELS: i32 = 6;
const POSES: i32 = 7;
/// What the script can ask for: a glance at a picture that is done, and the number of that picture.
const SEEN: i32 = 0;
const SEEN_OF: i32 = 1;
/// And what the game says of the picture, if it runs apart from the player (app/apart.ts).
const FAR: i32 = 2;
/// Numbers of a view.
const RECORD: usize = 40;
/// Numbers of a node.
const NODE: usize = 32;
/// Numbers of a pose.
const POSE: usize = 8;

/// A camera, in the coordinates of the scene.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Shot {
    pub right: Vec3,
    pub up: Vec3,
    pub forward: Vec3,
    pub eye: Vec3,
    /// Degrees from top to bottom.
    pub fov: f32,
    pub near: f32,
    pub far: f32,
    /// What it stands on and where that is: `x a + y b + z c + d` is 0 on it.
    pub plane: [f32; 4],
    /// Whether that mirrors.
    pub mirror: bool,
}
impl Shot {
    /// The same picture of what `plane` mirrors: everything is on the other side in it, so what faces the camera runs the other
    /// way round. None if nothing mirrors, or if the eye is below it.
    pub fn mirrored(&self) -> Option<Self> {
        let n = [self.plane[0], self.plane[1], self.plane[2]];
        let dot = |v: Vec3| n[0] * v[0] + n[1] * v[1] + n[2] * v[2];
        let over = dot(self.eye) + self.plane[3];
        let turn = |v: Vec3, by: f32| -> Vec3 { std::array::from_fn(|k| v[k] - 2.0 * by * n[k]) };
        let way = |v: Vec3| turn(v, dot(v));
        (self.mirror && over > 0.0).then(|| Self { right: way(self.right), up: way(self.up), forward: way(self.forward), eye: turn(self.eye, over), ..*self })
    }
    /// What lies a metre above the plane and a metre away is so much of the picture's height lower in the mirror's, where the
    /// materials ask for `lowered`: the plane is even, and the ground is not.
    pub fn lowered(&self, [_, up]: [f32; 2]) -> f32 {
        (self.up[0] * self.plane[0] + self.up[1] * self.plane[1] + self.up[2] * self.plane[2]) / up
    }
    /// The tangents of the half angles to the side and up, for a picture so much
    /// wider than high.
    pub fn tan(&self, aspect: f32) -> [f32; 2] {
        let up = (self.fov.to_radians() * 0.5).tan();
        [up * aspect, up]
    }
    /// What is in the picture is in front of all of these: `x a + y b + z c + d`
    /// is at least 0.
    pub fn planes(&self, [side, up]: [f32; 2]) -> [[f32; 4]; 5] {
        let edge = |axis: Vec3, tan: f32| -> Vec3 { std::array::from_fn(|k| self.forward[k] * tan + axis[k]) };
        let away = |v: Vec3| v.map(|v| -v);
        [self.forward, edge(self.right, side), edge(away(self.right), side), edge(self.up, up), edge(away(self.up), up)]
            .map(|n| [n[0], n[1], n[2], -(n[0] * self.eye[0] + n[1] * self.eye[1] + n[2] * self.eye[2])])
    }
    /// From steps of `unit` around `origin` to the picture, by rows: x and y from -w to w, and z from -w to a little less
    /// than w, for a sky behind everything. The eye is taken from the origin first, so that small things far from the
    /// middle of the scene stay where they are.
    pub fn matrix(&self, [side, up]: [f32; 2], origin: Vec3, unit: f32) -> [f32; 16] {
        let (near, far) = (self.near, self.far);
        let (a, b) = (0.998 * (far + near) / (far - near), -0.998 * 2.0 * near * far / (far - near));
        let away: Vec3 = std::array::from_fn(|k| origin[k] - self.eye[k]);
        let row = |axis: Vec3, by: f32, more: f32| -> [f32; 4] {
            std::array::from_fn(|k| if k < 3 { axis[k] * by * unit } else { (axis[0] * away[0] + axis[1] * away[1] + axis[2] * away[2]) * by + more })
        };
        let rows = [row(self.right, 1.0 / side, 0.0), row(self.up, 1.0 / up, 0.0), row(self.forward, a, b), row(self.forward, 1.0, 0.0)];
        std::array::from_fn(|n| rows[n / 4][n % 4])
    }
}

/// Something that moves: which model, where it is, and what its material makes of it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Node {
    /// A number in `App::models`.
    pub model: usize,
    /// How it is bent: a number in `App::poses`.
    pub pose: Option<usize>,
    /// Whether the view goes without it, and whether the mirror does.
    pub hidden: [bool; 2],
    /// Metres from its origin down to the ground that its shadow falls on, or less than 0 for none.
    pub high: f32,
    /// From its own coordinates to those of the scene, by rows.
    pub matrix: [[f32; 4]; 3],
    pub value: [[f32; 4]; 4],
}

/// How something is bent: four poses of its model, and how much of each.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Pose {
    pub rows: [u32; 4],
    pub shares: [f32; 4],
}

/// A piece of what one reads over the picture: x, y, width and height in a space of 1280 by 720, two corners in the picture of
/// the letters, then red, green, blue and how much of it.
pub type Quad = [f32; 12];

/// The last of everything that the script submitted.
#[derive(Default)]
pub struct App {
    pub shot: Shot,
    /// The names of the models that the nodes are of.
    pub models: Vec<String>,
    pub nodes: Vec<Node>,
    pub poses: Vec<Pose>,
    pub quads: Vec<Quad>,
    names: Vec<String>,
    values: Vec<[f32; 4]>,
    /// By this the script knows the picture again, 1 or more.
    pub number: f32,
    seen: (Vec<u8>, f32),
    /// The row of numbers that came last from a game that runs apart.
    pub far: Vec<u8>,
    /// It wants to end.
    pub leave: bool,
}
impl App {
    /// `data` as the script has it in memory. Channels that a still scene has no
    /// use for are left out.
    pub fn submit(&mut self, channel: i32, data: &[u8]) {
        let number = |n: usize| data.get(n * 4..n * 4 + 4).map_or(0.0, |b| f32::from_ne_bytes([b[0], b[1], b[2], b[3]]));
        match channel {
            NAMES => {
                // "name\0name:rows\0\0"
                self.names.clear();
                for text in data.split(|&b| b == 0).take_while(|t| !t.is_empty()) {
                    let text = String::from_utf8_lossy(text);
                    let (name, rows) = text.split_once(':').map_or((&*text, 1), |(name, rows)| (name, rows.parse().unwrap_or(1)));
                    let name = name.strip_prefix("p_").unwrap_or(name);
                    self.names.extend((0..rows).map(|row| if row == 0 { name.to_string() } else { format!("{name}:{row}") }));
                }
                self.values = vec![[0.0; 4]; self.names.len()];
            }
            VIEW if data.len() >= RECORD * 4 => {
                let three = |n: usize| [number(n), number(n + 1), number(n + 2)];
                self.shot = Shot { right: three(0), up: three(3), forward: three(6), eye: three(9), fov: number(12), near: number(13), far: number(14), plane: std::array::from_fn(|k| number(24 + k)), mirror: number(29) > 0.0 };
                self.number = number(31);
            }
            PARAMS => self.values.iter_mut().enumerate().for_each(|(n, row)| *row = std::array::from_fn(|k| number(n * 4 + k))),
            MODELS => self.models = data.split(|&b| b == 0).take_while(|t| !t.is_empty()).map(|t| String::from_utf8_lossy(t).into_owned()).collect(),
            NODES => {
                self.nodes.clear();
                self.nodes.extend((0..data.len() / (NODE * 4)).map(|i| {
                    let at = |n: usize| number(i * NODE + n);
                    let rows = |first: usize, r: usize| std::array::from_fn(|k| at(first + r * 4 + k));
                    Node { model: at(0) as usize, pose: (at(1) >= 0.0).then(|| at(1) as usize), hidden: [1, 2].map(|bit| at(2) as u32 & bit > 0), high: at(3), matrix: std::array::from_fn(|r| rows(4, r)), value: std::array::from_fn(|r| rows(16, r)) }
                }));
            }
            POSES => {
                self.poses.clear();
                self.poses.extend((0..data.len() / (POSE * 4)).map(|i| Pose { rows: std::array::from_fn(|k| number(i * POSE + k) as u32), shares: std::array::from_fn(|k| number(i * POSE + 4 + k)) }));
            }
            QUADS => {
                self.quads.clear();
                self.quads.extend((0..data.len() / size_of::<Quad>()).map(|i| std::array::from_fn(|k| number(i * 12 + k))));
            }
            255 => self.leave = true,
            _ => {}
        }
    }
    /// The picture that had this `number` is done, and these are the colours that the display shows of it at `Meter::places`.
    pub fn see(&mut self, number: f32, colours: impl Iterator<Item = [u8; 3]>) {
        self.seen.0.clear();
        self.seen.0.extend(colours.take(GLANCE[0] * GLANCE[1]).flat_map(|[r, g, b]| [255, r, g, b]));
        self.seen.1 = number;
    }
    /// The other way round than `submit`: how many bytes the script gets.
    pub fn receive(&self, channel: i32, into: &mut [u8]) -> usize {
        let number = self.seen.1.to_ne_bytes();
        let from: &[u8] = match channel {
            SEEN => &self.seen.0,
            SEEN_OF => &number,
            FAR => &self.far,
            _ => &[],
        };
        let n = from.len().min(into.len());
        into[..n].copy_from_slice(&from[..n]);
        n
    }
    /// What is on of the lights of what stands: a number in `HOURS`.
    pub fn hours(&self) -> usize {
        self.param("lit").map_or(0, |v| (v[0] as usize).min(2))
    }
    /// Towards the sun, and the cosine of the angle from there up to which one sees something of it.
    pub fn sun(&self) -> Option<(Vec3, f32)> {
        self.param("towards").map(|[x, y, z, cosine]| ([x, y, z], cosine))
    }
    fn param(&self, name: &str) -> Option<[f32; 4]> {
        self.names.iter().position(|n| n == name).map(|n| self.values[n])
    }
    /// What the materials read, by the names they have there.
    pub fn params(&self) -> impl Iterator<Item = (&str, [f32; 4])> {
        self.names.iter().map(String::as_str).zip(self.values.iter().copied())
    }
}

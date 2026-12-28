//! What moves about in a scene: the models that `app/bodies.py` wrote, for the nodes that a script submits. A node has a
//! place and a light of its own, and all of it is of one level, so there is little to choose. A renderer draws it as if
//! it stood still at its origin and the camera went round it: with `Shot::about` a mesh is drawn like any block of the
//! scene. Its four values go to the program as `node0` to `node3`.
use crate::{look::COARSER, App, Node, Pose, Reader, Shot, Vec3};

/// Bytes of a vertex in one pose: its place in 16 bits a number, then where it faces and what goes with that.
const ROW: u32 = 12;

/// Indices that count from the first of some vertices, a number of them for each level.
#[derive(Clone, Debug)]
pub struct Mesh {
    pub material: String,
    /// It darkens or hides a little of what is behind it: to be drawn after everything solid, and to hide nothing whole.
    pub blends: bool,
    pub origin: Vec3,
    /// Metres of a position's step.
    pub unit: f32,
    pub stride: u32,
    /// Bytes to the vertices in the data, and how many there are.
    pub vertices: u32,
    pub count: u32,
    /// How many poses it has if it bends, and bytes to the first of them: `ROW` for each vertex, one pose after the other. The
    /// vertices then hold the rest, which is the same in all of them.
    pub poses: [u32; 2],
    /// By level: bytes to its 16-bit indices, and how many.
    levels: Vec<[u32; 2]>,
}
#[derive(Clone, Debug)]
pub(crate) struct Model {
    name: String,
    pub middle: Vec3,
    pub radius: f32,
    errors: Vec<f32>,
    /// Its meshes: the first, and after the last.
    meshes: [usize; 2],
}
#[derive(Clone, Debug, Default)]
pub struct Bodies {
    pub meshes: Vec<Mesh>,
    models: Vec<Model>,
}
/// A mesh of a node to draw.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Moving {
    /// Which of `App::nodes`, and of `Bodies::meshes`.
    pub node: usize,
    pub mesh: usize,
    /// Bytes to the first index, and how many.
    pub indices: u32,
    pub count: u32,
    /// Metres to the nearest of it.
    pub near: f32,
}

impl Bodies {
    pub(crate) fn model(&self, app: &App, node: &Node) -> Option<&Model> {
        app.models.get(node.model).and_then(|name| self.models.iter().find(|m| m.name == *name))
    }
    /// All that there is of a model whose nearest is `near` metres away.
    pub(crate) fn meshes(&self, model: &Model, node: usize, near: f32, radians: f32, out: &mut Vec<Moving>) {
        let level = model.errors.iter().rposition(|&e| e <= radians * near).unwrap_or(0);
        out.extend((model.meshes[0]..model.meshes[1]).filter_map(|mesh| {
            let [indices, count] = self.meshes[mesh].levels[level];
            (count > 0).then_some(Moving { node, mesh, indices, count, near })
        }));
    }
    /// What there is, and the bytes that a GPU gets.
    pub fn read(bytes: &[u8]) -> Result<(Self, &[u8]), String> {
        let mut r = Reader(bytes);
        if r.take(4)? != b"BOD2" {
            return Err("not bodies of this version".into());
        }
        let mut out = Self::default();
        for _ in 0..r.list(4, 0)? {
            let (name, middle, radius) = (r.text()?, r.vec3()?, r.float()?);
            let errors = (0..r.list(4, 1)?).map(|_| r.float()).collect::<Result<Vec<_>, _>>()?;
            let first = out.meshes.len();
            for _ in 0..r.list(4, 1)? {
                let (material, origin, unit, stride, vertices, count) = (r.text()?, r.vec3()?, r.float()?, r.word()?, r.word()?, r.word()?);
                let poses = [r.word()?, r.word()?];
                let levels = errors.iter().map(|_| Ok([r.word()?, r.word()?])).collect::<Result<_, String>>()?;
                out.meshes.push(Mesh { blends: matches!(material.as_str(), "glass" | "shade" | "rain"), material, origin, unit, stride, vertices, count, poses, levels });
            }
            out.models.push(Model { name, middle, radius, errors, meshes: [first, out.meshes.len()] });
        }
        let size = r.word()? as usize;
        let data = r.take(size)?;
        let inside = |m: &Mesh| {
            let end = m.vertices as u64 + m.count as u64 * m.stride as u64;
            let bent = m.poses[1] as u64 + m.poses[0] as u64 * m.count as u64 * ROW as u64;
            m.count > 0 && end.max(bent) <= size as u64 && m.levels.iter().all(|&[at, n]| at % 2 == 0 && at as u64 + n as u64 * 2 <= size as u64 && data[at as usize..][..n as usize * 2].chunks_exact(2).all(|i| (u16::from_le_bytes([i[0], i[1]]) as u32) < m.count))
        };
        out.meshes.iter().all(inside).then_some((out, data)).ok_or_else(|| "bodies with numbers that lead nowhere".into())
    }
    /// What of the script's nodes is in front of all `planes`, as fine as an error of `radians` asks for, in the order in which
    /// it is drawn: the solid, the nearest first, then what blends, the farthest first and a body's shade before its panes.
    /// For a mirror only what is solid, and coarser.
    pub fn choose(&self, app: &App, eye: Vec3, planes: &[[f32; 4]], radians: f32, mirror: bool, out: &mut Vec<Moving>) {
        out.clear();
        let radians = if mirror { radians * COARSER } else { radians };
        for (node, n) in app.nodes.iter().enumerate() {
            let Some(model) = self.model(app, n) else { continue };
            let at = n.place(model.middle);
            if n.hidden[mirror as usize] || planes.iter().any(|p| p[0] * at[0] + p[1] * at[1] + p[2] * at[2] + p[3] < -model.radius) {
                continue;
            }
            let away: Vec3 = std::array::from_fn(|k| at[k] - eye[k]);
            let near = ((away[0] * away[0] + away[1] * away[1] + away[2] * away[2]).sqrt() - model.radius).max(0.0);
            self.meshes(model, node, near, radians, out);
        }
        out.retain(|m| !(mirror && self.meshes[m.mesh].blends));
        let blends = |m: &Moving| self.meshes[m.mesh].blends;
        out.sort_by(|a, b| match (blends(a), blends(b)) {
            (true, true) => b.near.total_cmp(&a.near).then(b.mesh.cmp(&a.mesh)),
            (false, false) => a.near.total_cmp(&b.near),
            (a, b) => a.cmp(&b),
        });
    }
}
impl Mesh {
    /// Bytes to the vertices in each of the poses that `pose` is made of, for one that bends.
    pub fn rows(&self, pose: Pose) -> Option<[u32; 4]> {
        let [poses, first] = self.poses;
        (poses > 0).then(|| pose.rows.map(|row| first + row.min(poses - 1) * self.count * ROW))
    }
    /// Bytes from one vertex to the next in each of its buffers: those of four poses for one that bends, and its own.
    pub fn strides(&self) -> impl Iterator<Item = u32> {
        std::iter::repeat_n(ROW, if self.poses[0] > 0 { 4 } else { 0 }).chain([self.stride])
    }
}
impl App {
    /// How something of the script is bent: as in its model's first pose, if it does not say.
    pub fn pose(&self, node: &Node) -> Pose {
        node.pose.and_then(|n| self.poses.get(n)).copied().unwrap_or(Pose { rows: [0; 4], shares: [1.0, 0.0, 0.0, 0.0] })
    }
}
impl Node {
    /// Where something of it is in the scene.
    pub fn place(&self, p: Vec3) -> Vec3 {
        self.matrix.map(|r| r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3])
    }
}
impl Shot {
    /// The same picture, for whoever counts from a node: along its axes, from its origin. For one as large as its model.
    pub fn about(&self, node: &Node) -> Self {
        let m = &node.matrix;
        let along = |v: Vec3| -> Vec3 { std::array::from_fn(|k| m[0][k] * v[0] + m[1][k] * v[1] + m[2][k] * v[2]) };
        Self { right: along(self.right), up: along(self.up), forward: along(self.forward), eye: along(std::array::from_fn(|k| self.eye[k] - m[k][3])), ..*self }
    }
}

//! What bodies keep from the ground around the eye: a picture of that from above, which the ground's programs read
//! (`app/materials.ts`, `SHADOW` and `NEAR`). First each body as its shadow falls, then what it keeps from the sky. A renderer
//! clears it to white, draws `marks` with no regard to depth or sides, and then the ground that `touches` with other programs.
use crate::{bodies::Bodies, App, Moving, Node, Vec3};

/// Pixels of its side. The script moves it by steps of so many to its whole width (player.ts).
pub const ABOVE: u32 = 384;
/// The shadow of something gets this many times as far as it is large.
const LONG: f32 = 2.2;
/// How many times larger an error may be in it.
const COARSER: f32 = 4.0;

#[derive(Default)]
pub struct Above {
    /// From the scene to it: across and down, 0 to 1, and how high something is.
    rows: [[f32; 4]; 3],
    pub marks: Vec<Moving>,
    /// Where something is in it: the middle, and how far it gets.
    spots: Vec<([f32; 2], f32)>,
}
impl Above {
    /// For what the script says now.
    pub fn look(&mut self, app: &App, bodies: &Bodies, radians: f32) {
        self.marks.clear();
        self.spots.clear();
        let row = |name: &str| app.params().find(|(n, _)| *n == name).map(|(_, row)| row);
        let (Some(u), Some(v), Some(h)) = (row("over0"), row("over1"), row("over2")) else { return };
        let eye = app.shot.eye;
        // Those are from the eye.
        self.rows = [u, v, h].map(|r| [r[0], r[1], r[2], r[3] - (r[0] * eye[0] + r[1] * eye[1] + r[2] * eye[2])]);
        let wide = (u[0] * u[0] + u[1] * u[1] + u[2] * u[2]).sqrt();
        if wide <= 0.0 {
            return;
        }
        for (node, n) in app.nodes.iter().enumerate().filter(|(_, n)| n.high >= 0.0) {
            let Some(model) = bodies.model(app, n) else { continue };
            let at = n.place(model.middle);
            let [x, y] = [0, 1].map(|k| self.at(k, at));
            let far = model.radius * LONG * wide;
            if (x - 0.5).abs().max((y - 0.5).abs()) > 0.5 + far {
                continue;
            }
            let away: Vec3 = std::array::from_fn(|k| at[k] - eye[k]);
            let near = ((away[0] * away[0] + away[1] * away[1] + away[2] * away[2]).sqrt() - model.radius).max(0.0);
            self.spots.push(([x, y], far));
            bodies.meshes(model, node, near, radians * COARSER, &mut self.marks);
        }
        self.marks.retain(|m| matches!(bodies.meshes[m.mesh].material.split(':').next(), Some("body" | "mappedbody" | "bent" | "mappedbent" | "shade")));
        self.marks.sort_by_key(|m| bodies.meshes[m.mesh].blends);
    }
    fn at(&self, row: usize, p: Vec3) -> f32 {
        let r = self.rows[row];
        r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]
    }
    /// Whether there is any of it in a box.
    pub fn touches(&self, middle: Vec3, half: Vec3) -> bool {
        let reach = |row: usize| (0..3).map(|k| self.rows[row][k].abs() * half[k]).sum::<f32>();
        let ([x, y], [w, h]) = ([0, 1].map(|k| self.at(k, middle)), [0, 1].map(reach));
        // No shadow gets a metre up a wall.
        !self.spots.is_empty() && self.at(2, middle) - reach(2) < 1.1 && self.spots.iter().any(|([u, v], far)| (u - x).abs() < w + far && (v - y).abs() < h + far)
    }
    /// From steps of `unit` around `origin`, along the axes of a node, to its picture, by rows: the first row of that is its top.
    pub fn matrix(&self, node: &Node, origin: Vec3, unit: f32) -> [f32; 16] {
        let row = |row: usize, by: f32| -> [f32; 4] {
            let (r, m) = (self.rows[row], &node.matrix);
            let along: Vec3 = std::array::from_fn(|j| (r[0] * m[0][j] + r[1] * m[1][j] + r[2] * m[2][j]) * by);
            let middle = (self.at(row, [m[0][3], m[1][3], m[2][3]]) - 0.5) * by;
            [along[0] * unit, along[1] * unit, along[2] * unit, middle + along[0] * origin[0] + along[1] * origin[1] + along[2] * origin[2]]
        };
        let rows = [row(0, 2.0), row(1, -2.0), [0.0; 4], [0.0, 0.0, 0.0, 1.0]];
        std::array::from_fn(|n| rows[n / 4][n % 4])
    }
}

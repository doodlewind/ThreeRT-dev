//! Transforms and paths. A path's points are placed by the transform of the moment they are added, as the
//! specification has it: the current path of a canvas is in canvas pixels, a `Path2D` in its own units.
use std::f64::consts::FRAC_PI_2;

use skia_safe::{path::AddPathMode, Matrix, PathBuilder, PathFillType, PathVerb, Point, RRect, Rect};

/// `DOMMatrix`'s six numbers: x' = a x + c y + tx, y' = b x + d y + ty.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mat {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub tx: f64,
    pub ty: f64,
}

pub const IDENTITY: Mat = Mat { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: 0.0, ty: 0.0 };

impl Mat {
    pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.c * y + self.tx, self.b * x + self.d * y + self.ty)
    }
    /// `m` first, then this: what `transform()` makes of the transform there is.
    pub fn times(&self, m: &Mat) -> Mat {
        let (tx, ty) = self.apply(m.tx, m.ty);
        Mat { a: self.a * m.a + self.c * m.b, b: self.b * m.a + self.d * m.b, c: self.a * m.c + self.c * m.d, d: self.b * m.c + self.d * m.d, tx, ty }
    }
    /// None when it flattens the plane (or is not finite): nothing drawn under it shows.
    pub fn invert(&self) -> Option<Mat> {
        let det = self.a * self.d - self.b * self.c;
        if !det.is_normal() {
            return None;
        }
        Some(Mat {
            a: self.d / det,
            b: -self.b / det,
            c: -self.c / det,
            d: self.a / det,
            tx: (self.c * self.ty - self.d * self.tx) / det,
            ty: (self.b * self.tx - self.a * self.ty) / det,
        })
    }
    pub(crate) fn skia(&self) -> Matrix {
        Matrix::new_all(self.a as f32, self.c as f32, self.tx as f32, self.b as f32, self.d as f32, self.ty as f32, 0.0, 0.0, 1.0)
    }
    fn point(&self, x: f64, y: f64) -> Point {
        let (x, y) = self.apply(x, y);
        Point::new(x as f32, y as f32)
    }
}

pub(crate) fn finite(v: &[f64]) -> bool {
    v.iter().all(|v| v.is_finite())
}

pub(crate) fn rect(x: f64, y: f64, w: f64, h: f64) -> Rect {
    Rect::new(x as f32, y as f32, (x + w) as f32, (y + h) as f32).sorted()
}

#[derive(Clone, Default)]
pub struct Path {
    b: PathBuilder,
}

/// Where an arc starts and how far it turns: a full turn when the angles span one in the arc's direction, else to the
/// end after the start. In single precision, as browsers count: there a whole number of turns against the direction
/// (`arc(x, y, r, 0, 6 * Math.PI, true)`) comes out as a full turn or as none by how it rounds.
fn arc_angles(start: f64, end: f64, ccw: bool) -> (f64, f64) {
    const TURN: f32 = std::f32::consts::TAU;
    let (start, end) = (start as f32, end as f32);
    let mut s = start % TURN;
    if s < 0.0 {
        s += TURN;
        if s >= TURN {
            s -= TURN;
        }
    }
    let e = end + (s - start);
    let sweep = if ccw { s - e } else { e - s };
    let sweep = if sweep >= TURN {
        std::f64::consts::TAU
    } else if sweep < 0.0 {
        (TURN - -sweep % TURN) as f64
    } else {
        sweep as f64
    };
    (s as f64, if ccw { -sweep } else { sweep })
}

impl Path {
    pub fn clear(&mut self) {
        self.b.reset();
    }

    /// The path to draw, filled by one rule or the other.
    pub(crate) fn skia(&self, evenodd: bool) -> skia_safe::Path {
        self.b.snapshot().with_fill_type(if evenodd { PathFillType::EvenOdd } else { PathFillType::Winding })
    }

    pub fn add_path(&mut self, other: &Path, m: &Mat) {
        self.b.add_path_with_transform(&other.b.snapshot(), &m.skia(), AddPathMode::Append);
    }

    pub fn move_to(&mut self, m: &Mat, x: f64, y: f64) {
        if finite(&[x, y]) {
            self.b.move_to(m.point(x, y));
        }
    }

    // (A path that has no point yet begins at the first one it is given.)
    fn begin(&mut self, m: &Mat, x: f64, y: f64) {
        if self.b.is_empty() {
            self.b.move_to(m.point(x, y));
        }
    }

    pub fn line_to(&mut self, m: &Mat, x: f64, y: f64) {
        if finite(&[x, y]) {
            self.begin(m, x, y);
            self.b.line_to(m.point(x, y));
        }
    }

    pub fn quad_to(&mut self, m: &Mat, cx: f64, cy: f64, x: f64, y: f64) {
        if finite(&[cx, cy, x, y]) {
            self.begin(m, cx, cy);
            self.b.quad_to(m.point(cx, cy), m.point(x, y));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn bezier_to(&mut self, m: &Mat, c1x: f64, c1y: f64, c2x: f64, c2y: f64, x: f64, y: f64) {
        if finite(&[c1x, c1y, c2x, c2y, x, y]) {
            self.begin(m, c1x, c1y);
            self.b.cubic_to(m.point(c1x, c1y), m.point(c2x, c2y), m.point(x, y));
        }
    }

    /// Where the path stands: its last point, or, behind a closed contour, the point that contour began at.
    fn at(&self) -> Option<Point> {
        let (verbs, points) = (self.b.verbs(), self.b.points());
        if verbs.last() != Some(&PathVerb::Close) {
            return points.last().copied();
        }
        let points_of = |v: &PathVerb| match v {
            PathVerb::Line => 1,
            PathVerb::Quad | PathVerb::Conic => 2,
            PathVerb::Cubic => 3,
            _ => 0,
        };
        let contour: usize = verbs.iter().rev().take_while(|v| **v != PathVerb::Move).map(points_of).sum();
        points.len().checked_sub(contour + 1).map(|i| points[i])
    }

    /// The rounded corner at (x1, y1) of the lines to it from the current point and from it to (x2, y2).
    pub fn arc_to(&mut self, m: &Mat, x1: f64, y1: f64, x2: f64, y2: f64, r: f64) {
        if !finite(&[x1, y1, x2, y2, r]) || r < 0.0 {
            return;
        }
        self.begin(m, x1, y1);
        let (Some(at), Some(inv)) = (self.at(), m.invert()) else { return };
        let (x0, y0) = inv.apply(at.x as f64, at.y as f64);
        let (l0, l2) = ((x0 - x1).hypot(y0 - y1), (x2 - x1).hypot(y2 - y1));
        // Unit vectors from the corner to both ends.
        let (ax, ay, bx, by) = ((x0 - x1) / l0, (y0 - y1) / l0, (x2 - x1) / l2, (y2 - y1) / l2);
        let cross = ax * by - ay * bx;
        // (No corner to round: the points coincide or lie on one line.)
        if l0 < 1e-6 || l2 < 1e-6 || r == 0.0 || cross.abs() < 1e-9 {
            return self.line_to(m, x1, y1);
        }
        let half = (ax * bx + ay * by).clamp(-1.0, 1.0).acos() / 2.0;
        let d = r / half.tan();
        let (sx, sy, ex, ey) = (x1 + ax * d, y1 + ay * d, x1 + bx * d, y1 + by * d);
        let side = cross.signum();
        let (cx, cy) = (sx - ay * r * side, sy + ax * r * side);
        self.arc(m, cx, cy, r, (sy - cy).atan2(sx - cx), (ey - cy).atan2(ex - cx), cross > 0.0);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arc(&mut self, m: &Mat, x: f64, y: f64, r: f64, start: f64, end: f64, ccw: bool) {
        self.ellipse(m, x, y, r, r, 0.0, start, end, ccw);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ellipse(&mut self, m: &Mat, x: f64, y: f64, rx: f64, ry: f64, rot: f64, start: f64, end: f64, ccw: bool) {
        if !finite(&[x, y, rx, ry, rot, start, end]) || rx < 0.0 || ry < 0.0 {
            return;
        }
        let (sin, cos) = rot.sin_cos();
        let (start, sweep) = arc_angles(start, end, ccw);
        let mut on = |angle: f64| {
            let (px, py) = (rx * angle.cos(), ry * angle.sin());
            self.line_to(m, x + px * cos - py * sin, y + px * sin + py * cos);
        };
        // (Flat: the lines the ellipse goes along, turning where it does.)
        if rx == 0.0 || ry == 0.0 || sweep == 0.0 {
            on(start);
            let quarters = (sweep.abs() / FRAC_PI_2).ceil() as i32;
            for k in 1..=quarters {
                let turn = if sweep > 0.0 { ((start / FRAC_PI_2).floor() + k as f64) * FRAC_PI_2 } else { ((start / FRAC_PI_2).ceil() - k as f64) * FRAC_PI_2 };
                if (turn - start).abs() < sweep.abs() {
                    on(turn);
                }
            }
            if sweep != 0.0 {
                on(start + sweep);
            }
            return;
        }
        let oval = Rect::new(-rx as f32, -ry as f32, rx as f32, ry as f32);
        let (from, by) = (start.to_degrees() as f32, sweep.to_degrees() as f32);
        let mut arc = PathBuilder::new();
        if by.abs() >= 360.0 {
            // (A whole turn in one arc would be none.)
            arc.arc_to(oval, from, by / 2.0, true);
            arc.arc_to(oval, from + by / 2.0, by / 2.0, false);
        } else {
            arc.arc_to(oval, from, by, true);
        }
        let place = Mat {
            a: m.a * cos + m.c * sin,
            b: m.b * cos + m.d * sin,
            c: m.c * cos - m.a * sin,
            d: m.d * cos - m.b * sin,
            tx: m.a * x + m.c * y + m.tx,
            ty: m.b * x + m.d * y + m.ty,
        };
        let mode = if self.b.is_empty() { AddPathMode::Append } else { AddPathMode::Extend };
        self.b.add_path_with_transform(&arc.detach(), &place.skia(), mode);
    }

    pub fn rect(&mut self, m: &Mat, x: f64, y: f64, w: f64, h: f64) {
        if finite(&[x, y, w, h]) {
            self.b.move_to(m.point(x, y)).line_to(m.point(x + w, y)).line_to(m.point(x + w, y + h)).line_to(m.point(x, y + h)).close();
        }
    }

    /// `r`: the radii of the corners, x then y, from the corner at (x, y) round by (x + w, y). (Ones too large for the
    /// rectangle shrink together.)
    pub fn round_rect(&mut self, m: &Mat, x: f64, y: f64, w: f64, h: f64, r: [f64; 8]) {
        if !finite(&[x, y, w, h]) || !finite(&r) {
            return;
        }
        let mut c = [0, 2, 4, 6].map(|i| Point::new(r[i].max(0.0) as f32, r[i + 1].max(0.0) as f32));
        if w < 0.0 {
            c = [c[1], c[0], c[3], c[2]];
        }
        if h < 0.0 {
            c = [c[3], c[2], c[1], c[0]];
        }
        let mut b = PathBuilder::new();
        b.add_rrect(RRect::new_rect_radii(rect(x, y, w, h), &c), None, None);
        self.b.add_path_with_transform(&b.detach(), &m.skia(), AddPathMode::Append);
        // (The pen is left at the rectangle's least corner, also when its sizes are negative: as in browsers.)
        self.b.move_to(m.point(x.min(x + w), y.min(y + h)));
    }

    pub fn close(&mut self) {
        if !self.b.is_empty() {
            self.b.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    /// (What a browser draws, by the length of the arc.)
    #[test]
    fn whole_turns_against_the_direction_round_as_in_a_browser() {
        let turns = |start: f64, k: f64, ccw| (arc_angles(start, start + k * TAU, ccw).1 / TAU * 1000.0).round() / 1000.0;
        for k in [1.0, 2.0, 4.0, 8.0] {
            assert_eq!((turns(0.0, k, false), turns(0.0, k, true)), (1.0, -1.0), "{k}");
            assert_eq!((turns(0.0, -k, false), turns(0.0, -k, true)), (1.0, -1.0), "{k}");
        }
        assert_eq!((turns(0.0, 3.0, true), turns(0.0, -3.0, false)), (0.0, 0.0));
        assert_eq!((turns(0.0, 0.0, false), turns(1.0, 0.0, true)), (0.0, 0.0));
        assert_eq!((turns(0.0, 0.25, false), turns(0.0, 0.25, true)), (0.25, -0.75));
    }

    #[test]
    fn a_rounded_rectangle_leaves_the_pen_at_its_least_corner() {
        for (x, y, w, h) in [(10.0, 10.0, 30.0, 30.0), (40.0, 40.0, -30.0, -30.0), (10.0, 40.0, 30.0, -30.0)] {
            let mut p = Path::default();
            p.round_rect(&IDENTITY, x, y, w, h, [8.0; 8]);
            assert_eq!(p.skia(false).last_pt(), Some(Point::new(10.0, 10.0)));
        }
    }
}

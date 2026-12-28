//! Z-up walk rig. Match viewer/navigation.ts including the separate free-walk
//! paving grid, obstacle grid, 4.5 cm collision probes and elevation smoothing.
use crate::data::{asset, Reader};
pub use crate::state::State;

pub const START: u32 = 8;
pub const SELECT: u32 = 1;
pub const UP: u32 = 16;
pub const RIGHT: u32 = 32;
pub const DOWN: u32 = 64;
pub const LEFT: u32 = 128;
pub const L: u32 = 256;
pub const R: u32 = 512;
pub const TRIANGLE: u32 = 4096;
pub const CIRCLE: u32 = 8192;
pub const CROSS: u32 = 16384;
pub const SQUARE: u32 = 32768;

#[derive(Default, Clone, Copy)]
pub struct Pad {
    pub buttons: u32,
    pub axes: [f32; 4],
}

impl Pad {
    pub fn read(buttons: u32, sticks: [u8; 4]) -> Self {
        fn axis(a: u8) -> f32 {
            let t = (a as f32 - 127.5) / 127.5;
            ((t.abs() - 0.22) / 0.78).max(0.) * t.signum()
        }
        // Remap the dead zone to retain full stick travel. Give fine
        // adjustments more of the right stick's range than fast turns.
        let [x, y, r, s] = sticks.map(axis);
        Self {
            buttons,
            axes: [x, y, r * r.abs(), s * s.abs()],
        }
    }
}

struct Grid {
    origin: [f32; 2],
    scale: f32,
    rows: Vec<(i32, Vec<u16>)>,
}

impl Grid {
    fn load(r: &mut Reader) -> Result<Self, String> {
        let origin = [r.scalar()?, r.scalar()?];
        let scale = r.scalar()?;
        let (width, height) = (r.word()?, r.word()?);
        if width > 4096 || height > 4096 || scale <= 0. {
            return Err("invalid elevation grid".into());
        }
        let mut rows = Vec::with_capacity(height as usize);
        for _ in 0..height {
            let start = r.u16()? as i32;
            let n = r.u16()? as usize;
            if start as usize + n > width as usize {
                return Err("bad elevation row".into());
            }
            rows.push((
                start,
                r.take(n * 2)?
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .copied()
                    .map(u16::from_le_bytes)
                    .collect(),
            ));
        }
        Ok(Self {
            origin,
            scale,
            rows,
        })
    }

    fn at(&self, x: f32, y: f32) -> f32 {
        let j = ((y - self.origin[1]) * self.scale + 0.5).floor() as i32;
        let Some((start, row)) = self.rows.get(j as usize) else {
            return 0.;
        };
        let i = ((x - self.origin[0]) * self.scale + 0.5).floor() as i32;
        match row.get(i.wrapping_sub(*start) as usize) {
            None | Some(0) => 0.,
            Some(&n) => 70. + n as f32 * 0.001,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Pose {
    pub eye: [f32; 3],
    pub yaw: f32,
    pub pitch: f32,
    pub fov: f32,
}

pub struct Walk {
    ground: Grid,
    paving: Grid,
    pub level: f32,
    pub classic: bool,
    pub stop: u32,
    prev_pad: u32,
    consumed: u32,
    mask: Vec<u8>,
    /// The game's own, of the last frame.
    pub state: State,
    pub pose: Pose,
    pub collision: bool,
    pub flying: bool,
    pub help: bool,
    pub rate: bool,
    pub view: usize,
    previous: u32,
}

pub const SPAWNS: [[f32; 4]; 7] = [
    [-46.58, 317.61, 0.338, 0.228],
    [-28., 318., 0.82, 0.39],
    [0., 315., 1.43, 0.26],
    [30., 312., 2.68, 0.18],
    [49., 331., 2.98, 0.27],
    [-28., 331., 0.16, 0.36],
    [-44., 315., -0.99, 0.12],
];

const GALLERY: [[f32; 6]; 5] = [
    [-46.58, 317.61, 87.8, 0.302, 0.259, 53.],
    [-18., 313., 92.2, 0.81, 0.619, 32.],
    [-28., 313.8, 86.75, -0.13, 0.09, 27.],
    [52.8, 333.5, 88.85, 3.135, 0.33, 44.],
    [-42., 309.3, 87.54, -0.74, 0.235, 49.],
];

impl Walk {
    pub fn load() -> Result<Self, String> {
        let bytes = asset("paths")?;
        let mut r = Reader(&bytes);
        r.version(b"ENV1")?;
        let ground = Grid::load(&mut r)?;
        let paving = Grid::load(&mut r)?;
        r.finish()?;
        for [x, y, _, _] in SPAWNS {
            if ground.at(x, y) == 0. {
                return Err("missing starting height".into());
            }
        }
        let data = asset("district")?;
        let mut input = Reader(&data);
        input.version(b"EWK1")?;
        if input.word()? != 1984 || input.word()? != 1120 || input.vec3()? != [-64., 295., 16.] {
            return Err("Invalid district".into());
        }
        let mask = input.take(1984 * 1120 / 8)?.to_vec();
        input.finish()?;
        let mut w = Self {
            classic: true,
            stop: 0,
            prev_pad: 0,
            consumed: 0,
            mask,
            state: State::default(),
            ground,
            paving,
            level: 0.,
            pose: Pose {
                eye: [0.; 3],
                yaw: 0.,
                pitch: 0.,
                fov: 66.,
            },
            flying: false,
            collision: false,
            help: false,
            rate: false,
            view: 0,
            previous: 0,
        };
        w.jump(0);
        Ok(w)
    }

    pub fn jump(&mut self, index: usize) {
        self.view = index % 12;
        if self.view < 7 {
            let [x, y, yaw, pitch] = SPAWNS[self.view];
            self.level = self.ground.at(x, y);
            self.pose = Pose {
                eye: [x, y, self.level + 1.68],
                yaw,
                pitch,
                fov: 66.,
            };
            self.flying = false;
        } else {
            let [x, y, z, yaw, pitch, fov] = GALLERY[self.view - 7];
            self.pose = Pose {
                eye: [x, y, z],
                yaw,
                pitch,
                fov,
            };
            self.level = self.paving.at(x, y);
            self.flying = true;
        }
    }

    /// Takes over what the walk says.
    pub fn show(&mut self, state: State) -> Result<(), String> {
        let (c, p) = (state.camera, state.player);
        if !(20.0..=80.0).contains(&c.fov) || !(70.0..=110.0).contains(&p.z) {
            return Err(format!("Bad walk pose {c:?} {p:?}"));
        }
        self.pose = Pose {
            eye: [c.x, c.y, c.eye],
            yaw: c.yaw,
            pitch: c.pitch,
            fov: c.fov,
        };
        self.view = state.stop as usize;
        self.level = p.z;
        self.flying = false;
        self.collision = true;
        self.state = state;
        Ok(())
    }

    pub fn clear(&self, x: f32, y: f32) -> bool {
        let i = ((x + 64.) * 16. + 0.5).floor() as i32;
        let j = ((y - 295.) * 16. + 0.5).floor() as i32;
        if !(0..1984).contains(&i) || !(0..1120).contains(&j) {
            return false;
        }
        let k = (j * 1984 + i) as usize;
        self.mask[k >> 3] & (1 << (k & 7)) != 0
    }

    pub fn floor(&self, x: f32, y: f32) -> f32 {
        let g = &self.paving;
        let u = (x - g.origin[0]) * g.scale;
        let v = (y - g.origin[1]) * g.scale;
        let (i, j) = (u.floor() as i32, v.floor() as i32);
        let read = |i: i32, j: i32| {
            if let Some((start, row)) = g.rows.get(j as usize) {
                if let Some(&h) = row.get(i.wrapping_sub(*start) as usize) {
                    return h;
                }
            }
            0
        };
        let q = [
            read(i, j),
            read(i + 1, j),
            read(i, j + 1),
            read(i + 1, j + 1),
        ];
        let Some(&h) = q.iter().find(|&&t| t != 0) else {
            return 0.;
        };
        let [a, b, c, d] = q.map(|p| if p == 0 { h as f32 } else { p as f32 });
        let (du, dv) = (u - i as f32, v - j as f32);
        let lo = a + (b - a) * du;
        70. + 0.001 * (lo + (c + (d - c) * du - lo) * dv)
    }

    #[cfg(not(target_os = "vita"))]
    pub fn walkable(&self, x: f32, y: f32) -> bool {
        self.ground.at(x, y) != 0.
    }

    pub fn pavement(&self, x: f32, y: f32) -> f32 {
        self.paving.at(x, y)
    }

    // Fit the local slope over several setts. A level mirror drifts off the
    // street at low eye heights on the Royal Mile's incline.
    pub fn plane(&self) -> [f32; 3] {
        let [x, y, _] = self.pose.eye;
        let h = self.pavement(x, y);
        let z = if h > 0. { h } else { self.level };
        let slope = |a: f32, b: f32| {
            let p = self.pavement(x + a, y + b);
            let q = self.pavement(x - a, y - b);
            if p == 0. || q == 0. {
                0.
            } else {
                ((p - q) / 16.).clamp(-0.12, 0.12)
            }
        };
        [slope(8., 0.), slope(0., 8.), z]
    }

    #[cfg(feature = "usb")]
    pub fn reset_edges(&mut self) {
        self.prev_pad = 0;
        self.previous = 0;
        self.consumed = 0;
    }

    // Resolve physical edges once, before either mode handles buttons.
    // A key consumed by a chord stays consumed until *that key* goes up,
    // even if the modifier went up first or the mode changed mid-press.
    pub fn route_buttons(&mut self, raw: u32) -> Option<u32> {
        let edge = raw & !self.prev_pad;
        let released = self.prev_pad & !raw & !self.consumed;
        self.prev_pad = raw;
        self.consumed &= raw;
        if raw & SELECT != 0 && edge & TRIANGLE != 0 {
            self.consumed |= SELECT | TRIANGLE;
            self.classic = !self.classic;
            self.help = false;
            self.previous = 0;
            if self.classic {
                self.jump(0);
            } else {
                self.stop = 1;
            }
            return None;
        }
        if raw & R != 0 && edge & SELECT != 0 {
            self.rate = !self.rate;
            self.help = false;
            self.consumed |= SELECT;
        }
        // Wait for SELECT to go up. Otherwise the map visibly flashes
        // while holding the modifier to enter or leave the viewer.
        if self.classic {
            return Some(raw & !(self.consumed | SELECT) | (released & SELECT));
        }
        if released & SELECT != 0 {
            self.help = !self.help;
        }
        let mut buttons = raw & !(self.consumed | SELECT | L);
        if raw & R != 0 && edge & START != 0 {
            self.consumed |= START;
            buttons = (buttons & !START) | 65536;
        }
        // L alone controls lighting. Defer a single tap to release so a
        // held L + Circle never blinks the lights while changing distance.
        if raw & L != 0 && edge & CIRCLE != 0 {
            self.consumed |= L | CIRCLE;
            buttons = (buttons & !CIRCLE) | 131072;
        } else if raw & (L | R) == L | R && self.consumed & L == 0 {
            self.consumed |= L;
            buttons |= L;
        } else if released & L != 0 {
            buttons |= L;
        }
        Some(buttons)
    }

    pub fn step(&mut self, pad: Pad, dt: f32) {
        let edge = pad.buttons & !self.previous;
        self.previous = pad.buttons;
        if edge & SELECT != 0 && pad.buttons & R == 0 {
            self.help = !self.help;
        }
        if edge & START != 0 {
            self.jump(0);
            return;
        }
        if edge & (LEFT | RIGHT) != 0 {
            self.jump(if self.view >= 7 {
                0
            } else {
                (self.view + if edge & LEFT != 0 { 6 } else { 1 }) % 7
            });
            return;
        }
        if edge & (UP | DOWN) != 0 {
            self.jump(if self.view < 7 {
                7
            } else {
                7 + (self.view - 7 + if edge & UP != 0 { 1 } else { 4 }) % 5
            });
            return;
        }
        let [mut x, mut y, mut eye] = self.pose.eye;
        if edge & SQUARE != 0 {
            self.collision = !self.collision;
            if self.collision && self.ground.at(x, y) == 0. {
                self.jump(0);
                return;
            }
        }
        if edge & TRIANGLE != 0 {
            self.flying = !self.flying;
            if !self.flying {
                self.pose.fov = 66.;
                if self.collision && self.ground.at(x, y) == 0. {
                    self.jump(0);
                    return;
                }
            }
        }
        let [right, ly, rx, ry] = pad.axes;
        let forward = -ly;
        let precision = if pad.buttons & L != 0 { 0.36 } else { 1. };
        self.pose.yaw -= rx * 2.35 * dt * precision;
        self.pose.pitch = (self.pose.pitch - ry * 1.58 * dt * precision).clamp(-1.54, 1.54);
        let run = pad.buttons & R != 0;
        let speed = match (self.flying, run) {
            (true, true) => 15.,
            (true, false) => 6.,
            (false, true) => 6.2,
            (false, false) => 2.65,
        } * dt
            / (right * right + forward * forward).sqrt().max(1.);
        let (s, c) = self.pose.yaw.sin_cos();
        let (dx, dy) = (
            (c * forward + s * right) * speed,
            (s * forward - c * right) * speed,
        );
        let dz =
            speed * ((pad.buttons & CROSS != 0) as i32 - (pad.buttons & CIRCLE != 0) as i32) as f32;
        if self.collision && !self.flying {
            let steps = ((dx * dx + dy * dy).sqrt() / 0.045).ceil().max(1.);
            let (a, b) = (dx / steps, dy / steps);
            for _ in 0..steps as usize {
                let mut h = self.ground.at(x, y);
                let next = self.ground.at(x + a, y);
                if next != 0. && (h - next).abs() < 0.36 {
                    x += a;
                    h = next;
                }
                let next = self.ground.at(x, y + b);
                if next != 0. && (h - next).abs() < 0.36 {
                    y += b;
                }
            }
            self.level = self.ground.at(x, y);
        } else {
            x += dx;
            y += dy;
            let h = self.paving.at(x, y);
            if h > 0. {
                self.level = h;
            }
        }
        if self.flying {
            let floor = if self.collision {
                (self.ground.at(x, y) + 0.4).max(84.)
            } else {
                self.level + 0.4
            };
            if self.view < 7 || dx != 0. || dy != 0. || dz != 0. {
                eye = (eye + dz).max(floor);
            }
        } else {
            eye += (self.level + 1.68 - eye) * (1. - (-dt * 19.).exp());
        }
        self.pose.eye = [x, y, eye];
    }
}

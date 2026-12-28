//! Native loading and controls display. The plan view samples the same
//! district mask used by the tsn character, in original scene coordinates.
use crate::walk::{Walk, SPAWNS};
use pocketjs_vita::graphics;
use std::ffi::CString;
use vita2d_sys as g;

const INK: u32 = 0xff191712;
const STONE: u32 = 0xffe1ecf2;
const SAND: u32 = 0xffb8c3c8;
const MUTED: u32 = 0xff94978e;
const LAMP: u32 = 0xff77b9ea;
const LINE: u32 = 0xff49423b;
const STOPS: [[f32; 2]; 9] = [
    [-43.58, 316.18],
    [-32.64, 302.67],
    [-21.17, 308.19],
    [-30.52, 323.37],
    [51.88, 333.01],
    [-42.4, 315.97],
    [-39.82, 315.92],
    [44.91, 311.2],
    [-45.26, 326.58],
];
const NAMES: [&str; 9] = [
    "Royal Mile",
    "The arcade",
    "Parliament Square",
    "High Street",
    "Cathedral porch",
    "St Giles' Cathedral",
    "Tron Kirk",
    "The east end",
    "The close",
];
const X: f32 = 510.;
const Y: f32 = 137.;
const W: usize = 372;
const H: usize = 210;

pub struct Hud {
    font: *mut g::vita2d_pgf,
    map: *mut g::vita2d_texture,
}

fn point(x: f32, y: f32) -> (f32, f32) {
    (X + (x + 64.) * 3., Y + (365. - y) * 3.)
}

impl Hud {
    pub unsafe fn new() -> Self {
        Self {
            font: g::vita2d_load_default_pgf(),
            map: std::ptr::null_mut(),
        }
    }

    pub unsafe fn bake(&mut self, w: &Walk) {
        self.map = g::vita2d_create_empty_texture(W as u32, H as u32);
        if self.map.is_null() {
            return;
        }
        let data = g::vita2d_texture_get_datap(self.map).cast::<u32>();
        let stride = g::vita2d_texture_get_stride(self.map) as usize / 4;
        if data.is_null() || stride < W {
            self.map = std::ptr::null_mut();
            return;
        }
        for j in 0..H {
            for i in 0..W {
                let x = (i as f32 + 0.5) / 3. - 64.;
                let y = 365. - (j as f32 + 0.5) / 3.;
                let color = if w.clear(x, y) {
                    if !w.clear(x - 0.34, y) || !w.clear(x, y - 0.34) {
                        0xff86877f
                    } else {
                        0xff484e4e
                    }
                } else if w.pavement(x, y) > 0. {
                    0xff2b2925
                } else {
                    0xff211e1a
                };
                *data.add(j * stride + i) = color;
            }
        }
    }

    unsafe fn text(&self, x: i32, y: i32, scale: f32, color: u32, text: &str) {
        if self.font.is_null() {
            return;
        }
        let s = CString::new(text).unwrap();
        g::vita2d_pgf_draw_text(self.font, x, y, color, scale, s.as_ptr());
    }

    unsafe fn plan(&self, w: &Walk) {
        if self.map.is_null() {
            return;
        }
        g::vita2d_draw_texture(self.map, X, Y);
        self.text(680, 212, 0.77, SAND, "St Giles' Cathedral");
        if w.classic {
            for [x, y, _, _] in SPAWNS {
                let (x, y) = point(x, y);
                g::vita2d_draw_fill_circle(x, y, 3., STONE);
            }
        } else {
            for [x, y] in STOPS {
                let (x, y) = point(x, y);
                g::vita2d_draw_fill_circle(x, y, 4., INK);
                g::vita2d_draw_fill_circle(x, y, 2.4, STONE);
            }
            for j in 0..16 {
                let k = 48 + 6 * j;
                let (x, y) = point(w.state[k], w.state[k + 1]);
                if (X + 1.0..=X + W as f32 - 1.).contains(&x)
                    && (Y + 1.0..=Y + H as f32 - 1.).contains(&y)
                {
                    g::vita2d_draw_fill_circle(x, y, 1.7, 0xff97a17d);
                }
            }
        }
        let (x, y) = if w.classic {
            point(w.pose.eye[0], w.pose.eye[1])
        } else {
            point(w.state[6], w.state[7])
        };
        if x < X || x > X + W as f32 || y < Y || y > Y + H as f32 {
            self.text(510, 385, 0.9, LAMP, "Outside the street map");
            return;
        }
        let (s, c) = w.pose.yaw.sin_cos();
        g::vita2d_draw_fill_circle(x, y, 8., INK);
        g::vita2d_draw_fill_circle(x, y, 5., LAMP);
        for k in -3..=3 {
            g::vita2d_draw_line(
                x + c * 9. + s * k as f32,
                y - s * 9. + c * k as f32,
                x + c * 17.,
                y - s * 17.,
                LAMP,
            );
        }
        if !w.classic {
            let state = if w.state[26] > 0.5 {
                "Clock paused"
            } else if w.state[23] >= 0. {
                "Guided walk"
            } else if w.state[17] > 0.08 {
                "Shower"
            } else if w.state[18] > 0.2 {
                "After the rain"
            } else if w.state[19] > 0.6 {
                "Overcast"
            } else {
                "Clear"
            };
            let t = (w.state[16] * 60.).round() as i32;
            self.text(
                510,
                381,
                0.94,
                LAMP,
                &format!("{:02}:{:02}     /     {state}", t / 60, t % 60),
            );
            return;
        }
        let mode = if w.flying {
            "Flight"
        } else if w.collision {
            "Walk with collisions"
        } else {
            "Free walk"
        };
        self.text(510, 385, 0.96, LAMP, mode);
    }

    unsafe fn page(&self, w: Option<&Walk>, status: &str) {
        g::vita2d_disable_clipping();
        g::vita2d_draw_rectangle(34., 27., 892., 490., 0xff15130f);
        let classic = w.is_some_and(|v| v.classic);
        g::vita2d_draw_rectangle(66., 49., 3., 37., LAMP);
        self.text(84, 81, 1.43, STONE, "EdinburghRT");
        self.text(
            329,
            80,
            0.96,
            SAND,
            if classic {
                "City viewer"
            } else {
                "After the Rain"
            },
        );
        self.text(755, 80, 0.98, LAMP, status);
        g::vita2d_draw_rectangle(66., 105., 816., 1., LINE);
        let viewer = [
            ("Left stick", "Move"),
            ("Right stick", "Look around"),
            ("R   /   L", "Run   /   Fine aim"),
            ("Left   /   Right", "Street views"),
            ("Up   /   Down", "Gallery views"),
            ("Triangle", "Toggle flight"),
            ("Cross   /   Circle", "Climb   /   Descend"),
            ("Square", "Toggle collisions"),
            ("Start", "Return to start"),
            ("Select", "Map    /    R + Select   fps"),
        ];
        let game = [
            ("Left stick  /  R", "Walk  /  Run"),
            ("Right stick", "Look around"),
            ("Left  /  Right", "Previous  /  Next stop"),
            ("Up  /  Down", "Zoom in  /  Out"),
            ("Cross", "Guided walk  /  Exit"),
            ("Circle", "Re-centre camera"),
            ("Triangle", "Day  /  Night"),
            ("Square", "Change weather"),
            ("L", "Street lights"),
            ("Start", "Pause clock  /  Resume"),
            ("Select", "Map    /    R + Select   fps"),
        ];
        let help: &[(&str, &str)] = if classic { &viewer } else { &game };
        for (i, (button, action)) in help.iter().enumerate() {
            let y = 143 + i as i32 * 29;
            self.text(66, y, 0.86, LAMP, button);
            self.text(223, y, 0.86, STONE, action);
        }
        if let Some(w) = w {
            self.plan(w);
            let view = if !classic {
                if w.state[23] >= 0. {
                    format!("Royal Mile     {:.0} / 57 s", w.state[23])
                } else {
                    format!("{} / 9     {}", w.view + 1, NAMES[w.view.min(8)])
                }
            } else if w.view < 7 {
                format!("Street     {} / 7", w.view + 1)
            } else {
                format!("Gallery     {} / 5", w.view - 6)
            };
            self.text(510, 417, 0.90, SAND, &view);
        }
    }

    pub unsafe fn loading(&self, w: Option<&Walk>, fraction: f32) {
        graphics::begin_frame(INK);
        self.page(w, "Loading");
        g::vita2d_draw_rectangle(66., 473., 816., 3., LINE);
        g::vita2d_draw_rectangle(66., 473., 816. * fraction, 3., LAMP);
        graphics::present();
    }

    pub unsafe fn counter(&self, fps: f32) {
        if fps > 0. {
            g::vita2d_disable_clipping();
            g::vita2d_draw_rectangle(836., 13., 110., 32., 0xbf15130f);
            self.text(848, 36, 0.90, LAMP, &format!("{fps:.1} fps"));
        }
    }

    pub unsafe fn controls(&self, w: &Walk, fps: f32) {
        let status = if fps > 0. {
            format!("{fps:.1} fps")
        } else {
            "".to_string()
        };
        self.page(Some(w), &status);
        g::vita2d_draw_rectangle(66., 461., 816., 1., LINE);
        self.text(
            66,
            491,
            0.8,
            MUTED,
            if w.classic {"Select + Triangle    /    Return to After the Rain"}
            else {"R + Triangle   Presets       R + Cross   Restart tour       Select + Triangle   City viewer"},
        );
    }
}

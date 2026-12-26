//! The panel, drawn by the processor into one small picture. A backend uploads it and draws one rectangle. That is all
//! it takes to have the same panel, pixel for pixel, on Metal, Vulkan, VideoCore IV or a console.
use crate::{
    Change, Governor, Limit, Metric, Monitor, Summary, Unit,
    font::{Face, LARGE, SMALL},
    history::LENGTH,
    round,
};
use alloc::{format, string::String, vec::Vec};

/// Pixels as r, g, b, a in memory, colours multiplied by alpha.
#[derive(Default)]
pub struct Image {
    pub width: usize,
    pub height: usize,
    /// Where it goes: pixels from the left and the top of the picture on the screen.
    pub at: [usize; 2],
    pub pixels: Vec<u8>,
}

/// How the panel shares the screen with the game.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub enum Layout {
    /// One column at the top left.
    #[default]
    Column,
    /// Two blocks at the sides, between the buttons along the top and the sticks at the bottom: from and to so many
    /// hundredths of the picture's height.
    Sides(u8, u8),
    /// A few lines along the top of a very small screen.
    Strip,
}

impl Layout {
    /// Fingers need their corners: `free` is what a game's controls leave between them. And a screen of 320 × 170 has no
    /// room for a column.
    pub fn of([width, height]: [u32; 2], free: Option<[u8; 2]>) -> Self {
        match free {
            _ if height < 360 || width < 600 => Layout::Strip,
            Some([top, bottom]) => Layout::Sides(top, bottom),
            None => Layout::Column,
        }
    }
}

#[derive(Default)]
pub struct Panel {
    image: Image,
    drawn: Option<u64>,
    place: (usize, Layout, [u32; 2]),
}

/// Four times a second. Faster, and numbers cannot be read.
const PERIOD: u64 = 250_000;
/// The panel's size in its own units, of which one is a pixel, one and a half, or two.
const WIDTH: usize = 392;
const EDGE: usize = 12;

type Rgb = [u8; 3];
const PAPER: Rgb = [13, 14, 17];
const LINE: Rgb = [44, 46, 52];
const IVORY: Rgb = [240, 236, 226];
const MUTED: Rgb = [150, 150, 152];
const FAINT: Rgb = [138, 139, 146];
const GOOD: Rgb = [118, 200, 140];
const WARN: Rgb = [240, 178, 82];
const BAD: Rgb = [240, 104, 88];
const GPU: Rgb = [238, 146, 84];
const SCRIPT: Rgb = [112, 168, 246];
const ENCODE: Rgb = [104, 206, 198];

fn colour(l: Limit) -> Rgb {
    match l {
        Limit::None => GOOD,
        Limit::Gpu | Limit::Geometry => GPU,
        Limit::Script => SCRIPT,
        Limit::Encode => ENCODE,
        Limit::Memory => BAD,
        _ => WARN,
    }
}

struct Pen<'a> {
    image: &'a mut Image,
    /// Half pixels per unit: 2, 3 or 4.
    half: usize,
}

impl Pen<'_> {
    fn px(&self, units: usize) -> usize {
        units * self.half / 2
    }
    fn blend(&mut self, x: usize, y: usize, c: Rgb, a: u32) {
        let i = 4 * (y * self.image.width + x);
        if x >= self.image.width || i + 4 > self.image.pixels.len() {
            return;
        }
        let p = &mut self.image.pixels[i..i + 4];
        for k in 0..3 {
            p[k] = ((c[k] as u32 * a + p[k] as u32 * (255 - a)) / 255) as u8;
        }
        p[3] = (a + p[3] as u32 * (255 - a) / 255) as u8;
    }
    /// In pixels.
    fn fill(&mut self, x: usize, y: usize, w: usize, h: usize, c: Rgb, a: u32) {
        for j in y..y + h {
            for i in x..x + w {
                self.blend(i, j, c, a);
            }
        }
    }
    fn rect(&mut self, x: usize, y: usize, w: usize, h: usize, c: Rgb) {
        let (x0, y0) = (self.px(x), self.px(y));
        self.fill(x0, y0, (self.px(x + w) - x0).max(1), (self.px(y + h) - y0).max(1), c, 255);
    }
    /// Four fifths of it covers the game.
    fn ground(&mut self, x: usize, y: usize, w: usize, h: usize) {
        let (x0, y0) = (self.px(x), self.px(y));
        self.fill(x0, y0, self.px(x + w) - x0, self.px(y + h) - y0, PAPER, 212);
    }
    fn small(&self) -> &'static Face {
        &SMALL[self.half - 2]
    }
    /// Letters from the left edge `x` on the base line `y`, in pixels.
    fn letters(&mut self, face: &'static Face, x: usize, y: usize, text: &str, c: Rgb) -> usize {
        let mut at = x;
        for ch in text.chars() {
            let g = face.glyph(ch);
            for j in 0..face.height {
                for i in 0..face.width {
                    let a = g(i, j) as u32 * 17;
                    if a > 0 {
                        self.blend(at + i, (y + j).saturating_sub(face.ascent), c, a);
                    }
                }
            }
            at += face.width;
        }
        at
    }
    fn text(&mut self, x: usize, y: usize, text: &str, c: Rgb) {
        self.letters(self.small(), self.px(x), self.px(y), text, c);
    }
    /// Ends at `x`.
    fn right(&mut self, x: usize, y: usize, text: &str, c: Rgb) {
        let w = text.chars().count() * self.small().width;
        self.letters(self.small(), self.px(x).saturating_sub(w), self.px(y), text, c);
    }
    /// How many letters fit into `units`.
    fn fits(&self, units: usize) -> usize {
        self.px(units) / self.small().width
    }
}

fn cut(text: &str, letters: usize) -> String {
    if text.chars().count() <= letters {
        return text.into();
    }
    text.chars().take(letters.saturating_sub(1)).chain(['.']).collect()
}

/// One decimal, and none where four digits stand before it. "—" for what is not known.
pub(crate) fn decimal(v: Option<f32>) -> String {
    match v.filter(|v| v.is_finite()) {
        None => "—".into(),
        Some(v) if v.abs() >= 999.95 => format!("{}", round(v)),
        Some(v) => {
            let t = round(v * 10.0);
            format!("{}.{}", t / 10, (t % 10).abs())
        }
    }
}

/// Three digits and a unit: 942, 12.4k, 5.12M.
pub(crate) fn amount(v: f32, unit: Unit) -> String {
    let (base, names) = match unit {
        Unit::Bytes => (1024.0, [" B", " KB", " MB", " GB"]),
        Unit::Hertz if v >= 1e6 => (1000.0, [" Hz", " kHz", " MHz", " GHz"]),
        Unit::Hertz => (1e9, [" Hz"; 4]),
        _ => (1000.0, ["", "k", "M", "G"]),
    };
    let (mut v, mut i) = (v, 0);
    while v >= 999.5 && i < 3 {
        v /= base;
        i += 1;
    }
    let places = if i == 0 && v == (v as i64) as f32 || v >= 99.95 { 0 } else if v >= 9.995 || i == 0 { 1 } else { 2 };
    let t = round(v * [1.0, 10.0, 100.0][places]);
    match places {
        0 => format!("{t}{}", names[i]),
        1 => format!("{}.{}{}", t / 10, t % 10, names[i]),
        _ => format!("{}.{:02}{}", t / 100, t % 100, names[i]),
    }
}

fn thermal(v: f32) -> (&'static str, Rgb) {
    match v as i32 {
        0 => ("nominal", MUTED),
        1 => ("fair", IVORY),
        2 => ("serious", WARN),
        _ => ("critical", BAD),
    }
}

/// Where a block's lines are, in units. Two blocks between a game's buttons have less room than a column.
struct Lines {
    graph: usize,
    limit: usize,
    cell: usize,
    note: bool,
}

const LOOSE: Lines = Lines { graph: 40, limit: 20, cell: 19, note: true };
const TIGHT: Lines = Lines { graph: 27, limit: 17, cell: 16, note: false };

impl Lines {
    fn height(&self) -> usize {
        62 + self.graph + self.limit + 46 + 17 + 5 * self.cell + if self.note { 12 } else { 0 }
    }
}

impl Panel {
    pub fn image(&self) -> &Image {
        &self.image
    }

    /// Draws again if it is time.
    pub(crate) fn draw(&mut self, m: &Monitor, size: [u32; 2], layout: Layout, now: u64) -> bool {
        let half = match size[1] {
            0..=799 => 2,
            800..=1259 => 3,
            _ => 4,
        };
        let place = (half, layout, size);
        if self.place == place && self.drawn.is_some_and(|t| now >= t && now - t < PERIOD) {
            return false;
        }
        (self.place, self.drawn) = (place, Some(now));
        let scale = |u: usize| u * half / 2;
        let [w, h] = size.map(|v| v as usize);
        let seen = Seen { m, s: m.summary(), now };
        match layout {
            Layout::Column => {
                let units = LOOSE.height();
                let quality = quality_height(m, usize::MAX);
                let mut p = self.clear([scale(WIDTH), scale(units + quality)], [h / 45; 2], half);
                p.ground(0, 0, WIDTH, units + quality);
                numbers(&mut p, &seen, 0, &LOOSE);
                if quality > 0 {
                    p.rect(EDGE, units, WIDTH - 2 * EDGE, 1, LINE);
                    decisions(&mut p, &seen, [0, units], WIDTH, quality);
                }
            }
            Layout::Sides(from, to) => {
                let edge = h / 45;
                let top = h * from as usize / 100;
                let room = h * to.saturating_sub(from) as usize / 100 * 2 / half;
                let units = TIGHT.height();
                let quality = quality_height(m, room.max(units));
                let all = (w - 2 * edge) * 2 / half;
                let side = (all.saturating_sub(WIDTH + 12)).min(330);
                let mut p = self.clear([w - 2 * edge, scale(units.max(quality))], [edge, top], half);
                p.ground(0, 0, WIDTH, units);
                numbers(&mut p, &seen, 0, &TIGHT);
                if quality > 0 && side >= 200 {
                    // Low, where a shell has its own mark in the corner.
                    let top = units.saturating_sub(quality);
                    p.ground(all - side, top, side, quality);
                    decisions(&mut p, &seen, [all - side, top], side, quality);
                }
            }
            Layout::Strip => {
                let units = if m.governor.enabled { 46 } else { 32 };
                let mut p = self.clear([w, scale(units)], [0; 2], half);
                let all = w * 2 / half;
                p.ground(0, 0, all, units);
                strip(&mut p, &seen, all);
            }
        }
        true
    }

    fn clear(&mut self, [width, height]: [usize; 2], at: [usize; 2], half: usize) -> Pen<'_> {
        let image = &mut self.image;
        (image.width, image.height, image.at) = (width, height, at);
        image.pixels.clear();
        image.pixels.resize(4 * width * height, 0);
        Pen { image, half }
    }
}

struct Seen<'a> {
    m: &'a Monitor,
    s: Summary,
    now: u64,
}

fn quality_height(m: &Monitor, room: usize) -> usize {
    let g = &m.governor;
    if !g.enabled {
        return 0;
    }
    let axes = 26 + 15 * g.axes.len();
    let recent = g.record.iter().rev().take(3).count().min(room.saturating_sub(axes + 8) / 27);
    (axes + if recent > 0 { 8 + 27 * recent } else { 0 }).min(room)
}

/// Every frame of the last few seconds, newest at the right. The line is what a frame has.
fn graph(p: &mut Pen, m: &Monitor, [x, y]: [usize; 2], [w, h]: [usize; 2], budget: f32) {
    p.rect(x, y, w, h, [24, 25, 29]);
    let full = (2.5 * budget).max(1.0);
    let (x1, y1, tall) = (p.px(x + w), p.px(y + h), p.px(h));
    let wide = if p.half > 2 { 2 } else { 1 };
    for (i, f) in m.history.since(0).rev().take(p.px(w).min(LENGTH * wide) / wide).enumerate() {
        let Some(ms) = f.get(Metric::Interval) else { continue };
        let h = ((ms / full * tall as f32) as usize).clamp(1, tall);
        let c = if ms > 2.0 * budget { BAD } else if ms > 1.3 * budget { WARN } else { [92, 128, 104] };
        p.fill(x1.saturating_sub(wide * (i + 1)), y1 - h, wide, h, c, 255);
    }
    let goal = y1 - (budget / full * tall as f32) as usize;
    p.fill(p.px(x), goal, x1 - p.px(x), 1, IVORY, 90);
}

/// A processor's time against what a frame has, which is the light mark.
fn bar(p: &mut Pen, [x, y]: [usize; 2], w: usize, budget: f32, parts: &[(f32, Rgb)]) {
    p.rect(x, y - 9, w, 9, [32, 33, 38]);
    let unit = p.px(w) as f32 / (1.5 * budget);
    let mut at = p.px(x);
    let stop = p.px(x + w);
    for &(ms, c) in parts {
        let n = ((ms.max(0.0) * unit) as usize).min(stop - at);
        p.fill(at, p.px(y - 9), n, p.px(y) - p.px(y - 9), c, 255);
        at += n;
    }
    p.fill(p.px(x) + (budget * unit) as usize, p.px(y - 11), 1, p.px(y + 2) - p.px(y - 11), IVORY, 200);
}

/// The GPU's time: the longer one where geometry and pixels run side by side.
fn processor(s: &Summary) -> Option<f32> {
    let (pixels, geometry) = (s.get(Metric::Gpu)?, s.get(Metric::Geometry).unwrap_or(0.0));
    Some(pixels.max(geometry))
}

/// The processor's time in its three kinds.
fn shares(s: &Summary) -> [(f32, Rgb); 3] {
    let (script, encode) = (s.get(Metric::Script).unwrap_or(0.0), s.get(Metric::Encode).unwrap_or(0.0));
    let rest = (s.get(Metric::Cpu).unwrap_or(0.0) - script - encode).max(0.0);
    [(script, SCRIPT), (encode, ENCODE), (rest, FAINT)]
}

fn rate(s: &Summary) -> String {
    if s.fps.is_finite() { format!("{}", round(s.fps)) } else { "—".into() }
}

fn numbers(p: &mut Pen, seen: &Seen, left: usize, lines: &Lines) {
    let Seen { m, s, .. } = seen;
    let v = m.verdict(s);
    let (edge, end) = (left + EDGE, left + WIDTH - EDGE);
    let letters = p.fits(end - edge);

    // Whose numbers they are.
    p.text(edge, 19, &cut(&m.identity.device, letters - m.identity.backend.chars().count() - 2), IVORY);
    p.right(end, 19, &m.identity.backend, FAINT);

    // How fast it goes.
    let large = &LARGE[p.half - 2];
    let held = if s.fps >= 0.95 * 1000.0 / v.budget { IVORY } else { WARN };
    let base = p.px(52);
    let x = p.letters(large, p.px(edge), base, &rate(s), held);
    p.letters(p.small(), x + p.px(5), base, "fps", MUTED);
    let mut column = |x: usize, name: &str, value: String, c: Rgb| {
        p.text(left + x, 37, name, FAINT);
        p.text(left + x, 52, &value, c);
    };
    column(122, "frame", format!("{} ms", decimal(Some(s.p50))), IVORY);
    column(196, "95 %", decimal(Some(s.p95)), if s.p95 > 1.3 * v.budget { WARN } else { MUTED });
    column(248, "99 %", decimal(Some(s.p99)), if s.p99 > 1.3 * v.budget { WARN } else { MUTED });
    column(300, "worst", decimal(Some(s.worst)), if s.worst > 2.0 * v.budget { WARN } else { MUTED });
    column(348, "goal", format!("{}", round(1000.0 / v.budget)), MUTED);
    graph(p, m, [edge, 62], [end - edge, lines.graph], v.budget);

    // What keeps it from being faster.
    let mut y = 62 + lines.graph + lines.limit;
    let c = colour(v.limit);
    p.rect(edge, y - 10, 3, 13, c);
    p.text(edge + 10, y, if v.limit == Limit::None { "holds the goal" } else { "limited by" }, MUTED);
    let word = match v.limit {
        Limit::None if v.hot => "device hot, saving",
        Limit::None => "",
        l => l.label(),
    };
    p.text(edge + 10 + if v.limit == Limit::None { 106 } else { 78 }, y, word, if v.limit == Limit::None { WARN } else { c });
    let load = format!("{} of {} ms", decimal((v.cost > 0.0).then_some(v.cost)), decimal(Some(v.budget)));
    p.right(end, y, &if v.inferred { format!("inferred, {load}") } else { load }, MUTED);

    // The two processors against the same time.
    let mut row = |y: usize, name: &str, parts: &[(f32, Rgb)], all: Option<f32>, note: &str| {
        p.text(edge, y, name, MUTED);
        bar(p, [left + 48, y], 110, v.budget, parts);
        match all {
            Some(ms) => p.right(left + 204, y, &decimal(Some(ms)), IVORY),
            None => p.right(left + 204, y, "n/a", FAINT),
        }
        p.right(end, y, note, FAINT);
    };
    // The draws of a frame are encoded by a thread of their own, or by this one.
    let (other, draws) = s.get(Metric::Worker).map_or(("draws", s.get(Metric::Encode)), |w| ("worker", Some(w)));
    // The two have the room of 24 letters.
    let brief = |v: Option<f32>| v.filter(|&v| v >= 99.95).map_or_else(|| decimal(v), |v| format!("{}", round(v)));
    let note = format!("scripts {} {other} {}", brief(s.get(Metric::Script)), brief(draws));
    row(y + 20, "CPU", &shares(s), s.get(Metric::Cpu), &note);
    let gpu = processor(s);
    // Which pass takes most of it, else how fast the GPU runs.
    let most = match m.passes.first() {
        Some(pass) => {
            let ms = decimal(Some(pass.ms));
            format!("{} {ms}", cut(&pass.name, letters.saturating_sub(ms.len() + 1 + 29)))
        }
        None => s.get(Metric::GpuClock).map(|hz| amount(hz, Unit::Hertz)).unwrap_or_default(),
    };
    row(y + 36, "GPU", &[(gpu.unwrap_or(0.0), GPU)], gpu, &most);
    y += 46;

    // What is drawn, three to a row.
    p.rect(edge, y, end - edge, 1, LINE);
    let size = |w: Metric, h: Metric| match (s.get(w), s.get(h)) {
        (Some(w), Some(h)) => format!("{}×{}", round(w), round(h)),
        _ => "n/a".into(),
    };
    let one = |k: Metric| s.get(k).map_or("n/a".into(), |v| amount(v, k.info().unit));
    let uploads = match (s.get(Metric::Uploads), s.get(Metric::UploadBytes)) {
        (_, Some(b)) => amount(b, Unit::Bytes),
        (Some(n), None) => amount(n, Unit::Count),
        _ => "n/a".into(),
    };
    let heat = match (s.get(Metric::Temperature), s.get(Metric::Thermal)) {
        (Some(t), _) => format!("{} °C", decimal(Some(t))),
        (None, Some(v)) => thermal(v).0.into(),
        _ => "n/a".into(),
    };
    let cells: [(&str, String); 15] = [
        ("draws", one(Metric::Draws)),
        ("states", one(Metric::States)),
        ("passes", one(Metric::Passes)),
        ("tris", one(Metric::Triangles)),
        ("verts", one(Metric::Vertices)),
        ("lights", one(Metric::Lights)),
        ("scene", size(Metric::RenderWidth, Metric::RenderHeight)),
        ("screen", size(Metric::Width, Metric::Height)),
        ("builds", one(Metric::Pipelines)),
        ("uploads", uploads),
        ("rays hit", one(Metric::RayTriangles)),
        ("heat", heat),
        ("memory", one(Metric::Memory)),
        ("free", one(Metric::MemoryFree)),
        ("textures", one(Metric::TextureBytes)),
    ];
    for (i, (name, value)) in cells.iter().enumerate() {
        let (x, y) = (edge + 125 * (i % 3), y + 17 + lines.cell * (i / 3));
        p.text(x, y, name, FAINT);
        p.right(x + 118, y, value, if value == "n/a" { FAINT } else { IVORY });
    }
    if lines.note {
        // Which numbers this device does not give is part of the statistics.
        p.text(edge, y + 18 + 5 * lines.cell, "n/a: not measured on this device", FAINT);
    }
}

/// What the quality controller did about it all, in few words.
fn state(g: &Governor) -> (&'static str, Rgb) {
    if g.axes.iter().all(|a| a.level == 0) && g.target() == g.rates[0] {
        ("as authored", GOOD)
    } else if g.axes.iter().all(|a| a.level == 0 || a.fixed) && g.target() == g.rates[0] {
        ("made for this device", GOOD)
    } else if g.exhausted {
        ("nothing left to lower", BAD)
    } else {
        ("lowered to hold the goal", WARN)
    }
}

/// What the game gave up for its frame rate, and why.
fn decisions(p: &mut Pen, seen: &Seen, [left, top]: [usize; 2], width: usize, height: usize) {
    let Seen { m, now, .. } = seen;
    let g = &m.governor;
    let (edge, end, bottom) = (left + EDGE, left + width - EDGE, top + height);
    let letters = p.fits(end - edge);
    let mut y = top + 17;
    p.text(edge, y, "quality", MUTED);
    let (word, c) = state(g);
    p.right(end, y, word, c);
    let blocks = edge + if width < WIDTH { 100 } else { 118 };
    for a in &g.axes {
        if y + 15 > bottom {
            return;
        }
        y += 15;
        p.text(edge, y, &cut(&a.name, p.fits(blocks - edge - 4)), IVORY);
        for i in 0..a.steps.len() {
            p.rect(blocks + 10 * i, y - 7, 7, 6, if i < a.level { [58, 60, 66] } else if a.level == 0 { GOOD } else { WARN });
        }
        let room = p.fits(end - blocks - 10 * a.steps.len() - 4);
        p.right(end, y, &cut(a.step(), room), if a.level == 0 { MUTED } else { WARN });
    }
    y += 8;
    for d in g.record.iter().rev().take(3) {
        if y + 27 > bottom {
            return;
        }
        y += 14;
        let ago = now.saturating_sub(d.at) / 1_000_000;
        let ago = if ago < 100 { format!("{ago} s ago") } else { format!("{} min ago", ago / 60) };
        p.text(edge, y, &cut(&m.step(d), letters - ago.len() - 1), if d.axis == Change::RATE { WARN } else { IVORY });
        p.right(end, y, &ago, FAINT);
        y += 13;
        p.text(edge + 10, y, &m.effect(d), colour(d.limit));
    }
}

/// The least that says how fast, what limits it and what was done about it.
fn strip(p: &mut Pen, seen: &Seen, width: usize) {
    let Seen { m, s, .. } = seen;
    let v = m.verdict(s);
    let g = &m.governor;
    let (edge, end) = (4, width - 4);
    let held = if s.fps >= 0.95 * 1000.0 / v.budget { GOOD } else { WARN };
    let speed = format!("{}/{} fps", rate(s), round(1000.0 / v.budget));
    p.text(edge, 12, &speed, held);
    let c = colour(v.limit);
    let word = match v.limit {
        Limit::None if v.hot => "hot, saving".into(),
        Limit::None => "holds the goal".into(),
        l => format!("limited by {}", l.label()),
    };
    p.right(end, 12, &word, c);
    let taken = (speed.chars().count() + 2) * 7 + edge;
    let free = (end - word.chars().count() * 7).saturating_sub(taken + 8);
    if free >= 24 {
        graph(p, m, [taken, 3], [free, 10], v.budget);
    }
    let half = (width - 8) / 2;
    for (x, name, parts, all) in [
        (edge, "CPU", &shares(s)[..], s.get(Metric::Cpu)),
        (edge + half, "GPU", &[(processor(s).unwrap_or(0.0), GPU)][..], processor(s)),
    ] {
        p.text(x, 26, name, MUTED);
        bar(p, [x + 26, 26], half - 74, v.budget, parts);
        p.right(x + half - 6, 26, &all.map_or("n/a".into(), |ms| decimal(Some(ms))), if all.is_some() { IVORY } else { FAINT });
    }
    if g.enabled {
        let letters = p.fits(end - edge);
        match g.record.back() {
            Some(d) => {
                let effect = m.effect(d);
                let step = cut(&m.step(d), letters.saturating_sub(effect.chars().count() + 1));
                p.text(edge, 40, &step, IVORY);
                p.right(end, 40, &cut(&effect, letters.saturating_sub(step.chars().count() + 1)), colour(d.limit));
            }
            None => {
                let (word, c) = state(g);
                p.text(edge, 40, word, c);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn amounts_keep_three_digits() {
        for (v, unit, s) in [
            (0.0, Unit::Count, "0"),
            (942.0, Unit::Count, "942"),
            (12_400.0, Unit::Count, "12.4k"),
            (5_120_000.0, Unit::Count, "5.12M"),
            (1.9 * 1073741824.0, Unit::Bytes, "1.90 GB"),
            (300.0 * 1048576.0, Unit::Bytes, "300 MB"),
            (950e6, Unit::Hertz, "950 MHz"),
        ] {
            assert_eq!(amount(v, unit), s);
        }
        assert_eq!(decimal(None), "—");
        assert_eq!(decimal(Some(16.67)), "16.7");
        assert_eq!(decimal(Some(3778.4)), "3778");
    }
}

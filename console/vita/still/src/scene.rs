//! A prepared scene with the materials of console/still/app, whichever it is. The lists of what shows from the next places
//! come before the camera is there (console/still/src/lists.rs).
use crate::data::{asset, file};
use crate::maps;
use crate::paint::{Mesh, Paint, Slot};
use pocket_vita_gxm::{
    mem::{Arena, Kind},
    patcher::Patcher,
    target::{ColorFormat, Depth, Msaa, Target},
};
use std::{collections::HashMap, ptr, sync::Arc};
use threert_still::{corners, letters, Above, App, Bodies, Choice, Dome, Eye, Key, List, Lists, Look, Moving, Shot, Still, Vec3, View, ABOVE, FAR, FLAT, HOURS, LETTER, VIEWS, WORDS};
use vita2d_sys as g;

pub const COVERAGE: Msaa = Msaa::X2;
pub const SCREEN: [f32; 2] = [960., 544.];
/// The picture of what wet ground mirrors.
const MIRROR: [u32; 2] = [480, 272];
/// And the two that become what a rough film shows of it, each drawn from the one before with the program of its name.
const SOFT: [(&str, [u32; 2]); 2] = [("small", [120, 68]), ("soft", [96, 54])];
/// Places around the camera whose lists are in memory, and pictures that the GPU still draws.
const PLACES: usize = 8;
const LATE: usize = 3;
/// Triangles of a picture that has no list.
const BUDGET: u32 = 60_000;

fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn length(a: Vec3) -> f32 {
    (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt()
}
/// Two triangles of four corners.
fn square() -> Vec<u8> {
    [0u16, 1, 2, 2, 1, 3].iter().flat_map(|n| n.to_le_bytes()).collect()
}
unsafe fn put(arena: &mut Arena, bytes: &[u8]) -> Result<*const u8, String> {
    let at = arena.alloc(bytes.len(), 16)?;
    ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len());
    Ok(at)
}

/// How something is drawn: its program in each kind of picture, and its map.
struct Dress {
    /// In each kind of picture, for each of `HOURS`.
    programs: [[Option<usize>; HOURS.len()]; 6],
    map: Option<g::SceGxmTexture>,
}
impl Dress {
    /// All of its programs read the same vertices.
    fn any(&self) -> usize {
        self.programs.iter().flatten().flatten().next().copied().unwrap_or(0)
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Pass {
    /// With ground that mirrors, and without.
    View,
    Dry,
    Mirror,
    /// What bodies keep from the ground, from above; and ground that is in that, as in `View` and in `Dry`.
    Above,
    Near,
    NearDry,
}
/// What one reads over the picture.
struct Words {
    program: usize,
    map: g::SceGxmTexture,
    /// Memory for the letters of so many pictures, as the GPU still draws the last ones.
    vertices: [*mut u8; LATE + 1],
    indices: *const u8,
    bytes: Vec<u8>,
}
/// What shows in the view, or in the mirror.
#[derive(Default)]
struct Shown {
    /// The list of this place, and where it was right.
    now: Option<(Arc<List>, Vec3)>,
    /// Those that the GPU may still draw from.
    before: [Option<Arc<List>>; LATE],
    choice: Choice,
}

pub struct Scene {
    _patcher: Patcher,
    _vram: Arena,
    _main: Arena,
    pub paint: Paint,
    unit: Slot<1>,
    offset: Slot<3>,
    clip: Slot<16>,
    pub still: Arc<Still>,
    /// By the scene's materials: the program of each, and its map.
    materials: Vec<Dress>,
    /// The vertices and the indices of each block.
    blocks: Vec<[*const u8; 2]>,
    /// The programs with the sun and without, of the view and of the mirror.
    sky: ([[usize; 2]; 2], Mesh, Dome),
    /// Where the picture of the mirror goes; for a scene where nothing gets wet there is none.
    mirror: Option<Target>,
    /// The same for `SOFT`, with the program of each, and four corners.
    soft: Option<([(Target, usize); 2], Mesh)>,
    /// The same for what bodies keep from the ground, for a scene where something moves.
    over: Option<Target>,
    above: Above,
    /// All of that picture, for a program of a body: nothing there clears a picture.
    sheet: (usize, Mesh),
    /// For an app that has some.
    words: Option<Words>,
    /// The middle of each block, and half of its size.
    boxes: Vec<[Vec3; 2]>,
    /// What moves: its models, how each mesh is drawn, and where all of it is for the GPU.
    bodies: Bodies,
    dressed: Vec<Dress>,
    models: *const u8,
    node: [Slot<4>; 4],
    poses: Slot<4>,
    moving: Vec<Moving>,
    lists: Lists,
    indices: Vec<*const u8>,
    /// In the view and in the mirror.
    shown: [Shown; 2],
    /// The camera of the mirror in this picture.
    behind: Option<Shot>,
    eye: Eye,
    last: Option<Vec3>,
    /// Metres a second.
    speed: Vec3,
    /// Pictures that had to be chosen here, for want of a list.
    pub missed: u32,
    /// What a test leaves out (usb.rs).
    pub without: Vec<String>,
}
impl Scene {
    pub unsafe fn load(mut progress: impl FnMut(&str, f32)) -> Result<Self, String> {
        progress("programs", 0.02);
        let patcher = Patcher::new(512 * 1024, 256 * 1024, 256 * 1024)?;
        let (mut vram, mut main) = (Arena::new(Kind::Cdram, 2 << 20), Arena::new(Kind::Main, 1 << 20));
        let mut paint = Paint::load(&patcher, &asset("programs.bin")?, |name| if name == "shade" || SOFT.iter().any(|(soft, _)| *soft == name) || name.split('.').any(|part| part == "m" || part == "s") { Msaa::None } else { COVERAGE })?;
        let still = Still::read(&asset("scene.bin")?)?;
        if still.portions || still.parts.len() > 16 || still.views.is_empty() {
            return Err("a scene for another console".into());
        }
        let bytes = asset("bodies.bin")?;
        let (bodies, data) = Bodies::read(&bytes)?;
        let models = put(&mut vram, data)?;
        let mut staging = maps::staging(1 << 21)?;
        let mut known: HashMap<String, g::SceGxmTexture> = HashMap::new();
        let mut map = |key: &str| -> Result<g::SceGxmTexture, String> {
            if let Some(map) = known.get(key) {
                return Ok(*map);
            }
            let made = maps::load(&asset(&format!("{key}.map"))?, &mut vram, &mut staging).map_err(|e| format!("{key}: {e}"))?;
            known.insert(key.to_string(), made);
            Ok(made)
        };
        let mut dress = |name: &str| -> Result<Dress, String> {
            let look = Look::of(name);
            let of = |name: Option<&str>| -> Result<[Option<usize>; HOURS.len()], String> {
                let Some(name) = name else { return Ok([None; HOURS.len()]) };
                let whole = paint.bundle.material(name)?;
                Ok(HOURS.map(|hours| Some(paint.bundle.material(&format!("{name}{hours}")).unwrap_or(whole))))
            };
            let programs = [of(look.view)?, of(look.dry)?, of(look.mirrored.as_deref())?, of(look.above.as_deref())?, of(look.near[0].as_deref())?, of(look.near[1].as_deref())?];
            Ok(Dress { programs, map: look.map.map(&mut map).transpose()? })
        };
        let materials = still.materials.iter().map(|name| dress(name)).collect::<Result<Vec<_>, _>>()?;
        let dressed = bodies.meshes.iter().map(|m| dress(&m.material)).collect::<Result<Vec<_>, _>>()?;
        let wet = still.views.len() > VIEWS[1][1] && still.materials.iter().any(|name| Look::of(name).mirrored.is_none());
        let pools = if wet { Some(map("pools")?) } else { None };
        if paint.bundle.name("clouds").is_some() {
            let clouds = map("clouds")?;
            paint.share("clouds", clouds);
        }
        let words = match map("letters") {
            Ok(map) => {
                let mut vertices = [ptr::null_mut(); LATE + 1];
                for some in &mut vertices {
                    *some = main.alloc(WORDS * 4 * LETTER, 16)?;
                }
                let indices: Vec<u8> = corners().iter().flat_map(|n| n.to_le_bytes()).collect();
                Some(Words { program: paint.bundle.material("letters")?, map, vertices, indices: put(&mut main, &indices)?, bytes: Vec::new() })
            }
            Err(_) => None,
        };
        staging.free();
        let mirror = if let Some(pools) = pools {
            let target = Target::new(&mut vram, &mut main, MIRROR[0], MIRROR[1], ColorFormat::Rgba8, Msaa::None, Depth::Transient)?;
            paint.share("pools", pools);
            paint.share("mirror", target.texture);
            Some(target)
        } else {
            None
        };
        let soft = if mirror.is_some() {
            let vertices: Vec<u8> = [[-1i16, -1], [1, -1], [-1, 1], [1, 1]].iter().flat_map(|[x, y]| [*x, *y, 0, 0]).flat_map(i16::to_le_bytes).collect();
            let mesh = Mesh { vertices: put(&mut vram, &vertices)?, rows: None, indices: put(&mut vram, &square())?, count: 6 };
            let mut one = |(name, [w, h]): (&str, [u32; 2])| -> Result<_, String> {
                let target = Target::new(&mut vram, &mut main, w, h, ColorFormat::Rgba8, Msaa::None, Depth::Transient)?;
                paint.share(name, target.texture);
                Ok((target, paint.bundle.material(name)?))
            };
            Some(([one(SOFT[0])?, one(SOFT[1])?], mesh))
        } else {
            None
        };
        let over = if bodies.meshes.is_empty() {
            None
        } else {
            let target = Target::new(&mut vram, &mut main, ABOVE, ABOVE, ColorFormat::Rgba8, Msaa::None, Depth::Transient)?;
            paint.share("over", target.texture);
            Some(target)
        };
        let sky = asset("sky.bin")?;
        let sheet = {
            let corner = |x: i16, z: i16| -> Vec<u8> { [x, 0, z].iter().flat_map(|v| v.to_le_bytes()).chain([0; 14]).collect() };
            let vertices = [corner(-1, -1), corner(1, -1), corner(-1, 1), corner(1, 1)].concat();
            (paint.bundle.material("body.s")?, Mesh { vertices: put(&mut vram, &vertices)?, rows: None, indices: put(&mut vram, &square())?, count: 6 })
        };
        let dome = Dome::read(&sky)?;
        let heavens = |name: &str| paint.bundle.material(name).map(|whole| [whole, paint.bundle.material(&format!("{name}{FAR}")).unwrap_or(whole)]);
        let sky = ([heavens("sky")?, heavens("sky.m")?], Mesh { vertices: put(&mut vram, &sky[dome.vertices.clone()])?, rows: None, indices: put(&mut vram, &sky[dome.indices.clone()])?, count: dome.count }, dome);
        for (b, stride) in still.blocks.iter().map(|b| (b, paint.bundle.materials[materials[b.material as usize].any()].strides[0])) {
            if b.stride != stride as u32 {
                return Err("vertices for other programs".into());
            }
        }
        if bodies.meshes.iter().zip(&dressed).any(|(m, d)| !paint.bundle.materials[d.any()].strides.iter().map(|&s| s as u32).eq(m.strides())) {
            return Err("bodies for other programs".into());
        }

        // What is seen the most gets the fast memory.
        let used = still.use_of_parts();
        let mut order: Vec<usize> = (0..still.parts.len()).collect();
        order.sort_by_key(|&n| std::cmp::Reverse(used[n]));
        let mut slots = Vec::new();
        let mut lists = Vec::new();
        for _ in 0..(PLACES + LATE + 1) * if mirror.is_some() { 2 } else { 1 } {
            let memory = main.alloc(still.longest() * 2, 16)?;
            lists.push(memory as *const u8);
            slots.push(std::slice::from_raw_parts_mut(memory.cast::<u16>(), still.longest()));
        }
        let mut bases = vec![ptr::null(); still.parts.len()];
        // The CPU makes lists of the indices, and it reads slowly from what the GPU has.
        let mut corners = still.corners();
        for (k, &n) in order.iter().enumerate() {
            progress(&format!("part {} of {}", k + 1, order.len()), 0.05 + 0.95 * k as f32 / order.len() as f32);
            let data = asset(&format!("scene{n}.bin"))?;
            if !still.verify(n, &data) {
                return Err(format!("part {n}: an index outside its block"));
            }
            still.take_corners(n, &data, &mut corners);
            bases[n] = put(&mut vram, &data).or_else(|_| put(&mut main, &data))?;
        }
        let blocks = still.blocks.iter().map(|b| [b.vertices, b.indices].map(|at| bases[b.part as usize].add(at as usize))).collect();
        let files = (0..still.list_files()).map(|n| file(&format!("scene-lists{n}.bin"))).collect::<Result<_, _>>()?;
        let boxes = still.bounds().iter().map(|(low, high)| [std::array::from_fn(|k| (low[k] + high[k]) * 0.5), std::array::from_fn(|k| (high[k] - low[k]) * 0.5)]).collect();
        let still = Arc::new(still);
        let slot = |name: &str| paint.bundle.name(name);
        // Without these, every block would be in one place.
        if slot("clip.00").is_none() {
            return Err("programs without a camera".into());
        }
        Ok(Self {
            unit: Slot::new(&paint.bundle, "unit"),
            offset: Slot::new(&paint.bundle, "offset"),
            clip: Slot::new(&paint.bundle, "clip"),
            node: ["node0", "node1", "node2", "node3"].map(|name| Slot::new(&paint.bundle, name)),
            poses: Slot::new(&paint.bundle, "poses"),
            bodies,
            dressed,
            models,
            moving: Vec::new(),
            lists: Lists::new(still.clone(), files, corners, slots).map_err(|e| e.to_string())?,
            eye: still.eye(),
            still,
            materials,
            blocks,
            sky,
            indices: lists,
            mirror,
            soft,
            over,
            above: Above::default(),
            sheet,
            words,
            boxes,
            shown: Default::default(),
            behind: None,
            last: None,
            speed: [0.; 3],
            missed: 0,
            without: Vec::new(),
            paint,
            _patcher: patcher,
            _vram: vram,
            _main: main,
        })
    }
    /// Chooses what the camera of `shot` sees, `dt` seconds after the last one. `wait` for a picture that has to be right.
    pub fn look(&mut self, shot: &Shot, dt: f32, wait: bool) -> Result<(), String> {
        let eye = shot.eye;
        // A jump is no speed.
        let step = self.last.replace(eye).map(|last| sub(eye, last)).filter(|d| dt > 0. && length(*d) < 3.);
        self.speed = step.map_or([0.; 3], |d| std::array::from_fn(|k| self.speed[k] + (d[k] / dt - self.speed[k]) * (4. * dt).min(1.)));
        for shown in &mut self.shown {
            shown.before.rotate_right(1);
            shown.before[0] = shown.now.as_ref().map(|(list, _)| list.clone());
        }
        let mirrored = shot.mirrored().filter(|_| self.mirror.is_some());
        let set = VIEWS[mirrored.is_some() as usize];
        let views = set.len();
        let around = self.still.around(eye, self.speed);
        let keys: Vec<Key> = around.iter().take(PLACES).flat_map(|(row, _)| set.iter().map(|view| (*row, *view))).collect();
        self.lists.want(&keys)?;
        while wait && keys[..views].iter().any(|key| self.lists.get(*key).is_none()) {
            std::thread::sleep(std::time::Duration::from_millis(2));
            self.lists.want(&keys)?;
        }
        for (view, shown) in self.shown.iter_mut().enumerate() {
            if view >= views {
                shown.now = None;
            } else if let Some(list) = self.lists.get(keys[view]) {
                shown.now = Some((list, eye));
            } else if shown.now.as_ref().is_some_and(|(_, at)| length(sub(eye, *at)) > 1.5 * self.still.square()) {
                shown.now = None;
            }
        }
        let tan = shot.tan(SCREEN[0] / SCREEN[1]);
        let planes = shot.planes(tan);
        let [here, below] = &mut self.shown;
        if let Some((list, _)) = &here.now {
            self.still.pick(list, &planes, eye, &mut here.choice);
        } else {
            self.missed += 1;
            self.still.stand(&mut self.eye, eye);
            self.still.choose(&self.eye, &View { planes: &planes, radians: 2. * tan[1] / SCREEN[1], budget: BUDGET, without: &[] }, &mut here.choice);
        }
        // Until it is known what shows in the mirror, there is none.
        self.behind = mirrored.filter(|_| below.now.is_some());
        if let (Some(shot), Some((list, _))) = (&self.behind, &below.now) {
            self.still.pick(list, &shot.planes(tan), shot.eye, &mut below.choice);
        }
        Ok(())
    }
    /// What bodies keep from the ground, and what that mirrors of what `look` chose: before the caller begins a scene of its own.
    pub unsafe fn reflect(&mut self, app: &App) -> Result<(), String> {
        let tan = app.shot.tan(SCREEN[0] / SCREEN[1]);
        let p = &mut self.paint;
        p.frame();
        for (name, value) in app.params() {
            p.set(name, value);
        }
        for (name, value) in [("lowered.x", 0.), ("lowered.y", app.shot.lowered(tan))] {
            p.set(name, [value; 4]);
        }
        p.pixels(SCREEN);
        let ctx = g::vita2d_get_context();
        if let Some(mut target) = self.over.take() {
            self.above.look(app, &self.bodies, self.still.radians);
            let made = if self.above.marks.is_empty() {
                Ok(())
            } else {
                target.begin(ctx, 1.).and_then(|()| {
                    self.paint.pixels([ABOVE as f32; 2]);
                    let made = self.shadows(app);
                    target.end(ctx, None);
                    made
                })
            };
            self.over = Some(target);
            made?;
        }
        let Some(shot) = self.behind.filter(|_| !self.lacks("mirror")) else { return Ok(()) };
        // Taken for as long as the rest of this is lent out.
        let Some(mut target) = self.mirror.take() else { return Ok(()) };
        let made = target.begin(ctx, 1.).and_then(|()| {
            let made = self.picture(app, &shot, Pass::Mirror, MIRROR.map(|n| n as f32));
            target.end(ctx, None);
            made
        });
        self.mirror = Some(target);
        made?;
        if self.lacks("soft") {
            return Ok(());
        }
        let (Some((steps, corners)), p) = (&mut self.soft, &mut self.paint) else { return Ok(()) };
        for ((target, program), (_, size)) in steps.iter_mut().zip(SOFT) {
            let [w, h] = size.map(|n| n as f32);
            target.begin(ctx, 1.)?;
            p.pixels([w, h]);
            g::sceGxmSetViewport(ctx, w * 0.5, w * 0.5, h * 0.5, -h * 0.5, 0.5, 0.5);
            g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
            let made = p.begin(*program, None).and_then(|()| p.draw(*program, corners));
            target.end(ctx, None);
            made?;
        }
        p.pixels(SCREEN);
        Ok(())
    }
    fn lacks(&self, name: &str) -> bool {
        self.without.iter().any(|other| other == name)
    }
    /// Draws what `look` chose, inside a scene of the caller's.
    pub unsafe fn draw(&mut self, app: &App) -> Result<(), String> {
        let kind = if self.behind.is_some() { Pass::View } else { Pass::Dry };
        self.picture(app, &app.shot, kind, SCREEN)?;
        if let Some(words) = self.words.as_mut().filter(|_| !app.quads.is_empty()) {
            words.vertices.rotate_right(1);
            letters(&app.quads, &mut words.bytes);
            ptr::copy_nonoverlapping(words.bytes.as_ptr(), words.vertices[0], words.bytes.len());
            self.clip.put(&mut self.paint.values, FLAT);
            self.paint.begin(words.program, Some(&words.map))?;
            self.paint.draw(words.program, &Mesh { vertices: words.vertices[0], rows: None, indices: words.indices, count: 6 * app.quads.len().min(WORDS) as u32 })?;
        }
        // What libvita2d expects of the depth.
        let ctx = g::vita2d_get_context();
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(ctx, g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        Ok(())
    }
    unsafe fn picture(&mut self, app: &App, shot: &Shot, kind: Pass, size: [f32; 2]) -> Result<(), String> {
        use g::*;
        let ctx = vita2d_get_context();
        let [w, h] = size.map(|n| n * 0.5);
        sceGxmSetViewport(ctx, w, w, h, -h, 0.5, 0.5);
        sceGxmSetFrontPolygonMode(ctx, SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        // A sheet that is seen from both sides is there twice, and a mirror turns everything round. In that backs count too: at
        // house fronts with nothing behind them.
        let (whole, faces) = (SceGxmCullMode_SCE_GXM_CULL_NONE, if kind == Pass::Mirror { SceGxmCullMode_SCE_GXM_CULL_NONE } else { SceGxmCullMode_SCE_GXM_CULL_CW });
        sceGxmSetCullMode(ctx, faces);
        let (p, tan, without) = (&mut self.paint, shot.tan(SCREEN[0] / SCREEN[1]), &self.without);
        let shown = &self.shown[(kind == Pass::Mirror) as usize];
        let list = shown.now.as_ref().map(|(list, _)| self.indices[list.slot]);
        let (mut material, mut block, mut marked) = (None, None, false);
        let hours = app.hours();
        for d in &shown.choice.draws {
            let (b, [vertices, indices]) = (&self.still.blocks[d.block as usize], self.blocks[d.block as usize]);
            let dress = &self.materials[b.material as usize];
            // Ground with a shadow on it has another program.
            let near = match kind {
                Pass::View => Pass::Near,
                Pass::Dry => Pass::NearDry,
                other => other,
            };
            if block != Some(d.block) {
                let [middle, half] = self.boxes[d.block as usize];
                marked = near != kind && dress.programs[near as usize][hours].is_some() && self.above.touches(middle, half);
            }
            let Some(program) = dress.programs[if marked { near } else { kind } as usize][hours] else { continue };
            if without.iter().any(|name| p.bundle.materials[program].name.split('.').next() == Some(name)) {
                continue;
            }
            let mesh = Mesh { vertices, rows: None, indices: list.unwrap_or(indices).add(d.first as usize * 2), count: d.count };
            // Runs of one block share all but their indices.
            if block == Some(d.block) {
                p.more(&mesh)?;
                continue;
            }
            block = Some(d.block);
            self.unit.put(&mut p.values, [b.unit]);
            self.offset.put(&mut p.values, sub(b.origin, shot.eye));
            self.clip.put(&mut p.values, shot.matrix(tan, b.origin, b.unit));
            if material.replace((b.material, marked)) != Some((b.material, marked)) {
                p.begin(program, dress.map.as_ref())?;
            }
            p.draw(program, &mesh)?;
        }
        self.bodies.choose(app, shot.eye, &shot.planes(tan), self.still.radians, kind == Pass::Mirror, &mut self.moving);
        self.moves(app, shot, kind, |blends| !blends)?;
        let p = &mut self.paint;
        sceGxmSetCullMode(ctx, whole);
        // The dome sits before the far plane, by more than rounding.
        let mut clip = shot.matrix(tan, shot.eye, 1.);
        for k in 0..4 {
            clip[8 + k] = clip[12 + k] * 0.999;
        }
        self.clip.put(&mut p.values, clip);
        let (programs, sky, dome) = &self.sky;
        let (towards, cosine) = app.sun().unwrap_or(([0.; 3], -1.));
        for (program, parts) in programs[(kind == Pass::Mirror) as usize].into_iter().zip(dome.split(towards, cosine)) {
            for (n, (first, count)) in parts.into_iter().enumerate() {
                let some = Mesh { indices: sky.indices.add(first as usize * 2), count, ..*sky };
                if n > 0 {
                    p.more(&some)?;
                    continue;
                }
                p.begin(program, None)?;
                p.draw(program, &some)?;
            }
        }
        // What lies in the shade of a body, once everything is there.
        sceGxmSetCullMode(ctx, faces);
        self.moves(app, shot, kind, |blends| blends)?;
        sceGxmSetCullMode(ctx, whole);
        Ok(())
    }
    /// What bodies keep from the ground, into a target that was begun.
    unsafe fn shadows(&mut self, app: &App) -> Result<(), String> {
        use g::*;
        let (ctx, half) = (vita2d_get_context(), ABOVE as f32 * 0.5);
        sceGxmSetViewport(ctx, half, half, half, -half, 0.5, 0.5);
        sceGxmSetFrontPolygonMode(ctx, SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        sceGxmSetCullMode(ctx, SceGxmCullMode_SCE_GXM_CULL_NONE);
        // In light from everywhere nothing has a shadow: white.
        let p = &mut self.paint;
        self.unit.put(&mut p.values, [1.]);
        self.offset.put(&mut p.values, [0.; 3]);
        self.clip.put(&mut p.values, [1., 0., 0., 0., 0., 0., 1., 0., 0., 0., 0., 0., 0., 0., 0., 1.]);
        self.node.iter().zip([1., 1., 1., 0.]).for_each(|(slot, rest)| slot.put(&mut p.values, [0., 0., 0., rest]));
        p.begin(self.sheet.0, None)?;
        p.draw(self.sheet.0, &self.sheet.1)?;
        for n in 0..self.above.marks.len() {
            let m = self.above.marks[n];
            let (mesh, node) = (&self.bodies.meshes[m.mesh], &app.nodes[m.node]);
            let Some(program) = self.dressed[m.mesh].programs[Pass::Above as usize][0] else { continue };
            let p = &mut self.paint;
            self.offset.put(&mut p.values, [mesh.origin[0], mesh.origin[1] + node.high, mesh.origin[2]]);
            self.clip.put(&mut p.values, self.above.matrix(node, mesh.origin, mesh.unit));
            self.body(app, &m, program)?;
        }
        Ok(())
    }
    /// The meshes of what moves, those that blend or the others.
    unsafe fn moves(&mut self, app: &App, shot: &Shot, kind: Pass, which: impl Fn(bool) -> bool) -> Result<(), String> {
        let tan = shot.tan(SCREEN[0] / SCREEN[1]);
        for n in 0..self.moving.len() {
            let m = self.moving[n];
            let (mesh, node, dress) = (&self.bodies.meshes[m.mesh], &app.nodes[m.node], &self.dressed[m.mesh]);
            let Some(program) = dress.programs[kind as usize][0].filter(|_| which(mesh.blends)) else { continue };
            let (shot, p) = (shot.about(node), &mut self.paint);
            self.offset.put(&mut p.values, sub(mesh.origin, shot.eye));
            self.clip.put(&mut p.values, shot.matrix(tan, mesh.origin, mesh.unit));
            self.body(app, &m, program)?;
        }
        Ok(())
    }
    /// One of them, once it is said where from.
    unsafe fn body(&mut self, app: &App, m: &Moving, program: usize) -> Result<(), String> {
        let (mesh, node, p) = (&self.bodies.meshes[m.mesh], &app.nodes[m.node], &mut self.paint);
        self.unit.put(&mut p.values, [mesh.unit]);
        self.node.iter().zip(node.value).for_each(|(slot, value)| slot.put(&mut p.values, value));
        let pose = app.pose(node);
        self.poses.put(&mut p.values, pose.shares);
        p.begin(program, self.dressed[m.mesh].map.as_ref())?;
        let at = |bytes: u32| self.models.add(bytes as usize);
        p.draw(program, &Mesh { vertices: at(mesh.vertices), rows: mesh.rows(pose).map(|rows| rows.map(at)), indices: at(m.indices), count: m.count })
    }
    /// Whether this picture is of a list.
    pub fn listed(&self) -> bool {
        self.shown[0].now.is_some()
    }
    /// Triangles in the mirror.
    pub fn mirrored(&self) -> u32 {
        self.behind.map_or(0, |_| self.shown[1].choice.triangles)
    }
}

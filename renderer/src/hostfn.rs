//! The functions a script calls: the engine API (`globalThis.__engine`, packages/scene/src/engine.ts) and the host's
//! globals (`__host_*`, the prelude's and packages/gameplay's), each written once, for whichever script engine runs
//! the game.
//!
//! A script engine binds them by implementing `Args` (how one of its calls' arguments is read) and turning a `Ret`
//! into one of its values (script.rs: QuickJS; jsc_host.rs: JavaScriptCore), and registers the two tables in a loop.
//! What a function does with its arguments is here, and for the engine API mostly in api.rs (the code a browser's
//! exports run too, renderer/web). A rule that holds for a call whatever the engine (`HostFn::lends`: the engine's
//! time in it is not the script's) is a field of the table, so no engine can be without it.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Instant;

use crate::api;
use crate::script::{engine_post_allowed, game_log, preload_model, read_asset, MAX_POST_BYTES, MAX_STORE_WRITE_BYTES};
use crate::world::World;

/// Why a call failed, as the exception the script catches: a `TypeError` (an argument of the wrong kind, a
/// descriptor the engine does not take), a `RangeError`, or an `Error` with the failure's text.
#[derive(Debug)]
pub enum Error {
    /// Argument `.0` (from 0) is not `.1` ("a number", "a Float32Array"): a `TypeError` that names the function.
    Arg(usize, &'static str),
    Type(String),
    Range(String),
    Other(anyhow::Error),
}

impl Error {
    /// The exception's kind (None: a plain `Error`) and text, for the function called `name` (`engine.material`).
    pub fn describe(self, name: &str) -> (Option<&'static str>, String) {
        match self {
            Error::Arg(i, what) => (Some("TypeError"), format!("{name}: argument {} is not {what}", i + 1)),
            Error::Type(m) => (Some("TypeError"), m),
            Error::Range(m) => (Some("RangeError"), m),
            Error::Other(e) => (None, format!("{e:#}")),
        }
    }
}

impl From<api::Error> for Error {
    fn from(e: api::Error) -> Self {
        match e {
            api::Error::Type(m) => Error::Type(m),
            api::Error::Other(e) => Error::Other(e),
        }
    }
}

impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        Error::Other(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// One call's arguments, read as the kinds the functions take. Reading is strict: a number is a JS number, a string a
/// JS string, with no conversion from another type (an `Error::Arg` says which argument was not what).
///
/// Reading a descriptor (`json`) may run the script: a getter of the object, which may call the engine again or let
/// go of a buffer. So every function here reads all its arguments before it borrows the world (a getter's call would
/// find it borrowed), and its descriptors before its typed arrays, whose slices are the arrays' own memory and are
/// good only while no script runs. script.rs has a test of the first (`a_getter_in_a_descriptor_...`); the readers
/// refuse the second.
pub trait Args {
    /// Whether argument `i` is missing, `undefined` or `null`.
    fn absent(&self, i: usize) -> bool;
    fn num(&self, i: usize) -> Result<f64>;
    fn bool(&self, i: usize) -> Result<bool>;
    fn string(&self, i: usize) -> Result<String>;
    /// A descriptor (a plain object, an array, a number, a string, a boolean) as JSON; members that are `undefined`
    /// are left out, and what JSON has no word for is null.
    fn json(&self, i: usize) -> Result<serde_json::Value>;
    /// A `Float32Array`.
    fn f32s(&self, i: usize) -> Result<&[f32]>;
    /// A `Uint32Array`.
    fn u32s(&self, i: usize) -> Result<&[u32]>;
    /// A `Uint8Array` or a `Uint8ClampedArray` (`ImageData.data`).
    fn bytes(&self, i: usize) -> Result<&[u8]>;
}

/// An id or a count: a number that is a whole one in a u32's range.
fn uint(a: &dyn Args, i: usize) -> Result<u32> {
    let n = a.num(i)?;
    if n >= 0.0 && n <= u32::MAX as f64 && n.fract() == 0.0 { Ok(n as u32) } else { Err(Error::Arg(i, "an unsigned integer")) }
}

/// An argument that may be left out (or be `undefined` or `null`).
fn opt<T>(a: &dyn Args, i: usize, read: impl FnOnce(usize) -> Result<T>) -> Result<Option<T>> {
    if a.absent(i) { Ok(None) } else { read(i).map(Some) }
}

/// What a call returns.
pub enum Ret {
    /// `undefined`.
    None,
    Bool(bool),
    Num(f64),
    Str(String),
    /// A `Float32Array`.
    F32s(Vec<f32>),
    /// A `Uint8Array`.
    Bytes(Vec<u8>),
    /// An `ArrayBuffer`.
    Buffer(Vec<u8>),
}

pub struct HostFn {
    pub name: &'static str,
    /// The engine's time in this call is not the script's (script.rs `Lent`): its budget is lent the time the call
    /// took, up to `LEND_US` an entry.
    pub lends: bool,
    pub call: Box<dyn Fn(&dyn Args) -> Result<Ret>>,
}

/// What the functions work on: the host's, shared with whoever drives it (`ScriptHost`'s fields).
#[derive(Clone)]
pub struct State {
    pub world: Rc<RefCell<World>>,
    pub voxels: Rc<RefCell<crate::voxel::VoxelWorld>>,
    pub physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>>,
    pub rendering: crate::live::RenderingControl,
    /// What the game posted for the app (`host.post`: JSON texts).
    pub posts: Rc<RefCell<Vec<String>>>,
    /// When the host was made: `__host_now` counts from it.
    pub epoch: Instant,
}

/// (The closure's type, said once: the compiler does not find `for<'a> Fn(&'a dyn Args)` from a `Box::new` alone.)
fn function(name: &'static str, lends: bool, call: impl Fn(&dyn Args) -> Result<Ret> + 'static) -> HostFn {
    HostFn { name, lends, call: Box::new(call) }
}

/// The host's globals: logging, the clock, the host channel, base64, the 2D canvas.
pub fn globals(s: &State) -> Vec<HostFn> {
    use base64::Engine;
    let mut fns = Vec::new();
    fns.push(function("__host_log", false, |a| {
        game_log(&a.string(0)?, &a.string(1)?);
        Ok(Ret::None)
    }));
    let epoch = s.epoch;
    fns.push(function("__host_now", false, move |_| Ok(Ret::Num(epoch.elapsed().as_secs_f64() * 1000.0))));
    // The host channel, script to app: a message's JSON text onto the queue the app drains. False when the queue is
    // full (nobody drains it); a message past the size bound is the script's error.
    let posts = s.posts.clone();
    fns.push(function("__host_post", false, move |a| {
        let text = a.string(0)?;
        let len = text.len();
        engine_post_allowed(&posts, text).map(Ret::Bool).map_err(|most| {
            Error::Range(format!("host.post: a message of {len} bytes (at most {most}; a store.write {MAX_STORE_WRITE_BYTES}, any other {MAX_POST_BYTES})"))
        })
    }));
    // Bytes as base64 and back, natively: what the host channel carries a file as (docs/RUNTIME.md "Files"), tens of
    // megabytes that the script would take seconds over. packages/gameplay/src/files.ts uses them.
    fns.push(function("__host_base64_encode", false, |a| Ok(Ret::Str(base64::engine::general_purpose::STANDARD.encode(a.bytes(0)?)))));
    fns.push(function("__host_base64_decode", false, |a| {
        let bytes = base64::engine::general_purpose::STANDARD.decode(a.string(0)?.as_bytes()).map_err(|e| Error::Type(format!("__host_base64_decode: {e}")))?;
        Ok(Ret::Bytes(bytes))
    }));
    // The 2D canvas (canvas2d.rs, the prelude's `OffscreenCanvas`): a canvas's commands run on it, and its pixels
    // returned. The canvas is kept here by its number, with its state, until the script lets it go.
    //   __host_canvas2d(id, width, height, fresh, pixels | null, commands): Uint8Array | undefined
    // `fresh`: new, or resized. `pixels`: the canvas's as the script has them, when it wrote them itself or sends the
    // canvas anew. Undefined: the canvas was not kept (canvas2d.rs `Canvases`), and is to be sent anew.
    let canvases: Rc<RefCell<crate::canvas2d::Canvases>> = Default::default();
    let kept = canvases.clone();
    fns.push(function("__host_canvas2d", false, move |a| {
        let pixels = opt(a, 4, |i| a.bytes(i))?;
        let out = kept.borrow_mut().run(uint(a, 0)?, uint(a, 1)?, uint(a, 2)?, a.bool(3)?, pixels, &a.string(5)?)?;
        Ok(out.map_or(Ret::None, Ret::Bytes))
    }));
    fns.push(function("__host_canvas2d_release", false, move |a| {
        canvases.borrow_mut().release(uint(a, 0)?);
        Ok(Ret::None)
    }));
    // A CSS font as a canvas keeps it, or undefined for a value that is not one (which `ctx.font = ...` ignores).
    fns.push(function("__host_font", false, |a| Ok(crate::canvas2d::font_css(&a.string(0)?).map_or(Ret::None, Ret::Str))));
    // `TextMetrics` of a line under what a command list sets (font, alignment...): the twelve numbers of canvas2d.rs
    // `text_metrics`, as JSON (they are doubles).
    fns.push(function("__host_text_metrics", false, |a| {
        let m = crate::canvas2d::script_text_metrics(&a.string(0)?, &a.string(1)?)?;
        Ok(Ret::Str(serde_json::to_string(&m[..]).unwrap_or_default()))
    }));
    fns
}

/// The engine API's functions by name (`engine` makes exactly these: a test says so). The browser's module exports
/// one for each (renderer/web), which tools/web-engine.ts checks against this list.
pub const ENGINE_FUNCTIONS: [&str; 50] = [
    "animation", "camera", "customData", "densityGrid", "environment", "geometry", "geometryFunction", "gridProgram",
    "gridSources", "instances", "light", "material", "matrix", "modelClip", "modelInfo", "modelPose", "object",
    "particleData", "particleFunction", "particleProgram", "particlesSpawn", "physics", "physicsPoses", "postFunction", "power",
    "preloadModel", "procedural",
    "proceduralAsset", "readAsset", "remove", "renderingStatus", "setRendering", "settings", "shader", "sway",
    "texture", "transform", "visible", "volumeFunction", "voxelBodies", "voxelBodyEdit", "voxelContacts",
    "voxelDebris", "voxelEdit", "voxelExplode", "voxelFrame", "voxelGone", "voxelHash", "voxelLevel",
    "voxelLevelBody",
];

/// The engine API (`globalThis.__engine`), see packages/scene/src/engine.ts.
pub fn engine(s: &State) -> Vec<HostFn> {
    let mut fns = Vec::new();
    // Rendering settings (live/rendering.rs): a request as JSON, applied from the next frame; the last frame's status.
    let control = s.rendering.clone();
    fns.push(function("setRendering", false, move |a| {
        let r = serde_json::from_str(&a.string(0)?).map_err(anyhow::Error::from).and_then(|v| crate::live::RenderingRequest::from_json(&v)).map_err(|e| Error::Type(format!("{e:#}")))?;
        control.request(r);
        Ok(Ret::None)
    }));
    let control = s.rendering.clone();
    fns.push(function("renderingStatus", false, move |_| Ok(Ret::Str(control.status().to_string()))));
    // Physics (renderer/src/physics.rs): one call, `physics(op, args)`, answering in JSON. The world is made by the
    // first call; the engine steps it, scene code cannot.
    let (p, w) = (s.physics.clone(), s.world.clone());
    fns.push(function("physics", false, move |a| {
        let args = opt(a, 1, |i| a.json(i))?.unwrap_or(serde_json::Value::Null);
        Ok(Ret::Str(api::physics(&mut p.borrow_mut(), &mut w.borrow_mut(), &a.string(0)?, &args)?))
    }));
    // The poses of the objects that bodies drive, by the slot the binding gave each body (7 floats: position, rotation
    // xyzw, as scene code reads an object's): one copy for all a frame reads. Empty without a world.
    let p = s.physics.clone();
    fns.push(function("physicsPoses", false, move |_| Ok(Ret::F32s(api::physics_poses(&p.borrow()).to_vec()))));
    // The voxel engine's level and explosions (renderer/src/voxel.rs): the level is loaded natively once the session
    // knows the asset root; an explosion returns what it did as JSON.
    let v = s.voxels.clone();
    fns.push(function("voxelLevel", false, move |a| {
        let level = a.json(0)?;
        api::voxel_level(&mut v.borrow_mut(), &level)?;
        Ok(Ret::None)
    }));
    let (v, w, p) = (s.voxels.clone(), s.world.clone(), s.physics.clone());
    fns.push(function("voxelExplode", true, move |a| {
        let push = opt(a, 4, |i| a.num(i))?;
        Ok(Ret::Str(api::voxel_explode(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), a.num(0)?, a.num(1)?, a.num(2)?, a.num(3)?, push)?))
    }));
    // An edit of the level (`voxelEdit({ op, sphere | box | capsule, material })`; voxel.rs `EditOp`), and the level's
    // bodies; an edit of one body's voxels, in its own frame.
    let (v, w, p) = (s.voxels.clone(), s.world.clone(), s.physics.clone());
    fns.push(function("voxelEdit", true, move |a| {
        let edit = a.json(0)?;
        Ok(Ret::Str(api::voxel_edit(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), &edit)?))
    }));
    let (v, p) = (s.voxels.clone(), s.physics.clone());
    fns.push(function("voxelBodies", false, move |_| Ok(Ret::Str(api::voxel_bodies(&v.borrow(), &p.borrow())))));
    let (v, w, p) = (s.voxels.clone(), s.world.clone(), s.physics.clone());
    fns.push(function("voxelBodyEdit", true, move |a| {
        let edit = a.json(1)?;
        Ok(Ret::Str(api::voxel_body_edit(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), a.num(0)?, &edit)?))
    }));
    let (v, p) = (s.voxels.clone(), s.physics.clone());
    fns.push(function("voxelContacts", false, move |a| {
        api::voxel_contacts(&mut v.borrow_mut(), &mut p.borrow_mut(), a.num(0)?, a.bool(1)?)?;
        Ok(Ret::None)
    }));
    let v = s.voxels.clone();
    fns.push(function("voxelGone", false, move |_| Ok(Ret::Str(api::voxel_gone(&mut v.borrow_mut())))));
    let v = s.voxels.clone();
    fns.push(function("voxelLevelBody", false, move |_| Ok(Ret::Num(v.borrow().level_body().map_or(-1.0, |b| b as f64)))));
    let v = s.voxels.clone();
    fns.push(function("voxelHash", false, move |_| Ok(Ret::Str(api::voxel_hash(&v.borrow())))));
    let v = s.voxels.clone();
    fns.push(function("voxelDebris", false, move |_| Ok(Ret::F32s(v.borrow_mut().take_debris()))));
    let (v, w) = (s.voxels.clone(), s.world.clone());
    fns.push(function("voxelFrame", true, move |a| Ok(Ret::Str(api::voxel_frame(&mut v.borrow_mut(), &mut w.borrow_mut(), a.num(0)?)?))));
    // readAsset(path, offset?, length?): a file under the asset root, or a part of it (a streamed cell's next meshes).
    fns.push(function("readAsset", false, |a| {
        let range = opt(a, 1, |i| a.num(i))?.zip(opt(a, 2, |i| a.num(i))?).map(|(o, l)| (o as u64, l as usize));
        Ok(Ret::Buffer(read_asset(&a.string(0)?, range)?))
    }));
    // preloadModel(uri, nodeSets?): the model file parsed on a worker thread into the process's parse cache (its
    // buffers, images and tangents), and the triangles of each node set (JSON: [["a", "b"], ...]; null: the whole
    // model) read, so a still GLTFModel of them added later in place does neither in that frame's commit (a streamed
    // city's far tiles: ~30-90 ms each). False for a path outside the asset root or node sets that are no such list.
    fns.push(function("preloadModel", false, |a| Ok(Ret::Bool(preload_model(&a.string(0)?, opt(a, 1, |i| a.string(i))?.as_deref())))));
    // What scene code asks of a model file (its mixer's clips and bones): modelInfo(uri) and modelClip(uri, clip)
    // answer in JSON, modelPose(uri, pose | null) in numbers (api.rs). The file is read at the first of them.
    fns.push(function("modelInfo", false, |a| Ok(Ret::Str(api::model_info(&crate::script::asset_root(), &a.string(0)?)?))));
    fns.push(function("modelClip", false, |a| Ok(Ret::Str(api::model_clip(&crate::script::asset_root(), &a.string(0)?, &a.string(1)?)?))));
    fns.push(function("modelPose", false, |a| {
        let pose = opt(a, 1, |i| a.json(i))?;
        Ok(Ret::F32s(api::model_pose(&crate::script::asset_root(), &a.string(0)?, pose.as_ref())?))
    }));
    // geometry(id, positions, normals, uvs, indices, groups?, colors?)
    let w = s.world.clone();
    fns.push(function("geometry", false, move |a| {
        let (groups, colors) = (opt(a, 5, |i| a.u32s(i))?, opt(a, 6, |i| a.f32s(i))?);
        api::geometry(&mut w.borrow_mut(), uint(a, 0)?, a.f32s(1)?, a.f32s(2)?, a.f32s(3)?, a.u32s(4)?, groups, colors)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("texture", false, move |a| {
        let (d, data) = (a.json(1)?, opt(a, 2, |i| a.bytes(i))?);
        api::texture(&mut w.borrow_mut(), uint(a, 0)?, &d, data)?;
        Ok(Ret::None)
    }));
    // The WGSL of the scene's functions, each by its name: (name, code, helpers).
    type Named = fn(&mut World, &str, String, String);
    let named: [(&'static str, Named); 6] = [
        ("shader", World::set_shader),
        ("particleFunction", World::set_particle_fn),
        ("gridProgram", World::set_grid_program),
        ("volumeFunction", World::set_volume_fn),
        ("postFunction", World::set_post_fn),
        ("geometryFunction", World::set_geometry_fn),
    ];
    for (name, set) in named {
        let w = s.world.clone();
        fns.push(function(name, false, move |a| {
            set(&mut w.borrow_mut(), &a.string(0)?, a.string(1)?, a.string(2)?);
            Ok(Ret::None)
        }));
    }
    let w = s.world.clone();
    fns.push(function("particleProgram", false, move |a| {
        w.borrow_mut().set_particle_program(&a.string(0)?, a.string(1)?, a.string(2)?, a.string(3)?);
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("particlesSpawn", false, move |a| {
        w.borrow_mut().spawn_particles(uint(a, 0)?, a.f32s(1)?)?;
        Ok(Ret::None)
    }));
    // A particles node's data for its particles: the rows (vec4) a particle has, then 4 numbers a row for each of its
    // particles (world.rs `set_particle_data` checks them).
    let w = s.world.clone();
    fns.push(function("particleData", false, move |a| {
        w.borrow_mut().set_particle_data(uint(a, 0)?, uint(a, 1)?, a.f32s(2)?)?;
        Ok(Ret::None)
    }));
    // Density grids: a grid (its size, channels, program and data), and the sources the game
    // gives a volume's grid program.
    let w = s.world.clone();
    fns.push(function("densityGrid", false, move |a| {
        let (d, data) = (a.json(1)?, opt(a, 2, |i| a.f32s(i))?);
        api::density_grid(&mut w.borrow_mut(), uint(a, 0)?, &d, data)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("gridSources", false, move |a| {
        w.borrow_mut().add_grid_sources(uint(a, 0)?, a.f32s(1)?)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("procedural", false, move |a| {
        w.borrow_mut().set_proc_geometry(uint(a, 0)?, a.string(1)?, a.f32s(2)?.to_vec(), a.u32s(3)?.to_vec())?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("proceduralAsset", false, move |a| {
        w.borrow_mut().set_proc_asset(uint(a, 0)?, a.string(1)?, a.string(2)?)?;
        Ok(Ret::None)
    }));
    // What the scene is made of, each by its id and a descriptor: (id, descriptor).
    type Described = fn(&mut World, u32, &serde_json::Value) -> api::Result<()>;
    let described: [(&'static str, Described); 4] = [("material", api::material), ("object", api::object), ("light", api::light), ("camera", api::camera)];
    for (name, set) in described {
        let w = s.world.clone();
        fns.push(function(name, false, move |a| {
            let d = a.json(1)?;
            set(&mut w.borrow_mut(), uint(a, 0)?, &d)?;
            Ok(Ret::None)
        }));
    }
    let w = s.world.clone();
    fns.push(function("transform", false, move |a| {
        api::transform(&mut w.borrow_mut(), uint(a, 0)?, a.f32s(1)?)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("matrix", false, move |a| {
        api::matrix(&mut w.borrow_mut(), uint(a, 0)?, a.f32s(1)?)?;
        Ok(Ret::None)
    }));
    // An instanced mesh's instances: count drawn, then matrices (16 numbers each), colours (3) and per-instance data
    // (4) for its whole capacity, each null to keep what it had (world.rs `set_instances` checks them).
    let w = s.world.clone();
    fns.push(function("instances", false, move |a| {
        let part = |i: usize| opt(a, i, |i| a.f32s(i)).map(|p| p.map(<[f32]>::to_vec));
        w.borrow_mut().set_instances(uint(a, 0)?, uint(a, 1)?, part(2)?, part(3)?, part(4)?)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("visible", false, move |a| {
        w.borrow_mut().set_visible(uint(a, 0)?, a.bool(1)?)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("power", false, move |a| {
        w.borrow_mut().set_power(uint(a, 0)?, a.num(1)? as f32)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("customData", false, move |a| {
        let v: Vec<f64> = serde_json::from_value(a.json(1)?).map_err(|_| Error::Arg(1, "an array of numbers"))?;
        api::custom_data(&mut w.borrow_mut(), uint(a, 0)?, &v)?;
        Ok(Ret::None)
    }));
    // (id, descriptor | null): null takes it off.
    type Optional = fn(&mut World, u32, Option<&serde_json::Value>) -> api::Result<()>;
    let optional: [(&'static str, Optional); 2] = [("sway", api::sway), ("animation", api::animation)];
    for (name, set) in optional {
        let w = s.world.clone();
        fns.push(function(name, false, move |a| {
            let d = opt(a, 1, |i| a.json(i))?;
            set(&mut w.borrow_mut(), uint(a, 0)?, d.as_ref())?;
            Ok(Ret::None)
        }));
    }
    let (w, p) = (s.world.clone(), s.physics.clone());
    fns.push(function("remove", false, move |a| {
        api::remove(&mut w.borrow_mut(), &mut p.borrow_mut(), uint(a, 0)?);
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("environment", false, move |a| {
        let d = a.json(0)?;
        api::environment(&mut w.borrow_mut(), &d)?;
        Ok(Ret::None)
    }));
    let w = s.world.clone();
    fns.push(function("settings", false, move |a| {
        let d = a.json(0)?;
        api::settings(&mut w.borrow_mut(), &d);
        Ok(Ret::None)
    }));
    fns
}

/// `Args` for tests of the tables without a script engine: values as JSON, typed arrays beside them.
#[cfg(test)]
pub mod testing {
    use super::*;

    pub enum Arg {
        Json(serde_json::Value),
        F32s(Vec<f32>),
        U32s(Vec<u32>),
        Bytes(Vec<u8>),
    }

    pub struct TestArgs(pub Vec<Arg>, pub std::cell::Cell<bool>);

    impl TestArgs {
        fn wrong<T>(&self, i: usize, what: &'static str) -> Result<T> {
            Err(Error::Arg(i, what))
        }
    }

    impl Args for TestArgs {
        fn absent(&self, i: usize) -> bool {
            matches!(self.0.get(i), None | Some(Arg::Json(serde_json::Value::Null)))
        }
        fn num(&self, i: usize) -> Result<f64> {
            match self.0.get(i) {
                Some(Arg::Json(serde_json::Value::Number(n))) => Ok(n.as_f64().unwrap_or(f64::NAN)),
                _ => self.wrong(i, "a number"),
            }
        }
        fn bool(&self, i: usize) -> Result<bool> {
            match self.0.get(i) {
                Some(Arg::Json(serde_json::Value::Bool(b))) => Ok(*b),
                _ => self.wrong(i, "a boolean"),
            }
        }
        fn string(&self, i: usize) -> Result<String> {
            match self.0.get(i) {
                Some(Arg::Json(serde_json::Value::String(s))) => Ok(s.clone()),
                _ => self.wrong(i, "a string"),
            }
        }
        fn json(&self, i: usize) -> Result<serde_json::Value> {
            assert!(!self.1.get(), "a descriptor read after a typed array: the read may run script");
            match self.0.get(i) {
                Some(Arg::Json(v)) => Ok(v.clone()),
                None => Ok(serde_json::Value::Null),
                _ => self.wrong(i, "a descriptor"),
            }
        }
        fn f32s(&self, i: usize) -> Result<&[f32]> {
            match self.0.get(i) {
                Some(Arg::F32s(v)) => {
                    self.1.set(true);
                    Ok(v)
                }
                _ => self.wrong(i, "a Float32Array"),
            }
        }
        fn u32s(&self, i: usize) -> Result<&[u32]> {
            match self.0.get(i) {
                Some(Arg::U32s(v)) => {
                    self.1.set(true);
                    Ok(v)
                }
                _ => self.wrong(i, "a Uint32Array"),
            }
        }
        fn bytes(&self, i: usize) -> Result<&[u8]> {
            match self.0.get(i) {
                Some(Arg::Bytes(v)) => {
                    self.1.set(true);
                    Ok(v)
                }
                _ => self.wrong(i, "a Uint8Array"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{Arg, TestArgs};
    use super::*;
    use serde_json::json;

    fn state() -> State {
        State { world: Default::default(), voxels: Default::default(), physics: Default::default(), rendering: Default::default(), posts: Default::default(), epoch: Instant::now() }
    }

    fn call(fns: &[HostFn], name: &str, args: Vec<Arg>) -> Result<Ret> {
        (fns.iter().find(|f| f.name == name).unwrap().call)(&TestArgs(args, Default::default()))
    }

    #[test]
    fn the_engine_api_is_the_list_and_the_voxel_calls_that_take_time_lend_it() {
        let fns = engine(&state());
        let mut names: Vec<&str> = fns.iter().map(|f| f.name).collect();
        names.sort();
        assert_eq!(names, ENGINE_FUNCTIONS);
        let lends: Vec<&str> = fns.iter().filter(|f| f.lends).map(|f| f.name).collect();
        assert_eq!(lends, ["voxelExplode", "voxelEdit", "voxelBodyEdit", "voxelFrame"]);
        assert!(globals(&state()).iter().all(|f| f.name.starts_with("__host_") && !f.lends));
    }

    /// Every function reads its descriptors before it takes a typed array's memory (the test reader panics on the
    /// other order), and says which argument is not what it takes. No script engine is needed to say so.
    #[test]
    fn the_functions_read_their_arguments_in_a_safe_order_and_name_a_wrong_one() {
        let s = state();
        let fns = engine(&s);
        let num = |n: f64| Arg::Json(json!(n));
        let texture = json!({ "size": [1, 1], "srgb": true, "wrap": true, "repeat": [1, 1], "offset": [0, 0] });
        assert!(call(&fns, "texture", vec![num(3.0), Arg::Json(texture.clone()), Arg::Bytes(vec![1, 2, 3, 4])]).is_ok());
        assert!(call(&fns, "densityGrid", vec![num(4.0), Arg::Json(json!({ "size": [1, 1, 1], "channels": 1 })), Arg::F32s(vec![0.5])]).is_ok());
        let tri = || vec![Arg::F32s(vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]), Arg::F32s(vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]), Arg::F32s(vec![0.0; 6]), Arg::U32s(vec![0, 1, 2])];
        let mut args = vec![num(5.0)];
        args.extend(tri());
        assert!(call(&fns, "geometry", args).is_ok());
        assert_eq!(s.world.borrow().geometries.len(), 1);
        let wrong = |name: &str, args: Vec<Arg>| match call(&fns, name, args) {
            Err(e) => e.describe(&format!("engine.{name}")),
            Ok(_) => panic!("{name} took it"),
        };
        assert_eq!(wrong("texture", vec![num(3.0), Arg::Json(texture), Arg::F32s(vec![1.0])]), (Some("TypeError"), "engine.texture: argument 3 is not a Uint8Array".into()));
        assert_eq!(wrong("visible", vec![num(1.0), num(1.0)]), (Some("TypeError"), "engine.visible: argument 2 is not a boolean".into()));
        assert_eq!(wrong("material", vec![num(-1.0), Arg::Json(json!({}))]), (Some("TypeError"), "engine.material: argument 1 is not an unsigned integer".into()));
        assert_eq!(wrong("transform", vec![num(1.0)]), (Some("TypeError"), "engine.transform: argument 2 is not a Float32Array".into()));
        assert_eq!(wrong("transform", vec![num(99.0), Arg::F32s(vec![0.0; 10])]).0, None, "an object that is not there is the engine's error, not the argument's kind");
    }
}

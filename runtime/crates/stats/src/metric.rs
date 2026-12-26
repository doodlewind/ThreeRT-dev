//! What a frame can say. One table: the key in JSON, the name on the panel, the unit, and how a second of it is
//! summed up. A backend that cannot measure a row leaves it out, and it reads "n/a" and `null`, never 0.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unit {
    Ms,
    Count,
    Bytes,
    Pixels,
    Hertz,
    Celsius,
    /// 0 nominal, 1 fair, 2 serious, 3 critical.
    Thermal,
}

pub struct Info {
    pub metric: Metric,
    pub key: &'static str,
    pub unit: Unit,
    /// The newest value says it all (a size, a temperature). Otherwise it is an amount per frame: the mean counts.
    pub gauge: bool,
}

macro_rules! metrics {
    ($($(#[$doc:meta])* $id:ident $key:literal $unit:ident $gauge:literal;)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        #[repr(u8)]
        pub enum Metric { $($(#[$doc])* $id),* }
        pub const METRICS: &[Info] = &[$(Info { metric: Metric::$id, key: $key, unit: Unit::$unit, gauge: $gauge }),*];
    };
}

metrics! {
    /// From one picture on the screen to the next.
    Interval "interval" Ms false;
    /// Work of the thread that runs the game, without waiting for the display or the GPU.
    Cpu "cpu" Ms false;
    /// Of it: the game's scripts and three.js.
    Script "script" Ms false;
    /// Of it: turning draws into the GPU's commands and handing them over.
    Encode "encode" Ms false;
    /// The same work on a thread of its own, where the backend has one.
    Worker "worker" Ms false;
    /// The game's thread waiting for a picture to draw into.
    Wait "wait" Ms false;
    /// The GPU at work, by its own clock.
    Gpu "gpu" Ms false;
    /// Its vertices and their sorting into tiles, where that runs beside the pixels of another frame and is no part of
    /// `gpu`.
    Geometry "geometry" Ms false;
    Draws "draws" Count false;
    /// Draws that share pipeline and bindings count once: Unity's SetPass calls.
    States "states" Count false;
    Triangles "triangles" Count false;
    Vertices "vertices" Count false;
    Passes "passes" Count false;
    Uploads "uploads" Count false;
    UploadBytes "uploadBytes" Bytes false;
    /// Pipelines built in the frame. They are why a frame stutters the first time something is seen.
    Pipelines "pipelines" Count false;
    PipelineMs "pipelineMs" Ms false;
    /// The picture that reaches the screen.
    Width "width" Pixels true;
    Height "height" Pixels true;
    /// The picture the scene is drawn at before it is scaled up.
    RenderWidth "renderWidth" Pixels true;
    RenderHeight "renderHeight" Pixels true;
    /// Instances and triangles the rays can hit.
    RayInstances "rayInstances" Count true;
    RayTriangles "rayTriangles" Count true;
    Lights "lights" Count true;
    /// What the process takes, with what the GPU holds for it where they share memory.
    Memory "memory" Bytes true;
    MemoryFree "memoryFree" Bytes true;
    GeometryBytes "geometryBytes" Bytes true;
    TextureBytes "textureBytes" Bytes true;
    Thermal "thermal" Thermal true;
    Temperature "temperature" Celsius true;
    /// What the GPU runs at now. A device that is hot or saves power lowers it.
    GpuClock "gpuClock" Hertz true;
    Refresh "refresh" Hertz true;
}

pub const COUNT: usize = METRICS.len();

impl Metric {
    pub fn info(self) -> &'static Info {
        &METRICS[self as usize]
    }
    pub fn from_key(key: &str) -> Option<Self> {
        METRICS.iter().find(|m| m.key == key).map(|m| m.metric)
    }
}

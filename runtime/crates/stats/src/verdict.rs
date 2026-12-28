//! What keeps the frame rate from its target. A backend measures stages. Here they are compared with the time a frame
//! has, and the answer may also be that no stage is at fault, so that lowering quality would only cost quality.
use crate::{Summary, metric::Metric};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Limit {
    /// The target is held.
    None,
    Gpu,
    /// The GPU's vertices and tiles, where they are a stage of their own.
    Geometry,
    Script,
    Encode,
    /// Building pipelines. It passes, and nothing a game can lower makes it shorter.
    Compile,
    Memory,
    /// Every stage is done in time, and the pictures still come late: the display's rhythm, the system, another program.
    Elsewhere,
    /// Too little is measured here to say.
    Unknown,
}

impl Limit {
    pub fn key(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Gpu => "gpu",
            Self::Geometry => "geometry",
            Self::Script => "script",
            Self::Encode => "encode",
            Self::Compile => "compile",
            Self::Memory => "memory",
            Self::Elsewhere => "elsewhere",
            Self::Unknown => "unknown",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::None => "On target",
            Self::Gpu => "GPU",
            Self::Geometry => "Geometry",
            Self::Script => "Scripts",
            Self::Encode => "Draw calls",
            Self::Compile => "Shader builds",
            Self::Memory => "Memory",
            Self::Elsewhere => "Outside the game",
            Self::Unknown => "Not measured",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Verdict {
    pub limit: Limit,
    /// The stage that takes longest, also while the target is held: it limits next.
    pub stage: Limit,
    /// What this stage takes, in milliseconds.
    pub cost: f32,
    /// What a frame has, in milliseconds.
    pub budget: f32,
    /// The device asks for less work.
    pub hot: bool,
    /// The GPU's time is not measured. It is at fault because nothing else is.
    pub inferred: bool,
}

/// Bytes left below which the system may end the game, and as a share of those and what the game has: a small device never has
/// so many left.
const SHORT: f32 = 160.0 * 1048576.0;
const SHARE: f32 = 0.1;

/// What a stage takes, by the game's thread or by one of its own.
pub fn cost(s: &Summary, stage: Limit) -> Option<f32> {
    match stage {
        Limit::Gpu => s.get(Metric::Gpu),
        Limit::Geometry => s.get(Metric::Geometry),
        Limit::Script | Limit::Encode => {
            let own = s.get(Metric::Cpu);
            match (stage, s.get(Metric::Worker)) {
                (Limit::Encode, Some(worker)) => Some(worker.max(s.get(Metric::Encode).unwrap_or(0.0))),
                _ => own,
            }
        }
        _ => None,
    }
}

pub fn judge(s: &Summary, target: f32) -> Verdict {
    let budget = 1000.0 / target.max(1.0);
    let known = |m| s.get(m).unwrap_or(0.0);
    // The game's thread does scripts and draw calls in turn. Together they take its time. The larger part is at fault.
    let (cpu, encode, script) = (known(Metric::Cpu), known(Metric::Encode), known(Metric::Script));
    let own = (if encode > script { Limit::Encode } else { Limit::Script }, cpu);
    let stages = [(Limit::Gpu, known(Metric::Gpu)), (Limit::Geometry, known(Metric::Geometry)), own, (Limit::Encode, known(Metric::Worker))];
    let (stage, cost) = stages.into_iter().fold((Limit::Unknown, 0.0), |a, b| if b.1 > a.1 { b } else { a });
    let hot = known(Metric::Thermal) >= 2.0;
    let mut v = Verdict { limit: Limit::None, stage, cost, budget, hot, inferred: false };
    if s.get(Metric::MemoryFree).is_some_and(|free| free < s.get(Metric::Memory).map_or(SHORT, |own| SHORT.min(SHARE * (own + free)))) {
        v.limit = Limit::Memory;
        return v;
    }
    // A rate a little under the target is a clock that differs. One late picture in ten is seen.
    if s.fps >= 0.95 * target && s.over(1.3 * budget) < 0.1 {
        return v;
    }
    v.limit = if known(Metric::PipelineMs) > 0.25 * budget {
        Limit::Compile
    } else if cost >= 0.88 * budget {
        stage
    } else if s.get(Metric::Gpu).is_none() && s.get(Metric::Cpu).is_some() {
        v.inferred = true;
        v.stage = Limit::Gpu;
        v.cost = s.p50;
        Limit::Gpu
    } else if stage == Limit::Unknown {
        Limit::Unknown
    } else {
        Limit::Elsewhere
    };
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Frame;
    #[test]
    fn memory_is_short_by_what_a_device_has() {
        const MB: f32 = 1048576.0;
        let told = |own: Option<f32>, free: f32| {
            let mut f = Frame::new();
            f.set(Metric::Interval, 33.3).set(Metric::Gpu, 20.0).set(Metric::MemoryFree, free * MB);
            if let Some(own) = own {
                f.set(Metric::Memory, own * MB);
            }
            judge(&Summary::of([f.clone(), f].iter()), 30.0).limit
        };
        // A phone, one whose game nobody measured, and a board with 243 MB in all.
        assert_eq!([(Some(2000.0), 150.0), (Some(2000.0), 170.0), (None, 150.0), (None, 170.0), (Some(204.0), 39.0), (Some(225.0), 18.0)].map(|(own, free)| told(own, free)), [Limit::Memory, Limit::None, Limit::Memory, Limit::None, Limit::None, Limit::Memory]);
    }
}

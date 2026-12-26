//! Frames in, decisions and a panel out: what a host holds, one for each page.
use crate::{
    Change, Decision, Frame, Governor, History, Image, Kind, Layout, METRICS, Metric, Panel, Summary, Verdict, judge, json::Json, round,
};
use alloc::{format, string::String, vec::Vec};

/// Whose numbers these are.
#[derive(Clone, Debug, Default)]
pub struct Identity {
    /// The device as its maker calls it, and its GPU.
    pub device: String,
    pub gpu: String,
    /// The backend: "WebGPU · Metal", "WebGPU · Vulkan", "VideoCore IV"…
    pub backend: String,
}

/// One pass of the frame, or several of one name, as the GPU's clock saw them.
#[derive(Clone, Debug, Default)]
pub struct Pass {
    pub name: String,
    pub ms: f32,
    pub draws: u32,
    /// What it draws into.
    pub size: [u32; 2],
}

#[derive(Default)]
pub struct Monitor {
    pub identity: Identity,
    pub history: History,
    pub governor: Governor,
    pub shown: bool,
    /// Where the GPU's time goes, the slowest first. Empty where no clock can tell.
    pub passes: Vec<Pass>,
    now: u64,
    panel: Panel,
}

impl Monitor {
    pub fn new(identity: Identity) -> Self {
        Self { identity, ..Default::default() }
    }

    /// One frame has gone to the display. `now` is any clock in µs that does not go back.
    pub fn frame(&mut self, now: u64, f: Frame) -> Vec<Change> {
        self.now = now;
        self.history.push(f);
        self.governor.frame(&self.history, now)
    }

    /// The picture stood still for a reason. The time without frames is nobody's fault.
    pub fn pause(&mut self) {
        self.governor.reset(self.now);
    }

    /// What the passes of one frame took. Those of one name are added up.
    pub fn passes(&mut self, all: impl IntoIterator<Item = Pass>) {
        self.passes.clear();
        for pass in all {
            match self.passes.iter_mut().find(|p| p.name == pass.name) {
                Some(p) => {
                    p.ms += pass.ms;
                    p.draws += pass.draws;
                    p.size = [p.size[0].max(pass.size[0]), p.size[1].max(pass.size[1])];
                }
                None => self.passes.push(pass),
            }
        }
        self.passes.sort_by(|a, b| b.ms.total_cmp(&a.ms));
    }

    /// The last second.
    pub fn summary(&self) -> Summary {
        self.history.summary(self.history.within(1000.0))
    }

    pub fn verdict(&self, s: &Summary) -> Verdict {
        let refresh = s.get(Metric::Refresh).filter(|&hz| hz >= 20.0).unwrap_or(f32::MAX);
        judge(s, (self.governor.target() as f32).min(refresh))
    }

    /// The panel for a picture of this size, or nothing while it is hidden. `true` with it when it has changed.
    pub fn panel(&mut self, size: [u32; 2], layout: Layout) -> Option<(&Image, bool)> {
        if !self.shown {
            return None;
        }
        let mut panel = core::mem::take(&mut self.panel);
        let changed = panel.draw(self, size, layout, self.now);
        self.panel = panel;
        Some((self.panel.image(), changed))
    }

    pub fn now(&self) -> u64 {
        self.now
    }

    /// "resolution 100 % → 85 %"
    pub fn step(&self, d: &Decision) -> String {
        if d.axis == Change::RATE {
            return format!("frame rate {} → {}", d.from, d.to);
        }
        let a = &self.governor.axes[d.axis];
        let name = |i: usize| a.steps.get(i).map_or("", |s| s.as_str());
        format!("{} {} → {}", a.name, name(d.from), name(d.to))
    }

    /// "GPU 21.3 → 15.9 ms"
    pub fn effect(&self, d: &Decision) -> String {
        let ms = |v: f32| {
            let t = round(v * 10.0);
            format!("{}.{}", t / 10, t % 10)
        };
        let stage = d.limit.label();
        match (d.kind, d.after.filter(|v| v.is_finite())) {
            (Kind::Set, _) => "chosen".into(),
            (Kind::Undo, _) => format!("no better: {stage} {} ms", ms(d.before)),
            (Kind::Raise, _) => "room to spare".into(),
            (Kind::Lower, Some(after)) if d.before.is_finite() => format!("{stage} {} → {} ms", ms(d.before), ms(after)),
            (Kind::Lower, _) if d.before.is_finite() => format!("{stage} {} ms", ms(d.before)),
            _ => stage.into(),
        }
    }

    /// Everything the panel shows, for a page, a test or a file. The keys stay; what is not measured is null.
    pub fn json(&self) -> String {
        let s = self.summary();
        let v = self.verdict(&s);
        let g = &self.governor;
        let mut j = Json::default();
        j.open('{').key("format").int(1).key("t").int(self.now / 1000);
        j.key("device").text(&self.identity.device).key("gpu").text(&self.identity.gpu);
        j.key("backend").text(&self.identity.backend);
        j.key("frames").int(self.history.count());
        j.key("fps").num(Some(s.fps)).key("p50").num(Some(s.p50)).key("p95").num(Some(s.p95)).key("p99").num(Some(s.p99));
        j.key("worst").num(Some(s.worst)).key("low").num(Some(s.low)).key("late").num(Some(s.over(1.3 * v.budget)));
        j.key("frame").open('{');
        for m in METRICS {
            j.key(m.key).num(s.get(m.metric));
        }
        j.close('}').key("passes").open('[');
        for p in &self.passes {
            j.open('{').key("name").text(&p.name).key("ms").num(Some(p.ms)).key("draws").int(p.draws as u64);
            j.key("width").int(p.size[0] as u64).key("height").int(p.size[1] as u64).close('}');
        }
        j.close(']').key("limit").open('{');
        j.key("by").text(v.limit.key()).key("stage").text(v.stage.key()).key("cost").num(Some(v.cost));
        j.key("budget").num(Some(v.budget)).key("hot").bool(v.hot).key("inferred").bool(v.inferred);
        j.close('}').key("quality").open('{');
        j.key("adaptive").bool(g.enabled).key("target").int(g.target() as u64).key("exhausted").bool(g.exhausted);
        j.key("axes").open('[');
        for a in &g.axes {
            j.open('{').key("name").text(&a.name).key("level").int(a.level as u64);
            j.key("step").text(a.step()).key("of").int(a.steps.len() as u64);
            // What the step from each level to the next left of the time of the GPU, scripts, draw calls and geometry.
            j.key("left").open('[');
            for left in &a.left {
                j.open('[');
                for &share in left {
                    j.num(share);
                }
                j.close(']');
            }
            j.close(']').close('}');
        }
        j.close(']').key("record").open('[');
        for d in &g.record {
            j.open('{').key("t").int(d.at / 1000).key("kind").text(match d.kind {
                Kind::Lower => "lower",
                Kind::Raise => "raise",
                Kind::Undo => "undo",
                Kind::Set => "set",
            });
            j.key("step").text(&self.step(d)).key("why").text(&self.effect(d)).key("by").text(d.limit.key());
            j.key("hot").bool(d.hot).key("before").num(Some(d.before)).key("after").num(d.after);
            j.key("fps").num(Some(d.fps)).key("fpsAfter").num(d.fps_after).close('}');
        }
        j.close(']').close('}').close('}');
        j.out
    }
}

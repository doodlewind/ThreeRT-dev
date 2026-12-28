//! The quality controller. A game declares axes ("resolution: 100 %, 85 %, 70 %", "crowd: all, half") with what each
//! relieves, in the order it would rather give them up. While the target is missed, the controller takes steps on an
//! axis that relieves the stage at fault, looks whether the step helped, and takes it back if it did not. With room to
//! spare it goes up again, the last sacrifice first. It never changes anything that was not declared, and every step
//! stays on record with its reason and its effect.
use crate::{
    history::{Frame, History, Summary},
    json::{Json, Value},
    metric::Metric,
    verdict::{Limit, Verdict, cost, judge},
};
use alloc::{collections::VecDeque, format, string::String, vec, vec::Vec};

/// Which stages an axis makes cheaper: a set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Relief(pub u8);

impl Relief {
    pub const GPU: Self = Self(1);
    pub const SCRIPT: Self = Self(2);
    pub const ENCODE: Self = Self(4);
    pub const MEMORY: Self = Self(8);
    pub fn with(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
    fn covers(self, limit: Limit) -> bool {
        self.0 & match limit {
            Limit::Gpu | Limit::Geometry => 1,
            Limit::Script => 2,
            Limit::Encode => 4,
            Limit::Memory => 8,
            _ => 0,
        } != 0
    }
    pub fn from_key(key: &str) -> Option<Self> {
        Some(match key {
            "gpu" => Self::GPU,
            "script" => Self::SCRIPT,
            "encode" => Self::ENCODE,
            "memory" => Self::MEMORY,
            _ => return None,
        })
    }
}

/// One thing a game can do with less of.
#[derive(Clone, Debug)]
pub struct Axis {
    pub name: String,
    /// What applies it, where a player without the game's own hands does: by default what it is called.
    pub hand: String,
    pub relieves: Relief,
    /// What each level is, from the game as authored (0) down.
    pub steps: Vec<String>,
    pub level: usize,
    /// Chosen before the game loaded. It can be seen, and nobody moves it.
    pub fixed: bool,
    /// For what is decided before the game loads: the bytes each level takes.
    pub needs: Vec<f32>,
    /// Its place among all steps, from what goes first. Without one an axis goes down whole, before those after it.
    pub rank: Vec<u8>,
    /// What the step from level i to i + 1 left of each stage's time ([`STAGES`]), as last seen on this device. A share,
    /// since the same step saves less once others have been taken.
    pub left: Vec<[Option<f32>; 4]>,
    /// Until when (µs) the step from i to i + 1 is not worth trying for a stage (down), or the one back up is not.
    down_after: Vec<[u64; 4]>,
    up_after: Vec<u64>,
    /// The highest rate that was held for a while without the step from i to i + 1.
    held: Vec<u16>,
    down_wait: u64,
    up_wait: u64,
    /// When a step came back last. One that has to go again soon came back too early, whatever its trial said.
    up_at: u64,
}

impl Axis {
    pub fn new(name: &str, relieves: Relief, steps: Vec<String>, level: usize) -> Self {
        let n = steps.len().saturating_sub(1);
        Self {
            name: name.into(),
            hand: name.into(),
            relieves,
            level: level.min(n),
            steps,
            fixed: false,
            needs: Vec::new(),
            rank: vec![0; n],
            left: vec![[None; 4]; n],
            down_after: vec![[0; 4]; n],
            up_after: vec![0; n],
            held: vec![0; n],
            down_wait: HOLD,
            up_wait: HOLD,
            up_at: 0,
        }
    }
    /// The place of the step from each level to the next.
    pub fn ranked(mut self, rank: &[u8]) -> Self {
        for (to, from) in self.rank.iter_mut().zip(rank) {
            *to = *from;
        }
        self
    }
    /// What was seen once may have been chance: a hitch, or a crowd that came by. It counts as much as what was known, or
    /// guessed, before. Seen again it counts.
    fn learn(&mut self, steps: core::ops::Range<usize>, seen: &Costs) {
        for left in &mut self.left[steps] {
            for (k, seen) in seen.iter().enumerate() {
                let guess = if self.relieves.covers(STAGES[k]) { 1.0 - GUESS } else { 1.0 };
                left[k] = seen.map(|seen| 0.5 * (left[k].unwrap_or(guess) + seen));
            }
        }
    }
    pub fn lowest(&self) -> usize {
        self.steps.len().saturating_sub(1)
    }
    pub fn step(&self) -> &str {
        self.steps.get(self.level).map_or("", |s| s)
    }
}

/// `axis` goes to `level`, or with [`Change::RATE`] the target goes to `level` frames a second.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub axis: usize,
    pub level: usize,
}

impl Change {
    pub const RATE: usize = usize::MAX;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A stage took too long.
    Lower,
    /// There was room.
    Raise,
    /// The step before did not help, or was too much. It is taken back.
    Undo,
    /// Somebody chose it.
    Set,
}

/// One entry of the record.
#[derive(Clone, Debug)]
pub struct Decision {
    /// µs on the clock given to [`Governor::frame`].
    pub at: u64,
    pub kind: Kind,
    pub axis: usize,
    pub from: usize,
    pub to: usize,
    pub limit: Limit,
    pub hot: bool,
    /// The stage's milliseconds before the step, and after it once they are known.
    pub before: f32,
    pub after: Option<f32>,
    pub fps: f32,
    pub fps_after: Option<f32>,
}

/// No step costs this much more than the picture before it. Where a stage does after one, the load is another.
const OTHER: f32 = 1.25;
/// And none puts more in the picture. Where there is, after a step down, somebody walked somewhere else.
const MORE: f32 = 1.04;
const CONTENT: [Metric; 2] = [Metric::Triangles, Metric::Draws];

/// What each of so many steps left, if all of them left this much.
fn share(left: f32, steps: usize) -> Option<f32> {
    if !(left > 0.0 && left < OTHER) {
        return None;
    }
    // The root by halves: there is no powf without the standard library.
    let (mut low, mut high) = (0.05, 1.0);
    for _ in 0..16 {
        let middle = 0.5 * (low + high);
        if (0..steps.max(1)).fold(1.0, |all, _| all * middle) < left { low = middle } else { high = middle }
    }
    Some(high)
}

/// What each stage of a frame takes, as far as it is known.
type Costs = [Option<f32>; 4];
const STAGES: [Limit; 4] = [Limit::Gpu, Limit::Script, Limit::Encode, Limit::Geometry];

/// A stage's place among them.
fn place(limit: Limit) -> usize {
    STAGES.iter().position(|&l| l == limit).unwrap_or(0)
}

fn costs(s: &Summary) -> Costs {
    STAGES.map(|l| cost(s, l))
}

struct Trial {
    kind: Kind,
    moves: Vec<(usize, usize, usize)>,
    limit: Limit,
    before: f32,
    costs: Costs,
    content: [Option<f32>; 2],
    fps: f32,
}

const SECOND: u64 = 1_000_000;
/// After a step nothing counts for this long: frames under way, new targets, new pipelines.
const SETTLE: u64 = 450_000;
/// A judgement needs this much time and this many frames. A slow device gets twice the time for them.
const WINDOW: f32 = 850.0;
const FRAMES: u32 = 14;
/// A step that did nothing is not tried again before this, then twice as long, and so on.
const HOLD: u64 = 20 * SECOND;
const HOLD_MAX: u64 = 640 * SECOND;
/// So many looks in time, one after the other, are a calm while.
const CALM: u32 = 12;
/// Share of the budget a stage may take: when stepping down, when the device is hot, and what stepping up may lead to.
const GOAL: f32 = 0.9;
const GOAL_HOT: f32 = 0.7;
/// The share of the work at which a hot device has been spared enough. It lowers its own clocks, and with them every frame
/// takes as long as before: by their time alone it would lose all there is to lose, and stay hot.
const SPARED: f32 = 0.78;
const ROOM: f32 = 0.9;
/// The same for a higher rate, with a swing it may have.
const ROOM_RATE: f32 = 0.85;
/// An even lower rate is better than an uneven higher one, but not than one that is nearly reached: this share of it.
const NEARLY: f32 = 0.8;
/// What a step is taken to save before it was ever seen.
const GUESS: f32 = 0.12;
pub const RECORD: usize = 24;

pub struct Governor {
    pub enabled: bool,
    pub axes: Vec<Axis>,
    /// Frame rates the game may run at, from the one it wants down.
    pub rates: Vec<u16>,
    /// The place of the step from each rate to the next among the steps of all axes. Without one it comes last.
    pub rate_rank: Vec<u8>,
    rate: usize,
    start: u64,
    settle: u64,
    clean: u32,
    /// The rate went down a moment ago.
    roomy: bool,
    trial: Option<Trial>,
    /// When the rate went down, how long it stays there, and how long the next time.
    rate_down: u64,
    rate_hold: u64,
    rate_wait: u64,
    /// When it went up.
    rate_up: u64,
    /// What the stages took before it went down, and at which levels.
    fast: Option<(Costs, Vec<usize>)>,
    /// What the stages took at the last two looks, if nothing was changed since.
    last: [Option<Costs>; 2],
    /// The levels there were when the device got hot. None for one that was hot before the first look.
    cool: Option<Vec<usize>>,
    was_cool: bool,
    /// The last step came back and stayed in time.
    returning: bool,
    pub record: VecDeque<Decision>,
    /// The last judgement.
    pub verdict: Option<Verdict>,
    /// Nothing is left to lower for the stage at fault.
    pub exhausted: bool,
}

impl Default for Governor {
    fn default() -> Self {
        Self::new(vec![60], Vec::new())
    }
}

impl Governor {
    pub fn new(rates: Vec<u16>, axes: Vec<Axis>) -> Self {
        Self {
            enabled: !axes.is_empty() || rates.len() > 1,
            axes,
            rates: if rates.is_empty() { vec![60] } else { rates },
            rate_rank: Vec::new(),
            rate: 0,
            start: 0,
            settle: 0,
            clean: 0,
            roomy: false,
            trial: None,
            rate_down: 0,
            rate_hold: 0,
            rate_wait: HOLD,
            rate_up: 0,
            fast: None,
            last: [None; 2],
            cool: None,
            was_cool: false,
            returning: false,
            record: VecDeque::new(),
            verdict: None,
            exhausted: false,
        }
    }

    /// What a game declares, as `ThreeRT.quality.declare` takes it (docs/STATS.md): rates, rateRank, axes. Beside it
    /// `rate` and an axis's `level`, `left` and `fixed` say where to begin, and `adaptive: false` that nothing moves.
    pub fn declare(text: &str) -> Result<Self, String> {
        let plan = Value::read(text).ok_or("quality.declare: not JSON")?;
        let small = |v: &Value| v.num().unwrap_or(255.0).clamp(0.0, 255.0) as u8;
        let rates = plan.at("rates").list().iter().filter_map(Value::num).map(|r| r.clamp(1.0, 1000.0) as u16).collect();
        let Value::List(all) = plan.at("axes") else { return Err("quality.declare: expected axes".into()) };
        let mut axes = Vec::new();
        for a in all {
            let name = a.at("name").text().ok_or("quality.declare: an axis needs a name")?;
            let steps: Vec<String> = a.at("steps").list().iter().filter_map(Value::text).map(String::from).collect();
            if steps.len() < 2 {
                return Err(format!("quality.declare: {name} needs two steps at least"));
            }
            let mut relief = Relief(0);
            for key in a.at("relieves").list().iter().filter_map(Value::text) {
                relief = relief.with(Relief::from_key(key).ok_or_else(|| format!("quality.declare: {name} cannot relieve {key}"))?);
            }
            let rank: Vec<u8> = a.at("rank").list().iter().map(small).collect();
            let mut axis = Self::known(Axis::new(name, relief, steps, 0).ranked(&rank), a.at("level"), a.at("left"));
            axis.fixed = *a.at("fixed") == Value::Bool(true);
            axis.hand = a.at("hand").text().unwrap_or(name).into();
            axis.needs = a.at("needs").list().iter().filter_map(Value::num).collect();
            axes.push(axis);
        }
        let mut governor = Self::new(rates, axes);
        governor.rate_rank = plan.at("rateRank").list().iter().map(small).collect();
        if let Some(rate) = plan.at("rate").num() {
            governor.begin_at(rate as u16);
        }
        governor.enabled = *plan.at("adaptive") != Value::Bool(false);
        Ok(governor)
    }

    /// The axis with what an earlier run has seen: a share, or it is not one.
    fn known(mut axis: Axis, level: &Value, left: &Value) -> Axis {
        axis.level = (level.num().unwrap_or(0.0).max(0.0) as usize).min(axis.lowest());
        // The device may be cooler today, or the scene another. That is worth a try, and not many.
        if axis.level > 0 {
            axis.held[..axis.level].fill(u16::MAX);
            axis.up_wait = HOLD_MAX / 4;
        }
        for (to, from) in axis.left.iter_mut().zip(left.list()) {
            *to = core::array::from_fn(|k| from.list().get(k).and_then(Value::num).filter(|v| (0.05..=1.0).contains(v)));
        }
        axis
    }

    /// Where this device came to rest, for its next start: the rate, the levels, and what each step was seen to leave.
    pub fn save(&self) -> String {
        let mut j = Json::default();
        j.open('{').key("rate").int(self.target() as u64).key("axes").open('{');
        for (i, a) in self.axes.iter().enumerate().filter(|(_, a)| !a.fixed) {
            // Heat passes. The next start is not made to look like it.
            let level = self.cool.as_ref().and_then(|cool| cool.get(i)).map_or(a.level, |&was| was.min(a.level));
            j.key(&a.name).open('{').key("level").int(level as u64).key("of").int(a.steps.len() as u64);
            j.key("left").open('[');
            for left in &a.left {
                j.open('[');
                left.iter().for_each(|&share| {
                    j.num(share);
                });
                j.close(']');
            }
            j.close(']').close('}');
        }
        j.close('}').close('}');
        j.out
    }

    /// Begins where `save` ended. What is not declared any more, or has other steps, begins anew.
    pub fn restore(&mut self, text: &str) {
        let Some(saved) = Value::read(text) else { return };
        for a in self.axes.iter_mut().filter(|a| !a.fixed) {
            let was = saved.at("axes").at(&a.name);
            if was.at("of").num() == Some(a.steps.len() as f32) {
                *a = Self::known(a.clone(), was.at("level"), was.at("left"));
            }
        }
        if let Some(rate) = saved.at("rate").num().filter(|&r| self.rates.contains(&(r as u16))) {
            self.begin_at(rate as u16);
        }
    }

    pub fn target(&self) -> u16 {
        self.rates[self.rate]
    }

    /// Starts with a rate other than the first, for a device that is known.
    pub fn begin_at(&mut self, fps: u16) {
        self.rate = self.rates.iter().position(|&r| r <= fps).unwrap_or(self.rates.len() - 1);
    }

    /// Somebody chooses a level. The controller goes on from there.
    pub fn set(&mut self, axis: usize, level: usize, now: u64) -> Option<Change> {
        let a = self.axes.get_mut(axis)?;
        let (from, to) = (a.level, level.min(a.lowest()));
        if from == to || a.fixed {
            return None;
        }
        a.level = to;
        self.note(Decision {
            at: now, kind: Kind::Set, axis, from, to, limit: Limit::None, hot: false,
            before: f32::NAN, after: None, fps: f32::NAN, fps_after: None,
        });
        self.trial = None;
        self.last = [None; 2];
        self.clean = 0;
        self.settle = now + SETTLE;
        Some(Change { axis, level: to })
    }

    /// Forgets the frames so far: the game was paused, loaded or hidden.
    pub fn reset(&mut self, now: u64) {
        self.trial = None;
        self.last = [None; 2];
        self.clean = 0;
        self.settle = now + SETTLE;
    }

    fn note(&mut self, d: Decision) {
        if self.record.len() == RECORD {
            self.record.pop_front();
        }
        self.record.push_back(d);
    }

    /// After every frame, with the clock in µs. What comes back has to be applied before the next frame.
    pub fn frame(&mut self, history: &History, now: u64) -> Vec<Change> {
        if now < self.settle || self.start > history.count() {
            self.start = history.count();
            return Vec::new();
        }
        // While shaders are built no time says anything about the game, and what was built for a step is not drawn yet.
        let building = |f: &Frame| f.get(Metric::PipelineMs).is_some_and(|ms| ms > 250.0 / self.target() as f32);
        if self.enabled && history.since(history.count() - 1).any(building) {
            self.start = history.count();
            self.settle = now + SETTLE;
            return Vec::new();
        }
        let s = history.summary(self.start);
        if s.ms < WINDOW || s.frames < FRAMES && s.ms < 2.0 * WINDOW {
            return Vec::new();
        }
        self.start = history.count();
        let refresh = s.get(Metric::Refresh).filter(|&hz| hz >= 20.0).unwrap_or(f32::MAX);
        let v = judge(&s, (self.target() as f32).min(refresh));
        self.verdict = Some(v);
        let costs = costs(&s);
        // A quarter less without a step of ours: a load has gone, and what was not worth trying with it may be now.
        // More or less, a step that did nothing for this stage may help now: it is busy with something else.
        let mut less = false;
        for k in 0..4 {
            let change = |last: &Costs| last[k].zip(costs[k]).map_or(0.0, |(a, b)| (b - a) / a.max(0.3 * v.budget));
            let (down, up) = self.last.iter().flatten().map(change).fold((0.0f32, 0.0f32), |m, c| (m.0.min(c), m.1.max(c)));
            less |= down < -0.25;
            if down < -0.25 || up > 0.25 {
                for (after, left) in self.axes.iter_mut().flat_map(|a| a.down_after.iter_mut().zip(&mut a.left)) {
                    if core::mem::take(&mut after[k]) > 0 {
                        left[k] = None;
                    }
                }
            }
        }
        if less {
            self.rate_hold = self.rate_hold.min(HOLD / 4);
            // Sooner, and still later each time: where the player walks the load comes and goes all the while.
            for a in &mut self.axes {
                let soon = now + a.up_wait.saturating_sub(HOLD) / 4;
                a.up_after.iter_mut().for_each(|at| *at = soon.min(*at));
            }
            self.last = [None; 2];
        }
        self.last = if self.trial.is_some() { [None; 2] } else { [Some(costs), self.last[0]] };
        if !self.enabled {
            return Vec::new();
        }
        let changes = self.decide(&s, v, now);
        if !changes.is_empty() {
            self.clean = 0;
            self.settle = now + SETTLE;
        }
        changes
    }

    fn decide(&mut self, s: &Summary, v: Verdict, now: u64) -> Vec<Change> {
        if let Some(changes) = self.settle_trial(s, v, now) {
            return changes;
        }
        let late = !matches!(v.limit, Limit::None);
        if !v.hot {
            (self.cool, self.was_cool) = (None, true);
        } else if self.was_cool && self.cool.is_none() {
            self.cool = Some(self.axes.iter().map(|a| a.level).collect());
        }
        // What a device that came hot was spared already nobody knows: it is only asked to be in time.
        let spare = v.hot && self.cool.is_some();
        let goal = v.budget * if late { GOAL } else { GOAL_HOT };
        if late || spare && v.cost > goal && self.spared(place(v.stage), None) > SPARED {
            self.clean = 0;
            let limit = if late { v.limit } else { v.stage };
            return self.lower(s, Verdict { limit, ..v }, goal, now);
        }
        self.exhausted = false;
        self.clean += 1;
        if self.clean >= CALM {
            let rate = self.target();
            for a in &mut self.axes {
                a.held[a.level..].iter_mut().for_each(|held| *held = rate.max(*held));
                if now >= a.up_at + a.up_wait {
                    a.up_wait = HOLD;
                }
            }
        }
        self.raise(s, v, now)
    }

    /// What the steps since the device got hot have left of a stage's work, with another level of an axis if there is one. A
    /// step counts for what it was seen to save, and for something in any case: lower clocks hide it.
    fn spared(&self, k: usize, other: Option<(usize, usize)>) -> f32 {
        let Some(cool) = self.cool.as_ref().filter(|cool| cool.len() == self.axes.len()) else { return 1.0 };
        self.axes.iter().zip(cool).enumerate().filter(|(_, (a, _))| a.relieves.covers(STAGES[k])).fold(1.0, |all, (i, (a, &was))| {
            let level = other.filter(|o| o.0 == i).map_or(a.level, |o| o.1);
            let part = a.left[level.min(was)..level.max(was)].iter()
                .fold(1.0, |part, left| part * left[k].map_or(1.0 - GUESS, |left| left.min(1.0 - GUESS)));
            if level < was { all / part } else { all * part }
        })
    }

    /// Whether the last step did what it was for.
    fn settle_trial(&mut self, s: &Summary, v: Verdict, now: u64) -> Option<Vec<Change>> {
        let t = self.trial.take()?;
        if matches!(v.limit, Limit::Compile) {
            // New pipelines hide the effect. Look again.
            self.trial = Some(t);
            return Some(Vec::new());
        }
        let after = cost(s, t.limit).unwrap_or(f32::NAN);
        for d in self.record.iter_mut().rev().take(t.moves.len()) {
            (d.after, d.fps_after) = (Some(after), Some(s.fps));
        }
        if t.moves.iter().any(|m| m.0 == Change::RATE) {
            // Other clocks, other times.
            return None;
        }
        // What each stage kept of its time.
        let now_costs = costs(s);
        let kept = |down: bool, steps: usize| -> Costs {
            core::array::from_fn(|k| {
                let (before, after) = (t.costs[k]?, now_costs[k]?);
                share(if down { after / before } else { before / after }, steps)
            })
        };
        let [(axis, from, to)] = t.moves[..] else {
            // Which of them saved it nobody can tell. Until one goes alone, all the same.
            let steps: usize = t.moves.iter().map(|&(_, from, to)| from.abs_diff(to)).sum();
            let each = kept(t.moves.iter().all(|&(_, from, to)| to > from), steps);
            for &(axis, from, to) in &t.moves {
                for left in &mut self.axes[axis].left[from.min(to)..from.max(to)] {
                    *left = core::array::from_fn(|k| left[k].or(each[k]));
                }
            }
            return None;
        };
        let gain = t.before - after;
        let grown = CONTENT.iter().zip(t.content).any(|(&m, before)| before.zip(s.get(m)).is_some_and(|(b, a)| a > MORE * b));
        let a = &mut self.axes[axis];
        match t.kind {
            Kind::Lower => {
                let other = grown || after > OTHER * t.before;
                let helped = other || gain > (0.03 * t.before).max(0.2) || s.fps > 1.03 * t.fps || !after.is_finite();
                if !grown {
                    a.learn(from..to, &kept(true, to - from));
                }
                if helped || v.limit == Limit::None {
                    a.down_wait = HOLD;
                    return None;
                }
                // The stage is limited by something this axis does not touch. Give the picture back.
                for i in from..to {
                    a.down_after[i][place(t.limit)] = now + a.down_wait;
                }
                a.down_wait = (2 * a.down_wait).min(HOLD_MAX);
                Some(self.apply(Kind::Undo, &[(axis, from)], v, s, after, now))
            }
            Kind::Raise => {
                a.learn(to..from, &kept(false, from - to));
                self.returning = matches!(v.limit, Limit::None | Limit::Elsewhere);
                if self.returning {
                    return None;
                }
                a.up_after[to] = now + a.up_wait;
                a.up_wait = (2 * a.up_wait).min(HOLD_MAX);
                Some(self.apply(Kind::Undo, &[(axis, from)], v, s, v.cost, now))
            }
            Kind::Undo | Kind::Set => None,
        }
    }

    fn lower(&mut self, s: &Summary, v: Verdict, goal: f32, now: u64) -> Vec<Change> {
        // Fewer objects also cost scripts less: three.js walks them. The other way round as well, after the direct ones.
        let also = match v.limit {
            Limit::Script => Limit::Encode,
            Limit::Encode => Limit::Script,
            Limit::Gpu | Limit::Geometry | Limit::Memory => v.limit,
            // Builds pass, and what is outside the game does not get faster with less of the game.
            _ => return Vec::new(),
        };
        let cost = cost(s, v.limit).unwrap_or(v.cost);
        let slower = v.limit != Limit::Memory && self.rate + 1 < self.rates.len();
        // What the game would rather keep than its rate.
        let keep = if slower { self.rate_rank.get(self.rate).copied().unwrap_or(u8::MAX) } else { u8::MAX };
        let (mut left, mut moves) = (cost, Vec::new());
        for limit in [v.limit, also] {
            while left > goal || moves.is_empty() {
                let next = self.axes.iter().enumerate().filter(|(_, a)| !a.fixed && a.relieves.covers(limit)).filter_map(|(i, a)| {
                    let to = moves.iter().find(|m: &&(usize, usize)| m.0 == i).map_or(a.level, |m| m.1);
                    (to < a.lowest() && now >= a.down_after[to][place(limit)]).then(|| (a.rank[to], i, to))
                });
                let Some((_, i, to)) = next.min().filter(|n| n.0 <= keep) else { break };
                // Far from the target several axes move at once. Close to it one does, and its effect can be told.
                if moves.first().is_some_and(|m| m.0 != i) && cost < 1.5 * v.budget {
                    break;
                }
                left *= self.axes[i].left[to][place(limit)].unwrap_or(1.0 - GUESS);
                match moves.iter_mut().find(|m| m.0 == i) {
                    Some(m) => m.1 = to + 1,
                    None => moves.push((i, to + 1)),
                }
            }
            if !moves.is_empty() && (left <= goal || cost < 1.5 * v.budget) {
                break;
            }
        }
        if !moves.is_empty() {
            (self.exhausted, self.returning) = (false, false);
            return self.apply(Kind::Lower, &moves, v, s, cost, now);
        }
        // All that may go before it has gone.
        let nearly = s.fps >= NEARLY * self.target() as f32;
        self.exhausted = !slower || nearly;
        if slower && !nearly && self.waiting(v.limit, keep) {
            self.fast = Some((costs(s), self.axes.iter().map(|a| a.level).collect()));
            return self.apply(Kind::Lower, &[(Change::RATE, self.rate + 1)], v, s, cost, now);
        }
        Vec::new()
    }

    /// No axis for this stage has a step left up to this place, or those that have did not help.
    fn waiting(&self, limit: Limit, keep: u8) -> bool {
        self.axes.iter().all(|a| {
            a.fixed || !a.relieves.covers(limit) || a.level == a.lowest() || a.rank[a.level] > keep || a.down_after[a.level][place(limit)] > 0
        })
    }

    fn raise(&mut self, s: &Summary, v: Verdict, now: u64) -> Vec<Change> {
        // A lower rate has just made room that is known. Otherwise wait whether it stays.
        if self.clean < if self.roomy { 1 } else { 3 } {
            return Vec::new();
        }
        if let Some(moves) = if v.hot { None } else { self.faster(s, now) } {
            return self.apply(Kind::Raise, &moves, v, s, v.cost, now);
        }
        // The last sacrifice comes back first, and several at once while there is far more room than they need.
        let mut lowered: Vec<_> = self.axes.iter().enumerate().filter(|(_, a)| !a.fixed)
            .flat_map(|(i, a)| (0..a.level).map(move |to| (a.rank[to], i, to))).collect();
        lowered.sort_unstable_by(|a, b| b.cmp(a));
        let mut moves: Vec<(usize, usize)> = Vec::new();
        let costs = costs(s);
        let mut grown = [1.0; 4];
        // On the way back to a picture that was in time before nothing has to be waited for.
        let calm = |held: bool| if held && self.returning { 3 } else { CALM };
        for (_, i, to) in lowered {
            let a = &self.axes[i];
            let at = moves.iter().find(|m| m.0 == i).map_or(a.level, |m| m.1);
            if at != to + 1 || now < a.up_after[to] {
                continue;
            }
            // A hot device gets back what it lost to a load, and not what it is spared.
            if v.hot && (!moves.is_empty() || self.cool.is_some() && self.spared(place(v.stage), Some((i, to))) > SPARED) {
                continue;
            }
            let more: [f32; 4] = core::array::from_fn(|k| {
                let guess = if a.relieves.covers(STAGES[k]) { 1.0 - 1.5 * GUESS } else { 1.0 };
                grown[k] / a.left[to][k].unwrap_or(guess)
            });
            let fits = (0..4).all(|k| {
                let Some(cost) = costs[k].filter(|_| more[k] > 1.0) else { return true };
                if !moves.is_empty() {
                    return cost * (1.5 * more[k] - 0.5) < ROOM * v.budget;
                }
                // A processor with little to do slows down and takes longer for the same. So after a calm while a
                // step is tried although the numbers are close, and taken back if they were right. Where the game
                // has been in time without the step, or has been in time for long, it is tried whatever they say: a
                // phone's GPU is as busy with fewer pixels as it was with all of them.
                let held = a.held[to] >= self.target();
                let most = if held || self.clean >= 3 * CALM { f32::MAX } else if a.left[to][k].is_some() { 0.98 } else { 1.1 };
                cost * more[k] < ROOM * v.budget || self.clean >= calm(held) && cost * more[k] < most * v.budget
            });
            if fits {
                grown = more;
                match moves.iter_mut().find(|m| m.0 == i) {
                    Some(m) => m.1 = to,
                    None => moves.push((i, to)),
                }
            } else if !moves.is_empty() {
                break;
            }
        }
        self.roomy = false;
        if moves.is_empty() {
            return Vec::new();
        }
        self.apply(Kind::Raise, &moves, v, s, v.cost, now)
    }

    /// The way to the next higher rate, if there is one: steps the game gives up before its rate go down for it, where
    /// what they leave of each stage is known to be little enough. Where nothing has to, it waits less: the load that
    /// took the rate has gone.
    fn faster(&self, s: &Summary, now: u64) -> Option<Vec<(usize, usize)>> {
        let rested = |hold: u64| now >= self.rate_down + hold;
        if self.rate == 0 || !rested(self.rate_hold / 4) {
            return None;
        }
        // What the steps leave was seen in other conditions. After a calm while, or when the load that took the rate has
        // gone, numbers that are close are worth a try.
        let room = if self.clean >= CALM || self.rate_hold <= HOLD / 4 { ROOM_RATE + 0.1 } else { ROOM_RATE };
        let goal = room * 1000.0 / self.rates[self.rate - 1] as f32;
        let keep = self.rate_rank.get(self.rate - 1).copied().unwrap_or(u8::MAX);
        // What the game would rather have than this rate comes back first. Until it is all there no time is to spare.
        let missing = |a: &Axis| !a.fixed && STAGES.iter().any(|&stage| a.relieves.covers(stage)) && a.level > 0 && a.rank[a.level - 1] > keep;
        if self.axes.iter().any(missing) {
            return None;
        }
        let mut costs = costs(s);
        // With time to spare processors slow down, and take longer for the same. What was in time at the higher rate
        // took no more there than was seen, but for the levels that have come back since.
        if let Some((fast, levels)) = self.fast.as_ref().filter(|(_, levels)| levels.len() == self.axes.len()) {
            for k in 0..4 {
                let back = self.axes.iter().zip(levels).flat_map(|(a, &was)| a.left[a.level.min(was)..was].iter());
                let then = back.fold(fast[k], |ms, left| ms.map(|ms| ms / left[k].unwrap_or(1.0 - GUESS)));
                if fast[k].is_some_and(|ms| ms <= goal) {
                    costs[k] = costs[k].zip(then).map(|(now, then)| now.min(then));
                }
            }
        }
        let mut moves: Vec<(usize, usize)> = Vec::new();
        while let Some(k) = (0..4).find(|&k| costs[k].is_some_and(|ms| ms > goal)) {
            let (_, i, to) = self.axes.iter().enumerate().filter(|(_, a)| !a.fixed && a.relieves.covers(STAGES[k])).filter_map(|(i, a)| {
                let to = moves.iter().find(|m| m.0 == i).map_or(a.level, |m| m.1);
                // A step that is known to do nothing for this stage is no way there.
                let useful = || now >= a.down_after[to][k] && a.left[to][k].is_none_or(|left| left < 0.98);
                (to < a.lowest() && a.rank[to] <= keep && useful()).then(|| (a.rank[to], i, to))
            }).min()?;
            for (ms, left) in costs.iter_mut().zip(self.axes[i].left[to]) {
                *ms = ms.map(|ms| ms * left.unwrap_or(1.0 - 0.5 * GUESS));
            }
            match moves.iter_mut().find(|m| m.0 == i) {
                Some(m) => m.1 = to + 1,
                None => moves.push((i, to + 1)),
            }
        }
        if !moves.is_empty() && !rested(self.rate_hold) {
            return None;
        }
        moves.push((Change::RATE, self.rate - 1));
        Some(moves)
    }

    fn apply(&mut self, kind: Kind, moves: &[(usize, usize)], v: Verdict, s: &Summary, before: f32, now: u64) -> Vec<Change> {
        let mut trial = Vec::new();
        let mut changes = Vec::new();
        for &(axis, to) in moves {
            let (from, to, level) = if axis == Change::RATE {
                let from = self.target() as usize;
                self.rate = to;
                self.roomy = kind == Kind::Lower;
                if kind == Kind::Lower {
                    // A rate that has held for a while was not a mistake. Something else has come.
                    if now - self.rate_up > HOLD / 2 {
                        self.rate_wait = HOLD;
                    }
                    (self.rate_down, self.rate_hold) = (now, self.rate_wait);
                    self.rate_wait = (2 * self.rate_wait).min(HOLD_MAX);
                } else {
                    self.rate_up = now;
                }
                (from, self.target() as usize, self.target() as usize)
            } else {
                let a = &mut self.axes[axis];
                let from = core::mem::replace(&mut a.level, to);
                if to < from {
                    a.up_at = now;
                } else if kind == Kind::Lower && a.up_at > 0 && now < a.up_at + a.up_wait {
                    a.up_after[from..to].fill(now + a.up_wait);
                    a.up_wait = (2 * a.up_wait).min(HOLD_MAX);
                }
                (from, to, to)
            };
            // Given up for a higher rate, not for being late.
            let (kind, limit) = if kind == Kind::Raise && axis != Change::RATE && to > from { (Kind::Lower, v.stage) } else { (kind, v.limit) };
            self.note(Decision {
                at: now, kind, axis, from, to, limit, hot: v.hot, before, after: None, fps: s.fps, fps_after: None,
            });
            trial.push((axis, from, to));
            changes.push(Change { axis, level });
        }
        let limit = if kind == Kind::Raise { v.stage } else { v.limit };
        self.trial = Some(Trial { kind, moves: trial, limit, before, costs: costs(s), content: CONTENT.map(|m| s.get(m)), fps: s.fps });
        changes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A device whose stages cost what the levels say, on a display with 60 pictures a second.
    struct Device {
        history: History,
        now: u64,
        g: Governor,
        gpu: fn(&[usize]) -> f32,
        cpu: fn(&[usize]) -> f32,
        geometry: Option<fn(&[usize]) -> f32>,
        triangles: Option<fn(&[usize]) -> f32>,
        thermal: f32,
        builds: f32,
    }

    fn axis(name: &str, r: Relief, n: usize) -> Axis {
        Axis::new(name, r, (0..n).map(|i| alloc::format!("{i}")).collect(), 0)
    }

    impl Device {
        fn new(rates: &[u16], axes: Vec<Axis>, gpu: fn(&[usize]) -> f32, cpu: fn(&[usize]) -> f32) -> Self {
            Self { history: History::default(), now: 0, g: Governor::new(rates.to_vec(), axes), gpu, cpu, geometry: None, triangles: None, thermal: 0.0, builds: 0.0 }
        }
        fn levels(&self) -> Vec<usize> {
            self.g.axes.iter().map(|a| a.level).collect()
        }
        fn run(&mut self, seconds: f32) -> Vec<Change> {
            let end = self.now + (seconds * 1e6) as u64;
            let mut all = Vec::new();
            while self.now < end {
                let l = self.levels();
                let (gpu, cpu) = ((self.gpu)(&l), (self.cpu)(&l));
                let tick = 1000.0 / 60.0;
                let geometry = self.geometry.map_or(0.0, |ms| ms(&l));
                let ticks = (gpu.max(cpu).max(geometry) / tick).ceil().max((60 / self.g.target()) as f32);
                self.now += (ticks * tick * 1000.0) as u64;
                let mut f = Frame::new();
                f.set(Metric::Interval, ticks * tick).set(Metric::Cpu, cpu).set(Metric::Script, 0.7 * cpu);
                f.set(Metric::Encode, 0.3 * cpu).set(Metric::Thermal, self.thermal).set(Metric::PipelineMs, self.builds);
                // As on Android: the GPU's time comes with one frame in eight.
                if self.history.count() % 8 == 0 {
                    f.set(Metric::Gpu, gpu);
                }
                if self.geometry.is_some() {
                    f.set(Metric::Geometry, geometry);
                }
                if let Some(triangles) = self.triangles {
                    f.set(Metric::Triangles, triangles(&l));
                }
                self.history.push(f);
                all.extend(self.g.frame(&self.history, self.now));
            }
            all
        }
    }

    #[test]
    fn a_declaration_and_what_a_device_learned_survive_as_json() {
        let text = r#"{"rates": [60, 30, 20], "rateRank": [4, 12], "axes": [
            {"name": "street", "relieves": ["memory"], "steps": ["survey", "simplified"], "needs": [2600000000, 0], "level": 1, "fixed": true},
            {"name": "crowd", "relieves": ["script", "gpu"], "steps": ["all", "40 m", "nobody"], "rank": [5, 11]}]}"#;
        let mut g = Governor::declare(text).unwrap();
        assert_eq!((g.target(), &g.rate_rank[..], g.enabled), (60, &[4, 12][..], true));
        assert!(g.axes[0].fixed && g.axes[0].level == 1 && g.axes[0].needs == [2.6e9, 0.0]);
        assert_eq!((g.axes[1].relieves, &g.axes[1].rank[..], g.axes[1].step()), (Relief::SCRIPT.with(Relief::GPU), &[5, 11][..], "all"));
        g.axes[1].level = 2;
        g.axes[1].left[0] = [Some(0.75), None, Some(0.5), None];
        g.begin_at(30);
        let saved = g.save();
        assert!(!saved.contains("street"), "{saved}");
        let mut next = Governor::declare(text).unwrap();
        next.restore(&saved);
        assert_eq!((next.target(), next.axes[1].level, next.axes[1].left[0]), (30, 2, [Some(0.75), None, Some(0.5), None]));
        // With other steps nothing that was learned holds.
        let mut other = Governor::declare(&text.replace("\"40 m\", ", "").replace("[5, 11]", "[5]")).unwrap();
        other.restore(&saved);
        assert_eq!((other.target(), other.axes[1].level), (30, 0));
        assert!(Governor::declare("{}").is_err());
        assert!(Governor::declare(r#"{"axes": [{"name": "a", "relieves": ["luck"], "steps": ["1", "2"]}]}"#).is_err_and(|e| e.contains("luck")));
    }

    #[test]
    fn takes_the_axis_that_relieves_the_stage_at_fault() {
        let mut d = Device::new(
            &[60],
            vec![axis("crowd", Relief::SCRIPT, 4), axis("resolution", Relief::GPU, 5)],
            |l| 24.0 - 3.5 * l[1] as f32,
            |_| 6.0,
        );
        d.run(12.0);
        assert_eq!(d.levels()[0], 0, "scripts are not at fault");
        assert!((3..=4).contains(&d.levels()[1]), "{:?}", d.levels());
        assert_eq!(d.g.verdict.unwrap().limit, Limit::None);
        let first = d.g.record.front().unwrap();
        assert_eq!((first.kind, first.limit), (Kind::Lower, Limit::Gpu));
        assert!(first.after.unwrap() < first.before);
    }

    #[test]
    fn ranked_steps_take_turns_and_come_back_the_other_way_round() {
        // A little resolution goes first, then the reflections, then more resolution.
        let axes = || vec![axis("resolution", Relief::GPU, 4).ranked(&[1, 3, 4]), axis("reflections", Relief::GPU, 2).ranked(&[2])];
        let mut d = Device::new(&[60], axes(), |l| 23.0 - 3.0 * l[0] as f32 - 3.0 * l[1] as f32, |_| 5.0);
        d.run(12.0);
        assert_eq!(d.levels(), [2, 1]);
        d.gpu = |l| 17.5 - 3.0 * l[0] as f32 - 3.0 * l[1] as f32;
        let back: Vec<_> = d.run(12.0).iter().map(|c| c.axis).collect();
        assert_eq!((&back[..], d.levels()), (&[0, 1][..], vec![1, 0]), "resolution, then the reflections");
    }

    #[test]
    fn a_step_without_effect_is_taken_back_and_the_next_axis_tried() {
        // The GPU is limited by geometry: pixels do not matter.
        let mut d = Device::new(
            &[60],
            vec![axis("resolution", Relief::GPU, 3), axis("detail", Relief::GPU, 3)],
            |l| 20.0 - 4.0 * l[1] as f32,
            |_| 5.0,
        );
        d.run(15.0);
        assert_eq!(d.levels(), [0, 1]);
        assert!(d.g.record.iter().any(|r| r.kind == Kind::Undo && r.axis == 0));
    }

    #[test]
    fn a_rate_that_is_nearly_reached_is_kept() {
        // A display that shows a picture whenever it comes, and scripts that need a little too long.
        let run = |ms: f32| {
            let mut d = Device::new(&[60, 30], vec![axis("crowd", Relief::SCRIPT, 2)], |_| 4.0, |_| 4.0);
            for _ in 0..600 {
                d.now += (ms * 1000.0) as u64;
                let mut f = Frame::new();
                f.set(Metric::Interval, ms).set(Metric::Gpu, 4.0).set(Metric::Cpu, ms).set(Metric::Script, ms);
                d.history.push(f);
                d.g.frame(&d.history, d.now);
            }
            (d.g.target(), d.g.exhausted)
        };
        assert_eq!(run(18.5), (60, true), "54 frames a second are more than 30");
        assert_eq!(run(24.0).0, 30);
    }

    #[test]
    fn a_step_that_a_load_took_comes_back_on_a_processor_that_always_looks_busy() {
        // A phone's GPU is as slow as the frame allows. Its time says nothing about what would fit.
        let mut d = Device::new(&[60], vec![axis("resolution", Relief::GPU, 3)], |_| 15.0, |_| 5.0);
        d.run(20.0);
        d.gpu = |l| 18.0 - 4.0 * l[0] as f32;
        while d.levels() == [0] {
            d.run(0.1);
        }
        d.run(3.0);
        d.gpu = |_| 15.0;
        d.run(20.0);
        assert_eq!(d.levels(), [0], "{:?} {:?}", d.g.axes[0].left, d.g.record);
        // The next start begins with what was saved while the load was there.
        let mut saved = Device::new(&[60], vec![Governor::known(axis("resolution", Relief::GPU, 3), &Value::Num(1.0), &Value::Null)], |_| 15.0, |_| 5.0);
        saved.g.axes[0].left[0][0] = Some(0.8);
        saved.run(20.0);
        assert_eq!(saved.levels(), [0]);
    }

    #[test]
    fn a_scene_that_stays_heavier_is_tried_again_less_and_less() {
        let mut d = Device::new(&[60], vec![axis("resolution", Relief::GPU, 3)], |_| 14.0, |_| 5.0);
        d.run(20.0);
        d.gpu = |l| 18.0 - 4.0 * l[0] as f32;
        let changes = d.run(600.0);
        assert!(changes.len() <= 13, "{} changes in ten minutes", changes.len());
    }

    #[test]
    fn a_processor_that_slowed_down_is_no_reason_to_stay_at_a_lower_rate() {
        // The scripts take the rate. The GPU was quick, and has no need to be at the lower one: it fills the time.
        let axes = || vec![axis("resolution", Relief::GPU, 3), axis("crowd", Relief::SCRIPT, 2)];
        let mut d = Device::new(&[60, 30], axes(), |_| 10.0, |_| 26.0);
        d.run(8.0);
        assert_eq!(d.g.target(), 30);
        d.gpu = |_| 29.0;
        d.run(6.0);
        d.cpu = |_| 10.0;
        while d.g.target() == 30 && d.now < 60 * SECOND {
            d.run(0.1);
        }
        assert!(d.now < 40 * SECOND && d.levels()[0] == 0, "{} s, {:?}", d.now / SECOND, d.levels());
    }

    #[test]
    fn lowers_nothing_when_the_game_is_not_at_fault() {
        let mut d = Device::new(&[60, 30], vec![axis("resolution", Relief::GPU, 3)], |_| 4.0, |_| 4.0);
        for i in 0..600 {
            // Every fifth picture is dropped by something else.
            let ms = if i % 5 == 0 { 33.3 } else { 16.7 };
            d.now += (ms * 1000.0) as u64;
            let mut f = Frame::new();
            f.set(Metric::Interval, ms).set(Metric::Gpu, 4.0).set(Metric::Cpu, 4.0).set(Metric::Script, 4.0);
            d.history.push(f);
            assert!(d.g.frame(&d.history, d.now).is_empty());
        }
        assert_eq!(d.g.verdict.unwrap().limit, Limit::Elsewhere);
    }

    #[test]
    fn goes_down_to_a_steady_lower_rate_when_nothing_is_left() {
        let mut d = Device::new(&[60, 30], vec![axis("resolution", Relief::GPU, 3)], |l| 28.0 - 2.0 * l[0] as f32, |_| 5.0);
        d.run(10.0);
        assert_eq!(d.g.target(), 30);
        assert_eq!(d.g.verdict.unwrap().limit, Limit::None);
        // With twice the time the picture comes back as far as it fits.
        d.run(20.0);
        assert!(d.levels()[0] < 2, "{:?}", d.levels());
    }

    #[test]
    fn a_lower_rate_gives_the_picture_back_at_once() {
        let mut d = Device::new(
            &[60, 30],
            vec![axis("resolution", Relief::GPU, 5).ranked(&[1, 2, 3, 4]), axis("rays", Relief::GPU, 3).ranked(&[2, 4])],
            |l| 30.0 - 1.0 * l[0] as f32 - 3.0 * l[1] as f32,
            |_| 5.0,
        );
        d.run(8.0);
        assert_eq!(d.g.target(), 30);
        d.run(4.0);
        assert!(d.levels().iter().sum::<usize>() <= 2, "{:?}", d.levels());
        d.run(30.0);
        assert_eq!(d.g.verdict.unwrap().limit, Limit::None);
    }

    #[test]
    fn the_rate_goes_down_before_what_the_game_would_rather_keep() {
        let axes = || vec![axis("resolution", Relief::GPU, 4).ranked(&[1, 5, 6]), axis("rays", Relief::GPU, 3).ranked(&[2, 7])];
        let mut d = Device::new(&[60, 30], axes(), |l| 34.0 - 3.0 * l[0] as f32 - 3.0 * l[1] as f32, |_| 5.0);
        d.g.rate_rank = vec![3];
        let first = d.run(6.0);
        assert_eq!(d.g.target(), 30);
        assert!(first.iter().all(|c| c.axis == Change::RATE || c.level <= 1), "{first:?}");
        d.run(20.0);
        assert_eq!((d.g.verdict.unwrap().limit, d.g.exhausted), (Limit::None, false));
    }

    #[test]
    fn the_higher_rate_waits_until_the_picture_is_whole() {
        // Ray tracing: a traced picture is worth more than its rate, but for a first little step.
        let axes = || vec![axis("resolution", Relief::GPU, 4).ranked(&[1, 5, 6])];
        let mut d = Device::new(&[60, 30], axes(), |l| 40.0 - 5.0 * l[0] as f32, |_| 5.0);
        d.g.rate_rank = vec![3];
        d.run(20.0);
        assert_eq!((d.g.target(), d.levels()), (30, vec![2]));
        // Now the smaller picture would do sixty, and the whole one does not.
        d.gpu = |l| 20.0 - 4.5 * l[0] as f32;
        d.run(4.0);
        assert_eq!(d.g.target(), 30);
        d.run(60.0);
        assert!(d.levels()[0] <= 1, "{:?} {:?}", d.levels(), d.g.record);
        d.gpu = |l| 10.0 - 1.0 * l[0] as f32;
        d.run(60.0);
        assert_eq!((d.g.target(), d.levels()), (60, vec![0]));
    }

    #[test]
    fn a_view_that_changes_all_the_time_does_not_make_the_picture_swing() {
        // A walk: every six seconds something large comes by. What fits between fits not for long.
        let mut d = Device::new(&[30], vec![axis("resolution", Relief::GPU, 4)], |_| 0.0, |_| 5.0);
        let mut changes = 0;
        for i in 0..100 {
            d.gpu = if i % 2 == 0 { |l| 30.0 - 5.0 * l[0] as f32 } else { |l| 40.0 - 6.0 * l[0] as f32 };
            changes += d.run(6.0).len();
        }
        assert!(changes <= 24, "{changes} changes in ten minutes: {:?}", d.g.record);
        // The large things have gone.
        d.gpu = |l| 24.0 - 5.0 * l[0] as f32;
        d.run(90.0);
        assert_eq!(d.levels(), [0]);
    }

    #[test]
    fn what_goes_first_goes_down_again_for_the_rate() {
        // Load comes and leaves. Meanwhile, at the lower rate, the picture has taken the room. The game would rather
        // have its rate than the last two steps of it.
        let axes = || vec![axis("resolution", Relief::GPU, 5).ranked(&[1, 2, 3, 6])];
        let mut d = Device::new(&[30, 20], axes(), |l| 36.0 - 3.0 * l[0] as f32, |_| 5.0);
        d.g.rate_rank = vec![4];
        d.run(20.0);
        assert_eq!(d.g.target(), 30);
        d.gpu = |l| 51.0 - 3.0 * l[0] as f32;
        d.run(15.0);
        assert_eq!(d.g.target(), 20);
        d.gpu = |l| 36.0 - 3.0 * l[0] as f32;
        d.run(12.0);
        assert_eq!((d.g.target(), d.g.verdict.unwrap().limit), (30, Limit::None), "{:?}", d.levels());
        let calm = d.run(120.0);
        assert!(calm.len() <= 6, "{calm:?}");
        assert_eq!(d.g.target(), 30);
    }

    #[test]
    fn a_gpu_whose_geometry_runs_beside_its_pixels_has_two_stages() {
        // VideoCore: detail costs the binner, samples cost the pixels.
        let axes = vec![axis("detail", Relief::GPU, 3).ranked(&[1, 2]), axis("edges", Relief::GPU, 2).ranked(&[3])];
        let mut d = Device::new(&[30, 20], axes, |l| 24.0 - 6.0 * l[1] as f32, |_| 5.0);
        d.g.rate_rank = vec![9];
        d.geometry = Some(|l| 41.0 - 7.0 * l[0] as f32);
        d.run(10.0);
        assert_eq!((d.g.target(), d.levels()), (30, vec![2, 0]));
        assert_eq!(d.g.record[0].limit, Limit::Geometry);
        // Pixels are too many. Detail stays as it is, and what it does for the binner is not forgotten.
        d.gpu = |l| 78.0 - 6.0 * l[1] as f32;
        d.run(12.0);
        assert_eq!(d.g.target(), 20);
        d.gpu = |l| 24.0 - 6.0 * l[1] as f32;
        d.run(12.0);
        assert_eq!((d.g.target(), d.levels()), (30, vec![2, 0]), "{:?}", d.g.record);
    }

    #[test]
    fn a_load_that_comes_during_a_trial_says_nothing_about_the_step() {
        let axes = vec![axis("rays", Relief::GPU, 2).ranked(&[1]), axis("resolution", Relief::GPU, 2).ranked(&[2])];
        let mut d = Device::new(&[30], axes, |l| 36.0 - 6.0 * l[0] as f32, |_| 5.0);
        while d.run(0.02).is_empty() {}
        assert_eq!(d.levels(), [1, 0]);
        d.gpu = |l| 60.0 - 6.0 * l[0] as f32 - 20.0 * l[1] as f32;
        d.run(3.0);
        assert_eq!((d.levels(), d.g.axes[0].left[0][0]), (vec![1, 1], None), "{:?}", d.g.record);
    }

    #[test]
    fn a_scene_that_grows_during_a_trial_says_nothing_about_the_step() {
        // Out of an arcade into the street: less detail, and more triangles all the same.
        let axes = vec![axis("detail", Relief::GPU, 3).ranked(&[1, 2])];
        let mut d = Device::new(&[30, 20], axes, |l| 34.0 - 5.0 * l[0] as f32, |_| 5.0);
        d.triangles = Some(|l| 360e3 - 100e3 * l[0] as f32);
        while d.run(0.02).is_empty() {}
        assert_eq!(d.levels(), [1]);
        d.gpu = |l| 42.0 - 5.0 * l[0] as f32 - 5.0 * (l[0] / 2) as f32;
        d.triangles = Some(|l| 560e3 - 100e3 * l[0] as f32);
        d.run(12.0);
        assert_eq!((d.levels(), d.g.target()), (vec![2], 30), "{:?}", d.g.record);
    }

    #[test]
    fn a_hitch_when_a_step_came_back_does_not_keep_it_away() {
        let axes = vec![axis("crowd", Relief::SCRIPT, 2)];
        let mut d = Device::new(&[30], axes, |_| 10.0, |l| 44.0 - 9.0 * l[0] as f32);
        d.run(3.0);
        assert_eq!(d.levels(), [1]);
        d.cpu = |l| 21.0 - 3.0 * l[0] as f32;
        while d.levels() == [1] {
            d.run(0.1);
        }
        d.cpu = |l| 60.0 - 42.0 * l[0] as f32;
        d.run(2.0);
        assert_eq!(d.levels(), [1], "too much, for now");
        d.cpu = |l| 21.0 - 3.0 * l[0] as f32;
        d.run(60.0);
        assert_eq!(d.levels(), [0], "{:?}", d.g.axes[0].left);
    }

    #[test]
    fn a_step_that_did_nothing_is_tried_again_when_the_load_is_another() {
        // The slower of two halves counts, and nobody measures them apart.
        let mut d = Device::new(&[30], vec![axis("detail", Relief::GPU, 3)], |l| (38.0 - 5.0 * l[0] as f32).max(70.0), |_| 5.0);
        d.run(12.0);
        assert_eq!(d.levels(), [0], "less detail does nothing for pixels");
        d.gpu = |l| 38.0 - 5.0 * l[0] as f32;
        d.run(6.0);
        assert_eq!(d.levels(), [2]);
    }

    #[test]
    fn waits_until_the_shaders_of_a_step_are_built() {
        // Plain materials: the GPU gets faster once they are compiled, three seconds later.
        let mut d = Device::new(&[30, 20], vec![axis("materials", Relief::GPU, 2)], |_| 44.0, |_| 5.0);
        d.builds = 14.0;
        d.run(1.5);
        assert_eq!(d.levels(), [0], "nothing is judged meanwhile");
        d.builds = 0.0;
        d.run(1.4);
        assert_eq!(d.levels(), [1]);
        d.builds = 14.0;
        d.run(3.0);
        d.builds = 0.0;
        d.gpu = |l| 44.0 - 20.0 * l[0] as f32;
        d.run(10.0);
        assert_eq!((d.levels(), d.g.target()), (vec![1], 30));
    }

    #[test]
    fn recovers_after_the_load_goes_and_does_not_swing() {
        let mut d = Device::new(&[60], vec![axis("resolution", Relief::GPU, 5)], |l| 26.0 - 3.5 * l[0] as f32, |_| 5.0);
        d.run(10.0);
        assert!(d.levels()[0] >= 3);
        let mut calm = d.run(120.0);
        calm.retain(|c| c.axis == 0);
        assert!(calm.len() <= 8, "{} changes in two calm minutes", calm.len());
        d.gpu = |l| 10.0 - 1.0 * l[0] as f32;
        d.run(60.0);
        assert_eq!(d.levels(), [0]);
    }

    #[test]
    fn a_hot_device_gets_less_work_before_it_slows_down() {
        let mut d = Device::new(&[60], vec![axis("resolution", Relief::GPU, 5)], |l| 14.0 - 1.5 * l[0] as f32, |_| 5.0);
        d.run(5.0);
        assert_eq!(d.levels(), [0]);
        d.thermal = 2.0;
        d.run(12.0);
        assert!(d.levels()[0] >= 1);
        assert!(d.g.record.back().unwrap().hot);
    }

    #[test]
    fn a_hot_device_that_lowers_its_clocks_keeps_most_of_the_picture() {
        // Whatever it draws, its GPU is as slow as the frame allows.
        let axes = || vec![axis("resolution", Relief::GPU, 5), axis("rays", Relief::GPU, 3)];
        let mut d = Device::new(&[60], axes(), |_| 15.0, |_| 5.0);
        d.run(20.0);
        d.thermal = 2.0;
        d.run(300.0);
        let spared: usize = d.levels().iter().sum();
        assert!((1..=2).contains(&spared), "{:?}", d.levels());
        // One that has become too slow loses more, and gets it back while it is still hot.
        d.gpu = |l| 24.0 - 3.0 * l[0] as f32 - 2.0 * l[1] as f32;
        d.run(10.0);
        let slow: usize = d.levels().iter().sum();
        assert!(slow > spared, "{:?}", d.levels());
        d.gpu = |_| 15.0;
        d.run(200.0);
        assert_eq!(d.levels().iter().sum::<usize>(), spared, "{:?}", d.levels());
        d.thermal = 0.0;
        d.run(200.0);
        assert_eq!(d.levels(), [0, 0]);
    }

    #[test]
    fn a_device_that_starts_hot_and_low_comes_back_to_what_it_can_hold() {
        // Its clocks follow the work: a frame takes as long as the frame may, until there is too much to do.
        let mut d = Device::new(&[30], vec![axis("resolution", Relief::GPU, 6), axis("rays", Relief::GPU, 3)], |l| {
            (44.0 - 4.0 * l[0] as f32 - 3.0 * l[1] as f32).max(30.0)
        }, |_| 5.0);
        d.g.restore(r#"{"rate":30,"axes":{"resolution":{"level":5,"of":6,"left":[]},"rays":{"level":2,"of":3,"left":[]}}}"#);
        d.thermal = 2.0;
        d.run(90.0);
        let work = |l: &[usize]| 44 - 4 * l[0] - 3 * l[1];
        assert!((28..=33).contains(&work(&d.levels())), "{:?}", d.levels());
        let late = d.history.summary(0);
        d.run(300.0);
        assert!((28..=33).contains(&work(&d.levels())), "{:?} {}", d.levels(), late.fps);
    }

    #[test]
    fn far_from_the_target_several_axes_move_at_once() {
        let mut d = Device::new(
            &[30],
            vec![axis("reflections", Relief::GPU, 2), axis("resolution", Relief::GPU, 5), axis("detail", Relief::GPU, 3)],
            |l| 110.0 - 20.0 * l[0] as f32 - 12.0 * l[1] as f32 - 15.0 * l[2] as f32,
            |_| 9.0,
        );
        d.run(8.0);
        assert!(d.g.verdict.unwrap().cost < 33.4, "{:?} {:?}", d.levels(), d.g.verdict);
    }
}

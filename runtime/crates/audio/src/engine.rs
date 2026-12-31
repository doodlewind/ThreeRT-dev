//! The page's contexts, nodes and buffers, on the main thread, over `web_audio_api`.
//!
//! The library reports misuse by panicking, and a release build ends on a panic. So every rule of the specification
//! that a page can break is checked here first, and comes back as `Err("Name - message")`: runtime/js/audio.ts throws
//! it as the exception of that name.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use web_audio_api::context::{BaseAudioContext, HostedAudioContext};
use web_audio_api::node::*;
use web_audio_api::worklet::AudioWorkletNode;
use web_audio_api::{AudioBuffer, AudioListener, AudioParam, AutomationRate, PeriodicWave, PeriodicWaveOptions};

use crate::media::{self, Element, Tell};
use crate::output::{self, Playing, Voice};
use crate::stream::Reader;

pub type Res<T = ()> = Result<T, String>;

/// Node kinds, in the order of `KINDS` in runtime/js/audio.ts.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Kind {
    Gain = 1,
    Oscillator,
    BufferSource,
    Biquad,
    Compressor,
    StereoPanner,
    Delay,
    Panner,
    Convolver,
    WaveShaper,
    Analyser,
    ConstantSource,
    Iir,
    Splitter,
    Merger,
}

const KINDS: [Kind; 15] = [
    Kind::Gain, Kind::Oscillator, Kind::BufferSource, Kind::Biquad, Kind::Compressor, Kind::StereoPanner, Kind::Delay,
    Kind::Panner, Kind::Convolver, Kind::WaveShaper, Kind::Analyser, Kind::ConstantSource, Kind::Iir, Kind::Splitter,
    Kind::Merger,
];

enum Node {
    Destination(AudioDestinationNode),
    Listener(AudioListener),
    Gain(GainNode),
    Oscillator(OscillatorNode),
    BufferSource(AudioBufferSourceNode),
    Biquad(BiquadFilterNode),
    Compressor(DynamicsCompressorNode),
    StereoPanner(StereoPannerNode),
    Delay(DelayNode),
    Panner(PannerNode),
    Convolver(ConvolverNode),
    WaveShaper(WaveShaperNode),
    Analyser(AnalyserNode),
    ConstantSource(ConstantSourceNode),
    Iir(IIRFilterNode),
    Splitter(ChannelSplitterNode),
    Merger(ChannelMergerNode),
    Media(AudioWorkletNode),
}

/// An output of one node into an input, or a param, of another.
#[derive(Clone, Copy, PartialEq)]
struct Link {
    output: usize,
    to: u32,
    input: usize,
    param: Option<usize>,
}

struct Entry {
    ctx: u32,
    node: Node,
    links: Vec<Link>,
    /// where the links that end here come from, one entry for each
    incoming: Vec<u32>,
    /// the page let go of it
    released: bool,
    started: bool,
    buffer_set: bool,
    /// value curves by param: (param, start, end)
    curves: Vec<(usize, f64, f64)>,
    /// event times by param, kept once a param has several (a curve may not cover one)
    times: Vec<(usize, f64)>,
}

struct Ctx {
    context: HostedAudioContext,
    voice: Arc<Voice>,
}

/// An `<audio>` element of the page.
struct Media {
    element: Arc<Element>,
    /// What plays it, once it was to play or the page put it into a graph (0: nothing).
    node: u32,
    /// How many files it was to have: which of them one that was opened is.
    file: u32,
    /// Of its file.
    channels: usize,
    speed: f64,
    /// Where its turn began.
    from: f64,
    /// The page has it play: the output runs for it.
    playing: bool,
    sound: Option<Playing>,
}

#[derive(Default)]
pub struct Engine {
    next: u32,
    contexts: HashMap<u32, Ctx>,
    nodes: HashMap<u32, Entry>,
    media: HashMap<u32, Media>,
    /// The context and the destination of the elements that are in no graph of the page.
    speaker: Option<(u32, u32)>,
    buffers: HashMap<u32, AudioBuffer>,
    ended: Arc<Mutex<Vec<u32>>>,
}

fn err<T>(name: &str, message: impl std::fmt::Display) -> Res<T> {
    Err(format!("{name} - {message}"))
}

/// A finite number, as WebIDL's `double` and `float` require.
fn finite(v: f64) -> Res<f64> {
    if v.is_finite() && (v as f32).is_finite() { Ok(v) } else { err("TypeError", "The provided value is non-finite.") }
}

fn time(v: f64) -> Res<f64> {
    if finite(v)? < 0.0 { err("RangeError", format!("The time provided ({v}) is negative.")) } else { Ok(v) }
}

impl Node {
    fn audio_node(&self) -> Option<&dyn AudioNode> {
        Some(match self {
            Node::Destination(n) => n,
            Node::Listener(_) => return None,
            Node::Gain(n) => n,
            Node::Oscillator(n) => n,
            Node::BufferSource(n) => n,
            Node::Biquad(n) => n,
            Node::Compressor(n) => n,
            Node::StereoPanner(n) => n,
            Node::Delay(n) => n,
            Node::Panner(n) => n,
            Node::Convolver(n) => n,
            Node::WaveShaper(n) => n,
            Node::Analyser(n) => n,
            Node::ConstantSource(n) => n,
            Node::Iir(n) => n,
            Node::Splitter(n) => n,
            Node::Merger(n) => n,
            Node::Media(n) => n,
        })
    }

    /// Params in the order of the classes in runtime/js/audio.ts.
    fn param(&self, i: usize) -> Option<&AudioParam> {
        Some(match (self, i) {
            (Node::Listener(l), 0) => l.position_x(),
            (Node::Listener(l), 1) => l.position_y(),
            (Node::Listener(l), 2) => l.position_z(),
            (Node::Listener(l), 3) => l.forward_x(),
            (Node::Listener(l), 4) => l.forward_y(),
            (Node::Listener(l), 5) => l.forward_z(),
            (Node::Listener(l), 6) => l.up_x(),
            (Node::Listener(l), 7) => l.up_y(),
            (Node::Listener(l), 8) => l.up_z(),
            (Node::Gain(n), 0) => n.gain(),
            (Node::Oscillator(n), 0) => n.frequency(),
            (Node::Oscillator(n), 1) => n.detune(),
            (Node::BufferSource(n), 0) => n.playback_rate(),
            (Node::BufferSource(n), 1) => n.detune(),
            (Node::Biquad(n), 0) => n.frequency(),
            (Node::Biquad(n), 1) => n.detune(),
            (Node::Biquad(n), 2) => n.q(),
            (Node::Biquad(n), 3) => n.gain(),
            (Node::Compressor(n), 0) => n.threshold(),
            (Node::Compressor(n), 1) => n.knee(),
            (Node::Compressor(n), 2) => n.ratio(),
            (Node::Compressor(n), 3) => n.attack(),
            (Node::Compressor(n), 4) => n.release(),
            (Node::StereoPanner(n), 0) => n.pan(),
            (Node::Delay(n), 0) => n.delay_time(),
            (Node::Panner(n), 0) => n.position_x(),
            (Node::Panner(n), 1) => n.position_y(),
            (Node::Panner(n), 2) => n.position_z(),
            (Node::Panner(n), 3) => n.orientation_x(),
            (Node::Panner(n), 4) => n.orientation_y(),
            (Node::Panner(n), 5) => n.orientation_z(),
            (Node::ConstantSource(n), 0) => n.offset(),
            _ => return None,
        })
    }
}

/// `$n` bound to the source node of `$node`, or an error.
macro_rules! source {
    ($node:expr, $n:ident => $body:expr) => {
        match $node {
            Node::Oscillator($n) => $body,
            Node::BufferSource($n) => $body,
            Node::ConstantSource($n) => $body,
            _ => return err("TypeError", "not a source node"),
        }
    };
}

/// One automation call of an AudioParam (`OPS` in runtime/js/audio.ts).
pub enum Automation<'a> {
    Value(f64),
    SetAt(f64, f64),
    Linear(f64, f64),
    Exponential(f64, f64),
    Target(f64, f64, f64),
    Curve(&'a [f32], f64, f64),
    Cancel(f64),
    Hold(f64),
}

impl Engine {
    fn id(&mut self) -> u32 {
        self.next += 1;
        self.next
    }

    fn insert(&mut self, ctx: u32, node: Node) -> u32 {
        let id = self.id();
        let entry = Entry { ctx, node, links: Vec::new(), incoming: Vec::new(), released: false, started: false, buffer_set: false, curves: Vec::new(), times: Vec::new() };
        self.nodes.insert(id, entry);
        id
    }

    // ---- contexts

    /// A running context: its id, and those of its destination and listener. `notify` asks, from another thread,
    /// for `take_ended`.
    pub fn create_context(&mut self, notify: output::Notify) -> [u32; 3] {
        let (context, renderer) = HostedAudioContext::new(output::sample_rate() as f32, output::CHANNELS);
        let voice = output::add(renderer, notify);
        let id = self.id();
        let destination = self.insert(id, Node::Destination(context.destination()));
        let listener = self.insert(id, Node::Listener(context.listener()));
        self.contexts.insert(id, Ctx { context, voice });
        [id, destination, listener]
    }

    pub fn time(&self, ctx: u32) -> f64 {
        output::sync();
        self.contexts.get(&ctx).map_or(0.0, |c| c.context.current_time())
    }

    pub fn set_paused(&mut self, ctx: u32, paused: bool) {
        if let Some(c) = self.contexts.get(&ctx) {
            c.voice.set_paused(paused);
        }
    }

    pub fn close(&mut self, ctx: u32) {
        if let Some(c) = self.contexts.remove(&ctx) {
            c.context.close();
            c.voice.close();
            self.nodes.retain(|_, n| n.ctx != ctx);
        }
    }

    pub fn reset(&mut self) {
        for id in self.media.keys().copied().collect::<Vec<_>>() {
            self.close_media(id);
        }
        self.speaker = None;
        for id in self.contexts.keys().copied().collect::<Vec<_>>() {
            self.close(id);
        }
        self.buffers.clear();
        self.ended.lock().unwrap().clear();
    }

    /// Pause every running context; their ids, for `set_paused(id, false)`.
    pub fn pause_all(&mut self) -> Vec<u32> {
        let ids: Vec<u32> = self.contexts.iter().filter(|(_, c)| !c.voice.paused()).map(|(&id, _)| id).collect();
        for &id in &ids {
            self.set_paused(id, true);
        }
        ids
    }

    /// Deliver what was rendered so far: the sources that ended.
    pub fn take_ended(&mut self) -> Vec<u32> {
        for c in self.contexts.values() {
            c.context.handle_events();
        }
        std::mem::take(&mut *self.ended.lock().unwrap())
    }

    // ---- nodes

    /// `size`: a delay's longest time, or the channels of a splitter or merger. `coefficients`: an IIR filter's
    /// feedforward and feedback.
    pub fn create_node(&mut self, ctx: u32, kind: u32, size: f64, coefficients: Option<(Vec<f64>, Vec<f64>)>) -> Res<u32> {
        let Some(&kind) = KINDS.get((kind as usize).wrapping_sub(1)) else { return err("TypeError", "unknown node") };
        // A page may go on building in a context it closed; nothing comes of it.
        let Some(Ctx { context: c, .. }) = self.contexts.get(&ctx) else { return Ok(self.id()) };
        let channels = || -> Res<usize> {
            if (1.0..=32.0).contains(&size) { Ok(size as usize) } else { err("IndexSizeError", format!("The number of channels provided ({size}) is outside the range [1, 32].")) }
        };
        let node = match kind {
            Kind::Gain => Node::Gain(c.create_gain()),
            Kind::Oscillator => Node::Oscillator(c.create_oscillator()),
            Kind::BufferSource => Node::BufferSource(c.create_buffer_source()),
            Kind::Biquad => Node::Biquad(c.create_biquad_filter()),
            Kind::Compressor => Node::Compressor(c.create_dynamics_compressor()),
            Kind::StereoPanner => Node::StereoPanner(c.create_stereo_panner()),
            Kind::Delay => {
                if !(size > 0.0 && size < 180.0) {
                    return err("NotSupportedError", format!("The max delay value provided ({size}) is outside the range (0, 180)."));
                }
                Node::Delay(c.create_delay(size))
            }
            Kind::Panner => Node::Panner(c.create_panner()),
            Kind::Convolver => Node::Convolver(c.create_convolver()),
            Kind::WaveShaper => Node::WaveShaper(c.create_wave_shaper()),
            Kind::Analyser => Node::Analyser(c.create_analyser()),
            Kind::ConstantSource => Node::ConstantSource(c.create_constant_source()),
            Kind::Iir => {
                let (forward, back) = coefficients.unwrap_or_default();
                for list in [&forward, &back] {
                    if list.is_empty() || list.len() > 20 {
                        return err("NotSupportedError", format!("The number of coefficients provided ({}) is outside the range [1, 20].", list.len()));
                    }
                    if list.iter().any(|v| !v.is_finite()) {
                        return err("TypeError", "The provided value is non-finite.");
                    }
                }
                if back[0] == 0.0 || forward.iter().all(|&v| v == 0.0) {
                    return err("InvalidStateError", "The first feedback coefficient, or every feedforward coefficient, is zero.");
                }
                Node::Iir(c.create_iir_filter(forward, back))
            }
            Kind::Splitter => Node::Splitter(c.create_channel_splitter(channels()?)),
            Kind::Merger => Node::Merger(c.create_channel_merger(channels()?)),
        };
        Ok(self.insert(ctx, node))
    }

    /// The page let go of a node. The graph plays it for as long as it sounds or something that does feeds it; the
    /// entry stays while a node the page still holds leads to it, which may yet be disconnected from it.
    pub fn release(&mut self, id: u32) {
        let Some(entry) = self.nodes.get_mut(&id) else { return };
        entry.released = true;
        self.drop_unused(vec![id]);
    }

    fn drop_unused(&mut self, mut ids: Vec<u32>) {
        while let Some(id) = ids.pop() {
            for id in self.unreachable(id) {
                for link in self.nodes.remove(&id).unwrap().links {
                    self.unlinked(id, link);
                    ids.push(link.to);
                }
            }
        }
    }

    /// `id` and everything that leads to it, if the page holds none of it. A feedback loop leads to itself.
    fn unreachable(&self, id: u32) -> Vec<u32> {
        let mut found = vec![id];
        let mut next = 0;
        while let Some(&id) = found.get(next) {
            let Some(entry) = self.nodes.get(&id).filter(|n| n.released) else { return Vec::new() };
            for from in &entry.incoming {
                if !found.contains(from) {
                    found.push(*from);
                }
            }
            next += 1;
        }
        found
    }

    /// A link of `from` is gone.
    fn unlinked(&mut self, from: u32, link: Link) {
        if let Some(to) = self.nodes.get_mut(&link.to) {
            let i = to.incoming.iter().position(|&id| id == from).expect("both ends know a link");
            to.incoming.swap_remove(i);
        }
    }

    #[cfg(test)]
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    // ---- connections

    fn target(&self, link: Link) -> Res<&dyn AudioNode> {
        let to = self.nodes.get(&link.to).ok_or("InvalidAccessError - The destination belongs to a closed context.")?;
        match link.param {
            Some(i) => to.node.param(i).map(|p| p as &dyn AudioNode),
            None => to.node.audio_node(),
        }
        .ok_or_else(|| "TypeError - no such input".into())
    }

    pub fn connect(&mut self, from: u32, output: usize, to: u32, input: usize, param: Option<usize>) -> Res {
        let link = Link { output, to, input, param };
        let Some(entry) = self.nodes.get(&from) else { return Ok(()) };
        let target = self.target(link)?;
        if self.nodes[&to].ctx != entry.ctx {
            return err("InvalidAccessError", "The destination belongs to a different audio context.");
        }
        let Some(source) = entry.node.audio_node() else { return Ok(()) };
        if output >= source.number_of_outputs() {
            return err("IndexSizeError", format!("output index ({output}) exceeds number of outputs ({}).", source.number_of_outputs()));
        }
        if input >= target.number_of_inputs() {
            return err("IndexSizeError", format!("input index ({input}) exceeds number of inputs ({}).", target.number_of_inputs()));
        }
        if !entry.links.contains(&link) {
            source.connect_from_output_to_input(target, output, input);
            self.nodes.get_mut(&from).unwrap().links.push(link);
            self.nodes.get_mut(&to).unwrap().incoming.push(from);
        }
        Ok(())
    }

    /// Undo the connections of `from` that match every part given.
    pub fn disconnect(&mut self, from: u32, output: Option<usize>, to: Option<(u32, Option<usize>)>, input: Option<usize>) -> Res {
        let Some(entry) = self.nodes.get(&from) else { return Ok(()) };
        let Some(source) = entry.node.audio_node() else { return Ok(()) };
        if output.is_some_and(|o| o >= source.number_of_outputs()) {
            return err("IndexSizeError", "The output provided is outside the range of outputs.");
        }
        let gone = |l: &Link| output.is_none_or(|o| o == l.output) && to.is_none_or(|(id, param)| (id, param) == (l.to, l.param)) && input.is_none_or(|i| i == l.input);
        let (gone, kept): (Vec<Link>, Vec<Link>) = entry.links.iter().partition(|l| gone(l));
        if gone.is_empty() && to.is_some() {
            return err("InvalidAccessError", "The given destination is not connected.");
        }
        for &link in &gone {
            source.disconnect_dest_from_output_to_input(self.target(link)?, link.output, link.input);
        }
        self.nodes.get_mut(&from).unwrap().links = kept;
        for &link in &gone {
            self.unlinked(from, link);
        }
        self.drop_unused(gone.iter().map(|link| link.to).collect());
        Ok(())
    }

    // ---- params

    pub fn param_value(&mut self, node: u32, param: usize) -> f64 {
        output::sync();
        self.nodes.get(&node).and_then(|n| n.node.param(param)).map_or(0.0, |p| p.value() as f64)
    }

    pub fn param_rate(&mut self, node: u32, param: usize, k_rate: bool) -> Res {
        let Some(entry) = self.nodes.get(&node) else { return Ok(()) };
        let fixed = matches!(entry.node, Node::BufferSource(_) | Node::Compressor(_));
        let Some(p) = entry.node.param(param) else { return Ok(()) };
        let rate = if k_rate { AutomationRate::K } else { AutomationRate::A };
        if p.automation_rate() != rate {
            if fixed {
                return err("InvalidStateError", "automationRate cannot be changed for this AudioParam.");
            }
            p.set_automation_rate(rate);
        }
        Ok(())
    }

    pub fn automate(&mut self, node: u32, param: usize, op: Automation) -> Res {
        output::sync();
        let Some(entry) = self.nodes.get_mut(&node) else { return Ok(()) };
        let now = self.contexts.get(&entry.ctx).map_or(0.0, |c| c.context.current_time());
        let Some(p) = entry.node.param(param) else { return Ok(()) };
        let covered = |curves: &[(usize, f64, f64)], t: f64| -> Res {
            if curves.iter().any(|&(i, from, to)| i == param && t > from && t < to) {
                return err("NotSupportedError", format!("The event at time {t} overlaps a value curve."));
            }
            Ok(())
        };
        entry.curves.retain(|c| c.2 > now);
        let at = match op {
            Automation::Value(v) => {
                finite(v)?;
                covered(&entry.curves, now)?;
                p.set_value(v as f32);
                return Ok(());
            }
            Automation::SetAt(v, t) => {
                (finite(v)?, time(t)?);
                covered(&entry.curves, t)?;
                p.set_value_at_time(v as f32, t);
                t
            }
            Automation::Linear(v, t) => {
                (finite(v)?, time(t)?);
                covered(&entry.curves, t)?;
                p.linear_ramp_to_value_at_time(v as f32, t);
                t
            }
            Automation::Exponential(v, t) => {
                (finite(v)?, time(t)?);
                if v as f32 == 0.0 {
                    return err("RangeError", "The float target value provided (0) should not be zero.");
                }
                covered(&entry.curves, t)?;
                p.exponential_ramp_to_value_at_time(v as f32, t);
                t
            }
            Automation::Target(v, t, tau) => {
                (finite(v)?, time(t)?, time(tau)?);
                covered(&entry.curves, t)?;
                p.set_target_at_time(v as f32, t, tau);
                t
            }
            Automation::Curve(values, t, duration) => {
                (time(t)?, finite(duration)?);
                if duration <= 0.0 {
                    return err("RangeError", format!("The duration provided ({duration}) must be positive."));
                }
                if values.len() < 2 {
                    return err("InvalidStateError", format!("The curve length provided ({}) is less than the minimum bound (2).", values.len()));
                }
                if values.iter().any(|v| !v.is_finite()) {
                    return err("TypeError", "The provided float value is non-finite.");
                }
                let end = t + duration;
                let clash = entry.times.iter().any(|&(i, e)| i == param && e > t && e < end)
                    || entry.curves.iter().any(|&(i, from, to)| i == param && t < to && end > from);
                if clash {
                    return err("NotSupportedError", "The curve overlaps another event.");
                }
                p.set_value_curve_at_time(values, t, duration);
                entry.curves.push((param, t, end));
                return Ok(());
            }
            Automation::Cancel(t) => {
                p.cancel_scheduled_values(time(t)?);
                entry.times.retain(|&(i, e)| i != param || e < t);
                entry.curves.retain(|&(i, _, to)| i != param || to < t);
                return Ok(());
            }
            Automation::Hold(t) => {
                p.cancel_and_hold_at_time(time(t)?);
                entry.times.retain(|&(i, e)| i != param || e < t);
                for c in entry.curves.iter_mut().filter(|c| c.0 == param) {
                    c.2 = c.2.min(t);
                }
                return Ok(());
            }
        };
        // Only events still ahead can meet a curve; the list stays as long as the page's look-ahead.
        entry.times.retain(|e| e.1 > now);
        if at > now {
            entry.times.push((param, at));
        }
        Ok(())
    }

    // ---- sources

    pub fn start(&mut self, id: u32, when: f64, offset: Option<f64>, duration: Option<f64>) -> Res {
        time(when)?;
        for v in [offset, duration].into_iter().flatten() {
            time(v)?;
        }
        let ended = self.ended.clone();
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        let Some(ctx) = self.contexts.get(&entry.ctx) else { return Ok(()) };
        if entry.started {
            return err("InvalidStateError", "cannot call start more than once.");
        }
        // Before the command, so that time stands where the page saw it. The handler goes with the node, so a source
        // that leaves the graph without having played does not count on.
        let playing = ctx.voice.started();
        source!(&mut entry.node, n => n.set_onended(move |_| {
            drop(playing);
            ended.lock().unwrap().push(id);
        }));
        entry.started = true;
        match &mut entry.node {
            Node::BufferSource(n) => match duration {
                Some(d) => n.start_at_with_offset_and_duration(when, offset.unwrap_or(0.0), d),
                None => n.start_at_with_offset(when, offset.unwrap_or(0.0)),
            },
            node => source!(node, n => n.start_at(when)),
        }
        Ok(())
    }

    pub fn stop(&mut self, id: u32, when: f64) -> Res {
        time(when)?;
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        if !entry.started {
            return err("InvalidStateError", "cannot call stop without calling start first.");
        }
        source!(&mut entry.node, n => n.stop_at(when));
        Ok(())
    }

    // ---- attributes

    pub fn set_number(&mut self, id: u32, name: &str, v: f64) -> Res {
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        if name == "channelCount" {
            return channel_count(&entry.node, v);
        }
        finite(v)?;
        let positive = |v: f64| if v < 0.0 { err("RangeError", format!("The {name} provided ({v}) is negative.")) } else { Ok(v) };
        match (&mut entry.node, name) {
            (Node::BufferSource(n), "loop") => n.set_loop(v != 0.0),
            (Node::BufferSource(n), "loopStart") => n.set_loop_start(v),
            (Node::BufferSource(n), "loopEnd") => n.set_loop_end(v),
            (Node::Panner(n), "refDistance") => n.set_ref_distance(positive(v)?),
            (Node::Panner(n), "maxDistance") => {
                if v <= 0.0 {
                    return err("RangeError", format!("The maxDistance provided ({v}) must be positive."));
                }
                n.set_max_distance(v);
            }
            (Node::Panner(n), "rolloffFactor") => n.set_rolloff_factor(positive(v)?),
            (Node::Panner(n), "coneInnerAngle") => n.set_cone_inner_angle(v),
            (Node::Panner(n), "coneOuterAngle") => n.set_cone_outer_angle(v),
            (Node::Panner(n), "coneOuterGain") => {
                if !(0.0..=1.0).contains(&v) {
                    return err("InvalidStateError", format!("The coneOuterGain provided ({v}) is outside the range [0, 1]."));
                }
                n.set_cone_outer_gain(v);
            }
            (Node::Convolver(n), "normalize") => n.set_normalize(v != 0.0),
            (Node::Analyser(n), "fftSize") => {
                let size = v as usize;
                if !(32..=32768).contains(&size) || !size.is_power_of_two() {
                    return err("IndexSizeError", format!("The value provided ({v}) is not a power of two in the range [32, 32768]."));
                }
                n.set_fft_size(size);
            }
            (Node::Analyser(n), "smoothingTimeConstant") => {
                if !(0.0..=1.0).contains(&v) {
                    return err("IndexSizeError", format!("The smoothing value provided ({v}) is outside the range [0, 1]."));
                }
                n.set_smoothing_time_constant(v);
            }
            (Node::Analyser(n), "minDecibels") => {
                if v >= n.max_decibels() {
                    return err("IndexSizeError", "minDecibels must be less than maxDecibels.");
                }
                n.set_min_decibels(v);
            }
            (Node::Analyser(n), "maxDecibels") => {
                if v <= n.min_decibels() {
                    return err("IndexSizeError", "maxDecibels must be greater than minDecibels.");
                }
                n.set_max_decibels(v);
            }
            _ => return err("TypeError", format!("no attribute {name}")),
        }
        Ok(())
    }

    /// An enumerated attribute; `value` is one of its names, checked by the page's side.
    pub fn set_name(&mut self, id: u32, name: &str, value: &str) -> Res {
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        match (&mut entry.node, name, value) {
            (node, "channelCountMode", _) => return count_mode(node, value),
            (node, "channelInterpretation", _) => return interpretation(node, value),
            (Node::Oscillator(n), "type", _) => n.set_type(match value {
                "square" => OscillatorType::Square,
                "sawtooth" => OscillatorType::Sawtooth,
                "triangle" => OscillatorType::Triangle,
                _ => OscillatorType::Sine,
            }),
            (Node::Biquad(n), "type", _) => n.set_type(match value {
                "highpass" => BiquadFilterType::Highpass,
                "bandpass" => BiquadFilterType::Bandpass,
                "lowshelf" => BiquadFilterType::Lowshelf,
                "highshelf" => BiquadFilterType::Highshelf,
                "peaking" => BiquadFilterType::Peaking,
                "notch" => BiquadFilterType::Notch,
                "allpass" => BiquadFilterType::Allpass,
                _ => BiquadFilterType::Lowpass,
            }),
            (Node::Panner(n), "panningModel", _) => n.set_panning_model(match value {
                "HRTF" => PanningModelType::HRTF,
                _ => PanningModelType::EqualPower,
            }),
            (Node::Panner(n), "distanceModel", _) => n.set_distance_model(match value {
                "linear" => DistanceModelType::Linear,
                "exponential" => DistanceModelType::Exponential,
                _ => DistanceModelType::Inverse,
            }),
            (Node::WaveShaper(n), "oversample", _) => n.set_oversample(match value {
                "2x" => OverSampleType::X2,
                "4x" => OverSampleType::X4,
                _ => OverSampleType::None,
            }),
            _ => return err("TypeError", format!("no attribute {name}")),
        }
        Ok(())
    }

    pub fn set_wave(&mut self, id: u32, real: Vec<f32>, imag: Vec<f32>, disable_normalization: bool) -> Res {
        if real.len() != imag.len() || !(2..=8192).contains(&real.len()) {
            return err("IndexSizeError", "The wave needs 2 to 8192 real and as many imaginary components.");
        }
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        let Some(ctx) = self.contexts.get(&entry.ctx) else { return Ok(()) };
        if let Node::Oscillator(n) = &mut entry.node {
            n.set_periodic_wave(PeriodicWave::new(&ctx.context, PeriodicWaveOptions { real: Some(real), imag: Some(imag), disable_normalization }));
        }
        Ok(())
    }

    pub fn set_curve(&mut self, id: u32, curve: Option<Vec<f32>>) -> Res {
        if let Some(curve) = &curve
            && curve.len() < 2
        {
            return err("InvalidStateError", format!("The curve length provided ({}) is less than the minimum bound (2).", curve.len()));
        }
        if let Some(Entry { node: Node::WaveShaper(n), .. }) = self.nodes.get_mut(&id) {
            n.set_curve(curve);
        }
        Ok(())
    }

    pub fn reduction(&self, id: u32) -> f64 {
        match self.nodes.get(&id).map(|n| &n.node) {
            Some(Node::Compressor(n)) => n.reduction() as f64,
            _ => 0.0,
        }
    }

    pub fn frequency_response(&self, id: u32, hz: &[f32], mag: &mut [f32], phase: &mut [f32]) -> Res {
        if mag.len() != hz.len() || phase.len() != hz.len() {
            return err("InvalidAccessError", "The lengths of the arrays do not match.");
        }
        match self.nodes.get(&id).map(|n| &n.node) {
            Some(Node::Biquad(n)) => n.get_frequency_response(hz, mag, phase),
            Some(Node::Iir(n)) => n.get_frequency_response(hz, mag, phase),
            _ => {}
        }
        Ok(())
    }

    pub fn analyse_floats(&mut self, id: u32, frequency: bool, out: &mut [f32]) {
        output::sync();
        if let Some(Entry { node: Node::Analyser(n), .. }) = self.nodes.get_mut(&id) {
            if frequency { n.get_float_frequency_data(out) } else { n.get_float_time_domain_data(out) }
        }
    }

    pub fn analyse_bytes(&mut self, id: u32, frequency: bool, out: &mut [u8]) {
        output::sync();
        if let Some(Entry { node: Node::Analyser(n), .. }) = self.nodes.get_mut(&id) {
            if frequency { n.get_byte_frequency_data(out) } else { n.get_byte_time_domain_data(out) }
        }
    }

    // ---- media elements

    /// `tell` makes what brings an element's events to the page, from its number.
    pub fn create_media(&mut self, tell: impl FnOnce(u32) -> Tell) -> u32 {
        let id = self.id();
        let media = Media { element: Element::new(tell(id)), node: 0, file: 0, channels: 1, speed: 1.0, from: 0.0, playing: false, sound: None };
        self.media.insert(id, media);
        id
    }

    /// The page let go of an element, or its file. What it played stops.
    pub fn close_media(&mut self, id: u32) {
        let Some(media) = self.media.remove(&id) else { return };
        media.element.leave();
        media::close(&media.element);
        if self.nodes.get(&media.node).is_some_and(|n| self.speaker.is_some_and(|(ctx, _)| ctx == n.ctx)) {
            self.release(media.node);
        }
    }

    /// The element has no file from now on. The number of the next one.
    pub fn empty_media(&mut self, id: u32) -> u32 {
        self.play_media(id, false);
        let Some(media) = self.media.get_mut(&id) else { return 0 };
        media::close(&media.element);
        (media.from, media.playing) = (0.0, false);
        media.element.next_turn();
        media.file += 1;
        media.file
    }

    /// Whether the file of this number is still the one it is to have.
    pub fn wants_media(&self, id: u32, number: u32) -> bool {
        self.media.get(&id).is_some_and(|m| m.file == number)
    }

    /// Give it the file of this number. False: it is to have another by now.
    pub fn open_media(&mut self, id: u32, number: u32, file: Reader) -> bool {
        let Some(media) = self.media.get_mut(&id).filter(|m| m.file == number) else { return false };
        let (id, channels) = (media.node, std::mem::replace(&mut media.channels, file.channels));
        let element = media.element.clone();
        // (Another speed since the page asked for it began another turn.)
        media::open(&element, file, element.turn(), media.speed);
        // A node has the channels it was made with. The one that takes its place has its connections.
        if channels != media.channels
            && let Some(entry) = self.nodes.get(&id)
            && let Some(ctx) = self.contexts.get(&entry.ctx)
        {
            let node = element.node(&ctx.context, media.channels);
            for &link in &entry.links {
                if let Ok(to) = self.target(link) {
                    node.connect_from_output_to_input(to, link.output, link.input);
                }
            }
            self.nodes.get_mut(&id).unwrap().node = Node::Media(node);
        }
        true
    }

    /// The node of an element in a context, for the page to connect.
    pub fn media_node(&mut self, id: u32, ctx: u32) -> u32 {
        let Some(media) = self.media.get(&id) else { return self.id() };
        // (A page may go on building in a context it closed.)
        let Some(context) = self.contexts.get(&ctx) else { return self.id() };
        media.element.leave();
        let node = Node::Media(media.element.node(&context.context, media.channels));
        let (old, playing) = (media.node, media.playing);
        let node = self.insert(ctx, node);
        self.media.get_mut(&id).unwrap().node = node;
        if old != 0 {
            self.release(old);
        }
        if playing {
            self.play_media(id, true);
        }
        node
    }

    /// Have an element that no graph has play on its own. `notify` is for the context that this may take.
    pub fn speak(&mut self, id: u32, notify: impl FnOnce() -> output::Notify) {
        if self.media.get(&id).is_none_or(|m| m.node != 0) {
            return;
        }
        let (ctx, destination) = self.speaker.unwrap_or_else(|| {
            let [ctx, destination, _] = self.create_context(notify());
            (ctx, destination)
        });
        self.speaker = Some((ctx, destination));
        let node = self.media_node(id, ctx);
        self.connect(node, 0, destination, 0, None).expect("a node of this context");
    }

    pub fn play_media(&mut self, id: u32, playing: bool) {
        let Some(media) = self.media.get_mut(&id) else { return };
        media.playing = playing;
        let on = playing && media.speed > 0.0;
        media.sound = on.then(|| self.nodes.get(&media.node).and_then(|n| self.contexts.get(&n.ctx)).map(|c| c.voice.started())).flatten();
        media.element.play(on);
    }

    pub fn set_media_volume(&mut self, id: u32, volume: f64) {
        if let Some(media) = self.media.get(&id) {
            media.element.set_volume(volume as f32);
        }
    }

    pub fn set_media_loop(&mut self, id: u32, looping: bool) {
        if let Some(media) = self.media.get(&id) {
            media.element.set_looping(looping);
        }
    }

    pub fn set_media_speed(&mut self, id: u32, speed: f64) {
        let time = self.media_time(id);
        let Some(media) = self.media.get_mut(&id) else { return };
        let old = std::mem::replace(&mut media.speed, speed);
        if speed > 0.0 && speed != old {
            self.seek_media(id, time);
        }
        let playing = self.media[&id].playing;
        self.play_media(id, playing);
    }

    pub fn seek_media(&mut self, id: u32, time: f64) {
        let Some(media) = self.media.get_mut(&id) else { return };
        media.from = time;
        media::go(&media.element, media.element.next_turn(), time, media.speed);
    }

    /// Seconds into its file.
    pub fn media_time(&self, id: u32) -> f64 {
        self.media.get(&id).map_or(0.0, |m| m.element.position().unwrap_or(m.from))
    }

    /// The turn an element is at: what is said of another is past.
    pub fn media_turn(&self, id: u32) -> u32 {
        self.media.get(&id).map_or(0, |m| m.element.turn())
    }

    // ---- buffers

    /// Store an AudioBuffer's content: under `id`, or a new id when `id` is 0. Nodes that hold the previous content
    /// keep it.
    pub fn store_buffer(&mut self, id: u32, buffer: AudioBuffer) -> u32 {
        let id = if id == 0 { self.id() } else { id };
        self.buffers.insert(id, buffer);
        id
    }

    pub fn buffer(&self, id: u32) -> Option<&AudioBuffer> {
        self.buffers.get(&id)
    }

    pub fn release_buffer(&mut self, id: u32) {
        self.buffers.remove(&id);
    }

    /// Give a buffer source or a convolver the content stored under `buffer` (0: none).
    pub fn set_buffer(&mut self, id: u32, buffer: u32) -> Res {
        let content = self.buffers.get(&buffer).cloned();
        let Some(entry) = self.nodes.get_mut(&id) else { return Ok(()) };
        match (&mut entry.node, content) {
            (Node::BufferSource(n), Some(b)) => {
                if std::mem::replace(&mut entry.buffer_set, true) {
                    return err("InvalidStateError", "The buffer was set before.");
                }
                n.set_buffer(b);
            }
            (Node::BufferSource(n), None) => {
                if entry.buffer_set {
                    n.clear_buffer();
                }
            }
            (Node::Convolver(n), Some(b)) => {
                if b.sample_rate() != output::sample_rate() as f32 || !matches!(b.number_of_channels(), 1 | 2 | 4) {
                    return err("NotSupportedError", format!("The buffer ({} channels at {} Hz) must have 1, 2 or 4 channels at the context's rate.", b.number_of_channels(), b.sample_rate()));
                }
                n.set_buffer(b);
            }
            (Node::Convolver(n), None) => n.clear_buffer(),
            _ => {}
        }
        Ok(())
    }
}

/// The nodes whose processing is defined for at most two channels.
fn stereo_only(node: &Node) -> bool {
    matches!(node, Node::Compressor(_) | Node::StereoPanner(_) | Node::Panner(_) | Node::Convolver(_))
}

fn channel_count(node: &Node, v: f64) -> Res {
    let Some(n) = node.audio_node() else { return Ok(()) };
    let count = v as usize;
    if !(1..=32).contains(&count) {
        return err("NotSupportedError", format!("The channel count provided ({v}) is outside the range [1, 32]."));
    }
    if count == n.channel_count() {
        return Ok(());
    }
    match node {
        Node::Destination(_) if count > output::CHANNELS => return err("IndexSizeError", format!("The channel count provided ({v}) is outside the range [1, {}].", output::CHANNELS)),
        Node::Splitter(_) | Node::Merger(_) => return err("InvalidStateError", "channelCount cannot be changed."),
        node if stereo_only(node) && count > 2 => return err("NotSupportedError", format!("The channelCount provided ({v}) is greater than the maximum allowed value (2).")),
        _ => {}
    }
    n.set_channel_count(count);
    Ok(())
}

fn count_mode(node: &Node, value: &str) -> Res {
    let Some(n) = node.audio_node() else { return Ok(()) };
    let mode = match value {
        "clamped-max" => ChannelCountMode::ClampedMax,
        "explicit" => ChannelCountMode::Explicit,
        _ => ChannelCountMode::Max,
    };
    if mode == n.channel_count_mode() {
        return Ok(());
    }
    if matches!(node, Node::Splitter(_) | Node::Merger(_)) {
        return err("InvalidStateError", "channelCountMode cannot be changed from 'explicit'.");
    }
    if stereo_only(node) && mode == ChannelCountMode::Max {
        return err("NotSupportedError", "The provided value 'max' is not allowed.");
    }
    n.set_channel_count_mode(mode);
    Ok(())
}

fn interpretation(node: &Node, value: &str) -> Res {
    let Some(n) = node.audio_node() else { return Ok(()) };
    let v = if value == "discrete" { ChannelInterpretation::Discrete } else { ChannelInterpretation::Speakers };
    if v == n.channel_interpretation() {
        return Ok(());
    }
    if matches!(node, Node::Splitter(_)) {
        return err("InvalidStateError", "channelInterpretation cannot be changed from 'discrete'.");
    }
    n.set_channel_interpretation(v);
    Ok(())
}

//! An audio context whose host owns the output.
//!
//! The other contexts own a device stream, and the stream owns the audio graph: when the device goes, so does the
//! graph, and whatever waits for the render thread waits for ever. Here the graph belongs to a [`HostRenderer`] that
//! the host keeps and pulls from any thread, at any time, into any device or none.

use std::sync::atomic::{AtomicU64, AtomicU8};
use std::sync::{Arc, Mutex};

use crate::context::{AudioContextState, AudioNodeId, BaseAudioContext, ConcreteBaseAudioContext};
use crate::events::EventLoop;
use crate::message::ControlMessage;
use crate::render::graph::Graph;
use crate::render::{GarbageConsumer, RenderThread};
use crate::stats::AudioStats;
use crate::{assert_valid_number_of_channels, assert_valid_sample_rate, RENDER_QUANTUM_SIZE};

/// The control side of a context that renders only when its [`HostRenderer`] is pulled.
///
/// No call on it, or on its nodes, waits for the renderer.
pub struct HostedAudioContext {
    base: ConcreteBaseAudioContext,
    event_loop: EventLoop,
    garbage: Mutex<GarbageConsumer>,
    removed: Mutex<RemovedNodes>,
}

/// The ids of nodes that left the graph. One may go to a new node only once the events of the old node are
/// delivered, or they would reach the new node's handlers.
struct RemovedNodes {
    from_graph: llq::Consumer<AudioNodeId>,
    reusable: llq::Producer<AudioNodeId>,
}

impl std::fmt::Debug for HostedAudioContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostedAudioContext")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

impl BaseAudioContext for HostedAudioContext {
    fn base(&self) -> &ConcreteBaseAudioContext {
        &self.base
    }
}

/// The render side of a [`HostedAudioContext`]: the audio graph and its clock.
#[derive(Debug)]
pub struct HostRenderer {
    render: RenderThread,
    /// the removed nodes `has_events` spoke of
    reported: u64,
}

impl HostedAudioContext {
    /// Creates a running context at time 0 and its renderer.
    ///
    /// # Panics
    ///
    /// Panics when the sample rate or the number of channels is out of range.
    #[must_use]
    pub fn new(sample_rate: f32, number_of_channels: usize) -> (Self, HostRenderer) {
        assert_valid_sample_rate(sample_rate);
        assert_valid_number_of_channels(number_of_channels);

        // The renderer may not be pulled for as long as there is no device, so neither side bounds the other: a
        // bounded channel would block the control thread here, and lose `ended` events there.
        let (ctrl_msg_send, ctrl_msg_recv) = crossbeam_channel::unbounded();
        let (event_send, event_recv) = crossbeam_channel::unbounded();
        let event_loop = EventLoop::new(event_recv);

        let state = Arc::new(AtomicU8::new(AudioContextState::Running as u8));
        let frames_played = Arc::new(AtomicU64::new(0));

        let mut render = RenderThread::new(
            sample_rate,
            number_of_channels,
            ctrl_msg_recv,
            Arc::clone(&state),
            Arc::clone(&frames_played),
            AudioStats::new(),
            event_send.clone(),
        );
        let garbage = Mutex::new(render.garbage_consumer());

        let (node_id_producer, from_graph) = llq::Queue::new().split();
        let (reusable, node_id_consumer) = llq::Queue::new().split();
        let graph = Graph::new(node_id_producer);
        // The receiver is alive in `render`.
        let _ = ctrl_msg_send.send(ControlMessage::Startup { graph });

        let base = ConcreteBaseAudioContext::new(
            sample_rate,
            number_of_channels,
            state,
            frames_played,
            ctrl_msg_send,
            event_send,
            event_loop.clone(),
            false,
            node_id_consumer,
        );

        let context = Self {
            base,
            event_loop,
            garbage,
            removed: Mutex::new(RemovedNodes {
                from_graph,
                reusable,
            }),
        };
        let renderer = HostRenderer {
            render,
            reported: 0,
        };
        (context, renderer)
    }

    /// Runs the handlers of the events rendered so far on this thread, and frees what the renderer is done with.
    pub fn handle_events(&self) {
        // A node's id comes after its events, so the events of these are all in the queue by now.
        let mut removed = Vec::new();
        let mut nodes = self.removed.lock().unwrap();
        while let Some(id) = nodes.from_graph.pop() {
            removed.push(id);
        }
        drop(nodes); // release Mutex while running callbacks
        self.event_loop.handle_pending_events();
        for id in removed {
            self.event_loop.clear_node_handlers(*id);
            self.removed.lock().unwrap().reusable.push(id);
        }
        while self.garbage.lock().unwrap().pop().is_some() {}
    }

    /// Ends the context: later changes to its nodes do nothing. The host drops the renderer.
    pub fn close(&self) {
        self.base.set_state(AudioContextState::Closed);
    }
}

impl HostRenderer {
    /// Applies the changes made so far and renders interleaved frames into `output`, advancing the context's time.
    pub fn render(&mut self, output: &mut [f32]) {
        self.render.render(output);
    }

    /// Applies the changes made so far and advances the context's time by whole render quanta without rendering, for
    /// a host that has its output off while nothing sounds. Returns the frames advanced, at most `frames`.
    pub fn skip(&mut self, frames: u64) -> u64 {
        let whole = frames - frames % RENDER_QUANTUM_SIZE as u64;
        self.render.skip(whole);
        whole
    }

    /// Whether there is something new for [`HostedAudioContext::handle_events`].
    #[must_use]
    pub fn has_events(&mut self) -> bool {
        let removed = self.render.removed_nodes();
        let new = std::mem::replace(&mut self.reported, removed) != removed;
        new || self.render.has_events()
    }
}

impl Drop for HostedAudioContext {
    fn drop(&mut self) {
        // Handlers may hold nodes, and nodes hold the context.
        self.event_loop.clear_handlers();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node::{AudioNode, AudioScheduledSourceNode, DelayNode, GainNode};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tone(context: &HostedAudioContext) -> crate::node::ConstantSourceNode {
        let mut source = context.create_constant_source();
        source.connect(&context.destination());
        source.start();
        source
    }

    #[test]
    fn control_calls_never_wait_for_the_renderer() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 2);
        // Far more changes than any bounded queue, with nothing pulling.
        let nodes: Vec<_> = (0..2000).map(|_| tone(&context)).collect();
        assert_eq!(context.current_time(), 0.);

        let mut out = [0.; 2 * RENDER_QUANTUM_SIZE];
        renderer.render(&mut out);
        assert_eq!(out, [2000.; 2 * RENDER_QUANTUM_SIZE]);
        drop(nodes);
    }

    #[test]
    fn graph_outlives_the_output_that_pulls_it() {
        let (context, renderer) = HostedAudioContext::new(48_000., 2);
        let _tone = tone(&context);
        let renderer = Arc::new(Mutex::new(renderer));

        for _ in 0..3 {
            // An output on a thread of its own that goes without a word.
            let output = Arc::clone(&renderer);
            let last = std::thread::spawn(move || {
                let mut out = [0.; 2 * RENDER_QUANTUM_SIZE];
                output.lock().unwrap().render(&mut out);
                out[0]
            });
            assert_eq!(last.join().unwrap(), 1.);
        }
        assert_eq!(context.current_time(), 3. * 128. / 48_000.);
    }

    #[test]
    fn skip_moves_time_and_applies_changes() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        assert_eq!(renderer.skip(48_000 + 100), 48_000);
        assert_eq!(context.current_time(), 1.);

        // A ramp the skipped time covered has its end value.
        let mut source = context.create_constant_source();
        source.offset().set_value_at_time(0., 1.);
        source.offset().linear_ramp_to_value_at_time(0.5, 1.5);
        source.connect(&context.destination());
        source.start();
        renderer.skip(48_000);
        let mut out = [0.; RENDER_QUANTUM_SIZE];
        renderer.render(&mut out);
        assert_eq!(out, [0.5; RENDER_QUANTUM_SIZE]);
    }

    #[test]
    fn every_ended_event_arrives_on_the_calling_thread() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let ended = Arc::new(AtomicUsize::new(0));
        let here = std::thread::current().id();
        for _ in 0..1000 {
            let mut source = tone(&context);
            let ended = Arc::clone(&ended);
            source.set_onended(move |_| {
                assert_eq!(std::thread::current().id(), here);
                ended.fetch_add(1, Ordering::Relaxed);
            });
            source.stop_at(0.001);
        }
        let mut out = [0.; 4 * RENDER_QUANTUM_SIZE];
        renderer.render(&mut out);
        assert!(renderer.has_events());
        assert_eq!(ended.load(Ordering::Relaxed), 0);
        context.handle_events();
        assert_eq!(ended.load(Ordering::Relaxed), 1000);
    }

    #[test]
    fn a_node_never_gets_the_events_of_another() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let mut out = [0.; RENDER_QUANTUM_SIZE];
        let ended = Arc::new(Mutex::new(Vec::new()));
        // Each round removes the nodes of the one before, whose events nobody has delivered yet.
        for i in 0..100 {
            let mut source = tone(&context);
            let ended = Arc::clone(&ended);
            source.set_onended(move |_| ended.lock().unwrap().push(i));
            source.stop();
            drop(source);
            renderer.render(&mut out);
        }
        context.handle_events();
        assert_eq!(*ended.lock().unwrap(), (0..100).collect::<Vec<_>>());

        // Delivered: the ids go round again.
        let before = context.create_gain().registration().id();
        drop(tone(&context));
        for _ in 0..100 {
            drop(context.create_gain());
            renderer.render(&mut out);
            context.handle_events();
        }
        assert!(context.create_gain().registration().id().0 <= before.0.max(210));
    }

    #[test]
    fn a_node_that_never_plays_leaves_no_handler() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let held = Arc::new(());
        let mut source = context.create_constant_source();
        source.start_at(1000.);
        let inside = Arc::clone(&held);
        source.set_onended(move |_| drop(inside));
        drop(source);
        let mut out = [0.; 2 * RENDER_QUANTUM_SIZE];
        renderer.render(&mut out);
        assert!(renderer.has_events());
        context.handle_events();
        assert!(!renderer.has_events());
        assert_eq!(Arc::strong_count(&held), 1);
    }

    /// Renders for a second and returns the loudest sample.
    fn second(renderer: &mut HostRenderer) -> f32 {
        let mut out = [0.; 48_000 / RENDER_QUANTUM_SIZE * RENDER_QUANTUM_SIZE];
        renderer.render(&mut out);
        out.iter().fold(0., |max, v| v.abs().max(max))
    }

    /// A gain and a delay that feed each other, and the delay the destination.
    fn echo(context: &HostedAudioContext, feedback: f32) -> (GainNode, DelayNode) {
        let gain = context.create_gain();
        gain.gain().set_value(feedback);
        let delay = context.create_delay(1.);
        delay.delay_time().set_value(0.25);
        gain.connect(&delay);
        delay.connect(&gain);
        delay.connect(&context.destination());
        (gain, delay)
    }

    #[test]
    fn a_feedback_loop_goes_when_it_has_died_away() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let (gain, delay) = echo(&context, 0.01);
        let mut source = tone(&context);
        source.disconnect();
        source.connect(&gain);
        source.stop_at(0.1);
        drop((source, gain, delay));
        assert!(second(&mut renderer) > 0.005, "the echo is cut off");
        let before = renderer.render.removed_nodes();
        for _ in 0..6 {
            second(&mut renderer);
        }
        // Both halves of the delay, the gain, and a param of each
        assert_eq!(renderer.render.removed_nodes() - before, 5);
    }

    #[test]
    fn a_feedback_loop_stays_while_something_can_feed_it() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let (gain, delay) = echo(&context, 0.01);
        let input = context.create_gain();
        input.connect(&gain);
        drop((gain, delay));
        for _ in 0..3 {
            assert_eq!(second(&mut renderer), 0.);
        }
        let source = tone(&context);
        source.disconnect();
        source.connect(&input);
        assert!(second(&mut renderer) > 0.005, "the loop is gone");
    }

    #[test]
    fn nothing_of_a_loop_sticks_to_the_nodes_that_get_its_ids() {
        for dropped in 0..2 {
            let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
            drop(echo(&context, 0.));
            let mut out = [0.; RENDER_QUANTUM_SIZE];
            while renderer.render.removed_nodes() == 0 {
                renderer.render(&mut out);
            }
            context.handle_events();
            let mut gains: Vec<_> = (0..8)
                .map(|_| {
                    let gain = context.create_gain();
                    gain.connect(&context.destination());
                    Some(gain)
                })
                .collect();
            renderer.render(&mut out);
            renderer.render(&mut out);
            let before = renderer.render.removed_nodes();
            for gain in gains.iter_mut().skip(dropped).step_by(2) {
                *gain = None;
            }
            second(&mut renderer);
            // Four gains, and the param of each
            assert_eq!(renderer.render.removed_nodes() - before, 8);
        }
    }

    #[test]
    fn a_loop_without_a_delay_goes_too() {
        let (context, mut renderer) = HostedAudioContext::new(48_000., 1);
        let (a, b) = (context.create_gain(), context.create_gain());
        a.connect(&b);
        b.connect(&a);
        drop((a, b));
        second(&mut renderer);
        assert_eq!(renderer.render.removed_nodes(), 4);
    }
}

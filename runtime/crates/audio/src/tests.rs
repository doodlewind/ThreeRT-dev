use super::*;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The output is one per process: a test has it to itself, playing into memory, and leaves it at rest.
static OUTPUT: Mutex<()> = Mutex::new(());

struct Own(Engine, #[allow(dead_code)] MutexGuard<'static, ()>);

fn own() -> Own {
    let guard = OUTPUT.lock().unwrap_or_else(|e| e.into_inner());
    capture_output(true);
    wait("the last test's output did not rest", || !sounding());
    take_captured();
    Own(Engine::default(), guard)
}

impl std::ops::Deref for Own {
    type Target = Engine;
    fn deref(&self) -> &Engine {
        &self.0
    }
}

impl std::ops::DerefMut for Own {
    fn deref_mut(&mut self) -> &mut Engine {
        &mut self.0
    }
}

impl Drop for Own {
    fn drop(&mut self) {
        self.0.reset();
    }
}

const GAIN: u32 = 1;
const BUFFER_SOURCE: u32 = 3;
const DELAY: u32 = 7;
const PANNER: u32 = 8;
const CONVOLVER: u32 = 9;
const CONSTANT: u32 = 12;

fn wait(what: &str, mut done: impl FnMut() -> bool) {
    let t = Instant::now();
    while !done() {
        assert!(t.elapsed() < Duration::from_secs(8), "{what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// A constant source into the destination, not started.
fn tone(e: &mut Engine, ctx: u32, destination: u32) -> u32 {
    let id = e.create_node(ctx, CONSTANT, 0.0, None).unwrap();
    e.connect(id, 0, destination, 0, None).unwrap();
    id
}

fn name(r: Result<impl Sized, String>) -> String {
    r.err().expect("an error").split(" - ").next().unwrap().to_string()
}

#[test]
fn sounds_play_end_and_the_output_rests() {
    let mut e = own();
    // (Held to the clock, not to a number: a busy machine sleeps for longer than it was asked to.)
    let runs = |e: &Engine, ctx, began: Instant, from: f64| {
        std::thread::sleep(Duration::from_millis(60));
        let t = e.time(ctx) - from;
        assert!((0.055..began.elapsed().as_secs_f64() + 0.005).contains(&t), "{t} s in {:?}", began.elapsed());
    };
    let began = Instant::now();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));

    // Time runs with nothing pulling, and nothing pulls until a sound starts.
    runs(&e, ctx, began, 0.0);
    assert!(!sounding());

    let source = tone(&mut e, ctx, destination);
    e.automate(source, 0, Automation::Value(0.25)).unwrap();
    let at = e.time(ctx);
    e.start(source, 0.0, None, None).unwrap();
    assert!(sounding());
    e.stop(source, at + 0.2).unwrap();
    let mut ended = Vec::new();
    wait("the source did not end", || {
        ended.extend(e.take_ended());
        !ended.is_empty()
    });
    assert_eq!(ended, [source]);
    assert!(e.time(ctx) >= at + 0.2);

    wait("the output did not rest", || !sounding());
    let pcm = take_captured();
    let loud = pcm.iter().filter(|s| **s == 0.25).count() / 2;
    let want = 0.2 * sample_rate() as f64;
    assert!((loud as f64 - want).abs() <= 256.0, "{loud} frames of {want}");

    // Off again, and time still runs.
    let began = Instant::now();
    let from = e.time(ctx);
    runs(&e, ctx, began, from);
}

#[test]
fn a_lost_device_stops_nothing() {
    let mut e = own();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));
    let first = tone(&mut e, ctx, destination);
    e.start(first, 0.0, None, None).unwrap();
    wait("no sound", || e.time(ctx) > 0.05);

    let mut slowest = Duration::ZERO;
    for round in 0..3 {
        lose_device();
        for _ in 0..700 {
            let t = Instant::now();
            let id = tone(&mut e, ctx, destination);
            e.automate(id, 0, Automation::Value(0.0)).unwrap();
            e.start(id, 0.0, None, None).unwrap();
            e.stop(id, 0.0).unwrap();
            e.release(id);
            slowest = slowest.max(t.elapsed());
        }
        let t = e.time(ctx);
        wait("time stopped", || e.time(ctx) > t + 0.05);
        println!("round {round}: slowest sound {slowest:?}");
    }
    assert!(slowest < Duration::from_millis(100), "{slowest:?}");
    let mut ended = 0;
    wait("ended events are missing", || {
        ended += e.take_ended().len();
        ended == 2100
    });
}

#[test]
fn a_paused_context_stands_still() {
    let mut e = own();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));
    let source = tone(&mut e, ctx, destination);
    e.start(source, 0.0, None, None).unwrap();
    wait("no sound", || e.time(ctx) > 0.05);
    assert_eq!(e.pause_all(), [ctx]);
    std::thread::sleep(Duration::from_millis(30));
    let t = e.time(ctx);
    wait("a paused game keeps the device up", || !sounding());
    assert_eq!(e.time(ctx), t);
    assert!(e.pause_all().is_empty());
    e.set_paused(ctx, false);
    wait("no sound after resuming", || e.time(ctx) > t + 0.05);
}

#[test]
fn misuse_is_an_error_not_a_panic() {
    let mut e = own();
    let [ctx, destination, listener] = e.create_context(Box::new(|| ()));
    let [other, elsewhere, _] = e.create_context(Box::new(|| ()));

    let source = tone(&mut e, ctx, destination);
    assert_eq!(name(e.stop(source, 0.0)), "InvalidStateError");
    assert_eq!(name(e.start(source, -1.0, None, None)), "RangeError");
    assert_eq!(name(e.start(source, f64::NAN, None, None)), "TypeError");
    e.start(source, 0.0, None, None).unwrap();
    assert_eq!(name(e.start(source, 0.0, None, None)), "InvalidStateError");

    assert_eq!(name(e.connect(source, 0, elsewhere, 0, None)), "InvalidAccessError");
    assert_eq!(name(e.connect(source, 1, destination, 0, None)), "IndexSizeError");
    assert_eq!(name(e.connect(source, 0, destination, 1, None)), "IndexSizeError");
    assert_eq!(name(e.connect(source, 0, listener, 0, None)), "TypeError");
    e.disconnect(source, None, None, None).unwrap();
    assert_eq!(name(e.disconnect(source, None, Some((destination, None)), None)), "InvalidAccessError");
    e.disconnect(source, None, None, None).unwrap();

    let gain = e.create_node(ctx, GAIN, 0.0, None).unwrap();
    e.connect(source, 0, gain, 0, Some(0)).unwrap();
    e.disconnect(source, None, Some((gain, Some(0))), None).unwrap();
    assert_eq!(name(e.automate(gain, 0, Automation::Exponential(0.0, 1.0))), "RangeError");
    assert_eq!(name(e.automate(gain, 0, Automation::Value(f64::INFINITY))), "TypeError");
    assert_eq!(name(e.automate(gain, 0, Automation::Curve(&[1.0], 0.0, 1.0))), "InvalidStateError");
    e.automate(gain, 0, Automation::Curve(&[0.0, 1.0], 100.0, 10.0)).unwrap();
    assert_eq!(name(e.automate(gain, 0, Automation::SetAt(1.0, 105.0))), "NotSupportedError");
    assert_eq!(name(e.automate(gain, 0, Automation::Curve(&[0.0, 1.0], 95.0, 10.0))), "NotSupportedError");
    e.automate(gain, 0, Automation::SetAt(1.0, 110.0)).unwrap();
    assert_eq!(name(e.automate(gain, 0, Automation::Curve(&[0.0, 1.0], 109.0, 9.0))), "NotSupportedError");
    // Cancelling takes a whole curve, its end included, and leaves one that is over by then.
    e.automate(gain, 0, Automation::Cancel(111.0)).unwrap();
    assert_eq!(name(e.automate(gain, 0, Automation::SetAt(1.0, 105.0))), "NotSupportedError");
    for t in [105.0, 110.0] {
        e.automate(gain, 0, Automation::Cancel(t)).unwrap();
        e.automate(gain, 0, Automation::SetAt(1.0, 107.0)).unwrap();
        e.automate(gain, 0, Automation::Cancel(0.0)).unwrap();
        e.automate(gain, 0, Automation::Curve(&[0.0, 1.0], 100.0, 10.0)).unwrap();
    }
    e.automate(gain, 0, Automation::Cancel(0.0)).unwrap();
    e.automate(gain, 0, Automation::SetAt(1.0, 105.0)).unwrap();

    let panner = e.create_node(ctx, PANNER, 0.0, None).unwrap();
    assert_eq!(name(e.set_number(panner, "refDistance", -1.0)), "RangeError");
    assert_eq!(name(e.set_number(panner, "coneOuterGain", 2.0)), "InvalidStateError");
    assert_eq!(name(e.set_number(panner, "channelCount", 3.0)), "NotSupportedError");
    assert_eq!(name(e.set_name(panner, "channelCountMode", "max")), "NotSupportedError");
    assert_eq!(name(e.create_node(ctx, 7, 200.0, None)), "NotSupportedError");
    assert_eq!(name(e.create_node(ctx, 13, 0.0, Some((vec![1.0], vec![0.0])))), "InvalidStateError");
    assert_eq!(name(e.create_node(ctx, 14, 0.0, None)), "IndexSizeError");
    assert_eq!(name(e.create_node(ctx, 99, 0.0, None)), "TypeError");

    let convolver = e.create_node(ctx, CONVOLVER, 0.0, None).unwrap();
    let odd = e.store_buffer(0, AudioBuffer::from(vec![vec![0.0; 8]; 3], sample_rate() as f32));
    assert_eq!(name(e.set_buffer(convolver, odd)), "NotSupportedError");
    let player = e.create_node(ctx, BUFFER_SOURCE, 0.0, None).unwrap();
    e.set_buffer(player, odd).unwrap();
    assert_eq!(name(e.set_buffer(player, odd)), "InvalidStateError");

    // After close, what the page still holds does nothing.
    e.close(other);
    e.disconnect(elsewhere, None, None, None).unwrap();
    let late = tone(&mut e, other, elsewhere);
    e.start(late, 0.0, None, None).unwrap();
}

/// `source → gain → destination` where the page keeps only the source: it can still cut the sound off.
#[test]
fn a_node_the_page_let_go_of_can_be_disconnected() {
    let mut e = own();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));
    let source = e.create_node(ctx, CONSTANT, 0.0, None).unwrap();
    let gain = e.create_node(ctx, GAIN, 0.0, None).unwrap();
    e.connect(source, 0, gain, 0, None).unwrap();
    e.connect(gain, 0, destination, 0, None).unwrap();
    e.release(gain);
    e.start(source, 0.0, None, None).unwrap();
    wait("no sound", || take_captured().contains(&1.0));
    e.disconnect(source, None, None, None).unwrap();
    wait("still sounding", || {
        std::thread::sleep(Duration::from_millis(30));
        let pcm = take_captured();
        !pcm.is_empty() && pcm.iter().all(|s| *s == 0.0)
    });
}

/// A feedback loop the page let go of leaves nothing behind, unless a node it still holds leads there.
#[test]
fn a_feedback_loop_the_page_let_go_of_is_dropped() {
    let mut e = own();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));
    let nodes = e.node_count();
    let source = e.create_node(ctx, GAIN, 0.0, None).unwrap();
    let gain = e.create_node(ctx, GAIN, 0.0, None).unwrap();
    let delay = e.create_node(ctx, DELAY, 1.0, None).unwrap();
    for (from, to) in [(source, gain), (gain, delay), (delay, gain), (delay, destination)] {
        e.connect(from, 0, to, 0, None).unwrap();
    }
    e.release(delay);
    e.release(gain);
    assert_eq!(e.node_count(), nodes + 3);
    e.disconnect(source, None, None, None).unwrap();
    assert_eq!(e.node_count(), nodes + 1);
    e.connect(source, 0, destination, 0, None).unwrap();
    e.release(source);
    assert_eq!(e.node_count(), nodes);
}

#[test]
fn a_panner_places_a_sound() {
    let mut e = own();
    let [ctx, destination, listener] = e.create_context(Box::new(|| ()));
    let source = e.create_node(ctx, CONSTANT, 0.0, None).unwrap();
    let panner = e.create_node(ctx, PANNER, 0.0, None).unwrap();
    e.connect(source, 0, panner, 0, None).unwrap();
    e.connect(panner, 0, destination, 0, None).unwrap();
    e.automate(panner, 0, Automation::Value(5.0)).unwrap(); // 5 m to the right
    e.start(source, 0.0, None, None).unwrap();
    let level = || {
        take_captured();
        std::thread::sleep(Duration::from_millis(100));
        let pcm = take_captured();
        let [l, r] = pcm[pcm.len() - 2..] else { unreachable!() };
        (l, r)
    };
    let (l, r) = level();
    assert!(l.abs() < 1e-3 && (r - 0.2).abs() < 1e-3, "inverse distance, to the right: {l} {r}");
    e.automate(listener, 5, Automation::Value(1.0)).unwrap(); // the listener turns round
    let (l, r) = level();
    assert!((l - 0.2).abs() < 1e-3 && r.abs() < 1e-3, "to the left: {l} {r}");
}

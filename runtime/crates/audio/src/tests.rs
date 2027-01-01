use super::*;
use crate::stream::Reader;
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

// ---------------------------------------------------------------- media elements

type Said = Arc<Mutex<Vec<(u32, Event)>>>;

/// An element with a file of these channels, at the output's rate, that plays nothing yet.
fn element(e: &mut Engine, planes: &[Vec<f32>]) -> (u32, Said) {
    let said = Said::default();
    let own = said.clone();
    let id = e.create_media(|_| Box::new(move |turn, event| own.lock().unwrap().push((turn, event))));
    load(e, id, planes);
    (id, said)
}

fn file(planes: &[Vec<f32>]) -> Reader {
    Reader::open(encode_wav(sample_rate(), planes, true).into()).unwrap()
}

fn load(e: &mut Engine, id: u32, planes: &[Vec<f32>]) {
    let number = e.empty_media(id);
    assert!(e.open_media(id, number, file(planes)));
}

fn play(e: &mut Engine, id: u32) {
    e.speak(id, || Box::new(|| ()));
    e.play_media(id, true);
}

/// The events of the turn the element is at.
fn events(e: &Engine, id: u32, said: &Said) -> Vec<Event> {
    said.lock().unwrap().iter().filter(|(turn, _)| *turn == e.media_turn(id)).map(|(_, event)| *event).collect()
}

/// A rising line: every sample is its place in the file.
fn line(seconds: f64) -> Vec<f32> {
    let n = (seconds * sample_rate() as f64) as usize;
    (0..n).map(|i| (i + 1) as f32 / n as f32).collect()
}

fn left(pcm: &[f32]) -> Vec<f32> {
    pcm.iter().step_by(2).copied().collect()
}

#[test]
fn a_song_plays_whole_and_ends() {
    let mut e = own();
    let song = line(1.0);
    let (id, said) = element(&mut e, &[song.clone(), song.iter().map(|s| -s).collect()]);
    wait("nothing was read", || events(&e, id, &said) == [Event::Ready]);
    assert!(!sounding() && e.media_time(id) == 0.0);

    play(&mut e, id);
    let mut last = 0.0;
    wait("the song did not end", || {
        let now = e.media_time(id);
        assert!(now >= last && now <= 1.0, "{last} -> {now}");
        last = now;
        events(&e, id, &said).contains(&Event::Ended)
    });
    assert!((last - 1.0).abs() < 1e-6 && events(&e, id, &said) == [Event::Ready, Event::Ended], "{last}");
    e.play_media(id, false);
    wait("the output did not rest", || !sounding());

    // Every sample of it, once and in order.
    let pcm = take_captured();
    let from = pcm.iter().position(|s| *s != 0.0).unwrap() / 2;
    assert!(left(&pcm)[from..from + song.len()] == song);
    assert!(pcm[2 * from..2 * (from + song.len())].chunks(2).all(|f| f[0] == -f[1]));
    assert!(pcm[2 * (from + song.len())..].iter().all(|s| *s == 0.0));

    // Again, and from inside.
    e.seek_media(id, 0.25);
    assert_eq!(e.media_time(id), 0.25);
    play(&mut e, id);
    wait("it did not go on from there", || e.media_time(id) > 0.4);
    e.seek_media(id, 0.75);
    assert_eq!(e.media_time(id), 0.75);
    wait("the song did not end again", || events(&e, id, &said).contains(&Event::Ended));
    let pcm = left(&take_captured());
    let begins = |time: f64| {
        let first = song[(time * sample_rate() as f64) as usize];
        pcm.iter().position(|s| *s == first)
    };
    let (first, second) = (begins(0.25).expect("it began before or after"), begins(0.75).expect("it went on elsewhere"));
    assert!(pcm[..first].iter().all(|s| *s == 0.0) && second > first);
    // It goes out before it jumps: no click.
    assert!(pcm[second - 128..second].iter().any(|s| s.abs() < 0.01));
}

/// The output runs for another element while this one stands at the place where it is to begin.
#[test]
fn what_begins_has_its_first_sample_while_others_play() {
    let mut e = own();
    let (silent, _) = element(&mut e, &[vec![0.0; 4 * sample_rate() as usize]]);
    play(&mut e, silent);
    let song = line(1.0);
    let (id, said) = element(&mut e, &[song.clone()]);
    e.speak(id, || Box::new(|| ()));
    for time in [0.25, 0.5] {
        e.play_media(id, false);
        e.seek_media(id, time);
        wait("nothing was read", || events(&e, id, &said).contains(&Event::Ready));
        std::thread::sleep(Duration::from_millis(60));
        take_captured();
        e.play_media(id, true);
        wait("it did not begin", || e.media_time(id) > time + 0.05);
        let pcm = left(&take_captured());
        let from = pcm.iter().position(|s| *s != 0.0).unwrap();
        assert_eq!(pcm[from], song[(time * sample_rate() as f64) as usize], "from {time}");
    }
}

#[test]
fn a_loop_has_no_seam_and_can_be_let_out() {
    let mut e = own();
    let rate = sample_rate() as f64;
    // Ten whole waves: the end meets the start.
    let wave: Vec<f32> = (0..(rate / 10.0) as usize).map(|i| (std::f64::consts::TAU * 10.0 * i as f64 / (rate / 10.0)).sin() as f32 * 0.5).collect();
    let (id, said) = element(&mut e, &[wave.clone()]);
    e.set_media_loop(id, true);
    play(&mut e, id);
    wait("it did not begin again", || events(&e, id, &said).iter().filter(|e| **e == Event::Lapped).count() >= 4);
    assert!(!events(&e, id, &said).contains(&Event::Ended));
    e.set_media_loop(id, false);
    wait("it did not end", || events(&e, id, &said).contains(&Event::Ended));
    // (The page hears of the end while the output still makes the block that it is in.)
    e.play_media(id, false);
    wait("the output did not rest", || !sounding());
    let pcm = left(&take_captured());
    let from = pcm.iter().position(|s| *s != 0.0).unwrap() - 1;
    let to = pcm.iter().rposition(|s| *s != 0.0).unwrap();
    let laps = (to - from) as f64 / wave.len() as f64;
    assert!(laps > 4.0 && (laps - laps.round()).abs() < 0.01, "{laps} laps");
    assert!(pcm[from..=to].iter().enumerate().all(|(i, s)| *s == wave[i % wave.len()]));
}

#[test]
fn another_song_goes_the_same_way() {
    let mut e = own();
    let [ctx, destination, _] = e.create_context(Box::new(|| ()));
    let n = sample_rate() as usize;
    let (id, said) = element(&mut e, &[vec![0.5; n], vec![0.5; n]]);
    let node = e.media_node(id, ctx);
    let gain = e.create_node(ctx, GAIN, 0.0, None).unwrap();
    e.automate(gain, 0, Automation::Value(0.5)).unwrap();
    e.connect(node, 0, gain, 0, None).unwrap();
    e.connect(gain, 0, destination, 0, None).unwrap();
    // The page keeps the element, and through it the node.
    e.release(gain);
    play(&mut e, id);
    let heard = |what: f32| {
        let pcm = take_captured();
        pcm.len() > 4000 && pcm[pcm.len() - 2000..].iter().all(|s| (*s - what).abs() < 1e-6)
    };
    wait("no sound", || { std::thread::sleep(Duration::from_millis(60)); heard(0.25) });

    // A mono file: another node with the old one's connections.
    load(&mut e, id, &[vec![0.8; n]]);
    assert!(!events(&e, id, &said).contains(&Event::Ended) && e.media_time(id) == 0.0);
    play(&mut e, id);
    wait("the second song went elsewhere", || { std::thread::sleep(Duration::from_millis(60)); heard(0.4) });
    e.set_media_volume(id, 0.5);
    wait("not quieter", || { std::thread::sleep(Duration::from_millis(60)); heard(0.2) });

    // Its context stands, and so does it.
    e.set_paused(ctx, true);
    std::thread::sleep(Duration::from_millis(30));
    let time = e.media_time(id);
    std::thread::sleep(Duration::from_millis(60));
    assert_eq!(e.media_time(id), time);
    e.set_paused(ctx, false);
    wait("it did not go on", || e.media_time(id) > time);

    // It is let go of.
    e.close_media(id);
    e.release(node);
    wait("it plays on", || { std::thread::sleep(Duration::from_millis(60)); heard(0.0) });
    assert_eq!(e.node_count(), 2);
}

#[test]
fn a_speed_that_is_set_while_the_file_is_opened() {
    let mut e = own();
    let (id, said) = element(&mut e, &[line(1.0)]);
    let (first, second) = (e.empty_media(id), e.empty_media(id));
    e.set_media_speed(id, 2.0);
    assert!(!e.wants_media(id, first) && !e.open_media(id, first, file(&[line(1.0)])));
    assert!(e.wants_media(id, second) && e.open_media(id, second, file(&[line(0.5)])));
    play(&mut e, id);
    wait("the song did not end", || events(&e, id, &said).contains(&Event::Ended));
    assert!((e.media_time(id) - 0.5).abs() < 1e-3, "{}", e.media_time(id));
}

#[test]
fn a_song_plays_faster() {
    let mut e = own();
    let song = line(1.0);
    let (id, said) = element(&mut e, &[song.clone()]);
    e.set_media_speed(id, 1.25);
    play(&mut e, id);
    wait("the song did not end", || events(&e, id, &said).contains(&Event::Ended));
    assert!((e.media_time(id) - 1.0).abs() < 1e-3, "{}", e.media_time(id));
    e.play_media(id, false);
    wait("the output did not rest", || !sounding());
    let pcm = left(&take_captured());
    let long = pcm.iter().filter(|s| s.abs() > 1e-4).count() as f64 / song.len() as f64;
    assert!((long - 0.8).abs() < 0.01, "{long}");
}

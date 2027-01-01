//! What an `<audio>` element plays (`runtime/dom/media.ts`): a file that is decoded while it plays, a couple of seconds
//! ahead, into a node of an audio graph.
//!
//! Three threads share an `Element`. The page's says what is to play. The media thread, one for all elements, reads their
//! files and queues the samples in `Chunk`s. The output's takes them from the queue, and never waits for either. Its place
//! in the file is the time the page reads, so time is what was played.
//!
//! Every load, seek and change of rate begins a new `turn`. What was queued for an earlier one is not played.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, OnceLock, mpsc};
use std::thread::Thread;

use crossbeam_channel::{Receiver, Sender, bounded};
use web_audio_api::context::BaseAudioContext;
use web_audio_api::node::{AudioNodeOptions, ChannelCountMode, ChannelInterpretation};
use web_audio_api::worklet::{AudioParamValues, AudioWorkletGlobalScope, AudioWorkletNode, AudioWorkletNodeOptions, AudioWorkletProcessor};

use crate::output;
use crate::resample::Resampler;
use crate::stream::Reader;

/// Frames of a chunk, at the output's rate.
const CHUNK: usize = 4096;
/// Seconds read ahead of what is playing, and of what only may.
const AHEAD: f64 = 2.0;
const PREPARED: f64 = 0.25;
/// The most chunks of one element: `AHEAD` at 192 kHz.
const QUEUE: usize = 96;

/// What the page is told of an element.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Event {
    /// The first sound of a turn is there.
    Ready,
    /// The file began again.
    Lapped,
    /// Its end was played.
    Ended,
    /// How long the file is, where that turns out only at its end.
    Duration(f64),
    /// It cannot be read on.
    Failed,
}

/// Calls the page with an event of a turn, from another thread.
pub type Tell = Box<dyn Fn(u32, Event) + Send + Sync>;

pub struct Element {
    tell: Tell,
    // From the page.
    turn: AtomicU32,
    playing: AtomicBool,
    looping: AtomicBool,
    volume: AtomicU32,
    /// The node that plays it: an element has a new one when it gets a file of other channels.
    node: AtomicU32,
    // From the output.
    /// Seconds, in the turn `at`.
    position: AtomicU64,
    at: AtomicU32,
    /// The turn whose end was played.
    over: AtomicU32,
    laps: AtomicU32,
    chunks: (Sender<Chunk>, Receiver<Chunk>),
    /// Chunks come back, so that the output frees no memory.
    spent: (Sender<Chunk>, Receiver<Chunk>),
}

struct Chunk {
    turn: u32,
    planes: Vec<Vec<f32>>,
    /// The time of the first frame in the file, and from one to the next.
    time: f64,
    step: f64,
    /// The file ends with it.
    last: bool,
}

impl Chunk {
    fn frames(&self) -> usize {
        self.planes[0].len()
    }
}

impl Element {
    pub fn new(tell: Tell) -> Arc<Self> {
        Arc::new(Self {
            tell,
            turn: AtomicU32::new(0),
            playing: AtomicBool::new(false),
            looping: AtomicBool::new(false),
            volume: AtomicU32::new(1f32.to_bits()),
            node: AtomicU32::new(0),
            position: AtomicU64::new(0),
            at: AtomicU32::new(0),
            over: AtomicU32::new(0),
            laps: AtomicU32::new(0),
            chunks: bounded(QUEUE),
            spent: bounded(QUEUE),
        })
    }

    pub fn turn(&self) -> u32 {
        self.turn.load(SeqCst)
    }

    /// Nothing that was queued or asked for so far is to play.
    pub fn next_turn(&self) -> u32 {
        self.turn.fetch_add(1, SeqCst) + 1
    }

    pub fn play(&self, playing: bool) {
        self.playing.store(playing, SeqCst);
        wake();
    }

    pub fn set_looping(&self, looping: bool) {
        self.looping.store(looping, SeqCst);
        wake();
    }

    pub fn set_volume(&self, volume: f32) {
        self.volume.store(volume.to_bits(), SeqCst);
    }

    /// Where it is in the file, once something of this turn was played.
    pub fn position(&self) -> Option<f64> {
        (self.at.load(SeqCst) == self.turn()).then(|| f64::from_bits(self.position.load(SeqCst)))
    }

    /// The node that plays it from now on, with the channels of its file.
    pub fn node(self: &Arc<Self>, context: &impl BaseAudioContext, channels: usize) -> AudioWorkletNode {
        let number = self.node.fetch_add(1, SeqCst) + 1;
        AudioWorkletNode::new::<Player>(context, AudioWorkletNodeOptions {
            number_of_inputs: 0,
            number_of_outputs: 1,
            output_channel_count: vec![channels],
            parameter_data: HashMap::new(),
            processor_options: (self.clone(), number),
            audio_node_options: AudioNodeOptions { channel_count: 2, channel_count_mode: ChannelCountMode::Max, channel_interpretation: ChannelInterpretation::Speakers },
        })
    }

    /// Its nodes leave their graphs.
    pub fn leave(&self) {
        self.node.fetch_add(1, SeqCst);
    }
}

// ---------------------------------------------------------------- the output's thread

struct Player {
    element: Arc<Element>,
    node: u32,
    turn: u32,
    chunk: Option<Chunk>,
    /// Frames of the chunk that were played.
    played: usize,
    /// What the last frame was multiplied with.
    volume: f32,
    /// Nothing of this turn has played.
    fresh: bool,
}

impl Player {
    fn give_back(&mut self) {
        if let Some(chunk) = self.chunk.take() {
            let _ = self.element.spent.0.try_send(chunk);
        }
    }

    /// Go to the next chunk of this turn, if it is there.
    fn next(&mut self) -> bool {
        loop {
            self.give_back();
            let Ok(chunk) = self.element.chunks.1.try_recv() else { return false };
            wake();
            let turn = chunk.turn;
            (self.chunk, self.played) = (Some(chunk), 0);
            if turn == self.turn {
                return true;
            }
            if turn == self.element.turn() {
                return false; // the page has just begun another turn: this is for the next frames
            }
        }
    }

    /// The next frames, going from one volume to another. Stops where nothing is queued.
    fn play(&mut self, out: &mut [&mut [f32]], from: f32, to: f32, goes_on: bool) {
        let frames = out[0].len();
        let gain = |at: usize| from + (to - from) * (at + 1) as f32 / frames as f32;
        let mut at = 0;
        while at < frames {
            let Some(chunk) = self.chunk.as_ref().filter(|c| c.turn == self.turn && self.played < c.frames()) else {
                if !goes_on {
                    return;
                }
                let e = &self.element;
                if self.chunk.as_ref().is_some_and(|c| c.turn == self.turn && c.last) {
                    if !e.looping.load(SeqCst) {
                        e.over.store(self.turn, SeqCst);
                        self.give_back();
                        return wake();
                    }
                    e.laps.fetch_add(1, SeqCst);
                    wake();
                }
                if e.over.load(SeqCst) == self.turn || !self.next() {
                    return;
                }
                continue;
            };
            let n = (frames - at).min(chunk.frames() - self.played);
            for (out, plane) in out.iter_mut().zip(&chunk.planes) {
                for (i, (o, s)) in out[at..at + n].iter_mut().zip(&plane[self.played..]).enumerate() {
                    *o = s * gain(at + i);
                }
            }
            self.played += n;
            at += n;
            self.element.position.store((chunk.time + self.played as f64 * chunk.step).to_bits(), SeqCst);
            self.element.at.store(self.turn, SeqCst);
        }
    }
}

impl AudioWorkletProcessor for Player {
    type ProcessorOptions = (Arc<Element>, u32);

    fn constructor((element, node): Self::ProcessorOptions) -> Self {
        Self { element, node, turn: 0, chunk: None, played: 0, volume: 0.0, fresh: true }
    }

    fn process<'a, 'b>(&mut self, _: &'b [&'a [&'a [f32]]], outputs: &'b mut [&'a mut [&'a mut [f32]]], _: AudioParamValues<'b>, _: &'b AudioWorkletGlobalScope) -> bool {
        let out = &mut *outputs[0];
        out.iter_mut().for_each(|channel| channel.fill(0.0));
        let (stays, turn) = (self.element.node.load(SeqCst) == self.node, self.element.turn());
        let (playing, volume) = (self.element.playing.load(SeqCst), f32::from_bits(self.element.volume.load(SeqCst)));
        if stays && turn == self.turn && playing {
            // What begins has its first frame at full volume, and what goes on after a pause comes in over these frames.
            let from = if std::mem::take(&mut self.fresh) { volume } else { self.volume };
            self.play(out, from, volume, true);
            self.volume = volume;
        } else if self.volume > 0.0 {
            // It stops, within these frames: cut off, it would click.
            self.play(out, self.volume, 0.0, stays && turn == self.turn);
            self.volume = 0.0;
        } else if !stays {
            self.give_back();
            return false;
        } else if turn != self.turn {
            if self.chunk.as_ref().is_some_and(|c| c.turn != turn) {
                self.give_back();
            }
            // (The output can come by between a seek and the page's `play`.)
            (self.turn, self.fresh) = (turn, !playing);
            if playing {
                self.play(out, volume, volume, true);
                self.volume = volume;
            }
        }
        true
    }
}

// ---------------------------------------------------------------- the media thread

enum Command {
    /// Read this file from its start.
    Open(Arc<Element>, Box<Reader>, u32, f64),
    /// Read on from a time, for a turn that plays at a speed.
    Go(usize, u32, f64, f64),
    Close(usize),
}

static THREAD: OnceLock<(mpsc::Sender<Command>, Thread)> = OnceLock::new();

fn wake() {
    if let Some((_, thread)) = THREAD.get() {
        thread.unpark();
    }
}

fn send(command: Command) {
    let (commands, thread) = THREAD.get_or_init(|| {
        let (commands, said) = mpsc::channel();
        let thread = std::thread::Builder::new().name("threert-media".into()).spawn(move || run(said)).expect("a thread to read sound files");
        (commands, thread.thread().clone())
    });
    let _ = commands.send(command);
    thread.unpark();
}

fn key(element: &Arc<Element>) -> usize {
    Arc::as_ptr(element) as usize
}

pub fn open(element: &Arc<Element>, file: Reader, turn: u32, speed: f64) {
    send(Command::Open(element.clone(), Box::new(file), turn, speed));
}

pub fn go(element: &Arc<Element>, turn: u32, time: f64, speed: f64) {
    send(Command::Go(key(element), turn, time, speed));
}

pub fn close(element: &Arc<Element>) {
    send(Command::Close(key(element)));
}

fn run(commands: mpsc::Receiver<Command>) {
    let mut feeds = HashMap::new();
    loop {
        for command in commands.try_iter() {
            match command {
                Command::Open(element, file, turn, speed) => {
                    feeds.insert(key(&element), Feed::new(element, *file, turn, speed));
                }
                Command::Go(key, turn, time, speed) => {
                    if let Some(feed) = feeds.get_mut(&key)
                        && feed.begin(turn, time, speed).is_err()
                    {
                        feed.tell(Event::Failed);
                        feeds.remove(&key);
                    }
                }
                Command::Close(key) => drop(feeds.remove(&key)),
            }
        }
        let mut busy = false;
        feeds.retain(|_, feed| match feed.step() {
            Ok(more) => {
                busy |= more;
                true
            }
            Err(_) => {
                feed.tell(Event::Failed);
                false
            }
        });
        if !busy {
            std::thread::park();
        }
    }
}

/// One element's file on its way to its queue.
struct Feed {
    element: Arc<Element>,
    file: Reader,
    turn: u32,
    /// The samples at the output's rate. It goes on over the end of a file that begins again.
    resampler: Resampler,
    /// The time in the file of the resampler's first frame.
    origin: f64,
    /// Where in the resampler the file ends, and what follows is its start again.
    ends: VecDeque<u64>,
    /// The file ended and does not begin again.
    ending: bool,
    /// All of it is queued.
    done: bool,
    /// What the page was told.
    ready: bool,
    over: bool,
    laps: u32,
    duration: f64,
}

/// The rate at which a sound of this rate plays at `speed`. The resampler has weights for each phase between two rates, so
/// theirs is a ratio of small numbers, which is within a hundredth of a semitone.
fn played_at(rate: f64, speed: f64) -> f64 {
    if speed == 1.0 {
        return rate;
    }
    let out = output::sample_rate();
    let grid = (out.div_ceil(2048)..=out).find(|g| out.is_multiple_of(*g)).unwrap_or(1) as f64;
    ((rate * speed / grid).round() * grid).max(grid)
}

impl Feed {
    /// The file is at its start.
    fn new(element: Arc<Element>, file: Reader, turn: u32, speed: f64) -> Self {
        let resampler = Resampler::new(played_at(file.rate, speed), output::sample_rate() as f64, file.channels);
        let (laps, duration) = (element.laps.load(SeqCst), file.duration);
        let feed = Self { element, file, turn, resampler, origin: 0.0, ends: VecDeque::new(), ending: false, done: false, ready: false, over: false, laps, duration };
        feed.clear();
        feed
    }

    /// Nothing that is queued is of the turn that begins.
    fn clear(&self) {
        while let Ok(chunk) = self.element.chunks.1.try_recv() {
            let _ = self.element.spent.0.try_send(chunk);
        }
    }

    fn begin(&mut self, turn: u32, time: f64, speed: f64) -> Result<(), String> {
        self.clear();
        // (The page did not hear of a duration that was told in the turn before, if that was over by then.)
        (self.turn, self.ready, self.over, self.duration) = (turn, false, false, f64::NAN);
        self.resampler = Resampler::new(played_at(self.file.rate, speed), output::sample_rate() as f64, self.file.channels);
        self.read_from(time)
    }

    fn read_from(&mut self, time: f64) -> Result<(), String> {
        self.file.seek(time)?;
        self.resampler.clear();
        (self.origin, self.ending, self.done) = (time, false, false);
        self.ends.clear();
        Ok(())
    }

    fn tell(&self, event: Event) {
        (self.element.tell)(self.turn, event);
    }

    /// Tell what was played and queue what comes. Whether there may be more to do.
    fn step(&mut self) -> Result<bool, String> {
        let e = self.element.clone();
        if e.turn() != self.turn {
            return Ok(false); // word of the turn that began is on its way
        }
        while self.laps != e.laps.load(SeqCst) {
            self.laps = self.laps.wrapping_add(1);
            self.tell(Event::Lapped);
        }
        if e.over.load(SeqCst) == self.turn {
            if !std::mem::replace(&mut self.over, true) {
                self.tell(Event::Ended);
            }
            return Ok(false);
        }
        if self.done {
            if !e.looping.load(SeqCst) {
                return Ok(false);
            }
            self.read_from(0.0)?; // it was told to begin again after its end was queued
        }
        let ahead = if e.playing.load(SeqCst) { AHEAD } else { PREPARED };
        if e.chunks.0.len() >= ((ahead * output::sample_rate() as f64 / CHUNK as f64).ceil() as usize).min(QUEUE) {
            return Ok(false);
        }
        let chunk = self.chunk()?;
        let _ = e.chunks.0.try_send(chunk);
        if self.file.duration != self.duration {
            self.duration = self.file.duration;
            self.tell(Event::Duration(self.duration));
        }
        if !std::mem::replace(&mut self.ready, true) {
            self.tell(Event::Ready);
        }
        Ok(true)
    }

    /// The next chunk: whole, or up to the end of the file.
    fn chunk(&mut self) -> Result<Chunk, String> {
        loop {
            let ready = self.resampler.ready();
            let left = match self.ends.front() {
                Some(_) if self.ending && self.ends.len() == 1 => ready,
                Some(&end) => ((end as f64 - self.resampler.position()) / self.resampler.step() - 1e-6).ceil().max(0.0) as usize,
                None => usize::MAX,
            };
            let frames = CHUNK.min(left);
            if frames <= ready {
                let mut planes = self.element.spent.1.try_recv().map_or_else(|_| Vec::new(), |chunk| chunk.planes);
                planes.resize_with(self.file.channels, Vec::new);
                planes.iter_mut().for_each(Vec::clear);
                let time = self.origin + self.resampler.position() / self.file.rate;
                let step = self.resampler.step() / self.file.rate;
                self.resampler.take(frames, &mut planes);
                let last = frames == left;
                if last {
                    let end = self.ends.pop_front().unwrap_or_default();
                    self.origin = -(end as f64) / self.file.rate;
                    self.done = self.ending && self.ends.is_empty();
                }
                return Ok(Chunk { turn: self.turn, planes, time, step, last });
            }
            match self.file.read()? {
                Some(piece) => self.resampler.push(piece),
                None => {
                    let end = self.resampler.pushed();
                    if self.ends.back() == Some(&end) {
                        return Err("nothing to play again and again".into());
                    }
                    self.ends.push_back(end);
                    if self.element.looping.load(SeqCst) {
                        self.file.seek(0.0)?;
                    } else {
                        self.resampler.finish();
                        self.ending = true;
                    }
                }
            }
        }
    }
}

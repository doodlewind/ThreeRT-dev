//! `__native.audio`: Web Audio for `runtime/js/audio.ts` (docs/WEB-AUDIO.md).
//!
//! `engine` holds what the page made and checks how it uses it, `output` owns the audio graphs, the clock and the
//! sound device, `decode` reads sound files. The graph itself is the `web-audio-api` crate.

mod decode;
mod engine;
mod media;
mod output;
mod resample;
mod stream;

use std::cell::RefCell;
use std::sync::Arc;

use jsc::{Ctx, Persistent, TypedArrayType, Value};
use web_audio_api::AudioBuffer;

use engine::{Automation, Engine};
use media::Event;

pub use decode::encode_wav;
/// Test hooks.
pub use output::{capture_output, lose_device, sample_rate, sounding, take_captured};

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::default());
    static HANDLER: RefCell<Option<Persistent>> = const { RefCell::new(None) };
    static MEDIA_HANDLER: RefCell<Option<Persistent>> = const { RefCell::new(None) };
    static POOL: RefCell<Option<Pool>> = const { RefCell::new(None) };
}

fn engine<R>(f: impl FnOnce(&mut Engine) -> R) -> R {
    ENGINE.with(|e| f(&mut e.borrow_mut()))
}

/// Pause the contexts that are running, for an app that goes to the background; `resume` takes the result. A game
/// that had paused itself stays paused.
pub fn suspend_for_background() -> Vec<u32> {
    engine(Engine::pause_all)
}

pub fn resume_from_background(contexts: &[u32]) {
    engine(|e| contexts.iter().for_each(|&id| e.set_paused(id, false)));
}

/// Two threads of their own for decoding, so a burst of sound effects never holds up image decoding.
struct Pool(std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>);

impl Pool {
    fn new() -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let rx = std::sync::Arc::new(std::sync::Mutex::new(rx));
        for i in 0..2 {
            let rx = rx.clone();
            let _ = std::thread::Builder::new().name(format!("threert-decode-{i}")).spawn(move || {
                loop {
                    let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                    let Ok(job) = job else { return };
                    job();
                }
            });
        }
        Self(tx)
    }
}

fn reset() {
    HANDLER.with(|h| h.borrow_mut().take());
    MEDIA_HANDLER.with(|h| h.borrow_mut().take());
    POOL.with(|p| p.borrow_mut().take());
    engine(Engine::reset);
}

/// Main thread: tell the page which sources ended.
fn deliver_ended() {
    let ended = engine(Engine::take_ended);
    let Some(c) = rt::ctx() else { return };
    let Some(f) = HANDLER.with(|h| h.borrow().as_ref().map(|p| p.get())) else { return };
    for id in ended {
        if let Err(e) = c.call(f, None, &[c.num(id as f64)]) {
            rt::report("audio ended", &e);
        }
    }
}

/// Work of the page for a decoding thread, and what is done with its result on the page's.
fn decoding<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static, then: impl FnOnce(Ctx, T) + 'static) {
    rt::spawn_on(
        |job| {
            let sent = POOL.with(|p| p.borrow_mut().get_or_insert_with(Pool::new).0.send(job));
            if let Err(e) = sent {
                (e.0)();
            }
        },
        work,
        then,
    );
}

/// Main thread: tell the page what became of an element.
fn deliver_media(id: u32, name: &str, value: Option<f64>) {
    let Some(c) = rt::ctx() else { return };
    let Some(f) = MEDIA_HANDLER.with(|h| h.borrow().as_ref().map(|p| p.get())) else { return };
    let value = value.map_or_else(|| c.undefined(), |v| c.num(v));
    if let Err(e) = c.call(f, None, &[c.num(id as f64), c.str(name), value]) {
        rt::report("audio element", &e);
    }
}

fn deliver_event(id: u32, turn: u32, event: Event) {
    if engine(|e| e.media_turn(id)) != turn {
        return;
    }
    match event {
        Event::Ready => deliver_media(id, "ready", None),
        Event::Lapped => deliver_media(id, "lapped", None),
        Event::Ended => deliver_media(id, "ended", None),
        Event::Duration(seconds) => deliver_media(id, "duration", Some(seconds)),
        Event::Failed => deliver_media(id, "failed", None),
    }
}

/// How the output's thread has the page look for sources that ended.
fn notify() -> output::Notify {
    let page = rt::page_sender();
    Box::new(move || page.post(deliver_ended))
}

// ---------------------------------------------------------------- arguments

struct Args<'a>(Ctx, &'a [Value]);

impl Args<'_> {
    fn value(&self, i: usize) -> Value {
        self.1.get(i).copied().unwrap_or_else(|| self.0.undefined())
    }
    fn id(&self, i: usize) -> u32 {
        self.value(i).to_u32(self.0)
    }
    fn num(&self, i: usize) -> f64 {
        self.value(i).to_num(self.0)
    }
    fn flag(&self, i: usize) -> bool {
        self.value(i).to_bool(self.0)
    }
    /// An index, or None for a negative one.
    fn index(&self, i: usize) -> Option<usize> {
        usize::try_from(self.value(i).to_i32(self.0)).ok()
    }
    /// A number, or None for undefined.
    fn maybe(&self, i: usize) -> Option<f64> {
        let v = self.value(i);
        (!v.is_nullish(self.0)).then(|| v.to_num(self.0))
    }
    fn floats(&self, i: usize) -> Vec<f32> {
        read_floats(self.0, self.value(i)).unwrap_or_default()
    }
    fn doubles(&self, i: usize) -> Vec<f64> {
        let v = self.value(i);
        let bytes = if v.typed_kind(self.0) == TypedArrayType::Float64 { v.bytes(self.0) } else { None };
        bytes.map_or_else(Vec::new, |b| b.chunks_exact(8).map(|x| f64::from_ne_bytes(x.try_into().unwrap())).collect())
    }
}

fn read_floats(c: Ctx, v: Value) -> Option<Vec<f32>> {
    if v.typed_kind(c) != TypedArrayType::Float32 {
        return None;
    }
    Some(v.bytes(c)?.chunks_exact(4).map(|x| f32::from_ne_bytes(x.try_into().unwrap())).collect())
}

/// Write `data` into a Float32Array, up to its length.
fn write_floats(c: Ctx, v: Value, data: &[f32]) {
    if v.typed_kind(c) == TypedArrayType::Float32
        && let Some(b) = v.bytes(c)
    {
        for (d, s) in b.chunks_exact_mut(4).zip(data) {
            d.copy_from_slice(&s.to_ne_bytes());
        }
    }
}

fn float_array(c: Ctx, data: &[f32]) -> Value {
    // SAFETY: f32 has no padding, and any bytes of it are valid u8.
    let bytes: &[u8] = unsafe { std::slice::from_raw_parts(data.as_ptr().cast(), data.len() * 4) };
    c.typed_array(TypedArrayType::Float32, data.len(), bytes)
}

// ---------------------------------------------------------------- install

/// What this host's Web Audio can do: `ThreeRT.capabilities.audio` (docs/CAPABILITIES.md).
fn features() -> Vec<&'static str> {
    let mut f = vec!["graph", "spatial", "convolution", "analyser", "decode", "media"];
    if output::supported() {
        f.insert(0, "output");
    }
    f
}

/// Define `__native.audio`.
pub fn install(c: Ctx, native: Value) {
    rt::on_reset(reset);
    let audio = c.object();
    native.set(c, "audio", audio);
    let def = |name: &str, f: fn(Args) -> Result<Value, String>| audio.set(c, name, c.function(move |c, _, a| f(Args(c, a))));

    // setHandler(f(node)): called when a started source ended.
    def("setHandler", |a| {
        let f = a.value(0);
        if !f.is_function(a.0) {
            return Err("TypeError - setHandler: not a function".into());
        }
        // A native callback's context may last only until it returns; hold the handler by the page's own.
        let owner = rt::ctx().unwrap_or(a.0);
        HANDLER.with(|h| *h.borrow_mut() = Some(Persistent::new(owner, f)));
        Ok(a.0.undefined())
    });
    def("features", |a| Ok(a.0.array(&features().iter().map(|f| a.0.str(f)).collect::<Vec<_>>())));
    def("rate", |a| Ok(a.0.num(sample_rate() as f64)));
    def("latency", |a| Ok(a.0.num(output::latency())));

    // create() -> [context, destination node, listener node]
    def("create", |a| {
        let ids = engine(|e| e.create_context(notify()));
        Ok(a.0.array(&ids.map(|id| a.0.num(id as f64))))
    });
    def("time", |a| Ok(a.0.num(engine(|e| e.time(a.id(0))))));
    // pause(context, paused)
    def("pause", |a| {
        engine(|e| e.set_paused(a.id(0), a.flag(1)));
        Ok(a.0.undefined())
    });
    def("close", |a| {
        engine(|e| e.close(a.id(0)));
        Ok(a.0.undefined())
    });

    // node(context, kind, size?, feedforward?, feedback?) -> id
    def("node", |a| {
        let coefficients = (a.1.len() > 4).then(|| (a.doubles(3), a.doubles(4)));
        engine(|e| e.create_node(a.id(0), a.id(1), a.num(2), coefficients)).map(|id| a.0.num(id as f64))
    });
    def("release", |a| {
        engine(|e| e.release(a.id(0)));
        Ok(a.0.undefined())
    });
    // connect(from, output, to, input, param | -1)
    def("connect", |a| {
        engine(|e| e.connect(a.id(0), a.index(1).unwrap_or(usize::MAX), a.id(2), a.index(3).unwrap_or(usize::MAX), a.index(4)))?;
        Ok(a.0.undefined())
    });
    // disconnect(from, output | -1, to | 0, input | -1, param | -1)
    def("disconnect", |a| {
        let to = (a.id(2) != 0).then(|| (a.id(2), a.index(4)));
        engine(|e| e.disconnect(a.id(0), a.index(1), to, a.index(3)))?;
        Ok(a.0.undefined())
    });

    // param(node, index, op, value, time, time constant or duration), a curve's points as `value`
    def("param", |a| {
        let (v, t) = (a.num(3), a.num(4));
        let points = if a.id(2) == 5 { a.floats(3) } else { Vec::new() };
        let op = match a.id(2) {
            0 => Automation::Value(v),
            1 => Automation::SetAt(v, t),
            2 => Automation::Linear(v, t),
            3 => Automation::Exponential(v, t),
            4 => Automation::Target(v, t, a.num(5)),
            5 => Automation::Curve(&points, t, a.num(5)),
            6 => Automation::Cancel(t),
            _ => Automation::Hold(t),
        };
        engine(|e| e.automate(a.id(0), a.id(1) as usize, op))?;
        Ok(a.0.undefined())
    });
    def("paramValue", |a| Ok(a.0.num(engine(|e| e.param_value(a.id(0), a.id(1) as usize)))));
    // paramRate(node, index, k-rate)
    def("paramRate", |a| {
        engine(|e| e.param_rate(a.id(0), a.id(1) as usize, a.flag(2)))?;
        Ok(a.0.undefined())
    });

    // start(node, when, offset?, duration?)
    def("start", |a| {
        engine(|e| e.start(a.id(0), a.num(1), a.maybe(2), a.maybe(3)))?;
        Ok(a.0.undefined())
    });
    def("stop", |a| {
        engine(|e| e.stop(a.id(0), a.num(1)))?;
        Ok(a.0.undefined())
    });
    // set(node, attribute, number | enumeration value)
    def("set", |a| {
        let (id, name, v) = (a.id(0), a.value(1).to_string(a.0), a.value(2));
        if v.kind(a.0) == jsc::JSType::String {
            engine(|e| e.set_name(id, &name, &v.to_string(a.0)))?;
        } else {
            engine(|e| e.set_number(id, &name, v.to_num(a.0)))?;
        }
        Ok(a.0.undefined())
    });
    // wave(oscillator, real, imag, disableNormalization)
    def("wave", |a| {
        engine(|e| e.set_wave(a.id(0), a.floats(1), a.floats(2), a.flag(3)))?;
        Ok(a.0.undefined())
    });
    // curve(shaper, Float32Array | null)
    def("curve", |a| {
        engine(|e| e.set_curve(a.id(0), read_floats(a.0, a.value(1))))?;
        Ok(a.0.undefined())
    });
    def("reduction", |a| Ok(a.0.num(engine(|e| e.reduction(a.id(0))))));
    // response(filter, frequencies, magnitudes, phases)
    def("response", |a| {
        let hz = a.floats(1);
        let (mut mag, mut phase) = (a.floats(2), a.floats(3));
        engine(|e| e.frequency_response(a.id(0), &hz, &mut mag, &mut phase))?;
        write_floats(a.0, a.value(2), &mag);
        write_floats(a.0, a.value(3), &phase);
        Ok(a.0.undefined())
    });
    // analyse(analyser, frequency rather than time domain, Float32Array | Uint8Array)
    def("analyse", |a| {
        let (id, frequency, out) = (a.id(0), a.flag(1), a.value(2));
        if let Some(mut data) = read_floats(a.0, out) {
            engine(|e| e.analyse_floats(id, frequency, &mut data));
            write_floats(a.0, out, &data);
        } else if let Some(bytes) = out.bytes(a.0) {
            engine(|e| e.analyse_bytes(id, frequency, bytes));
        }
        Ok(a.0.undefined())
    });

    // bufferStore(id | 0, sampleRate, length, [Float32Array | null]) -> id: the page's channels become the content
    // nodes take from now on (null: what `id` held, else silence).
    def("bufferStore", |a| {
        let c = a.0;
        let (id, rate, len, list) = (a.id(0), a.num(1), a.id(2) as usize, a.value(3));
        let n = if list.is_array(c) { list.len(c) as usize } else { 0 };
        if !(1..=32).contains(&n) || !(3000.0..=768_000.0).contains(&rate) || len == 0 {
            return Err("NotSupportedError - unsupported AudioBuffer".into());
        }
        let previous = engine(|e| e.buffer(id).cloned());
        let channels = (0..n)
            .map(|i| match read_floats(c, list.at(c, i as _)) {
                Some(mut data) => {
                    data.resize(len, 0.0);
                    data
                }
                None => match &previous {
                    Some(p) if i < p.number_of_channels() && p.length() == len => p.get_channel_data(i).to_vec(),
                    _ => vec![0.0; len],
                },
            })
            .collect();
        Ok(c.num(engine(|e| e.store_buffer(id, AudioBuffer::from(channels, rate as f32))) as f64))
    });
    // bufferRead(id, channel) -> a copy
    def("bufferRead", |a| {
        let channel = a.id(1) as usize;
        let buffer = engine(|e| e.buffer(a.id(0)).cloned()).filter(|b| channel < b.number_of_channels());
        Ok(buffer.map_or_else(|| a.0.null(), |b| float_array(a.0, b.get_channel_data(channel))))
    });
    def("bufferRelease", |a| {
        engine(|e| e.release_buffer(a.id(0)));
        Ok(a.0.undefined())
    });
    // setBuffer(source or convolver, buffer | 0)
    def("setBuffer", |a| {
        engine(|e| e.set_buffer(a.id(0), a.id(1)))?;
        Ok(a.0.undefined())
    });

    // decode(ArrayBuffer, f(id, channels, length, sampleRate) | f(0, message)): on a thread of its own, resampled to
    // the contexts' rate; the content is stored under `id`.
    def("decode", |a| {
        let Some(bytes) = a.value(0).bytes(a.0).map(|b| Arc::<[u8]>::from(&*b)) else { return Err("TypeError - decode: not an ArrayBuffer".into()) };
        let f = a.value(1);
        if !f.is_function(a.0) {
            return Err("TypeError - decode: no callback".into());
        }
        let f = Persistent::new(rt::ctx().unwrap_or(a.0), f);
        let rate = sample_rate() as f64;
        decoding(
            move || decode::decode(&bytes, rate),
            move |c, result| {
                let args = match result {
                    Ok(b) => {
                        let (n, len, rate) = (b.number_of_channels(), b.length(), b.sample_rate());
                        let id = engine(|e| e.store_buffer(0, b));
                        [c.num(id as f64), c.num(n as f64), c.num(len as f64), c.num(rate as f64)]
                    }
                    Err(e) => [c.num(0.0), c.str(&e), c.undefined(), c.undefined()],
                };
                if let Err(e) = c.call(f.get(), None, &args) {
                    rt::report("decodeAudioData", &e);
                }
            },
        );
        Ok(a.0.undefined())
    });

    // ---- media elements

    // mediaHandler(f(element, event, value)): "opened" with the seconds of its file, or "failed", then as in `Event`.
    def("mediaHandler", |a| {
        let f = a.value(0);
        if !f.is_function(a.0) {
            return Err("TypeError - mediaHandler: not a function".into());
        }
        let owner = rt::ctx().unwrap_or(a.0);
        MEDIA_HANDLER.with(|h| *h.borrow_mut() = Some(Persistent::new(owner, f)));
        Ok(a.0.undefined())
    });
    // reads("opus" | "webm"): whether a platform's own decoder is there for what the library does not read
    def("reads", |a| Ok(a.0.bool(decode::reads(&a.value(0).to_string(a.0)))));
    // media() -> element
    def("media", |a| {
        let page = rt::page_sender();
        let id = engine(|e| e.create_media(|id| Box::new(move |turn, event| page.post(move || deliver_event(id, turn, event)))));
        Ok(a.0.num(id as f64))
    });
    def("mediaClose", |a| {
        engine(|e| e.close_media(a.id(0)));
        Ok(a.0.undefined())
    });
    // mediaOpen(element, ArrayBuffer | null): a file in the place of the one it has, on a thread of its own.
    def("mediaOpen", |a| {
        let id = a.id(0);
        let number = engine(|e| e.empty_media(id));
        if let Some(bytes) = a.value(1).bytes(a.0).map(|b| Arc::<[u8]>::from(&*b)) {
            decoding(
                move || stream::Reader::open(bytes),
                move |_, file| {
                    if let Ok(file) = file {
                        let seconds = file.duration;
                        if engine(|e| e.open_media(id, number, file)) {
                            deliver_media(id, "opened", Some(seconds));
                        }
                    } else if engine(|e| e.wants_media(id, number)) {
                        deliver_media(id, "failed", None);
                    }
                },
            );
        }
        Ok(a.0.undefined())
    });
    // mediaNode(element, context) -> node: it plays through the page's graph from now on.
    def("mediaNode", |a| Ok(a.0.num(engine(|e| e.media_node(a.id(0), a.id(1))) as f64)));
    def("mediaPlay", |a| {
        engine(|e| {
            if a.flag(1) {
                e.speak(a.id(0), notify);
            }
            e.play_media(a.id(0), a.flag(1));
        });
        Ok(a.0.undefined())
    });
    def("mediaVolume", |a| {
        engine(|e| e.set_media_volume(a.id(0), a.num(1)));
        Ok(a.0.undefined())
    });
    def("mediaLoop", |a| {
        engine(|e| e.set_media_loop(a.id(0), a.flag(1)));
        Ok(a.0.undefined())
    });
    def("mediaSpeed", |a| {
        engine(|e| e.set_media_speed(a.id(0), a.num(1)));
        Ok(a.0.undefined())
    });
    def("mediaSeek", |a| {
        engine(|e| e.seek_media(a.id(0), a.num(1)));
        Ok(a.0.undefined())
    });
    def("mediaTime", |a| Ok(a.0.num(engine(|e| e.media_time(a.id(0))))));
}

#[cfg(test)]
mod tests;

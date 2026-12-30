//! What a page learns from the system it runs on: random bytes and digests for its `crypto` (runtime/js/core/web.ts),
//! the languages the user reads (runtime/js/core/window.ts), the memory its process takes and the memory that is left.

pub mod memory;
mod wasm;

use std::sync::OnceLock;
use std::sync::mpsc::{self, Sender};
use std::thread;

use jsc::{Ctx, Persistent, Value};
use sha2::Digest as _;

/// The user's languages, the most wanted first, by the names the system has for them.
///
/// An Android app asks its activity instead: only one of them is there for native code to read.
pub fn languages() -> Vec<String> {
    sys_locale::get_locales().collect()
}

/// Mounts `randomBytes`, `digest` and `memory` on `__native.sys`, and `recordWasm` where it is asked for.
pub fn install(c: Ctx, sys: Value) {
    wasm::install(c, sys);
    // (A system that does not tell has no `memory`.)
    if memory::footprint().is_some() {
        let o = c.object();
        o.set(c, "features", c.array(&memory::FEATURES.iter().map(|f| c.str(f)).collect::<Vec<_>>()));
        let bytes = |c: Ctx, n: Option<u64>| Ok(n.map_or(c.null(), |n| c.num(n as f64)));
        o.set(c, "footprint", c.function(move |c, _, _| bytes(c, memory::footprint())));
        o.set(c, "available", c.function(move |c, _, _| bytes(c, memory::available())));
        o.set(
            c,
            "collect",
            c.function(|c, _, _| {
                jsc::collect(c);
                Ok(c.undefined())
            }),
        );
        sys.set(c, "memory", o);
    }
    sys.set(
        c,
        "randomBytes",
        c.function(|c, _, a| {
            let view = *a.first().ok_or("Expected a typed array")?;
            getrandom::fill(view.bytes(c).ok_or("Expected a typed array")?).map_err(|e| e.to_string())?;
            Ok(view)
        }),
    );
    // (algorithm, bytes, callback(ArrayBuffer))
    sys.set(
        c,
        "digest",
        c.function(|c, _, a| {
            let [algorithm, data, done] = a else { return Err("Expected an algorithm, bytes and a callback".into()) };
            let hash = algorithm_of(&algorithm.to_string(c)).ok_or("Unknown digest")?;
            // The page may write to them as soon as this returns.
            let bytes = data.bytes(c).ok_or("Expected a typed array")?.to_vec();
            // Older JavaScriptCore versions give native callbacks a transient context.
            let done = Persistent::new(rt::ctx().unwrap_or(c), *done);
            rt::spawn_on(on_thread, move || hash(&bytes), move |c, digest| {
                let digest = c.array_buffer(digest);
                if let Err(e) = c.call(done.get(), None, &[digest]) {
                    rt::report("digest callback", &e);
                }
            });
            Ok(c.undefined())
        }),
    );
}

fn algorithm_of(name: &str) -> Option<fn(&[u8]) -> Vec<u8>> {
    Some(match name {
        "SHA-1" => |b| sha1::Sha1::digest(b).to_vec(),
        "SHA-256" => |b| sha2::Sha256::digest(b).to_vec(),
        "SHA-384" => |b| sha2::Sha384::digest(b).to_vec(),
        "SHA-512" => |b| sha2::Sha512::digest(b).to_vec(),
        _ => return None,
    })
}

type Job = Box<dyn FnOnce() + Send>;

/// One thread for all digests: a page may ask for thousands at once, and most are of a few bytes.
fn on_thread(job: Job) {
    static JOBS: OnceLock<Sender<Job>> = OnceLock::new();
    let jobs = JOBS.get_or_init(|| {
        let (jobs, queue) = mpsc::channel::<Job>();
        thread::Builder::new().name("digest".into()).spawn(move || queue.into_iter().for_each(|job| job())).expect("spawn digest thread");
        jobs
    });
    jobs.send(job).expect("the digest thread runs as long as the program");
}

#[cfg(test)]
mod tests {
    use super::*;

    // The examples of FIPS 180-4, for "abc".
    #[test]
    fn digests_are_the_standards() {
        for (name, want) in [
            ("SHA-1", "a9993e364706816aba3e25717850c26c9cd0d89d"),
            ("SHA-256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            ("SHA-384", "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"),
            (
                "SHA-512",
                "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
            ),
        ] {
            let got: String = algorithm_of(name).unwrap()(b"abc").iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(got, want, "{name}");
        }
        assert!(algorithm_of("MD5").is_none());
    }

    #[test]
    fn a_page_gets_digests_of_what_it_had_and_random_bytes() {
        let cx = jsc::Context::new("system");
        let c = cx.ctx();
        rt::begin_page(c);
        let sys = c.object();
        c.global().set(c, "sys", sys);
        install(c, sys);
        c.eval(
            "var out = [], text = new Uint8Array([97, 98, 99]), view = new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4);
             const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
             for (const bytes of [text, view, new Uint8Array()]) sys.digest('SHA-1', bytes, b => out.push(hex(b)));
             text.fill(0);
             var random = [0, 1].map(() => hex(sys.randomBytes(new Uint8Array(16)))).join();",
            "test.js",
        )
        .unwrap();
        let read = |name: &str| c.eval(name, "read.js").unwrap().to_string(c);
        while read("out.length") != "3" {
            rt::drain();
            thread::yield_now();
        }
        assert_eq!(
            read("out.join()"),
            "a9993e364706816aba3e25717850c26c9cd0d89d,a9993e364706816aba3e25717850c26c9cd0d89d,da39a3ee5e6b4b0d3255bfef95601890afd80709"
        );
        let random = read("random");
        let (a, b) = random.split_once(',').unwrap();
        assert!(a.len() == 32 && a != b && a != "0".repeat(32), "{random}");
        // A page can hold a number against what it makes: here, in one process, only that there is one.
        if cfg!(any(target_os = "macos", target_os = "windows", target_os = "linux")) {
            assert_eq!(read("sys.memory.features[0] + (sys.memory.footprint() > 1e6)"), "footprinttrue");
            assert_eq!(read("sys.memory.features.at(-1) + (sys.memory.available() > 1e6)"), "availabletrue");
            // What is still in use is there afterwards.
            assert_eq!(read("var kept = new Uint8Array(1e6).fill(7); sys.memory.collect(); kept[999999]"), "7");
        }
        for bad in ["sys.digest('MD5', new Uint8Array(), () => {})", "sys.digest('SHA-1', 'abc', () => {})", "sys.randomBytes('abc')"] {
            assert!(c.eval(bad, "bad.js").is_err(), "{bad}");
        }
        rt::reset_page();
    }
}

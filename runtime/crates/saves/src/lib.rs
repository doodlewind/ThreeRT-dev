//! What a game keeps between visits: its `localStorage` (runtime/js/core/window.ts), a file for each game.
//!
//! The host says which file, from what it knows the game by itself: a packaged game's `id`, a client's own name for a
//! title. The page has no say in it, so no game reads another's. The page hands over all it keeps at each change. A
//! thread writes it, to a new file that takes the old one's place, so that a crash leaves one or the other, whole.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::thread;

use jsc::{Ctx, Value};

/// Where a client that plays many games keeps one's, in a folder of its own. Different names never share a file, on a
/// file system that ignores case either.
pub fn file(folder: &Path, game: &str) -> PathBuf {
    let mut name = String::new();
    for b in game.bytes() {
        match b {
            b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => name.push(b as char),
            _ => name.push_str(&format!("%{b:02x}")),
        }
    }
    folder.join(name + ".json")
}

/// Mounts `storageGet` and `storageSet` on `__native.sys`.
pub fn install(c: Ctx, sys: Value, file: PathBuf) {
    let at = file.clone();
    sys.set(
        c,
        "storageGet",
        c.function(move |c, _, _| match read(&at) {
            Ok(Some(text)) => Ok(c.str(&text)),
            Ok(None) => Ok(c.null()),
            Err(e) => Err(format!("{}: {e}", at.display())),
        }),
    );
    sys.set(
        c,
        "storageSet",
        c.function(move |c, _, a| {
            let text = a.first().ok_or("Expected what to keep")?.to_string(c);
            // (The write before this one, if it failed: this one is on its way all the same.)
            match put(file.clone(), text) {
                Some(e) => Err(e),
                None => Ok(c.undefined()),
            }
        }),
    );
}

/// Waits until all there is to keep is on the disk: for a host about to end, or to be put to sleep.
pub fn flush() {
    let mut q = queue();
    while q.writer {
        q = wait(q);
    }
}

fn read(file: &Path) -> io::Result<Option<String>> {
    // (A page that starts over reads what the one before it kept last.)
    flush();
    match fs::read_to_string(file) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

struct Queue {
    /// The newest text of each file that has yet to be written.
    waiting: BTreeMap<PathBuf, String>,
    /// Why the last write of a file failed, until its page is told.
    failed: BTreeMap<PathBuf, String>,
    /// Whether there is a thread writing.
    writer: bool,
}

static QUEUE: Mutex<Queue> = Mutex::new(Queue { waiting: BTreeMap::new(), failed: BTreeMap::new(), writer: false });
static DONE: Condvar = Condvar::new();

fn queue() -> MutexGuard<'static, Queue> {
    QUEUE.lock().unwrap_or_else(|e| e.into_inner())
}
fn wait(q: MutexGuard<'static, Queue>) -> MutexGuard<'static, Queue> {
    DONE.wait(q).unwrap_or_else(|e| e.into_inner())
}

fn put(file: PathBuf, text: String) -> Option<String> {
    let mut q = queue();
    let failed = q.failed.remove(&file);
    q.waiting.insert(file, text);
    if !q.writer {
        q.writer = thread::Builder::new().name("saves".into()).spawn(write_all).is_ok();
    }
    failed
}

fn write_all() {
    let mut q = queue();
    while let Some((file, text)) = q.waiting.pop_first() {
        drop(q);
        let done = write(&file, &text);
        q = queue();
        if let Err(e) = done {
            let why = format!("{}: {e}", file.display());
            q.failed.insert(file, why);
        }
    }
    q.writer = false;
    DONE.notify_all();
}

fn write(file: &Path, text: &str) -> io::Result<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let new = file.with_extension("new");
    let mut f = File::create(&new)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(new, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("threert-saves-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn names_are_apart_and_stay_in_the_folder() {
        let at = |game| file(Path::new("s"), game).file_name().unwrap().to_str().unwrap().to_owned();
        assert_eq!(at("com.example.racing"), "com.example.racing.json");
        assert_eq!(at("github.com/Owner/repo"), "github.com%2f%4fwner%2frepo.json");
        assert_eq!(at("..\\..\\x"), "..%5c..%5cx.json");
        assert_ne!(at("A"), at("%41"));
        assert_eq!(file(Path::new("s"), "../x").parent(), Some(Path::new("s")));
    }

    #[test]
    fn the_last_text_is_the_one_kept() {
        let dir = folder("last");
        let (one, other) = (file(&dir, "one"), file(&dir, "other"));
        assert_eq!(read(&one).unwrap(), None);
        for i in 0..200 {
            assert_eq!(put(one.clone(), format!("{i}")), None);
        }
        put(other.clone(), "é".into());
        flush();
        assert_eq!(read(&one).unwrap().as_deref(), Some("199"));
        assert_eq!(read(&other).unwrap().as_deref(), Some("é"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2, "nothing is left over");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_write_is_told_once() {
        let dir = folder("failed");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("file"), "").unwrap();
        // (A folder cannot be made where a file is.)
        let bad = dir.join("file").join("game.json");
        assert_eq!(put(bad.clone(), "1".into()), None);
        flush();
        assert!(put(bad.clone(), "2".into()).is_some_and(|e| e.contains("game.json")));
        flush();
        queue().failed.clear();
        assert_eq!(put(bad, "3".into()), None);
        flush();
        fs::remove_dir_all(dir).unwrap();
    }
}

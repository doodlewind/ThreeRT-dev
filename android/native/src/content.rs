//! Persistent, replaceable binary content. Only the shell supplies the project
//! identity. Guest data never selects a filesystem path. The head is the sole
//! activation point. Blocks can arrive over many launches before that point.

use jsc::{Ctx, Persistent, Value};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    rc::Rc,
    sync::Mutex,
};

const BLOCK: usize = 16 << 20;
const INDEX: usize = 4 << 20;
const COUNT: usize = 8192;
const LIMIT: u64 = 2 << 30;
const BUSY: usize = 6;
const VERIFY: usize = 32;
static CHANGE: Mutex<()> = Mutex::new(());

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn id(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn directory(boot: &serde_json::Value) -> Option<PathBuf> {
    let game = boot["saves"]["game"].as_str()?;
    let project = game.starts_with("github.com/")
        && game.split('/').count() == 3
        && game
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..");
    // A standalone game has its own OS sandbox and an identity set by its
    // shell. A script opened in a shared library cannot opt itself in.
    let standalone = boot["contentApp"] == true
        && !game.is_empty()
        && game.len() <= 255
        && game
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if boot["benchmark"] == true || !(project || standalone) {
        return None;
    }
    let root = Path::new(boot["saves"]["folder"].as_str()?).parent()?;
    Some(
        root.join("Content-v1")
            .join(digest(game.to_ascii_lowercase().as_bytes())),
    )
}

fn read(path: &Path, max: usize) -> io::Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= max as u64 => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(io::Error::other("Invalid content file")),
    }
    let mut bytes = Vec::new();
    File::open(path)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(io::Error::other("Oversized content file"));
    }
    Ok(Some(bytes))
}

fn replace(root: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    fs::create_dir_all(root)?;
    let tmp = root.join("writing");
    // A previous process may have stopped during the write.
    let _ = fs::remove_file(&tmp);
    let mut file = File::create_new(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, root.join(name))?;
    #[cfg(unix)]
    File::open(root)?.sync_all()?;
    Ok(())
}

type Files = BTreeMap<String, u64>;

fn inventory(root: &Path) -> io::Result<Files> {
    let mut sizes = BTreeMap::new();
    let entries = match fs::read_dir(root) {
        Ok(iter) => iter,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(sizes),
        Err(e) => return Err(e),
    };
    for file in entries {
        let file = file?;
        let name = file.file_name().to_string_lossy().into_owned();
        if id(&name) {
            if !file.file_type()?.is_file() {
                return Err(io::Error::other("Invalid block"));
            }
            sizes.insert(name, file.metadata()?.len());
        }
    }
    Ok(sizes)
}

enum Request {
    Status,
    Read(String),
    Verify(Vec<String>),
    Put(Vec<u8>, Option<String>),
    Commit(String),
}

enum Reply {
    Text(String),
    Block(Option<Vec<u8>>),
}

type Outcome<T> = Result<T, &'static str>;

fn execute(root: &Path, request: Request, limit: u64) -> Outcome<Reply> {
    let _guard = CHANGE.lock().unwrap_or_else(|e| e.into_inner());
    // Two windows (or two processes) may open the same project. Hold this
    // lock through head replacement and collection, never across JS calls.
    let _owner = if matches!(request, Request::Commit(_) | Request::Put(_, _)) {
        fs::create_dir_all(root).map_err(|_| "Cannot open content storage")?;
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join("owner"))
            .map_err(|_| "Cannot lock content storage")?;
        file.lock().map_err(|_| "Cannot lock content storage")?;
        Some(file)
    } else {
        None
    };
    match request {
        Request::Verify(keys) => {
            if keys.len() > VERIFY || keys.iter().any(|k| !id(k)) {
                return Err("Invalid content batch");
            }
            // Keep bytes on the I/O executor. Only return verified names.
            let mut valid = Vec::new();
            for key in keys {
                if let Ok(Some(bytes)) = read(&root.join(&key), BLOCK)
                    && digest(&bytes) == key
                {
                    valid.push(key);
                }
            }
            Ok(Reply::Text(json!(valid).to_string()))
        }
        Request::Read(key) => {
            if !id(&key) {
                return Err("Expected a block digest");
            }
            let block = read(&root.join(&key), BLOCK).map_err(|_| "Unreadable content block")?;
            if block.as_ref().is_some_and(|b| digest(b) != key) {
                return Err("Damaged content block");
            }
            Ok(Reply::Block(block))
        }
        Request::Put(bytes, expected) => {
            if bytes.is_empty() || bytes.len() > BLOCK {
                return Err("Invalid block size");
            }
            let key = digest(&bytes);
            if expected.is_some_and(|s| s != key) {
                return Err("Content digest mismatch");
            }
            if let Ok(Some(existing)) = read(&root.join(&key), BLOCK)
                && bytes == existing
            {
                return Ok(Reply::Text(key));
            }
            let mut sizes = inventory(root).map_err(|_| "Cannot inspect content storage")?;
            sizes.insert(key.clone(), bytes.len() as u64);
            if sizes.len() > COUNT || sizes.values().sum::<u64>() > limit {
                return Err("Content storage quota exceeded");
            }
            replace(root, &key, &bytes).map_err(|_| "Cannot write content block")?;
            Ok(Reply::Text(key))
        }
        Request::Status | Request::Commit(_) => {
            let files = inventory(root).map_err(|_| "Cannot inspect content storage")?;
            let head = read(&root.join("head"), INDEX)
                .map_err(|_| "Cannot open content index")?
                .unwrap_or_default();
            let revision = digest(&head);
            let Request::Commit(body) = request else {
                return Ok(Reply::Text(json!({
                    "revision": revision, "text": String::from_utf8(head).map_err(|_| "Invalid content index")?,
                    "bytes": files.values().sum::<u64>(), "limit": limit, "maxBlock": BLOCK, "maxIndex": INDEX, "maxBlocks": COUNT,
                    "objects": files
                }).to_string()));
            };
            let data: serde_json::Value =
                serde_json::from_str(&body).map_err(|_| "Invalid content commit")?;
            if data["revision"].as_str() != Some(&revision) {
                return Err("Content index changed");
            }
            let text = data["text"]
                .as_str()
                .filter(|s| s.len() <= INDEX)
                .ok_or("Invalid content index")?;
            let list = data["keep"]
                .as_array()
                .filter(|v| v.len() <= COUNT)
                .ok_or("Invalid retained blocks")?;
            let mut keep = BTreeSet::new();
            for value in list {
                let key = value
                    .as_str()
                    .filter(|s| id(s))
                    .ok_or("Invalid block digest")?;
                if !files.contains_key(key) {
                    return Err("Missing content block");
                }
                keep.insert(key);
            }
            replace(root, "head", text.as_bytes()).map_err(|_| "Cannot activate content")?;
            // Crash after activation can only leave reusable files. Retry on the next commit.
            for key in files.keys() {
                if !keep.contains(key.as_str()) {
                    let _ = fs::remove_file(root.join(key));
                }
            }
            Ok(Reply::Text(digest(text.as_bytes())))
        }
    }
}

pub fn install(c: Ctx, sys: Value, boot: &serde_json::Value) {
    let Some(root) = directory(boot) else { return };
    let pending = Rc::new(Cell::new(0));
    sys.set(
        c,
        "content",
        c.function(move |c, _, args| {
            let [op, arg, expected, callback] = args else {
                return Err("Expected content request".into());
            };
            if !callback.is_function(c) || pending.get() >= BUSY {
                return Err("Content request unavailable or busy".into());
            }
            let request = match op.to_string(c).as_str() {
                "status" => Request::Status,
                "verify" => {
                    let list = arg.to_string(c);
                    if list.len() > VERIFY * 68 + 2 {
                        return Err("Large content batch".into());
                    }
                    let keys = serde_json::from_str(&list).map_err(|_| "Invalid content batch")?;
                    Request::Verify(keys)
                }
                "read" => {
                    let key = arg.to_string(c);
                    if !id(&key) {
                        return Err("Invalid block digest".into());
                    }
                    Request::Read(key)
                }
                "put" => {
                    let key = expected.to_string(c);
                    if !key.is_empty() && !id(&key) {
                        return Err("Invalid block digest".into());
                    }
                    let data = arg
                        .bytes(c)
                        .filter(|v| !v.is_empty() && v.len() <= BLOCK)
                        .ok_or("Invalid content block")?;
                    Request::Put(data.to_vec(), (!key.is_empty()).then_some(key))
                }
                "commit" => {
                    let body = arg.to_string(c);
                    if body.len() > INDEX * 2 + COUNT * 70 {
                        return Err("Large content index".into());
                    }
                    Request::Commit(body)
                }
                _ => return Err("Unknown content operation".into()),
            };
            let root = root.clone();
            let done = Persistent::new(c, *callback);
            let busy = pending.clone();
            busy.set(busy.get() + 1);
            rt::spawn(
                move || execute(&root, request, LIMIT),
                move |c, result| {
                    busy.set(busy.get() - 1);
                    let pair = match result {
                        Ok(Reply::Text(s)) => [c.null(), c.str(&s)],
                        Ok(Reply::Block(Some(bytes))) => [c.null(), c.array_buffer(bytes)],
                        Ok(Reply::Block(None)) => [c.null(), c.null()],
                        Err(e) => [c.str(e), c.null()],
                    };
                    if let Err(e) = c.call(done.get(), None, &pair) {
                        rt::report("content callback", &e);
                    }
                },
            );
            Ok(c.undefined())
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        std::env::temp_dir().join(format!("content-{}", getrandom::u64().unwrap()))
    }
    fn run(p: &Path, r: Request) -> String {
        let Reply::Text(s) = execute(p, r, 12).unwrap() else {
            panic!()
        };
        s
    }
    fn status(p: &Path) -> serde_json::Value {
        serde_json::from_str(&run(p, Request::Status)).unwrap()
    }
    fn commit(rev: &str, text: &str, keep: &[&str]) -> Request {
        Request::Commit(json!({"revision": rev, "text": text, "keep": keep}).to_string())
    }
    #[test]
    fn per_project_scope_never_comes_from_the_guest() {
        let mut boot = json!({"saves":{"folder":"/support/Saves","game":"github.com/team/title"}});
        let root = directory(&boot).unwrap();
        boot["saves"]["game"] = json!("github.com/Team/TITLE");
        assert_eq!(directory(&boot), Some(root.clone()));
        boot["saves"]["game"] = json!("github.com/Team/other");
        assert_ne!(directory(&boot), Some(root));
        boot["benchmark"] = json!(true);
        assert_eq!(directory(&boot), None);
        let mut app = json!({"contentApp":true,"saves":{"folder":"/app/saves","game":"app"}});
        assert!(directory(&app).is_some());
        app["saves"]["game"] = json!("com.example.gallery");
        assert!(directory(&app).is_some());
        app["saves"]["game"] = json!("local/code");
        assert!(directory(&app).is_none());
        for game in [
            "app",
            "github.com/team/",
            "github.com/../other",
            "local/code",
            "github.com/id",
            "github.com/team/title/other",
        ] {
            assert_eq!(
                directory(&json!({"saves":{"folder":"/s","game":game}})),
                None
            );
        }
    }
    #[test]
    fn updates_keep_shared_blocks_cancel_safely_and_recover_interrupted_writes() {
        let p = folder();
        let empty = status(&p);
        let first = run(&p, Request::Put(vec![0; 4], None));
        let shared = run(&p, Request::Put(vec![1; 4], None));
        let v1 = run(
            &p,
            commit(empty["revision"].as_str().unwrap(), "1", &[&first, &shared]),
        );
        let second = run(&p, Request::Put(vec![2; 4], None));
        assert_eq!(
            run(&p, Request::Put(vec![1; 4], Some(shared.clone()))),
            shared
        );
        assert_eq!(status(&p)["bytes"], 12);
        fs::write(p.join("writing"), b"incomplete").unwrap();
        for request in [
            commit("stale", "2", &[]),
            commit(&v1, "2", &[&digest(b"gone")]),
            Request::Put(vec![3; 4], None),
            Request::Put(vec![1; 4], Some(first.clone())),
            Request::Read("../head".into()),
        ] {
            assert!(execute(&p, request, 12).is_err());
            assert_eq!(status(&p)["text"], "1");
        }
        for keys in [vec![first.clone(); VERIFY + 1], vec!["../head".into()]] {
            assert!(execute(&p, Request::Verify(keys), 12).is_err());
        }
        let v2 = run(&p, commit(&v1, "2", &[&second, &shared]));
        assert!(matches!(
            execute(&p, Request::Read(first.clone()), 12),
            Ok(Reply::Block(None))
        ));
        assert_eq!(status(&p)["bytes"], 8);
        fs::write(p.join(&shared), b"fake").unwrap();
        assert!(execute(&p, Request::Read(shared.clone()), 12).is_err());
        assert_eq!(
            run(
                &p,
                Request::Verify(vec![first, shared.clone(), second.clone()])
            ),
            json!([second]).to_string()
        );
        run(&p, Request::Put(vec![1; 4], Some(shared.clone())));
        assert!(
            matches!(execute(&p,Request::Read(shared),12),Ok(Reply::Block(Some(v))) if v == vec![1;4])
        );
        run(&p, commit(&v2, "", &[]));
        assert_eq!(status(&p), empty);
        fs::remove_dir_all(p).unwrap();
    }
}

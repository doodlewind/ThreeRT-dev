//! Keeps the WebAssembly modules that a game uses while it is played, for the build that compiles them ahead of time
//! (tools/tsn/build.ts): an iPhone app can make no machine code, so its build has to have them all.

use std::path::{Path, PathBuf};
use std::{env, fs, io};

use jsc::{Ctx, Value};
use sha2::{Digest as _, Sha256};

/// Mounts `recordWasm(bytes)` on `__native.sys` where the environment names a folder: `THREERT_WASM`. It returns the file
/// where the module is a new one.
pub fn install(c: Ctx, sys: Value) {
    let Some(folder) = env::var_os("THREERT_WASM").filter(|f| !f.is_empty()).map(PathBuf::from) else { return };
    let record = c.function(move |c, _, a| {
        let bytes = a.first().and_then(|b| b.bytes(c)).ok_or("Expected a typed array")?;
        let file = keep(&folder, bytes).map_err(|e| format!("{}: {e}", folder.display()))?;
        Ok(file.map_or(c.null(), |f| c.str(&f.display().to_string())))
    });
    sys.set(c, "recordWasm", record);
}

/// Writes a module under the digest of its bytes. Returns the file if it is a new one.
fn keep(folder: &Path, bytes: &[u8]) -> io::Result<Option<PathBuf>> {
    let digest: String = Sha256::digest(bytes)[..8].iter().map(|b| format!("{b:02x}")).collect();
    let file = folder.join(format!("{digest}.wasm"));
    if file.exists() {
        return Ok(None);
    }
    fs::create_dir_all(folder)?;
    // Under its name only when it is whole.
    let part = folder.join(format!("{digest}.part"));
    fs::write(&part, bytes)?;
    fs::rename(&part, &file)?;
    Ok(Some(file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_module_is_kept_once_under_its_digest() {
        let folder = env::temp_dir().join(format!("threert-wasm-{}", std::process::id()));
        let empty = [0, 97, 115, 109, 1, 0, 0, 0];
        let file = keep(&folder, &empty).unwrap().unwrap();
        assert_eq!(file, folder.join("93a44bbb96c75121.wasm"));
        assert_eq!(fs::read(&file).unwrap(), empty);
        assert!(keep(&folder, &empty).unwrap().is_none());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
        fs::remove_dir_all(&folder).unwrap();
    }
}

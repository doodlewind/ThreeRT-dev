//! Installs a finished package from the card, the way VitaShell does: unpack it, add the
//! header the system expects, and hand the folder to the system's own installer.
//! Development builds only. The host asks for one file at a time, so no request stays
//! unanswered for long and the game keeps its few megabytes.
use miniz_oxide::inflate::{
    core::{
        decompress,
        inflate_flags::{TINFL_FLAG_HAS_MORE_INPUT, TINFL_FLAG_IGNORE_ADLER32},
        DecompressorOxide,
    },
    TINFLStatus,
};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};

pub struct Entry {
    pub name: String,
    deflated: bool,
    sum: u32,
    packed: u64,
    pub size: u64,
    at: u64,
}
fn text(e: std::io::Error) -> String {
    e.to_string()
}
fn u16le(b: &[u8], at: usize) -> usize {
    u16::from_le_bytes([b[at], b[at + 1]]) as usize
}
fn u32le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
/// A name may only lead to a place inside the package.
fn plain(name: &str) -> bool {
    !name.is_empty()
        && !name.contains([':', '\\', '\0'])
        && name
            .trim_end_matches('/')
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}
/// The table of contents at the end of a package.
pub fn entries(file: &mut File) -> Result<Vec<Entry>, String> {
    let size = file.metadata().map_err(text)?.len();
    let tail = size.min(66_000);
    let mut end = vec![0; tail as usize];
    file.seek(SeekFrom::Start(size - tail)).map_err(text)?;
    file.read_exact(&mut end).map_err(text)?;
    let at = (0..end.len().saturating_sub(21))
        .rev()
        .find(|&i| end[i..i + 4] == *b"PK\x05\x06")
        .ok_or("not a package")?;
    let (count, bytes, from) = (
        u16le(&end, at + 10),
        u32le(&end, at + 12) as u64,
        u32le(&end, at + 16) as u64,
    );
    if from + bytes > size {
        return Err("incomplete package".into());
    }
    let mut table = vec![0; bytes as usize];
    file.seek(SeekFrom::Start(from)).map_err(text)?;
    file.read_exact(&mut table).map_err(text)?;
    let mut list = Vec::with_capacity(count);
    let mut p = 0;
    for _ in 0..count {
        if p + 46 > table.len() || table[p..p + 4] != *b"PK\x01\x02" {
            return Err("damaged table of contents".into());
        }
        let (method, name, extra, note) = (
            u16le(&table, p + 10),
            u16le(&table, p + 28),
            u16le(&table, p + 30),
            u16le(&table, p + 32),
        );
        let name_bytes = table.get(p + 46..p + 46 + name).ok_or("damaged name")?;
        let entry = Entry {
            name: String::from_utf8(name_bytes.to_vec()).map_err(|e| e.to_string())?,
            deflated: method == 8,
            sum: u32le(&table, p + 16),
            packed: u32le(&table, p + 20) as u64,
            size: u32le(&table, p + 24) as u64,
            at: u32le(&table, p + 42) as u64,
        };
        if !plain(&entry.name) || (method != 0 && method != 8) {
            return Err(format!("unexpected entry {}", entry.name));
        }
        list.push(entry);
        p += 46 + name + extra + note;
    }
    Ok(list)
}
struct Sum(u32);
impl Sum {
    fn add(&mut self, bytes: &[u8]) {
        static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
        let table = TABLE.get_or_init(|| {
            std::array::from_fn(|i| {
                (0..8).fold(i as u32, |c, _| {
                    (c >> 1) ^ (0xedb8_8320 & (c & 1).wrapping_neg())
                })
            })
        });
        for b in bytes {
            self.0 = (self.0 >> 8) ^ table[((self.0 ^ *b as u32) & 255) as usize];
        }
    }
}
/// Unpack one entry into `root` and check it.
pub fn unpack(file: &mut File, entry: &Entry, root: &str) -> Result<(), String> {
    let target = format!("{root}/{}", entry.name);
    if entry.name.ends_with('/') {
        return fs::create_dir_all(target.trim_end_matches('/')).map_err(text);
    }
    if let Some((folder, _)) = target.rsplit_once('/') {
        fs::create_dir_all(folder).map_err(text)?;
    }
    let mut head = [0; 30];
    file.seek(SeekFrom::Start(entry.at)).map_err(text)?;
    file.read_exact(&mut head).map_err(text)?;
    if head[..4] != *b"PK\x03\x04" {
        return Err(format!("damaged entry {}", entry.name));
    }
    let skip = u16le(&head, 26) + u16le(&head, 28);
    file.seek(SeekFrom::Current(skip as i64)).map_err(text)?;
    let mut out = File::create(&target).map_err(text)?;
    let (mut sum, mut written, mut left) = (Sum(!0), 0u64, entry.packed);
    let mut put = |bytes: &[u8]| {
        sum.add(bytes);
        written += bytes.len() as u64;
        out.write_all(bytes).map_err(text)
    };
    let mut source = vec![0; 1 << 17];
    if !entry.deflated {
        while left > 0 {
            let n = left.min(source.len() as u64) as usize;
            file.read_exact(&mut source[..n]).map_err(text)?;
            put(&source[..n])?;
            left -= n as u64;
        }
    } else {
        // The window wraps. Its size must be a power of two of at least 32 KB.
        let (mut state, mut window) = (Box::new(DecompressorOxide::new()), vec![0; 1 << 17]);
        let (mut from, mut have, mut at) = (0, 0, 0);
        loop {
            if from == have && left > 0 {
                have = left.min(source.len() as u64) as usize;
                file.read_exact(&mut source[..have]).map_err(text)?;
                left -= have as u64;
                from = 0;
            }
            let flags = TINFL_FLAG_IGNORE_ADLER32
                | if left > 0 {
                    TINFL_FLAG_HAS_MORE_INPUT
                } else {
                    0
                };
            let (status, read, made) =
                decompress(&mut state, &source[from..have], &mut window, at, flags);
            from += read;
            put(&window[at..at + made])?;
            at = (at + made) & (window.len() - 1);
            match status {
                TINFLStatus::Done => break,
                TINFLStatus::HasMoreOutput => {}
                TINFLStatus::NeedsMoreInput if left > 0 => {}
                _ => return Err(format!("damaged data in {}", entry.name)),
            }
        }
    }
    if written != entry.size || !sum.0 != entry.sum {
        return Err(format!("checksum of {} differs", entry.name));
    }
    Ok(())
}

/// Give the unpacked folder to the system. It moves the files and adds the bubble.
#[cfg(target_os = "vita")]
pub unsafe fn promote(root: &std::ffi::CStr) -> Result<(), String> {
    #[repr(C)]
    struct Options {
        size: usize,
        result: *mut i32,
        unused: [i32; 2],
    }
    extern "C" {
        fn sceSysmoduleLoadModuleInternal(id: u32) -> i32;
        fn sceSysmoduleUnloadModuleInternal(id: u32) -> i32;
        fn sceSysmoduleLoadModuleInternalWithArg(
            id: u32,
            size: usize,
            arg: *const u32,
            options: *mut Options,
        ) -> i32;
        fn sceSysmoduleUnloadModuleInternalWithArg(
            id: u32,
            size: usize,
            arg: *const u32,
            options: *mut Options,
        ) -> i32;
        fn scePromoterUtilityInit() -> i32;
        fn scePromoterUtilityExit() -> i32;
        fn scePromoterUtilityPromotePkgWithRif(path: *const std::ffi::c_char, sync: i32) -> i32;
    }
    const PAF: u32 = 0x8000_0008;
    const PROMOTER: u32 = 0x8000_0024;
    let ok = |what: &str, code: i32| {
        if code < 0 {
            Err(format!("{what} returned 0x{:08x}", code as u32))
        } else {
            Ok(())
        }
    };
    let mut result = -1;
    let mut options = Options {
        size: std::mem::size_of::<Options>(),
        result: &mut result,
        unused: [-1, -1],
    };
    let heap: [u32; 6] = [0x18_0000, !0, !0, 1, !0, !0];
    ok(
        "PAF",
        sceSysmoduleLoadModuleInternalWithArg(PAF, 24, heap.as_ptr(), &mut options),
    )?;
    let done = (|| {
        ok("the installer", sceSysmoduleLoadModuleInternal(PROMOTER))?;
        let done = (|| {
            ok("its start", scePromoterUtilityInit())?;
            let done = ok(
                "installing",
                scePromoterUtilityPromotePkgWithRif(root.as_ptr(), 1),
            );
            scePromoterUtilityExit();
            done
        })();
        sceSysmoduleUnloadModuleInternal(PROMOTER);
        done
    })();
    let mut options = Options {
        size: 0,
        result: std::ptr::null_mut(),
        unused: [0, 0],
    };
    sceSysmoduleUnloadModuleInternalWithArg(PAF, 0, std::ptr::null(), &mut options);
    done
}

#[cfg(test)]
mod tests {
    use super::*;
    /// A stored and a deflated file, written by Python's zipfile.
    #[test]
    fn unpacks_what_a_packer_wrote() {
        let dir = std::env::temp_dir().join(format!("edinburgh-install-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // Overlapping copies longer than the window, then noise.
        let mut data: Vec<u8> = (0..400_000u32).map(|i| (i % 251) as u8).collect();
        let mut seed = 7u32;
        data.extend((0..200_000).map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 24) as u8
        }));
        let packed = miniz_oxide::deflate::compress_to_vec(&data, 6);
        let mut sum = Sum(!0);
        sum.add(&data);
        let sum = !sum.0;
        let mut zip = Vec::new();
        let mut table = Vec::new();
        for (name, method, bytes) in [
            ("a/stored.bin", 0u16, &data),
            ("a/b/packed.bin", 8, &packed),
        ] {
            let at = zip.len() as u32;
            let mut both = Vec::new();
            both.extend(method.to_le_bytes());
            both.extend([0; 4]);
            both.extend(sum.to_le_bytes());
            both.extend((bytes.len() as u32).to_le_bytes());
            both.extend((data.len() as u32).to_le_bytes());
            both.extend((name.len() as u16).to_le_bytes());
            both.extend([0; 2]);
            zip.extend(b"PK\x03\x04\x14\0\0\0");
            zip.extend(&both);
            zip.extend(name.as_bytes());
            zip.extend(bytes);
            table.extend(b"PK\x01\x02\x14\0\x14\0\0\0");
            table.extend(&both);
            table.extend([0; 10]);
            table.extend(at.to_le_bytes());
            table.extend(name.as_bytes());
        }
        let at = zip.len() as u32;
        zip.extend(&table);
        zip.extend(b"PK\x05\x06\0\0\0\0\x02\0\x02\0");
        zip.extend((table.len() as u32).to_le_bytes());
        zip.extend(at.to_le_bytes());
        zip.extend([0; 2]);
        let path = dir.join("p.vpk");
        fs::write(&path, &zip).unwrap();
        let mut file = File::open(&path).unwrap();
        let list = entries(&mut file).unwrap();
        assert_eq!(list.len(), 2);
        let root = dir.join("out").to_str().unwrap().to_string();
        for e in &list {
            unpack(&mut file, e, &root).unwrap();
            assert!(fs::read(format!("{root}/{}", e.name)).unwrap() == data);
        }
        // One flipped byte must not reach the system.
        zip[90_000] ^= 4;
        fs::write(&path, &zip).unwrap();
        assert!(unpack(&mut File::open(&path).unwrap(), &list[0], &root).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn stays_inside_the_package() {
        for bad in ["", "/a", "a/../b", "ux0:a", "a//b", "./a", "a\\b"] {
            assert!(!plain(bad), "{bad}");
        }
        assert!(plain("sce_sys/param.sfo") && plain("assets/"));
    }
    /// The real package, when one was built: WALK_VPK=out/vita/EdinburghRT.vpk
    #[test]
    fn unpacks_the_package() {
        let Ok(path) = std::env::var("WALK_VPK") else {
            return;
        };
        let root = std::env::var("WALK_VPK_OUT").unwrap();
        let mut file = File::open(path).unwrap();
        for e in entries(&mut file).unwrap() {
            unpack(&mut file, &e, &root).unwrap();
        }
    }
}

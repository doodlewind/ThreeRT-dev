//! The files of a scene. All parsing happens in cached memory: what the GPU reads is slow to read back.
use std::fs::File;

/// Where the development container puts files, and what the names of these begin with.
pub const FILES: &str = "ux0:/data/pocket-runtime/still-";

pub fn asset(name: &str) -> Result<Vec<u8>, String> {
    std::fs::read(format!("{FILES}{name}")).map_err(|e| format!("{name}: {e}"))
}
/// One that is read as it is needed.
pub fn file(name: &str) -> Result<File, String> {
    File::open(format!("{FILES}{name}")).map_err(|e| format!("{name}: {e}"))
}

pub struct Reader<'a>(pub &'a [u8]);
impl<'a> Reader<'a> {
    pub fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let (bytes, rest) = self.0.split_at_checked(n).ok_or("a file ends early")?;
        self.0 = rest;
        Ok(bytes)
    }
    pub fn version(&mut self, expected: &[u8; 4]) -> Result<(), String> {
        if self.take(4)? != expected {
            return Err("a file of another version".into());
        }
        Ok(())
    }
    pub fn word(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn scalar(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.word()?)).and_then(|n| if n.is_finite() { Ok(n) } else { Err("a number that is none".into()) })
    }
    pub fn finish(self) -> Result<(), String> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err("a file is longer than what it says".into())
        }
    }
}

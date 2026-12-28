//! All parsing happens in cached memory. Never read indices back from uncached GPU pages.
pub struct Reader<'a>(pub &'a [u8]);

impl<'a> Reader<'a> {
    pub fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let (bytes, rest) = self.0.split_at_checked(n).ok_or("short scene file")?;
        self.0 = rest;
        Ok(bytes)
    }

    pub fn version(&mut self, expected: &[u8; 4]) -> Result<(), String> {
        if self.take(4)? != expected {
            return Err("wrong asset version".into());
        }
        Ok(())
    }

    pub fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }

    pub fn word(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    pub fn scalar(&mut self) -> Result<f32, String> {
        let n = f32::from_bits(self.word()?);
        if n.is_finite() {
            Ok(n)
        } else {
            Err("non-finite scene data".into())
        }
    }

    pub fn vec3(&mut self) -> Result<[f32; 3], String> {
        Ok([self.scalar()?, self.scalar()?, self.scalar()?])
    }

    pub fn finish(self) -> Result<(), String> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err("asset length mismatch".into())
        }
    }
}

fn path(name: &str) -> String {
    #[cfg(all(target_os = "vita", feature = "usb"))]
    let folder = "ux0:/data/pocket-runtime";
    #[cfg(all(target_os = "vita", not(feature = "usb")))]
    let folder = "app0:/assets";
    #[cfg(not(target_os = "vita"))]
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/../out/vita");
    format!("{folder}/edrt-{name}.bin")
}
pub fn asset(name: &str) -> Result<Vec<u8>, String> {
    let path = path(name);
    std::fs::read(&path).map_err(|e| format!("{path}: {e}"))
}
/// One that is read as it is needed.
pub fn file(name: &str) -> Result<std::fs::File, String> {
    let path = path(name);
    std::fs::File::open(&path).map_err(|e| format!("{path}: {e}"))
}

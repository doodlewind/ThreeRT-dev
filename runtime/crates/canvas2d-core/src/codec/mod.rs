//! Images from and to their file formats, and base64 for data URLs: ImageIO on macOS, the `image` crate elsewhere.
#[cfg(not(target_os = "macos"))]
mod portable;
#[cfg(not(target_os = "macos"))]
pub use portable::*;
#[cfg(target_os = "macos")]
mod system;
#[cfg(target_os = "macos")]
pub use system::*;

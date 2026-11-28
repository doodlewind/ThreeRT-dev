//! `navigator.clipboard` text through the general pasteboard (main thread).

#[cfg(target_os = "macos")]
pub fn write(text: &str) -> bool {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    pb.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString })
}

#[cfg(target_os = "macos")]
pub fn read() -> String {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    let pb = NSPasteboard::generalPasteboard();
    pb.stringForType(unsafe { NSPasteboardTypeString }).map(|s| s.to_string()).unwrap_or_default()
}

#[cfg(not(target_os = "macos"))]
pub fn write(_text: &str) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn read() -> String {
    String::new()
}

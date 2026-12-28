//! `navigator.clipboard` text (main thread). `write` says whether the system has taken the text. `read` gives nothing where
//! the clipboard could not be read; one that holds no text is an empty one, as in browsers. (Not on Linux: wl-paste and
//! xclip end in the same way with no text and with no clipboard.)

#[cfg(target_os = "macos")]
pub fn write(text: &str) -> bool {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    pb.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString })
}

#[cfg(target_os = "macos")]
pub fn read() -> Option<String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    let pb = NSPasteboard::generalPasteboard();
    Some(pb.stringForType(unsafe { NSPasteboardTypeString }).map(|s| s.to_string()).unwrap_or_default())
}

/// Another program may have it open for a moment. While the screen is locked none can open it.
#[cfg(target_os = "windows")]
fn open() -> Option<clipboard_win::Clipboard> {
    clipboard_win::Clipboard::new_attempts(5).ok()
}

/// Lines end in CR LF there, whatever the page wrote.
#[cfg(target_os = "windows")]
pub fn write(text: &str) -> bool {
    let text = text.replace("\r\n", "\n").replace(['\r', '\n'], "\r\n");
    open().is_some_and(|_open| clipboard_win::set(clipboard_win::Unicode, &text).is_ok())
}

#[cfg(target_os = "windows")]
pub fn read() -> Option<String> {
    use clipboard_win::{Unicode, formats::CF_UNICODETEXT, get, is_format_avail};
    let _open = open()?;
    if is_format_avail(CF_UNICODETEXT) { get(Unicode).ok() } else { Some(String::new()) }
}

#[cfg(target_os = "linux")]
pub fn write(text: &str) -> bool {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let candidates: &[(&str, &[&str])] = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        &[("wl-copy", &[]), ("xclip", &["-selection", "clipboard"])]
    } else {
        &[("xclip", &["-selection", "clipboard"]), ("xsel", &["--clipboard", "--input"]), ("wl-copy", &[])]
    };
    for (bin, args) in candidates {
        if let Ok(mut child) = Command::new(bin).args(*args).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            if child.wait().is_ok_and(|s| s.success()) {
                return true;
            }
        }
    }
    false
}

#[cfg(target_os = "linux")]
pub fn read() -> Option<String> {
    use std::process::Command;
    let candidates: &[(&str, &[&str])] = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        &[("wl-paste", &["--no-newline"]), ("xclip", &["-o", "-selection", "clipboard"])]
    } else {
        &[("xclip", &["-o", "-selection", "clipboard"]), ("xsel", &["--clipboard", "--output"]), ("wl-paste", &["--no-newline"])]
    };
    for (bin, args) in candidates {
        if let Ok(out) = Command::new(bin).args(*args).output() {
            if out.status.success() {
                return Some(String::from_utf8_lossy(&out.stdout).into_owned());
            }
        }
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn write(_text: &str) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn read() -> Option<String> {
    None
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::{
        ptr::{null, null_mut},
        sync::mpsc::channel,
        thread,
    };
    use windows_sys::Win32::System::StationsAndDesktops::{CreateDesktopW, CreateWindowStationW, SetProcessWindowStation, SetThreadDesktop};
    use windows_sys::Win32::UI::WindowsAndMessaging::CreateWindowExW;
    use windows_sys::w;

    #[test]
    fn text_goes_to_the_clipboard_and_comes_back() {
        // A window station has a clipboard of its own: the user's stays as it is. It opens for threads on its desktops, and
        // one that an earlier run has left may be found again.
        const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
        let desktop = unsafe {
            let station = CreateWindowStationW(null(), 0, MAXIMUM_ALLOWED, null());
            assert!(!station.is_null() && SetProcessWindowStation(station) != 0);
            CreateDesktopW(w!("test"), null(), null(), 0, MAXIMUM_ALLOWED, null()) as usize
        };
        let enter = move || assert!(unsafe { SetThreadDesktop(desktop as _) } != 0);
        enter();
        {
            let _open = open().expect("Windows opens no clipboard while the screen is locked");
            clipboard_win::empty().unwrap();
        }
        assert_eq!(read().as_deref(), Some(""), "nothing on it");
        for (text, back) in [("https://example.com/?room=\u{623f}\u{95f4}\u{1f3ae}", None), ("a\nb\r\nc\rd\n", Some("a\r\nb\r\nc\r\nd\r\n")), ("", None)] {
            assert!(write(text), "{text:?}");
            assert_eq!(read().as_deref(), Some(back.unwrap_or(text)));
        }
        assert!(write("kept"));
        let ((opened, is_open), (done, wait)) = (channel(), channel::<()>());
        let other = thread::spawn(move || {
            enter();
            // It is a window that has the clipboard open for itself, as other programs' do.
            let window = unsafe { CreateWindowExW(0, w!("STATIC"), null(), 0, 0, 0, 0, 0, null_mut(), null_mut(), null_mut(), null()) };
            let _open = clipboard_win::Clipboard::new_for(window as _).unwrap();
            opened.send(()).unwrap();
            wait.recv().unwrap();
        });
        is_open.recv().unwrap();
        assert!(!write("lost") && read().is_none(), "another has it open");
        done.send(()).unwrap();
        other.join().unwrap();
        assert_eq!(read().as_deref(), Some("kept"));
    }
}

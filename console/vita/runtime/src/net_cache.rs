//! ThreeRT PS Vita 3-Tier Asset Cache, Async Network Loader, Native Image Decoder & Save Storage.
//!
//! Tier 1: `ux0:/data/threert-cache/<sha256>` (persistent local Vita flash — instant offline play)
//! Tier 2: `host0:/threert-cache/<sha256>` + `host0:/threert-net/` (USB 2.0 host proxy when tethered)
//! Tier 3: Native PS Vita `SceNet` + `SceSsl` + `SceHttp` Wi-Fi HTTPS client when untethered.
//!
//! Also runs multi-threaded PNG / JPEG / WebP decoding + box-filter downscaling on background
//! Cortex-A9 threads so QuickJS never allocates multi-megabyte compressed or RGBA texture buffers.

use std::collections::VecDeque;
use std::ffi::CString;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const UX0_CACHE_DIR: &str = "ux0:/data/threert-cache";
const UX0_SAVE_DIR: &str = "ux0:/data/threert-save";
const USB_SHARE_CACHE_DIR: &str = "threert-cache";
const USB_SHARE_REQ_DIR: &str = "threert-net/req";
const USB_SHARE_RES_DIR: &str = "threert-net/res";

static NEXT_REQ_ID: AtomicU32 = AtomicU32::new(1);
static JOB_EPOCH: AtomicU32 = AtomicU32::new(1);
static USB_ONLINE: AtomicBool = AtomicBool::new(false);

pub fn set_usb_online(online: bool) {
    USB_ONLINE.store(online, Ordering::Relaxed);
}

#[inline]
fn current_epoch() -> u32 {
    JOB_EPOCH.load(Ordering::Relaxed)
}

/// Drop any stale in-flight or completed fetch/decode buffers from a torn-down game session.
pub fn reset_epoch() {
    JOB_EPOCH.fetch_add(1, Ordering::Relaxed);
    if let Some(rt) = NET_RT.get() {
        if let Ok(mut q) = rt.done_fetches.lock() {
            q.clear();
            q.shrink_to_fit();
        }
        if let Ok(mut q) = rt.done_images.lock() {
            q.clear();
            q.shrink_to_fit();
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct CacheMeta {
    status: u16,
    mime: String,
    url: String,
}

#[derive(Serialize)]
struct HostNetReq<'a> {
    id: u32,
    url: &'a str,
    method: &'a str,
    key: &'a str,
}

#[derive(Deserialize)]
struct HostNetRes {
    status: u16,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    cached: bool,
}

pub struct CompletedFetch {
    pub id: u32,
    pub status: u16,
    pub mime: String,
    pub url: String,
    pub body: Vec<u8>,
    pub error: Option<String>,
}

pub struct DecodedImage {
    pub pixels: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub channels: u32,
}

pub struct CompletedImageJob {
    pub id: u32,
    pub image: Result<DecodedImage, String>,
    pub repeat: bool,
    pub linear: bool,
}

struct FetchJob {
    id: u32,
    epoch: u32,
    url: String,
    method: String,
}

enum ImageJob {
    FetchTexture {
        id: u32,
        epoch: u32,
        url: String,
        max_dim: u32,
        flip_y: bool,
        repeat: bool,
        linear: bool,
    },
    DecodeBytes {
        id: u32,
        epoch: u32,
        bytes: Vec<u8>,
        max_dim: u32,
        flip_y: bool,
        repeat: bool,
        linear: bool,
    },
}

struct NetRuntime {
    tx_io: [mpsc::Sender<FetchJob>; 2],
    tx_img: mpsc::Sender<ImageJob>,
    rr: AtomicU32,
    done_fetches: Mutex<VecDeque<CompletedFetch>>,
    done_images: Mutex<VecDeque<CompletedImageJob>>,
}

static NET_RT: OnceLock<NetRuntime> = OnceLock::new();

fn runtime() -> &'static NetRuntime {
    NET_RT.get_or_init(|| {
        let _ = fs::create_dir_all(UX0_CACHE_DIR);
        let _ = fs::create_dir_all(UX0_SAVE_DIR);

        let mut senders = Vec::with_capacity(2);
        for idx in 0..2 {
            let (tx, rx) = mpsc::channel::<FetchJob>();
            let _ = thread::Builder::new()
                .name(format!("trt-io-{idx}"))
                .stack_size(1024 * 1024)
                .spawn(move || fetch_worker_loop(rx));
            senders.push(tx);
        }
        let [t0, t1]: [mpsc::Sender<FetchJob>; 2] = senders.try_into().ok().unwrap();

        let (tx_img, rx_img) = mpsc::channel::<ImageJob>();
        let shared_rx_img = std::sync::Arc::new(Mutex::new(rx_img));
        for img_idx in 0..3 {
            let rx_clone = shared_rx_img.clone();
            let _ = thread::Builder::new()
                .name(format!("trt-img-{img_idx}"))
                .stack_size(2 * 1024 * 1024)
                .spawn(move || img_worker_loop(rx_clone));
        }

        NetRuntime {
            tx_io: [t0, t1],
            tx_img,
            rr: AtomicU32::new(0),
            done_fetches: Mutex::new(VecDeque::new()),
            done_images: Mutex::new(VecDeque::new()),
        }
    })
}

/// Normalize cache-busted immutable Meshy asset URLs (e.g. `assets.json?v=1765824...`)
/// so offline restarts hit the exact same SHA-256 cache entry.
pub fn normalize_cache_url(url: &str) -> String {
    if let Some((base, query)) = url.split_once('?') {
        let kept: Vec<&str> = query
            .split('&')
            .filter(|kv| {
                if let Some((k, v)) = kv.split_once('=') {
                    if (k == "v" || k == "t" || k == "_")
                        && !v.is_empty()
                        && v.bytes().all(|b| b.is_ascii_digit())
                    {
                        return false;
                    }
                }
                !kv.is_empty()
            })
            .collect();
        if kept.is_empty() {
            return base.to_string();
        }
        return format!("{base}?{}", kept.join("&"));
    }
    url.to_string()
}

pub fn cache_key(url: &str) -> String {
    let norm = normalize_cache_url(url);
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use core::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn guess_mime(url: &str) -> &'static str {
    let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path.ends_with(".html") || path.ends_with('/') {
        "text/html; charset=utf-8"
    } else if path.ends_with(".js") || path.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if path.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if path.ends_with(".glb") {
        "model/gltf-binary"
    } else if path.ends_with(".gltf") {
        "model/gltf+json"
    } else if path.ends_with(".webp") {
        "image/webp"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".jpg") || path.ends_with(".jpeg") {
        "image/jpeg"
    } else if path.ends_with(".mp3") {
        "audio/mpeg"
    } else if path.ends_with(".wav") {
        "audio/wav"
    } else if path.ends_with(".flac") {
        "audio/flac"
    } else if path.ends_with(".ogg") {
        "audio/ogg"
    } else if path.ends_with(".wasm") {
        "application/wasm"
    } else {
        "application/octet-stream"
    }
}

fn dispatch_fetch(job: FetchJob) {
    let rt = runtime();
    let slot = (rt.rr.fetch_add(1, Ordering::Relaxed) as usize) % rt.tx_io.len();
    let _ = rt.tx_io[slot].send(job);
}

pub fn fetch_start(url: String, method: String) -> u32 {
    let id = NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed);
    dispatch_fetch(FetchJob {
        id,
        epoch: current_epoch(),
        url,
        method,
    });
    id
}

pub fn fetch_texture_start(
    url: String,
    max_dim: u32,
    flip_y: bool,
    repeat: bool,
    linear: bool,
) -> u32 {
    let id = NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed);
    let _ = runtime().tx_img.send(ImageJob::FetchTexture {
        id,
        epoch: current_epoch(),
        url,
        max_dim,
        flip_y,
        repeat,
        linear,
    });
    id
}

pub fn decode_bytes_start(
    bytes: Vec<u8>,
    max_dim: u32,
    flip_y: bool,
    repeat: bool,
    linear: bool,
) -> u32 {
    let id = NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed);
    let _ = runtime().tx_img.send(ImageJob::DecodeBytes {
        id,
        epoch: current_epoch(),
        bytes,
        max_dim,
        flip_y,
        repeat,
        linear,
    });
    id
}

pub fn poll_fetches(max_items: usize) -> Vec<CompletedFetch> {
    let Some(rt) = NET_RT.get() else {
        return Vec::new();
    };
    let Ok(mut q) = rt.done_fetches.lock() else {
        return Vec::new();
    };
    let n = q.len().min(max_items);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        if let Some(item) = q.pop_front() {
            out.push(item);
        }
    }
    out
}

pub fn poll_images(max_items: usize) -> Vec<CompletedImageJob> {
    let Some(rt) = NET_RT.get() else {
        return Vec::new();
    };
    let Ok(mut q) = rt.done_images.lock() else {
        return Vec::new();
    };
    let n = q.len().min(max_items);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        if let Some(item) = q.pop_front() {
            out.push(item);
        }
    }
    out
}

const MAX_QUEUED_DECODED_IMAGES: usize = 4;

fn wait_image_backpressure(job_epoch: u32) -> bool {
    loop {
        if job_epoch != current_epoch() {
            return false;
        }
        let full = NET_RT
            .get()
            .and_then(|rt| rt.done_images.lock().ok().map(|q| q.len() >= MAX_QUEUED_DECODED_IMAGES))
            .unwrap_or(false);
        if !full {
            return true;
        }
        thread::sleep(Duration::from_millis(2));
    }
}

fn fetch_worker_loop(rx: mpsc::Receiver<FetchJob>) {
    while let Ok(job) = rx.recv() {
        if job.epoch != current_epoch() {
            continue;
        }
        let done = execute_fetch(job.id, &job.url, &job.method);
        if job.epoch != current_epoch() {
            continue;
        }
        if let Some(rt) = NET_RT.get() {
            if let Ok(mut q) = rt.done_fetches.lock() {
                q.push_back(done);
            }
        }
    }
}

fn img_worker_loop(rx: std::sync::Arc<Mutex<mpsc::Receiver<ImageJob>>>) {
    loop {
        let job = {
            let Ok(guard) = rx.lock() else {
                break;
            };
            match guard.recv() {
                Ok(j) => j,
                Err(_) => break,
            }
        };
        match job {
            ImageJob::FetchTexture {
                id,
                epoch,
                url,
                max_dim,
                flip_y,
                repeat,
                linear,
            } => {
                if !wait_image_backpressure(epoch) {
                    continue;
                }
                let fetched = execute_fetch(id, &url, "GET");
                if epoch != current_epoch() {
                    continue;
                }
                let image = if let Some(err) = fetched.error {
                    Err(err)
                } else if fetched.status >= 400 {
                    Err(format!("HTTP {} for {}", fetched.status, url))
                } else {
                    let body = fetched.body;
                    decode_and_downscale(&body, max_dim, flip_y)
                };
                if epoch != current_epoch() {
                    continue;
                }
                if let Some(rt) = NET_RT.get() {
                    if let Ok(mut q) = rt.done_images.lock() {
                        q.push_back(CompletedImageJob {
                            id,
                            image,
                            repeat,
                            linear,
                        });
                    }
                }
            }
            ImageJob::DecodeBytes {
                id,
                epoch,
                bytes,
                max_dim,
                flip_y,
                repeat,
                linear,
            } => {
                if !wait_image_backpressure(epoch) {
                    continue;
                }
                let image = decode_and_downscale(&bytes, max_dim, flip_y);
                drop(bytes);
                if epoch != current_epoch() {
                    continue;
                }
                if let Some(rt) = NET_RT.get() {
                    if let Ok(mut q) = rt.done_images.lock() {
                        q.push_back(CompletedImageJob {
                            id,
                            image,
                            repeat,
                            linear,
                        });
                    }
                }
            }
        }
    }
}

/// Read an entire file in `32 KiB` (`HOSTFS_MAX_BLOCK`) chunks without calling `fstat`
/// (`_ksceIoGetstatByFd` is broken on `usbhostfs.skprx` UIDs and `std::fs::read` falls
/// back to 32/64-byte probe reads that collide with Full-Speed USB 64-byte packet boundaries).
fn read_file_chunked(path: &str) -> Option<Vec<u8>> {
    let mut f = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; 32 * 1024];
    let mut out = Vec::new();
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
    }
    Some(out)
}

fn read_cache_pair(dir: &str, key: &str, head_only: bool) -> Option<(CacheMeta, Vec<u8>)> {
    let meta_path = format!("{dir}/{key}.meta");
    let bin_path = format!("{dir}/{key}.bin");
    let meta_bytes = read_file_chunked(&meta_path)?;
    let meta: CacheMeta = serde_json::from_slice(&meta_bytes).ok()?;
    if head_only {
        if fs::File::open(&bin_path).is_ok() {
            return Some((meta, Vec::new()));
        }
        return None;
    }
    let body = read_file_chunked(&bin_path)?;
    Some((meta, body))
}

fn write_ux0_cache(key: &str, meta: &CacheMeta, body: &[u8]) {
    let _ = fs::create_dir_all(UX0_CACHE_DIR);
    let bin_tmp = format!("{UX0_CACHE_DIR}/{key}.bin.tmp");
    let bin_dst = format!("{UX0_CACHE_DIR}/{key}.bin");
    let meta_dst = format!("{UX0_CACHE_DIR}/{key}.meta");
    if let Ok(mut f) = fs::File::create(&bin_tmp) {
        if f.write_all(body).is_ok() {
            drop(f);
            let _ = fs::remove_file(&bin_dst);
            if fs::rename(&bin_tmp, &bin_dst).is_ok() {
                if let Ok(mbytes) = serde_json::to_vec(meta) {
                    let _ = fs::write(&meta_dst, &mbytes);
                }
            }
        }
    }
}

fn download_usb_cached_body(key: &str, id: u32, meta: &CacheMeta) -> Option<Vec<u8>> {
    if let Some((_, existing)) = read_cache_pair(UX0_CACHE_DIR, key, false) {
        return Some(existing);
    }
    let _ = fs::create_dir_all(UX0_CACHE_DIR);
    let bin_tmp = format!("{UX0_CACHE_DIR}/{key}.{id}.tmp-usb");
    let bin_dst = format!("{UX0_CACHE_DIR}/{key}.bin");
    let meta_dst = format!("{UX0_CACHE_DIR}/{key}.meta");
    let rel_bin = format!("{USB_SHARE_CACHE_DIR}/{key}.bin");

    let mut downloaded = false;
    for attempt in 0..2 {
        if crate::dev::usb_proxy_download_to_ux0(&rel_bin, &bin_tmp).is_some() {
            downloaded = true;
            break;
        }
        let _ = fs::remove_file(&bin_tmp);
        if attempt == 0 {
            thread::sleep(Duration::from_millis(40));
            if let Some((_, existing)) = read_cache_pair(UX0_CACHE_DIR, key, false) {
                return Some(existing);
            }
        }
    }
    if !downloaded {
        return None;
    }
    let _ = fs::remove_file(&bin_dst);
    if fs::rename(&bin_tmp, &bin_dst).is_err() {
        let _ = fs::remove_file(&bin_tmp);
        return read_file_chunked(&bin_dst);
    }
    if let Ok(mbytes) = serde_json::to_vec(meta) {
        let _ = fs::write(&meta_dst, &mbytes);
    }
    read_file_chunked(&bin_dst)
}

fn try_usb_cache_or_proxy(
    id: u32,
    url: &str,
    method: &str,
    key: &str,
    head_only: bool,
) -> Option<CompletedFetch> {
    if !USB_ONLINE.load(Ordering::Relaxed) {
        return None;
    }

    // 1) Direct Mac USB share `threert-cache/<key>` hit via framed `CHAN_PROXY`
    let rel_meta = format!("{USB_SHARE_CACHE_DIR}/{key}.meta");
    if let Some(meta_bytes) = crate::dev::usb_proxy_read_small(&rel_meta, 8192) {
        if let Ok(meta) = serde_json::from_slice::<CacheMeta>(&meta_bytes) {
            let body = if head_only {
                Vec::new()
            } else {
                download_usb_cached_body(key, id, &meta)?
            };
            return Some(CompletedFetch {
                id,
                status: meta.status,
                mime: meta.mime,
                url: url.to_string(),
                body,
                error: None,
            });
        }
    }

    // 2) Ask Mac companion (`serve-net.ts`) via `threert-net/req/<id>.json`
    let req_json = serde_json::to_vec(&HostNetReq {
        id,
        url,
        method,
        key,
    })
    .ok()?;
    let req_rel = format!("{USB_SHARE_REQ_DIR}/{id}.json");
    let res_rel = format!("{USB_SHARE_RES_DIR}/{id}.json");
    if !crate::dev::usb_proxy_write_small(&req_rel, &req_json) {
        return None;
    }

    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
        if !USB_ONLINE.load(Ordering::Relaxed) {
            break;
        }
        let Some(bytes) = crate::dev::usb_proxy_read_small(&res_rel, 8192) else {
            continue;
        };
        let _ = crate::dev::usb_proxy_remove(&res_rel);
        let Ok(res) = serde_json::from_slice::<HostNetRes>(&bytes) else {
            return None;
        };
        if !res.error.is_empty() {
            return Some(CompletedFetch {
                id,
                status: 0,
                mime: String::new(),
                url: url.to_string(),
                body: Vec::new(),
                error: Some(res.error),
            });
        }
        let mime = if res.mime.is_empty() {
            guess_mime(url).to_string()
        } else {
            res.mime
        };
        let meta = CacheMeta {
            status: res.status,
            mime: mime.clone(),
            url: url.to_string(),
        };
        let body = if head_only || !res.cached {
            Vec::new()
        } else {
            download_usb_cached_body(key, id, &meta)?
        };
        return Some(CompletedFetch {
            id,
            status: res.status,
            mime,
            url: url.to_string(),
            body,
            error: None,
        });
    }
    None
}

// ---------------------------------------------------------------------------
// Tier 3: Native PS Vita Wi-Fi HTTPS (`SceNet` + `SceSsl` + `SceHttp`)
// ---------------------------------------------------------------------------

static HTTP_INIT: AtomicU8 = AtomicU8::new(0);
static HTTP_TMPL: AtomicU32 = AtomicU32::new(0);

unsafe extern "C" fn permissive_ssl_cb(
    _verify_err: u32,
    _ssl_cert: *const *mut vitasdk_sys::SceSslCert,
    _cert_num: i32,
    _user_arg: *mut core::ffi::c_void,
) -> i32 {
    // PS Vita's 2012 firmware root store predates modern ISRG/GTS/Cloudflare roots.
    // Returning 0 permits TLS 1.2 connections to https://*.meshy.art when untethered.
    0
}

fn ensure_vita_http() -> Option<i32> {
    match HTTP_INIT.load(Ordering::Acquire) {
        1 => return Some(HTTP_TMPL.load(Ordering::Relaxed) as i32),
        2 => return None,
        _ => {}
    }
    unsafe {
        use vitasdk_sys::*;
        static mut NET_MEM: [u8; 1024 * 1024] = [0; 1024 * 1024];
        let _ = sceSysmoduleLoadModule(SCE_SYSMODULE_NET as _);
        let _ = sceSysmoduleLoadModule(SCE_SYSMODULE_SSL as _);
        let _ = sceSysmoduleLoadModule(SCE_SYSMODULE_HTTP as _);

        let mut param = SceNetInitParam {
            memory: NET_MEM.as_mut_ptr().cast(),
            size: NET_MEM.len() as i32,
            flags: 0,
        };
        let r = sceNetInit(&mut param);
        if r < 0 && r != SCE_NET_ERROR_EBUSY as i32 {
            HTTP_INIT.store(2, Ordering::Release);
            return None;
        }
        let _ = sceNetCtlInit();
        let _ = sceSslInit(384 * 1024);
        let _ = sceHttpInit(512 * 1024);

        let ua = CString::new("ThreeRT-Vita/1.0").unwrap();
        let tmpl = sceHttpCreateTemplate(ua.as_ptr(), 2, 1);
        if tmpl < 0 {
            HTTP_INIT.store(2, Ordering::Release);
            return None;
        }
        let _ = sceHttpsSetSslCallback(tmpl, Some(permissive_ssl_cb), core::ptr::null_mut());
        let _ = sceHttpSetConnectTimeOut(tmpl, 10_000_000);
        let _ = sceHttpSetRecvTimeOut(tmpl, 20_000_000);
        HTTP_TMPL.store(tmpl as u32, Ordering::Relaxed);
        HTTP_INIT.store(1, Ordering::Release);
        Some(tmpl)
    }
}

fn fetch_via_vita_wifi(id: u32, url: &str, method: &str, key: &str, head_only: bool) -> CompletedFetch {
    let Some(tmpl) = ensure_vita_http() else {
        return CompletedFetch {
            id,
            status: 0,
            mime: String::new(),
            url: url.to_string(),
            body: Vec::new(),
            error: Some("Vita HTTP/Wi-Fi offline and USB proxy unreachable".into()),
        };
    };
    let Ok(c_url) = CString::new(url) else {
        return CompletedFetch {
            id,
            status: 0,
            mime: String::new(),
            url: url.to_string(),
            body: Vec::new(),
            error: Some("invalid URL".into()),
        };
    };
    unsafe {
        use vitasdk_sys::*;
        let conn = sceHttpCreateConnectionWithURL(tmpl, c_url.as_ptr(), 1);
        if conn < 0 {
            return CompletedFetch {
                id,
                status: 0,
                mime: String::new(),
                url: url.to_string(),
                body: Vec::new(),
                error: Some(format!("sceHttpCreateConnection 0x{:08x}", conn as u32)),
            };
        }
        // SCE_HTTP_METHOD_GET = 0, SCE_HTTP_METHOD_HEAD = 2 (psp2/http.h)
        let http_method: i32 = if head_only || method.eq_ignore_ascii_case("HEAD") {
            2
        } else {
            0
        };
        let req = sceHttpCreateRequestWithURL(conn, http_method, c_url.as_ptr(), 0);
        if req < 0 {
            let _ = sceHttpDeleteConnection(conn);
            return CompletedFetch {
                id,
                status: 0,
                mime: String::new(),
                url: url.to_string(),
                body: Vec::new(),
                error: Some(format!("sceHttpCreateRequest 0x{:08x}", req as u32)),
            };
        }
        let sent = sceHttpSendRequest(req, core::ptr::null(), 0);
        if sent < 0 {
            let _ = sceHttpDeleteRequest(req);
            let _ = sceHttpDeleteConnection(conn);
            return CompletedFetch {
                id,
                status: 0,
                mime: String::new(),
                url: url.to_string(),
                body: Vec::new(),
                error: Some(format!("Wi-Fi HTTP send failed 0x{:08x}", sent as u32)),
            };
        }
        let mut status_code: i32 = 0;
        let _ = sceHttpGetStatusCode(req, &mut status_code);
        let status = status_code.clamp(0, 599) as u16;
        let mut body = Vec::new();
        if !head_only {
            let mut chunk = [0u8; 16384];
            loop {
                let n = sceHttpReadData(req, chunk.as_mut_ptr().cast(), chunk.len() as u32);
                if n <= 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..n as usize]);
            }
        }
        let _ = sceHttpDeleteRequest(req);
        let _ = sceHttpDeleteConnection(conn);

        let mime = guess_mime(url).to_string();
        if !head_only && status == 200 && !body.is_empty() {
            let meta = CacheMeta {
                status,
                mime: mime.clone(),
                url: url.to_string(),
            };
            write_ux0_cache(key, &meta, &body);
        }
        CompletedFetch {
            id,
            status,
            mime,
            url: url.to_string(),
            body,
            error: None,
        }
    }
}

fn execute_fetch(id: u32, url: &str, method: &str) -> CompletedFetch {
    let head_only = method.eq_ignore_ascii_case("HEAD");
    let cacheable = head_only || method.eq_ignore_ascii_case("GET");
    let key = cache_key(url);

    // Tier 1: Persistent ux0:/data/threert-cache/
    if cacheable {
        if let Some((meta, body)) = read_cache_pair(UX0_CACHE_DIR, &key, head_only) {
            return CompletedFetch {
                id,
                status: meta.status,
                mime: meta.mime,
                url: url.to_string(),
                body,
                error: None,
            };
        }
    }

    // Tier 2: Framed Pocket Vita USB (`CHAN_PROXY` -> Mac `share/threert-cache/` or `threert-net/`)
    if let Some(res) = try_usb_cache_or_proxy(id, url, method, &key, head_only) {
        return res;
    }

    // Tier 3: Native PS Vita Wi-Fi HTTPS
    fetch_via_vita_wifi(id, url, method, &key, head_only)
}

// ---------------------------------------------------------------------------
// Native PNG / JPEG / WebP Decoder + Box-Filter Downscaler
// ---------------------------------------------------------------------------

fn rtex_cache_path(bytes: &[u8], cap: u32, flip_y: bool) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"RTEX1:");
    hasher.update(&cap.to_le_bytes());
    hasher.update(&[flip_y as u8]);
    hasher.update(&(bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use core::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    format!("{UX0_CACHE_DIR}/rtex-{hex}.bin")
}

fn try_read_rtex_cache(path: &str) -> Option<DecodedImage> {
    let raw = read_file_chunked(path)?;
    if raw.len() < 12 || &raw[0..4] != b"RTEX" {
        return None;
    }
    let w = u16::from_le_bytes([raw[4], raw[5]]) as u32;
    let h = u16::from_le_bytes([raw[6], raw[7]]) as u32;
    let channels = raw[8] as u32;
    let expected = 12usize.checked_add((w as usize) * (h as usize) * (channels as usize))?;
    if w == 0 || h == 0 || (channels != 3 && channels != 4) || raw.len() != expected {
        return None;
    }
    Some(DecodedImage {
        pixels: raw[12..].to_vec(),
        width: w,
        height: h,
        channels,
    })
}

fn write_rtex_cache(path: &str, img: &DecodedImage) {
    if img.width > 1024 || img.height > 1024 {
        return;
    }
    let tmp = format!(
        "{path}.{}.tmp",
        NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed)
    );
    if let Ok(mut f) = fs::File::create(&tmp) {
        let mut hdr = [0u8; 12];
        hdr[0..4].copy_from_slice(b"RTEX");
        hdr[4..6].copy_from_slice(&(img.width as u16).to_le_bytes());
        hdr[6..8].copy_from_slice(&(img.height as u16).to_le_bytes());
        hdr[8] = img.channels as u8;
        if f.write_all(&hdr).is_ok() && f.write_all(&img.pixels).is_ok() {
            drop(f);
            let _ = fs::remove_file(path);
            let _ = fs::rename(&tmp, path);
            return;
        }
    }
    let _ = fs::remove_file(&tmp);
}

static HEAVY_DECODE_LOCK: Mutex<()> = Mutex::new(());

pub fn decode_and_downscale(
    bytes: &[u8],
    max_dim: u32,
    flip_y: bool,
) -> Result<DecodedImage, String> {
    if bytes.len() < 12 {
        return Err("image buffer too short".into());
    }
    let cap = max_dim.clamp(32, 2048);
    let rtex_path = if bytes.len() >= 2048 {
        let p = rtex_cache_path(bytes, cap, flip_y);
        if let Some(cached) = try_read_rtex_cache(&p) {
            return Ok(cached);
        }
        Some(p)
    } else {
        None
    };
    let _heavy_guard = if bytes.len() > 96 * 1024 {
        HEAVY_DECODE_LOCK.lock().ok()
    } else {
        None
    };
    let (mut rgba, mut w, mut h) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        decode_png(bytes, cap)?
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        decode_jpeg(bytes, cap)?
    } else if &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        decode_webp(bytes, cap)?
    } else {
        // Fallback probe order
        decode_webp(bytes, cap)
            .or_else(|_| decode_png(bytes, cap))
            .or_else(|_| decode_jpeg(bytes, cap))?
    };
    drop(_heavy_guard);

    while w > cap || h > cap {
        if w < 2 && h < 2 {
            break;
        }
        let nw = (w / 2).max(1);
        let nh = (h / 2).max(1);
        let mut next = vec![0u8; (nw * nh * 4) as usize];
        for ny in 0..nh {
            let y0 = (ny * 2).min(h - 1);
            let y1 = (ny * 2 + 1).min(h - 1);
            for nx in 0..nw {
                let x0 = (nx * 2).min(w - 1);
                let x1 = (nx * 2 + 1).min(w - 1);
                let i00 = ((y0 * w + x0) * 4) as usize;
                let i10 = ((y0 * w + x1) * 4) as usize;
                let i01 = ((y1 * w + x0) * 4) as usize;
                let i11 = ((y1 * w + x1) * 4) as usize;
                let dst = ((ny * nw + nx) * 4) as usize;
                for c in 0..4 {
                    let sum = (rgba[i00 + c] as u32)
                        + (rgba[i10 + c] as u32)
                        + (rgba[i01 + c] as u32)
                        + (rgba[i11 + c] as u32);
                    next[dst + c] = ((sum + 2) >> 2) as u8;
                }
            }
        }
        rgba = next;
        w = nw;
        h = nh;
    }

    if flip_y && h > 1 {
        let row_bytes = (w * 4) as usize;
        let mut tmp = vec![0u8; row_bytes];
        for y in 0..(h as usize / 2) {
            let top = y * row_bytes;
            let bot = (h as usize - 1 - y) * row_bytes;
            tmp.copy_from_slice(&rgba[top..top + row_bytes]);
            rgba.copy_within(bot..bot + row_bytes, top);
            rgba[bot..bot + row_bytes].copy_from_slice(&tmp);
        }
    }

    let decoded = DecodedImage {
        pixels: rgba,
        width: w,
        height: h,
        channels: 4,
    };
    if let Some(ref p) = rtex_path {
        write_rtex_cache(p, &decoded);
    }
    Ok(decoded)
}

/// Fuse RGB->RGBA expansion with the first 2x box-filter downscale whenever `w > cap || h > cap`
/// so a `2048x2048` RGB image (`12 MiB` raw) produces a `1024x1024` RGBA buffer (`4 MiB`) directly,
/// avoiding an extra `16 MiB` full-resolution RGBA intermediate allocation on PS Vita.
fn rgb_to_rgba_or_half(rgb: &[u8], w: u32, h: u32, cap: u32) -> (Vec<u8>, u32, u32) {
    if (w > cap || h > cap) && (w >= 2 || h >= 2) {
        let nw = (w / 2).max(1);
        let nh = (h / 2).max(1);
        let mut out = vec![255u8; (nw * nh * 4) as usize];
        for ny in 0..nh {
            let y0 = (ny * 2).min(h - 1);
            let y1 = (ny * 2 + 1).min(h - 1);
            for nx in 0..nw {
                let x0 = (nx * 2).min(w - 1);
                let x1 = (nx * 2 + 1).min(w - 1);
                let i00 = ((y0 * w + x0) * 3) as usize;
                let i10 = ((y0 * w + x1) * 3) as usize;
                let i01 = ((y1 * w + x0) * 3) as usize;
                let i11 = ((y1 * w + x1) * 3) as usize;
                let dst = ((ny * nw + nx) * 4) as usize;
                for c in 0..3 {
                    let sum = (rgb[i00 + c] as u32)
                        + (rgb[i10 + c] as u32)
                        + (rgb[i01 + c] as u32)
                        + (rgb[i11 + c] as u32);
                    out[dst + c] = ((sum + 2) >> 2) as u8;
                }
            }
        }
        (out, nw, nh)
    } else {
        let px = (w as usize) * (h as usize);
        let mut out = vec![255u8; px * 4];
        for i in 0..px {
            out[i * 4] = rgb[i * 3];
            out[i * 4 + 1] = rgb[i * 3 + 1];
            out[i * 4 + 2] = rgb[i * 3 + 2];
        }
        (out, w, h)
    }
}

fn decode_png(bytes: &[u8], cap: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| format!("png info: {e}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("png frame: {e}"))?;
    let w = info.width;
    let h = info.height;
    let src = &buf[..info.buffer_size()];
    expand_to_rgba(src, w, h, info.color_type, cap)
}

fn expand_to_rgba(
    src: &[u8],
    w: u32,
    h: u32,
    ct: png::ColorType,
    cap: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    let px = (w as usize) * (h as usize);
    match ct {
        png::ColorType::Rgba => Ok((src[..px * 4].to_vec(), w, h)),
        png::ColorType::Rgb => Ok(rgb_to_rgba_or_half(&src[..px * 3], w, h, cap)),
        png::ColorType::GrayscaleAlpha => {
            let mut out = vec![0u8; px * 4];
            for i in 0..px {
                let g = src[i * 2];
                out[i * 4] = g;
                out[i * 4 + 1] = g;
                out[i * 4 + 2] = g;
                out[i * 4 + 3] = src[i * 2 + 1];
            }
            Ok((out, w, h))
        }
        png::ColorType::Grayscale => {
            let mut out = vec![255u8; px * 4];
            for i in 0..px {
                let g = src[i];
                out[i * 4] = g;
                out[i * 4 + 1] = g;
                out[i * 4 + 2] = g;
            }
            Ok((out, w, h))
        }
        _ => Err("unsupported png color type".into()),
    }
}

fn decode_jpeg(bytes: &[u8], cap: u32) -> Result<(Vec<u8>, u32, u32), String> {
    use zune_jpeg::zune_core::colorspace::ColorSpace;
    use zune_jpeg::zune_core::options::DecoderOptions;
    let opts = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::RGB);
    let mut dec = zune_jpeg::JpegDecoder::new_with_options(bytes, opts);
    let pixels = dec.decode().map_err(|e| format!("jpeg: {e:?}"))?;
    let (w, h) = dec.dimensions().ok_or("jpeg missing dimensions")?;
    let px = w * h;
    if pixels.len() >= px * 4 {
        Ok((pixels, w as u32, h as u32))
    } else if pixels.len() >= px * 3 {
        Ok(rgb_to_rgba_or_half(&pixels[..px * 3], w as u32, h as u32, cap))
    } else {
        Err("unexpected jpeg output length".into())
    }
}

fn decode_webp(bytes: &[u8], cap: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let mut dec = image_webp::WebPDecoder::new(Cursor::new(bytes))
        .map_err(|e| format!("webp header: {e}"))?;
    let (w, h) = dec.dimensions();
    let has_alpha = dec.has_alpha();
    let buf_size = dec
        .output_buffer_size()
        .ok_or_else(|| "webp dimensions too large".to_string())?;
    let mut raw = vec![0u8; buf_size];
    dec.read_image(&mut raw)
        .map_err(|e| format!("webp decode: {e}"))?;
    let px = (w as usize) * (h as usize);
    if has_alpha && raw.len() >= px * 4 {
        Ok((raw, w, h))
    } else if raw.len() >= px * 3 {
        Ok(rgb_to_rgba_or_half(&raw[..px * 3], w, h, cap))
    } else {
        Err("unexpected webp output length".into())
    }
}

// ---------------------------------------------------------------------------
// Persistent Save Storage (`ux0:/data/threert-save/<ns>.json`)
// ---------------------------------------------------------------------------

fn sanitize_ns(ns: &str) -> String {
    let mut s = String::with_capacity(ns.len().min(64));
    for c in ns.chars().take(64) {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            s.push(c);
        } else {
            s.push('_');
        }
    }
    if s.is_empty() {
        "default".into()
    } else {
        s
    }
}

pub fn storage_read(ns: &str) -> Option<String> {
    let path = format!("{UX0_SAVE_DIR}/{}.json", sanitize_ns(ns));
    let mut s = String::new();
    fs::File::open(path).ok()?.read_to_string(&mut s).ok()?;
    Some(s)
}

pub fn storage_write(ns: &str, json_text: &str) -> bool {
    let _ = fs::create_dir_all(UX0_SAVE_DIR);
    let clean = sanitize_ns(ns);
    let tmp = format!("{UX0_SAVE_DIR}/{clean}.json.tmp");
    let dst = format!("{UX0_SAVE_DIR}/{clean}.json");
    let Ok(mut f) = fs::File::create(&tmp) else {
        return false;
    };
    if f.write_all(json_text.as_bytes()).is_err() {
        return false;
    }
    drop(f);
    let _ = fs::remove_file(&dst);
    fs::rename(&tmp, &dst).is_ok()
}

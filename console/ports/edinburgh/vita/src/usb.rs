//! Development-only integration with the unmodified Pocket Devkit host.
use crate::walk::{Pad, Walk};
use crate::{
    dev,
    dev_protocol::{self, Op},
    devmenu::Action,
};
use serde::Deserialize;
use serde_json::json;

pub const APP: &str = "EdinburghRT";

#[derive(Deserialize)]
struct Segment(f32, u32, [f32; 4]);

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Control {
    view: usize,
    stop: u32,
    pub budget: Option<u32>,
    nursery: Option<u32>,
    pub detail: Option<f32>,
    buttons: u32,
    axes: [f32; 4],
    seconds: f32,
    repeat: u32,
    // The whole route is loaded once. Leave display timing and the detail
    // controller running across every weather change and camera cut.
    sequence: Vec<Segment>,
    #[serde(skip)]
    pub step: usize,
    #[serde(skip)]
    into_step: f32,
    /// Follow a real pedestrian, or a car as 17 or 18, at a repeatable
    /// camera distance for mesh QA.
    portrait: usize,
    /// Frame a title-screen photograph without the LiveArea gate covering the player.
    side: f32,
    range: f32,
    orbit: f32,
    /// A frame that somebody wrote, drawn in place of the game's: the camera, the
    /// traveller, the cars, the people and the sky, as aot/game.ts lays them out.
    packet: Vec<f32>,
    #[serde(skip)]
    idle: f32,
    #[serde(skip)]
    pub elapsed: f32,
    record: usize,
    pub after: f32,
    #[serde(skip)]
    pub clip: Option<crate::record::Clip>,
    pub tag: String,
    pub help: bool,
}

impl Control {
    pub fn input(&mut self, dt: f32, pad: Pad, tour: f32) -> Pad {
        self.elapsed += dt;
        if !self.sequence.is_empty() {
            self.into_step += dt;
            while let Some(&Segment(duration, buttons, axes)) = self.sequence.get(self.step) {
                if self.into_step < duration {
                    return Pad { axes, buttons };
                }
                self.into_step -= duration;
                self.step += 1;
            }
            return pad;
        }
        if self.repeat > 0 && self.elapsed > self.seconds {
            self.idle = if tour < 0. { self.idle + dt } else { 0. };
            if self.idle >= 1.15 {
                self.idle = 0.;
                self.repeat -= 1;
                // Same rising edge as the physical Cross button.
                return Pad {
                    buttons: 16384,
                    axes: [0.; 4],
                };
            }
        }
        if self.elapsed <= self.seconds {
            Pad {
                axes: self.axes,
                buttons: self.buttons,
            }
        } else {
            pad
        }
    }

    pub fn review(&self, w: &mut Walk) {
        if !self.packet.is_empty() && !w.classic {
            let s = &self.packet;
            w.state.copy_from_slice(s);
            w.level = s[8];
            w.pose.eye = [s[0], s[1], s[2]];
            w.pose.yaw = s[3];
            w.pose.pitch = s[4];
            w.pose.fov = s[5];
            return;
        }
        if self.side != 0. {
            let (y, x) = w.pose.yaw.sin_cos();
            w.pose.eye[0] += self.side * y;
            w.pose.eye[1] -= self.side * x;
        }
        if self.portrait == 0 || w.classic {
            return;
        }
        let i = self.portrait - 1;
        if i >= 16 {
            let s = &w.state[32 + 8 * (i - 16)..];
            let d = if self.range > 0. { self.range } else { 6.4 };
            let yaw = s[3] + self.orbit;
            let (y, x) = yaw.sin_cos();
            w.pose.eye = [s[0] + d * x, s[1] + d * y, s[2] + 1.5];
            w.pose.yaw = yaw + std::f32::consts::PI;
            w.pose.pitch = -(0.85 / d).atan();
            w.pose.fov = 45.;
            return;
        }
        let k = 48 + 6 * i;
        let s = &w.state[k..];
        let d = if self.range > 0. { self.range } else { 1.05 };
        let scale = 1. + 0.036 * (i as f32 * 13.64).sin();
        let yaw = s[3] + self.orbit;
        let (y, x) = yaw.sin_cos();
        w.pose.eye = [s[0] + d * x, s[1] + d * y, s[2] + 1.59 * scale];
        w.pose.yaw = yaw + std::f32::consts::PI;
        w.pose.pitch = -0.052;
        w.pose.fov = 37.;
    }

    fn parse(path: &str) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let c: Control = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if c.view > 12
            || c.stop > 9
            || (c.stop > 0 && c.view > 0)
            || c.portrait > 18
            || c.side.abs() > 2.5
            || (c.side != 0. && c.portrait != 0)
            || !(0.0..=40.).contains(&c.range)
            || c.orbit.abs() > 6.3
            || (!c.packet.is_empty()
                && (c.packet.len() != crate::walk::PACKET
                    || c.packet.iter().any(|v| !v.is_finite())
                    || !(20.0..=80.).contains(&c.packet[5])))
            || c.sequence.len() > 400
            // Capture and playback can run together. A recorded sequence
            // has a live clip and is always excluded by timing.py.
            || (!c.sequence.is_empty() && (c.repeat > 0 || c.buttons != 0))
            || c.sequence.iter().any(|Segment(t, buttons, axes)| {
                !(0.1..=120.).contains(t) || *buttons > 65535 || axes.iter().any(|a| a.abs() > 1.)
            })
            // Enough for a walk that is to go on until somebody ends it.
            || c.repeat > 100_000
            || !(0.0..=570.0).contains(&c.after)
            || c.record > crate::record::MAX
            || c.axes.iter().any(|a| a.abs() > 1.)
            || !(0.0..=600.).contains(&c.seconds)
            || c.tag.len() > 48
            || c.nursery.is_some_and(|k| !(128..=16384).contains(&k))
            || c.budget.is_some_and(|b| !(1000..=700000).contains(&b))
            || c.detail.is_some_and(|d| !(0.05..=4.).contains(&d))
        {
            return Err("invalid test control".into());
        }
        Ok(c)
    }
}

#[derive(Deserialize)]
struct Join {
    name: String,
    /// Bytes already on the card, and the size of the finished package.
    at: u64,
    bytes: u64,
}
/// The worker reads every upload back into memory, and the game leaves little.
/// So a package arrives in small parts. Append each to the file on the card,
/// where it can be installed.
fn join(control: &str) -> Result<u64, String> {
    use std::fs;
    use std::io::{Read, Write};
    let text = |e: std::io::Error| e.to_string();
    let job: Join =
        serde_json::from_slice(&fs::read(control).map_err(text)?).map_err(|e| e.to_string())?;
    let target = package(&job.name)?;
    let (part, partial) = (
        format!("{}/edrt-part.bin", dev_protocol::STAGE_DIRECTORY),
        format!("{target}.part"),
    );
    if job.at == 0 {
        fs::File::create(&partial).map_err(text)?;
    }
    let before = fs::metadata(&partial).map_err(text)?.len();
    if before != job.at {
        return Err(format!("{before} bytes on the card, expected {}", job.at));
    }
    let mut whole = fs::OpenOptions::new()
        .append(true)
        .open(&partial)
        .map_err(text)?;
    let mut from = fs::File::open(&part).map_err(text)?;
    let mut buffer = vec![0u8; 1 << 18];
    loop {
        let n = from.read(&mut buffer).map_err(text)?;
        if n == 0 {
            break;
        }
        whole.write_all(&buffer[..n]).map_err(text)?;
    }
    drop((whole, from));
    fs::remove_file(&part).map_err(text)?;
    let size = fs::metadata(&partial).map_err(text)?.len();
    if size == job.bytes {
        let _ = fs::remove_file(&target);
        fs::rename(&partial, &target).map_err(text)?;
    }
    Ok(size)
}

#[derive(Deserialize)]
struct Install {
    name: String,
    /// The file to unpack. One past the last hands the folder to the system.
    step: usize,
}
fn package(name: &str) -> Result<String, String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-';
    match name.strip_suffix(".vpk") {
        Some(n) if !n.is_empty() && n.chars().all(plain) => {
            Ok(format!("{}/{name}", dev_protocol::STAGE_DIRECTORY))
        }
        _ => Err("invalid package name".into()),
    }
}
fn install(control: &str) -> Result<serde_json::Value, String> {
    use std::fs;
    let text = |e: std::io::Error| e.to_string();
    let job: Install =
        serde_json::from_slice(&fs::read(control).map_err(text)?).map_err(|e| e.to_string())?;
    let mut file = fs::File::open(package(&job.name)?).map_err(text)?;
    let list = crate::install::entries(&mut file)?;
    let (root, system) = (
        format!("{}/edrt-install", dev_protocol::STAGE_DIRECTORY),
        c"ux0:data/pocket-runtime/edrt-install",
    );
    if job.step == 0 {
        let _ = fs::remove_dir_all(&root);
    }
    let Some(entry) = list.get(job.step) else {
        let head = format!("{}/edrt-head.bin", dev_protocol::STAGE_DIRECTORY);
        fs::create_dir_all(format!("{root}/sce_sys/package")).map_err(text)?;
        fs::copy(&head, format!("{root}/sce_sys/package/head.bin")).map_err(text)?;
        drop(file);
        unsafe { crate::install::promote(system) }?;
        let _ = fs::remove_file(&head);
        return Ok(json!({"entries":list.len(),"installed":true}));
    };
    crate::install::unpack(&mut file, entry, &root)?;
    Ok(json!({"entries":list.len(),"name":entry.name,"bytes":entry.size}))
}

pub fn phase(host: &mut dev::Host, name: &str) {
    host.engine["stage"] = json!(name);
    host.publish(0, APP);
}

pub unsafe fn service(
    host: &mut dev::Host,
    frame: u32,
    action: Action,
    walk: Option<&mut Walk>,
    control: &mut Control,
) -> bool {
    let Some(req) = host.poll() else {
        match action {
            Action::Capture => host.capture_from_menu(frame),
            Action::Reset => {
                let _ = dev::exec_native("app0:/eboot.bin");
            }
            Action::Reload => {
                if let Some(w) = walk {
                    if w.classic {
                        w.jump(0);
                    } else {
                        w.stop = 1;
                    }
                }
            }
            Action::None => {}
        }
        return false;
    };
    let mut reset = false;
    match req.command.op {
        Op::Status => req.finish(Ok(host.status(frame, APP))),
        Op::Menu => {
            host.menu.visible = !host.menu.visible;
            req.finish(Ok(json!({"menu":host.menu.visible})));
        }
        Op::Capture => {
            vita2d_sys::sceGxmDisplayQueueFinish();
            let _ = req.reply.try_send(host.capture(frame));
        }
        Op::Stage => {
            let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
            if req.command.name == "edrt-grab.json" {
                let read = || -> Result<dev::Reply, String> {
                    let clip = control.clip.as_ref().ok_or("no clip")?;
                    let data = std::fs::read(&path).map_err(|e| e.to_string())?;
                    let group = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
                    clip.read(group)
                };
                match read() {
                    Ok(reply) => {
                        let _ = req.reply.try_send(reply);
                    }
                    Err(e) => req.finish(Err(e)),
                }
                return false;
            }
            if req.command.name == "edrt-join.json" {
                req.finish(join(&path).map(|bytes| json!({"bytes":bytes})));
                return true;
            }
            if req.command.name == "edrt-install.json" {
                req.finish(install(&path));
                return true;
            }
            if req.command.name == "edrt-test.json" {
                if let Some(w) = walk {
                    match Control::parse(&path) {
                        Ok(c) => {
                            *control = c;
                            crate::controller::set_nursery(control.nursery);
                            if control.record != 0 {
                                match crate::record::Clip::new(control.record) {
                                    Ok(clip) => control.clip = Some(clip),
                                    Err(error) => {
                                        req.finish(Err(error));
                                        return false;
                                    }
                                }
                            }
                            if control.view != 0 {
                                w.reset_edges();
                                w.classic = true;
                                w.collision = false;
                                w.jump(control.view - 1);
                            }
                            if control.stop > 0 {
                                w.classic = false;
                                w.stop = control.stop;
                                w.reset_edges();
                            }
                            w.help = control.help;
                            reset = true;
                        }
                        Err(error) => {
                            req.finish(Err(error));
                            return false;
                        }
                    }
                }
            }
            req.finish(Ok(json!({"path":path,"frame":frame})));
        }
        Op::Native | Op::Reset => {
            let result = dev::exec_native(req.native_path.as_deref().unwrap_or("app0:/eboot.bin"));
            req.finish(result.map(|_| json!({})));
        }
        Op::Reload => {
            if let Some(w) = walk {
                if w.classic {
                    w.jump(0);
                } else {
                    w.stop = 1;
                }
            }
            *control = Control::default();
            reset = true;
            req.finish(Ok(json!({"frame":frame,"nativeBuild":dev::NATIVE_BUILD})));
        }
        Op::Push => req.finish(Err("EdinburghRT accepts native updates".into())),
    }
    reset
}

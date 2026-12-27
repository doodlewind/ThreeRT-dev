//! What the computer asks for, through the unmodified host of Pocket Devkit.
use crate::{
    dev,
    dev_protocol::{self, Op},
    devmenu::Action,
};
use serde::Deserialize;
use serde_json::json;
use threert_still::script::Pad;

pub const APP: &str = "ThreeRTStill";

/// Seconds, buttons and sticks.
#[derive(Deserialize)]
struct Segment(f32, u32, [f32; 4]);
/// still-test.json.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Control {
    /// Goes on by so many seconds at once.
    pub skip: Option<f32>,
    /// And stays there.
    pub hold: bool,
    /// What the pad does, in place of a hand.
    sequence: Vec<Segment>,
    pub tag: String,
    #[serde(skip)]
    pub elapsed: f32,
}
impl Control {
    pub fn input(&mut self, dt: f32, pad: Pad) -> Pad {
        self.elapsed += dt;
        let mut end = 0.;
        for &Segment(seconds, buttons, sticks) in &self.sequence {
            end += seconds;
            if self.elapsed < end {
                return Pad { buttons, sticks };
            }
        }
        pad
    }
    fn parse(path: &str) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let c: Control = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let fine = |Segment(t, _, sticks): &Segment| (0.0..=600.).contains(t) && sticks.iter().all(|s| s.abs() <= 1.);
        if c.skip.is_some_and(|s| !(0.0..=3600.).contains(&s)) || c.sequence.len() > 400 || !c.sequence.iter().all(fine) || c.tag.len() > 48 {
            return Err("invalid test control".into());
        }
        Ok(c)
    }
}

pub fn phase(host: &mut dev::Host, name: &str) {
    host.engine["stage"] = json!(name);
    host.publish(0, APP);
}
/// Answers one request. True when the measured time has to start again.
pub unsafe fn service(host: &mut dev::Host, frame: u32, action: Action, control: &mut Control) -> bool {
    let Some(req) = host.poll() else {
        match action {
            Action::Capture => host.capture_from_menu(frame),
            Action::Reset => drop(dev::exec_native("app0:/eboot.bin")),
            Action::Reload | Action::None => {}
        }
        return false;
    };
    match req.command.op {
        Op::Status => req.finish(Ok(host.status(frame, APP))),
        Op::Menu => {
            host.menu.visible = !host.menu.visible;
            req.finish(Ok(json!({"menu": host.menu.visible})));
        }
        Op::Capture => {
            vita2d_sys::sceGxmDisplayQueueFinish();
            let _ = req.reply.try_send(host.capture(frame));
        }
        Op::Stage => {
            let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
            if req.command.name == "still-test.json" {
                match Control::parse(&path) {
                    Ok(c) => *control = c,
                    Err(e) => {
                        req.finish(Err(e));
                        return false;
                    }
                }
                req.finish(Ok(json!({"path": path, "frame": frame})));
                return true;
            }
            req.finish(Ok(json!({"path": path, "frame": frame})));
        }
        Op::Native | Op::Reset => {
            let result = dev::exec_native(req.native_path.as_deref().unwrap_or("app0:/eboot.bin"));
            req.finish(result.map(|_| json!({})));
        }
        Op::Reload => {
            *control = Control::default();
            req.finish(Ok(json!({"frame": frame, "nativeBuild": dev::NATIVE_BUILD})));
            return true;
        }
        Op::Push => req.finish(Err("A still scene takes native updates".into())),
    }
    false
}

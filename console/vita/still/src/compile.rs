//! A guest that turns Cg sources into GXP programs with the compiler of this
//! very device, and shows nothing but its progress. `tools/cg.ts` sends one file
//! with all sources and gets one with all programs and messages back.
use crate::{dev, dev_protocol, dev_protocol::Op, usb};
use pocket_vita_gxm::shacccg::{Compiler, Stage};
use pocketjs_vita::{graphics, overlay};
use serde_json::json;

/// Little-endian words, then text: the stage (0 vertex, 1 fragment), the length
/// of the name and of the source.
fn sources(mut bytes: &[u8]) -> Result<Vec<(Stage, &str, &str)>, String> {
    fn take<'a>(bytes: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
        let (head, rest) = bytes.split_at_checked(n).ok_or("The sources end early")?;
        *bytes = rest;
        Ok(head)
    }
    fn word(bytes: &mut &[u8]) -> Result<usize, String> {
        Ok(u32::from_le_bytes(take(bytes, 4)?.try_into().unwrap()) as usize)
    }
    let count = word(&mut bytes)?;
    (0..count)
        .map(|_| {
            let stage = match word(&mut bytes)? {
                0 => Stage::Vertex,
                _ => Stage::Fragment,
            };
            let (name, source) = (word(&mut bytes)?, word(&mut bytes)?);
            let mut text = |n| std::str::from_utf8(take(&mut bytes, n)?).map_err(|e| e.to_string());
            Ok((stage, text(name)?, text(source)?))
        })
        .collect()
}

pub unsafe fn run() -> ! {
    let mut host = dev::Host::new();
    host.active_hash = usb::APP.into();
    host.engine = json!({"stage":"compiler"});
    if let Err(e) = graphics::init() {
        host.error = e.to_string();
    }
    let mut compiler = match Compiler::load() {
        Ok(c) => Some(c),
        Err(e) => {
            host.error = e;
            None
        }
    };
    let mut text = String::from("Waiting for Cg sources");
    let mut frame = 0u32;
    loop {
        graphics::begin_frame(0xff201a12);
        overlay::notice(if host.error.is_empty() { &text } else { &host.error });
        graphics::present();
        frame = frame.wrapping_add(1);
        host.publish(frame, usb::APP);
        let Some(req) = host.poll() else { continue };
        match req.command.op {
            Op::Status => {
                let status = host.status(frame, usb::APP);
                req.finish(Ok(status));
            }
            Op::Stage if req.command.name == "still-cg.bin" => {
                let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
                let mut answer = Vec::new();
                let mut failed = 0;
                let mut all = || -> Result<usize, String> {
                    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
                    let list = sources(&bytes)?;
                    for (n, &(stage, name, source)) in list.iter().enumerate() {
                        text = format!("Program {} of {}: {name}", n + 1, list.len());
                        graphics::begin_frame(0xff201a12);
                        overlay::notice(&text);
                        graphics::present();
                        host.publish(frame, usb::APP);
                        let c = compiler.as_ref().ok_or("No compiler")?;
                        let (program, messages) = match c.compile(name, source, stage, &[]) {
                            Ok(c) => (c.program, c.diagnostics),
                            Err(messages) => (Vec::new(), messages),
                        };
                        let fatal = messages.iter().any(|m| m.message.contains("internal"));
                        let messages: String = messages
                            .iter()
                            .map(|m| format!("{}:{}: {}: {}\n", m.line, m.column, m.level, m.message))
                            .collect();
                        failed += u32::from(program.is_empty());
                        answer.extend((program.len() as u32).to_le_bytes());
                        answer.extend((messages.len() as u32).to_le_bytes());
                        answer.extend(&program);
                        answer.extend(messages.as_bytes());
                        if program.is_empty() && fatal {
                            // It fails every later program until it is loaded again.
                            if let Some(c) = compiler.take() {
                                c.unload();
                            }
                            compiler = Some(Compiler::load()?);
                        }
                    }
                    Ok(list.len())
                };
                match all() {
                    Ok(count) => {
                        text = format!("{count} programs, {failed} failed");
                        let _ = req.reply.try_send(dev::Reply {
                            result: Ok(json!({"programs":count,"failed":failed,"nativeBuild":dev::NATIVE_BUILD})),
                            pixels: Some(answer),
                        });
                    }
                    Err(e) => req.finish(Err(e)),
                }
                let _ = std::fs::remove_file(&path);
            }
            // The scene's files, which leave this guest most of the memory.
            Op::Stage => {
                let path = dev_protocol::stage_path(&req.command, dev::TITLE_ID);
                req.finish(Ok(json!({"path":path,"frame":frame})));
            }
            Op::Native | Op::Reset => {
                let next = req.native_path.as_deref().unwrap_or("app0:/eboot.bin");
                let result = dev::exec_native(next);
                req.finish(result.map(|_| json!({})));
            }
            Op::Capture => {
                let _ = req.reply.try_send(host.capture(frame));
            }
            _ => req.finish(Err("Not in the compiler".into())),
        }
    }
}

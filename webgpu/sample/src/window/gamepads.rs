//! The computer's controllers, for `navigator.getGamepads` (runtime/dom/gamepad.ts). gilrs knows them by the same
//! mappings as SDL, and says what is where: this only puts it in the standard layout of the web.
use super::page::Rumble;
use super::Preview;
use gilrs::ev::filter::{Filter, axis_dpad_to_button};
use gilrs::ff::{BaseEffect, BaseEffectType, Effect, EffectBuilder, Repeat, Replay, Ticks};
use gilrs::{Axis, Button, EventType, Gamepad, GamepadId, Gilrs, GilrsBuilder};

const AXES: [(Axis, f32); 4] =
    [(Axis::LeftStickX, 1.), (Axis::LeftStickY, -1.), (Axis::RightStickX, 1.), (Axis::RightStickY, -1.)];
const BUTTONS: [Button; 17] = [
    Button::South, Button::East, Button::West, Button::North, Button::LeftTrigger, Button::RightTrigger,
    Button::LeftTrigger2, Button::RightTrigger2, Button::Select, Button::Start, Button::LeftThumb, Button::RightThumb,
    Button::DPadUp, Button::DPadDown, Button::DPadLeft, Button::DPadRight, Button::Mode,
];
type State = [f32; AXES.len() + BUTTONS.len()];
const STILL: State = [0.; AXES.len() + BUTTONS.len()];

fn read(pad: &Gamepad) -> State {
    let mut state = STILL;
    for (i, (axis, sign)) in AXES.into_iter().enumerate() {
        state[i] = pad.value(axis) * sign;
    }
    for (i, button) in BUTTONS.into_iter().enumerate() {
        state[AXES.len() + i] = pad.button_data(button).map_or(0., |b| b.value());
    }
    // Some drivers have the triggers as axes.
    for (i, axis) in [(6, Axis::LeftZ), (7, Axis::RightZ)] {
        let value = &mut state[AXES.len() + i];
        *value = value.max(pad.value(axis));
    }
    state
}

/// A page hears of a controller when the player first uses it, as in browsers: a stick at rest is seldom quite still.
fn used(state: &State) -> bool {
    state.iter().any(|v| v.abs() > 0.5)
}

/// What browsers call it: games look for the maker here to show its buttons.
fn name(pad: &Gamepad) -> String {
    match (pad.vendor_id(), pad.product_id()) {
        (Some(vendor), Some(product)) => {
            format!("{} (STANDARD GAMEPAD Vendor: {vendor:04x} Product: {product:04x})", pad.name())
        }
        _ => format!("{} (STANDARD GAMEPAD)", pad.name()),
    }
}

struct Known {
    id: GamepadId,
    /// What the page has seen. None: the player has not used it yet.
    told: Option<State>,
    effect: Option<Effect>,
}

pub(super) struct Gamepads {
    all: Gilrs,
    /// By the page's index, which a controller keeps for as long as it is there.
    known: Vec<Option<Known>>,
}

impl Gamepads {
    pub(super) fn open() -> Option<Self> {
        // The values as they are: the dead zone is the game's to choose.
        match GilrsBuilder::new().with_default_filters(false).set_update_state(false).build() {
            Ok(all) => Some(Self { all, known: Vec::new() }),
            Err(e) => {
                eprintln!("[hybrid] no controllers: {e}");
                None
            }
        }
    }

    /// Another page has yet to hear of any, once the player uses it.
    pub(super) fn forget(&mut self) {
        self.known.clear();
    }

    /// Each change since the last call: the index, and the state unless it is gone.
    fn changes(&mut self, focused: bool) -> Vec<(usize, Option<State>)> {
        let mut out = Vec::new();
        while let Some(event) = self.all.next_event().filter_ev(&axis_dpad_to_button, &mut self.all) {
            self.all.update(&event);
            if event.event == EventType::Disconnected {
                for (i, slot) in self.known.iter_mut().enumerate() {
                    if slot.take_if(|k| k.id == event.id).is_some_and(|k| k.told.is_some()) {
                        out.push((i, None));
                    }
                }
            }
        }
        for (id, pad) in self.all.gamepads() {
            // Without these it is a wheel, a throttle or a pedal, and has no place in the standard layout.
            if pad.button_code(Button::South).is_none() || pad.axis_code(Axis::LeftStickX).is_none() {
                continue;
            }
            // Another window's presses are not this game's.
            let state = if focused { read(&pad) } else { STILL };
            let at = self.known.iter().position(|k| k.as_ref().is_some_and(|k| k.id == id));
            let i = match at {
                Some(i) => i,
                None if !used(&state) => continue,
                None => {
                    let free = self.known.iter().position(Option::is_none).unwrap_or(self.known.len());
                    if free == self.known.len() {
                        self.known.push(None);
                    }
                    self.known[free] = Some(Known { id, told: None, effect: None });
                    free
                }
            };
            let known = self.known[i].as_mut().unwrap();
            if known.told != Some(state) {
                known.told = Some(state);
                out.push((i, Some(state)));
            }
        }
        out
    }

    fn rumble(&mut self, r: Rumble) {
        let Some(known) = self.known.get_mut(r.pad).and_then(Option::as_mut) else { return };
        // (One that is let go of stops.)
        known.effect = None;
        if r.milliseconds <= 0. {
            return;
        }
        let time = Ticks::from_ms(r.milliseconds as u32);
        let force = |v: f64| (v.clamp(0., 1.) * u16::MAX as f64) as u16;
        let base = |kind| BaseEffect { kind, scheduling: Replay { play_for: time, ..Default::default() }, ..Default::default() };
        let effect = EffectBuilder::new()
            .add_effect(base(BaseEffectType::Strong { magnitude: force(r.strong) }))
            .add_effect(base(BaseEffectType::Weak { magnitude: force(r.weak) }))
            .repeat(Repeat::For(time))
            .gamepads(&[known.id])
            .finish(&mut self.all)
            .and_then(|e| e.play().map(|()| e));
        match effect {
            Ok(e) => known.effect = Some(e),
            Err(e) => eprintln!("[hybrid] vibration: {e}"),
        }
    }
}

impl Preview<'_> {
    pub(super) fn sync_gamepads(&mut self) {
        let focused = self.has_focus();
        let Some(pads) = &mut self.gamepads else { return };
        for request in self.page.rumble.take() {
            pads.rumble(request);
        }
        let changes = pads.changes(focused);
        let c = self.ctx;
        for (i, state) in changes {
            let mut args = vec![c.num(i as f64)];
            if let Some(state) = state {
                let id = self.gamepads.as_ref().unwrap().known[i].as_ref().unwrap().id;
                let pad = self.gamepads.as_ref().unwrap().all.gamepad(id);
                let bytes: Vec<u8> = state.iter().flat_map(|v| v.to_ne_bytes()).collect();
                args.push(c.typed_array(jsc::TypedArrayType::Float32, state.len(), &bytes));
                args.push(c.str(&name(&pad)));
                args.push(c.bool(pad.is_ff_supported()));
            }
            if let Err(e) = c.call(self.sys.get(c, "gamepad"), Some(self.sys), &args) {
                eprintln!("[hybrid] controller callback: {e}");
            }
        }
    }
}

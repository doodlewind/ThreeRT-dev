# Input capabilities

A title says what it needs. A device says what it has. ThreeRT matches the two before a title opens, so a title the device cannot play is known in the library, in the build and on a desktop, not halfway into a match.

Every ThreeRT client is such a device: the Android handhelds and phones, ThreeRT for iPhone, Mac and Windows. Two rules keep adaptation in this model and out of the clients:

- **A client reports only what it delivers to a page.** The keys of a phone's Bluetooth keyboard count only if the client passes them to the page. No client stands in one capability for another: a desktop's keyboard is `input.text`, not `input.buttons`.
- **A client draws no controls of its own for a title.** What the player sees comes from the title's declaration, through the scheme admission picks: the page's own touch controls (`controls: "page"`), nothing (`direct`), or the desktop page as written (`keyboard`). A title that cannot be played in a way the device has says so in the library. The device never gets a substitute controller. Where a host has no document, the title's own HUD is a tree of components ([docs/HUD.md](../docs/HUD.md)): the title makes it, and the host lays it out and draws it. The idea follows PocketJS's capability contracts ([pocket-nexus/pocketjs](https://github.com/pocket-nexus/pocketjs), `contracts/spec/capabilities.ts`, `modality.ts`, `admission.ts`): a registry of ids that name behavior, never a device model; a profile per device; a requirement per title; and a list of misses instead of a bare refusal.

| Part | Where |
|---|---|
| Ids, schemes, admission and the words the library shows | [`catalog/capabilities.ts`](catalog/capabilities.ts) |
| The same rules on the device | [`Admission.java`](app/src/dev/threert/play/Admission.java), [`Capabilities.java`](app/src/dev/threert/play/Capabilities.java) |
| Shared fixtures for both | [`catalog/test/admission.tsv`](catalog/test/admission.tsv) |
| What each title declares | `input` in the title's `threert.json` under [`catalog/games`](catalog/games), or [`catalog/sources.json`](catalog/sources.json) |
| The same rules in the other clients | [`macos/ThreeRT/Input.swift`](../macos/ThreeRT/Input.swift) (Mac and iPhone, checked by `macos/tests/admission.swift`), [`windows/app/Input.cs`](../windows/app/Input.cs) (checked by `windows/tests`) |
| What each client detects | [`Capabilities.java`](app/src/dev/threert/play/Capabilities.java) (Android), [`macos/ThreeRT/Controls.swift`](../macos/ThreeRT/Controls.swift) (Mac and iPhone), `Page.Capabilities` in [`windows/app/Page.cs`](../windows/app/Page.cs) |
| The same rules in a browser | [`packages/three/src/input.ts`](../packages/three/src/input.ts), for pages that begin with `start` of `@threert/three/start` (checked by `packages/three/test/controls.test.ts`) |
| Reference devices and the static matrix | [`catalog/devices.json`](catalog/devices.json), [`catalog/admit.ts`](catalog/admit.ts) |
| How to adapt a title | [`.claude/skills/threert-input-adaptation`](../.claude/skills/threert-input-adaptation/SKILL.md) |

## Capabilities

| Id | Meaning | Detected on Android when |
|---|---|---|
| `input.buttons` | D-pad, face buttons, shoulders and Start, normalized by `Pad.java` | A non-virtual input device reports `SOURCE_GAMEPAD`, or a joystick has **A** |
| `input.analog.left` | A left stick. A D-pad is not a stick. | That controller has `AXIS_X` and `AXIS_Y` |
| `input.analog.right` | A right stick | `AXIS_Z` and `AXIS_RZ`, or `AXIS_RX` and `AXIS_RY` |
| `input.touch` | Contacts on the screen that shows the game | A touchscreen device and `FEATURE_TOUCHSCREEN` |
| `input.touch.auxiliary` | Contacts on the second screen, where the menu's touchpad lives. Needs `display.auxiliary`. | The menu is on a second screen and there are two touch panels |
| `input.pointer` | A real mouse or trackpad | An external mouse whose name does not say "virtual". A handheld's virtual-mouse mode is the controller. |
| `input.text` | A hardware keyboard | `Configuration.keyboard` is `QWERTY` |
| `display.auxiliary` | A second screen beside the game | The menu is on a second screen |

The Activity reads them again when a controller comes or goes, when the second screen comes or goes and when the setting changes. The Retroid Pocket Duo Lite reports every id but `input.pointer` and `input.text`.

The other clients:

| Client | Reports | Mode |
|---|---|---|
| ThreeRT for iPhone | `input.touch`; with a connected controller (`extendedGamepad`), `input.buttons` and both sticks. Not `input.text`: a keyboard's keys don't reach the page. | Touch. With a controller, **Settings › Controls**: Controller (the default, as on Android) or Touch. |
| A browser (`@threert/three/start`) | `input.touch` with any coarse pointer; `input.pointer` and `input.text` with a mouse or trackpad, because no browser tells of a keyboard; with a controller that has been used on the page, `input.buttons` and both sticks | Touch where the main pointer is coarse, otherwise Keyboard |
| ThreeRT for Mac and Windows | `input.pointer` and `input.text` (the window's mouse and keys reach the page); with a connected controller, `input.buttons` and both sticks | Keyboard |

## What a title declares

A title lists the ways it can be played and what each way needs. A scheme it leaves out cannot play it.

```json
"input": {
  "gamepad": { "needs": ["input.buttons", "input.analog.right"], "pointer": "coarse" },
  "touch": { "needs": ["input.touch"], "controls": "page" },
  "keyboard": { "needs": ["input.text", "input.pointer"] }
}
```

| Field | Meaning |
|---|---|
| `gamepad.needs` | What the controller mapping needs. Always `input.buttons`. Add a stick only when the bindings need it and nothing else covers it: the D-pad repeats the left stick's keys, so most titles need no stick. |
| `gamepad.pointer` | What the page is told while a controller plays it. Absent or `fine`: a desktop page driven by the keys and mouse the profile synthesizes. `coarse`: the profile plays through the page's own touch controls, so they stay on screen. |
| `touch.needs` | Usually `input.touch` |
| `touch.controls` | `page`: the page shows its own touch controls on a coarse pointer. `direct`: taps and drags on the scene are the game and nothing appears. Declare `page` only after reading the page's code: it must test for a coarse pointer or touch (`(pointer: coarse)`, `(hover: none)`, `ontouchstart`, `TouchEvent`) and then show controls that can finish a session. `navigator.maxTouchPoints` alone is usually a quality switch, not touch controls. |
| `keyboard.needs` | `input.text`, `input.pointer` or both: the page played as a desktop browser runs it, with its own keys and mouse and a fine pointer. Every Meshy Land title declares it. |

The build rejects a shipped title without a valid `input` (unknown ids or schemes, a gamepad without `input.buttons`, a keyboard scheme needing anything but `input.text` and `input.pointer`, `input.touch.auxiliary` without `display.auxiliary`, a missing `controls`). It also reads each hosted title's planned HTML and modules ([`catalog/touch-evidence.ts`](catalog/touch-evidence.ts), cached per plan) and rejects a touch declaration the code does not back: `page` needs a coarse-pointer or touch test, `direct` needs a `pointerdown`, `touchstart` or `mousedown` listener. Run it alone with `node android/catalog/touch-evidence.ts`. The check catches a declaration with nothing behind it; whether the controls finish a session is still checked on a device. An opened local project declares nothing. It is admitted in the device's mode, because nothing about it is known before it runs.

### Games that poll a controller

Set `controls.gamepad` to `"standard"` for pages that read `navigator.getGamepads()`. The standard layout forwards both sticks and analog brake and gas values. A tap that finishes between polls stays visible for one sample, up to 250 ms. Cancel, focus loss and disconnect clear held inputs. Explicit bindings override individual buttons. The host keeps L3 for the game menu. Fall Line uses a left stick and buttons. Its R3 binding sends `KeyH` and the rest of its driving controls go through the page’s own controller support.

The controller also has `vibrationActuator` where the device can rumble: `playEffect("dual-rumble", { duration, startDelay, strongMagnitude, weakMagnitude })` and `reset()`, as in a browser, and `navigator.vibrate()` for a pattern. A handheld has one motor, which gets the strong magnitude or six tenths of the weak one, whichever is more. An effect lasts at most five seconds, a new one replaces the one that plays, and leaving the game stops it.

A page that always shows keyboard prompts can declare `guide.gamepadKeycaps` with an element `id` and one array of labels per row in `rows`. The controller scheme relabels the existing `kbd` elements in order and hides unused alternatives. The page keeps its localized action names. The other schemes keep the original prompts.

The `companion.defaultTab` field selects the starting panel on a second display. A `companion.deck` entry routes its labeled action through the same bindings and release handling as the game controller. A deck never changes the capabilities required to start the game.

## Input mode

A device offers a mode for each way it can play: the controller with buttons, touch with a touchscreen, the keyboard with a keyboard and a mouse. A device with buttons and a touchscreen offers both of the first two. **Settings › Controls** switches between **Controller** (the default) and **Touch**. The choice persists. A device without a touchscreen is always in controller mode and one without buttons is always in touch mode; Settings says so instead of offering a switch.

Touch mode changes what the player sees, never what works. The controller keeps working in every title and every page.

A desktop client is always in keyboard mode: the page runs as the desktop page it was written as, with a fine pointer, and a connected controller still plays through the title's controller profile.

| | Controller mode | Touch mode |
|---|---|---|
| Page pointer | What the title declares for `gamepad` (usually `fine`) | `coarse` |
| Page touch controls | Hidden, unless the title declares `pointer: "coarse"` | Shown |
| Library | Controller glyphs and key hints | Tap hints and a graphics selector without button glyphs |
| Pocket HUD buttons (`native/src/overlay.js`) | A glyph disc and a label | A plain label. The button's controller key still presses it. |
| Single-screen menu mark | Fades after the hint | Stays in view, with a larger handle |
| Loading and result hints | Button names | Where to tap |

The page sees its pointer through `matchMedia('(pointer: …)')`, `(hover: …)`, `navigator.maxTouchPoints` (5 or 0) and `ontouchstart` (`runtime/dom.ts`). Real touches reach the page in either mode.

## Admission

`admit(input, capabilities, mode)` tries the mode's own scheme first, then the others in the order gamepad, touch, keyboard. A title that only one scheme can play is still admitted, and says so. A title no scheme can play lists what each scheme misses.

| Result | Tile badge | Hint line |
|---|---|---|
| The mode's scheme | none | none |
| Preferred scheme needs hardware this device lacks | **Touch**, **Controller** or **Keyboard** | Plays by touch · Controller mode needs a right stick |
| Preferred scheme is absent | **Touch only**, **Controller only** or **Keyboard only** | Plays by touch · This title has no controller support |
| The title declares one scheme, and it misses | **Needs touch**, **Needs controller** or **Needs keyboard** | Not available on this device · Needs a controller with a right stick |
| Every declared scheme misses | **Unavailable** | Not available on this device · Needs a controller with a left stick or a touchscreen |

An unavailable title stays in the list, dimmed, with its badge, on every client. **Play** and **Benchmark** are disabled on both screens, **A** and **Y** show the sentence instead of launching, and the Activity refuses a launch that gets past them.

## Static matrix

`catalog/admit.ts` answers "would it run there?" for every shipped title on every reference device, with nothing installed:

```sh
node android/catalog/admit.ts                         # every device in devices.json, every mode it offers
node android/catalog/admit.ts --device controller-only
node android/catalog/admit.ts --caps input.buttons --mode gamepad
node android/catalog/admit.ts --json
```

The reference set has the clients too: `iphone`, `iphone-controller` and `desktop`. On a device with only a D-pad and buttons, games that require a stick need another input scheme. Fall Line requires the left stick in Controller mode and supports a touchscreen on its own. Add a device to `devices.json` to ask about it.

## Downloadable projects

For a project that already reads a standard controller, declare `input.gamepad` with just the hardware
its controls need. A twin-stick walk needs `input.buttons`, `input.analog.left` and `input.analog.right`.
A second display and touch are optional. The independent touch scheme should offer visible controls
when `ThreeRT.device.inputScheme` is `touch`. A phone with no controller can then play the full walk.
Polling a controller remains possible in Touch mode. See [the project example](../docs/PROJECTS.md).
For scenes to walk about in, `createWalkControls` of `@threert/three/controls` has all three schemes, with
the stick for the thumb ([HOSTS.md](../docs/HOSTS.md#a-page-that-fits-every-device)).

The shipped snapshot in `catalog/sources.json` uses the same `input`, `controls`, `guide` and
`companion` declarations as the repository. Keep its `build` in sync. Android retains the profile
when adding or refreshing GitHub projects. Once Play has checked the package, its copy of the
profile wins for that session. Older packages fall back to the catalog entry.

The Android HUD exposes the CSS length variable `--threert-menu-inset` for its upper right
corner. Add it to a button's usual right margin. It includes the handle and its margin,
and for a hybrid project also the gap and the widest ray tracing indicator. The host
measures those controls in pixels and converts to the 960-unit HUD width. The space stays
reserved while docked, before the first GPU report and across input changes. A HUD that
already uses this variable needs no update when the host adds a control.

## The touchpad and the page

The second screen's touchpad, and a touch that starts where the HUD has no tracked node, find their element in `../runtime/dom/hit.ts`:

- Any element that listens for a press (`click`, `pointerdown`, `touchstart` and the rest) is a target, as well as buttons, inputs, labels, links, `[role=button]`, `[data-action]` and `[tabindex]`. A `div` with a click listener is a button.
- The topmost target wins: a descendant over its ancestor, a later element over an earlier one.
- The HUD WebView reports targets whose centre is covered by something else or has pointer events turned off, and the touchpad skips them.
- Boxes say where the page draws a node. Chromium before 128 reports boxes inside a CSS `zoom` in unzoomed pixels. Snowball zooms its home card to fit, so its character cards were measured a third larger and further right than they were drawn, and touchpad clicks landed on a neighbour or on the canvas. `../runtime/dom/hud.ts` now scales each box by the zoom above it.

## Checks

```sh
node --test android/catalog/test/*.test.ts     # admission fixtures, notices, every title's input, the matrix
node --test android/ui/*.test.ts android/tests/hit.test.ts
node --test packages/three/test/controls.test.ts   # input.ts against the same fixtures
bash android/tests/jvm.sh                      # Admission.java against the same fixtures
swiftc -parse-as-library macos/ThreeRT/Input.swift macos/tests/admission.swift -o /tmp/admission && /tmp/admission
dotnet run --project windows/tests             # Input.cs (the Windows client's workflow runs it)
```

The Mac and iPhone build scripts run the Swift check before every build.

A development build accepts a capability override, to see the library as another device would:

```sh
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.buttons                    # D-pad only
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.buttons,input.analog.left,input.analog.right
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.touch                      # a phone
```

The log reports `Input <mode> [<capabilities>]` whenever either changes.

## Limitations

- Reference devices describe the controllers and screens present at test time. The Retroid Pocket Duo Lite and AYN Thor profiles have been checked against `Capabilities.detect`.
- `input.pointer`, `input.text` and `input.touch.auxiliary` are separate capabilities. Hosted desktop games request keyboard and pointer input. The second screen is optional.
- A title whose page reads touch support in a way `runtime/dom.ts` does not answer, such as a user-agent check, keeps its own idea of the device. Read its source before declaring `page`.
- Benchmarks run in the device's mode. Most titles now measure with a fine pointer and without their touch controls, where they used to always run with a coarse one.

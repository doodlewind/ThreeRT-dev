# Widgets: things on the desktop

A widget is a three.js page without a window around it: a clock, a pet, a player. Where its canvas is clear the desktop shows,
and clicks there go to whatever lies behind. It is an app of its own, about 25 MB, with no browser inside.

```sh
threert init desk-clock --template widget
cd desk-clock
threert run macos
```

`threert build macos` makes `build/macos/<name>.app`: with Xcode's command line tools and Rust, no Xcode project. It is
signed for this Mac; `--identity "Developer ID Application: …"` signs it for others.

The project is made for the host `macos-widget` ([HOSTS.md](HOSTS.md)):

```json
{
  "name": "Desk Clock",
  "id": "com.example.deskclock",
  "version": "1.0.0",
  "build": 1,
  "entry": "src/main.ts",
  "icon": "icon.png",
  "hosts": ["macos-widget"],
  "viewport": { "fixed": [320, 340] },
  "requires": ["display.clear", "widget.shape"],
  "input": { "keyboard": { "needs": ["input.pointer"] } }
}
```

## The page

```js
const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.setClearColor(0, 0);

const { widget } = ThreeRT;
widget.shape([
  { x: 20, y: 20, width: 280, height: 280, radius: 140 },                    // held here, the clock moves
  { x: 50, y: 50, width: 220, height: 220, radius: 110, touch: "press" },    // a press here is the page's
]);
```

**Where the thing is.** Say it with `widget.shape`: regions as above, a grid of cells (`{ columns, rows, cells }`: 0 none, 1 move,
2 press, 3 type), or a function that is asked where the pointer is, for a thing that moves by itself:

```js
widget.shape((x, y) => pick(x, y) ? "press" : "none");
```

| Touch | |
| --- | --- |
| `none` | The desktop's |
| `move` | The person can pick the thing up here. A click without a move reaches the page. |
| `press` | The page's: clicks, drags, sliders |
| `type` | The page's, and a click there takes the keyboard. Nothing else does: a click on a widget leaves the window you work in as it is. |

Until the page says, everything is `move`.

**Nothing runs between frames.** Ask for a frame when something changed. A clock that draws once a second runs once a second;
a page without timers and animation runs when it is touched. `renderer.setAnimationLoop` draws all the time, as in a browser.
Behind other windows animation frames wait and timers go on.

**HTML** in the page (`"html": "index.html"`) is drawn above the canvas and takes input. A page without any costs no web view.

`localStorage` is kept. `fetch` reads the project's own files; there is no network.

## ThreeRT.widget

| | |
| --- | --- |
| `shape(regions \| grid \| (x, y) => touch)` | Where the thing is |
| `menu(items)` | Items for the right click, above size, pin and quit: `{ id, title, checked?, enabled?, items? }` or `"-"` |
| `resize(width, height)` | Another size for a page with a `dynamic` viewport, within what the host has (48 × 48 to 1920 × 1200). The lower edge stays. |
| `scale`, `setScale(value)` | Points on the screen for each of the page's pixels. The person has it in the menu. |
| `pinned`, `pin(on)` | Above other windows and on every Space |
| `moveBy(x, y)`, `screen` | For things that walk, in steps as small as they like: `screen` is the visible screen in the page's pixels |
| `pickUp()` | During a press on a `press` place: from here on it moves the thing |
| `frameRate(fps)` | While it asks for frames; 0 is the display's |
| `hovered`, `close()` | |

`widget.on(event, listener)` returns a function that stops it.

| Event | |
| --- | --- |
| `hover` | true, false: the pointer came onto the thing or left it |
| `near` | `{ x, y }`: the pointer moved, anywhere on the screen. For eyes that follow it. |
| `drag` | true, false: picked up, put down |
| `over`, `drop` | Files held over it; the files: `{ name, size, arrayBuffer() }`, readable until the next drop |
| `menu` | An item's `id` |
| `change` | `{ scale, pinned }` |

Types for all of it: `src/threert.d.ts` of the template. The template in full, a clock: [templates/widget](../templates/widget).

## Trying it without a hand

`node macos/Widget/tests/widget.ts` uses a widget by script: clicks, drags, text, files, sleep. The hooks it uses are in every
widget and do nothing unless `THREERT_DATA` names a folder for the run ([Hooks.swift](../macos/Widget/Kit/Hooks.swift)).

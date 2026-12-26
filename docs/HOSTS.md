# Hosts and capabilities

A **host** is a program that runs ThreeRT pages: ThreeRT for Mac, an app made by `threert build ios`, a thing on the
desktop, or somebody else's program with ThreeRT inside. It says what it is in a file, its contract. A project says what it
needs in `threert.json`. The two are compared before anything runs:

```sh
threert check                       # the project's file, and which of ThreeRT's hosts it fits
threert check --host macos-widget   # one of them; the command fails when it does not fit
threert check --host ../player      # another program's: the path or https address of its threert.host.json
```

The model is PocketJS's, with the same words for the same things:

| | |
| --- | --- |
| **capability** | One behaviour a page can observe, by its id: `widget.shape`, `input.pointer`, `storage.persistent`. The list is [contracts/capabilities.ts](../contracts/capabilities.ts). An id does not name hardware or a permission. |
| **host contract** | `threert.host.json`: id, platform, form, page sizes, renderers, capabilities. ThreeRT's own are in [hosts/](../hosts). |
| **project** | `threert.json`: the sizes it lays out for, what it requires, what it can use. |
| **plan** | What comes out of comparing them: the renderer, the page's size, what is there. Or a list of reasons why not, each with a code and the place in the file. |

## In threert.json

```json
{
  "name": "Desk Clock",
  "entry": "src/main.ts",
  "hosts": ["macos-widget"],
  "viewport": { "fixed": [320, 340] },
  "requires": ["display.clear", "widget.shape"],
  "enhances": ["widget.menu", "storage.persistent"]
}
```

| Field | |
| --- | --- |
| `hosts` | The hosts it is made for, by id. Without it, every host whose contract fits. |
| `viewport` | `{ "fixed": [w, h] }`: the page has one size in its own pixels, and the host scales it as a whole. `{ "dynamic": { "initial": [w, h], "min", "max" } }`: it lays itself out for the size it gets, any size where `min` or `max` is left out. Without `viewport`, the host's first size. |
| `requires` | It cannot run without these. |
| `enhances` | It uses these where they are and does without elsewhere. Ask in the page: `ThreeRT.has("widget.menu")`. |
| `hud` | The ways it can show its HUD, each with an `id` and what it `needs`: `ui.html` for a page, `ui.components` for a host without a document. The first that fits is `plan.hud`. [HUD.md](HUD.md) |

`renderer` and `input` mean what they always did ([PROJECTS.md](PROJECTS.md), [android/INPUT.md](../android/INPUT.md)); the
capabilities a project names in `input` are of the same list.

In the page:

```js
ThreeRT.host          // { id: "macos-widget", platform: "macos", form: "widget", capabilities: [...] }
ThreeRT.has("frame.demand")
```

## A page that fits every device

A page that takes much memory says in which versions it can run, and the runtime gives it the finest one that is safe:

```js
import { start } from "@threert/three/start";

start({
  id: "the-great-library",
  levels: [                                    // from the finest to the smallest; `memory` is what it takes in all
    { memory: 5.5 * 2 ** 30, spines: 1024, shadows: 4096 },
    { memory: 2.6 * 2 ** 30, spines: 448, shadows: 4096 },
    { memory: 1.0 * 2 ** 30, spines: 256, shadows: 2048 },
  ],
  features: ["texture-compression-bc"],        // of WebGPU, if it cannot do without
  run: level => import("./main.js"),           // makes the scene as `level` says
  instead: why => showPicture(),               // where not even the smallest runs
});
```

A level is an object of the page's own; the runtime reads its `memory` alone. In ThreeRT the choice is a matter of
asking: `ThreeRT.memory` says what is left on this computer.

**A browser is a host as well** ([its contract](../hosts/browser/threert.host.json)), but it keeps its limits to itself. A
page that takes too much is ended without a word. Safari on an iPhone then loads it again, and it ends again. So the
runtime does three things there:

| | |
| --- | --- |
| **It estimates.** | Phones and tablets: 1 GiB, or a quarter of the memory where the browser tells of less than 4 GB. Safari 27 on an iPhone 17 Pro Max ends a page at 2 GiB, scripts and GPU together. Computers: half of the memory the browser tells of, and 4 GiB where it tells nothing. `ThreeRT.memory.budget()` is the number. |
| **It counts.** | Every texture and buffer, as the page makes them: `ThreeRT.memory.held()`. Before they are more than the budget, the page starts again one level lower. The same happens if the GPU is lost or has no memory left. |
| **It learns.** | A page that the browser ended while someone looked at it starts one level lower the next time, for a day. Being closed, reloaded, open in a second tab, or put away in the background does not count. |

So a wrong number costs one start, and never leads round in a circle. `instead` is called where WebGPU or a feature is
missing, and where the smallest level is too much. Find a level's `memory` in the browser's task manager, with
everything loaded: the tab and the GPU process together. The console says when textures and buffers alone are more.

**How it is played** is settled in the same place. `input` has the form it has in `threert.json`
([INPUT.md](../android/INPUT.md)): the ways the page can be played, and what each needs. The browser is asked what it
delivers, the first way that fits is `ThreeRT.device.inputScheme`, and `instead` is called if none does.

```js
import { createWalkControls } from "@threert/three/controls";

start({
  // …
  input: { keyboard: { needs: ["input.text", "input.pointer"] }, touch: { needs: ["input.touch"], controls: "page" } },
});

const controls = createWalkControls(renderer.domElement, { tap: (x, y) => pick(x, y) });
const { move, rise, fast, look } = controls.read(seconds);   // once a frame
```

`createWalkControls` is for scenes to walk about in: W A S D and a drag of the mouse, a controller's sticks, or the left
thumb on a stick and the right one on the picture. The page reads where to go and how far to turn, never what from. The
stick is on the screen only where `inputScheme` is `touch`; `.threert-stick` in the page's CSS moves and colours it. A
page needs no test for a phone, a system or a browser.

What usually makes a page smaller: let go of an attribute's `array` once the GPU has it, free what was only for the
start, and give things that are near more detail than the rest.

## Several projects in one repository

A `threert.json` with `contents` instead of `entry` is a **collection**: an album of things, each in a folder with a
`threert.json` of its own. An entry is a folder of this repository, or a project of another one at a version:

```json
{
  "name": "Things for my desk",
  "contents": ["clock", "barometer", "github:somebody/toys/top@v1.2.0"]
}
```

`threert check` goes through the folders. What a collection is for is the host's to say (below).

## A host of your own

A program that runs ThreeRT pages for one purpose (a music player with a scene for each song, a card game with a table for
each deck) writes its own contract. Its pages are small programs inside it: they get what the program gives them, and
nothing else.

```json
{
  "format": "threert-host/1",
  "id": "song-player",
  "platform": "macos",
  "form": "embedded",
  "display": { "logicalViewports": [[960, 540]] },
  "renderers": ["webgpu"],
  "capabilities": ["display.clear", "frame.demand", "song.clock", "song.words"],
  "sections": {
    "song": { "schema": "schema/song.json" },
    "playlist": { "schema": "schema/playlist.json", "in": "collection" }
  }
}
```

- **`form`**: `takeover` (the whole screen), `window`, `widget` (a thing on the desktop, [WIDGETS.md](WIDGETS.md)) or
  `embedded` (a part of a program).
- **`capabilities`**: ThreeRT's ids where the page sees what they promise, and ids of its own with a prefix of its own
  (`song.`). A project asks for either in the same way. `varies` lists what depends on the device or the person.
- **`sections`**: fields the program adds to `threert.json`, each with a JSON Schema: a `song` in a project, a `playlist` in
  a collection. `threert check --host` checks them. Projects of an embedded host need no `id`, `build` or `input`. The schema
  is a file beside the contract or below it, written with these keywords of JSON Schema: `type`, `const`, `enum`, `anyOf`,
  `properties`, `required`, `additionalProperties`, `propertyNames`, `minProperties`, `items`, `minItems`, `maxItems`,
  `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`, `$defs`, `$ref` to
  `#/$defs/…`, and the ones that only describe. Another keyword is an error, not ignored.
- **`renderers`**: `webgpu` and `hybrid`, or `console` for a runtime that draws three.js scenes without a WebGPU device
  ([console/](../console/README.md)).
- `display.dynamicViewport` with `min` and `max`: pages of other sizes, which may change while they run.

The schema of the contract itself is [threert-host-1.json](../contracts/schema/threert-host-1.json). A program for the Mac can
be built from the same parts as ThreeRT's widgets: [macos/Widget](../macos/Widget/README.md). A page and its program talk with
`ThreeRT.host.post(value)` and `ThreeRT.host.onMessage((value, bytes) => …)`, which exist only in such a program.

## When it does not fit

| Code | |
| --- | --- |
| `host.unlisted` | `hosts` does not name this one |
| `renderer.unavailable` | the host has no renderer the project takes, or it lacks something in `rendererRequirements` |
| `renderer.varies` | what the renderer has to do depends on the device (a note) |
| `viewport.unhosted` | the host has no page of this size |
| `capability.missing` | something in `requires` is not there |
| `capability.varies` | it is there on some devices only (a note) |
| `capability.unavailable` | something in `enhances` is not there (a note) |
| `capability.unknown` | neither ThreeRT nor the host defines the id |
| `hud.unavailable`, `hud.varies`, `hud.undeclared` | none of the ways to show its HUD work here, or on some devices only (a note), or it does not say how and the host draws no HTML (a note): [HUD.md](HUD.md) |
| `input.unavailable`, `input.varies` | none of the ways to play it work here, or on some devices only |
| `section.missing`, `section.invalid` | a field the host asks for is missing or wrong |

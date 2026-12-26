# A HUD on every host

A HUD is what a game lays over its scene: sticks, buttons, a title, readouts, menus. A browser and most ThreeRT clients
draw it as HTML. Some hosts have no document at all: a Raspberry Pi whose runtime starts the GPU itself, a handheld
console. **What a host has for a HUD is a capability**, and a project says in which ways it can show its own. The two are
compared before the game runs, as with everything else in [HOSTS.md](HOSTS.md).

| Capability | What a page can do where it is there |
| --- | --- |
| `ui.html` | Elements over the canvas, laid out by a browser's engine |
| `ui.components` | A script makes a tree of components. The host lays it out, draws it in the scene's own frame and gives it the fingers on the screen. There is no document. |

There is a third case, in which the game draws nothing: an app that embeds the engine. `hud.set(...)` of
[`@threert/gameplay`](../packages/gameplay/README.md) describes a crosshair, figures, bars and menus, and that app draws
them with its own views. The ways below are for a game that brings its HUD along.

Neither id names a product. ThreeRT's own hosts with `ui.components` use [PocketJS](https://github.com/pocket-nexus/pocketjs);
a host can have another implementation, and then the project's build uses that one.

## In threert.json

```json
{
  "hud": [
    { "id": "page", "needs": ["ui.html"] },
    { "id": "components", "needs": ["ui.components"] }
  ]
}
```

`hud` lists the ways this game can show its HUD, the one it likes best first. **The first whose `needs` the host has is the
one that runs**: `plan.hud` for a host that plans a start, `way(ways)` of `@threert/hud` in a script. `needs` takes every
capability, so a way can be for more than a kind of drawing:

| A way | `needs` |
| --- | --- |
| A page beside a second screen, with the controls down there | `["ui.html", "display.auxiliary", "input.touch.auxiliary"]` |
| Components on a television, for a controller alone | `["ui.components", "input.buttons"]` |
| Readouts that are objects of the game's own scene | `[]` |

A HUD in the scene is not free of the host. The console renderers ([console/](../console/README.md)) draw one picture per
frame with a perspective camera: **a second `render()` in a frame replaces the first**, so a HUD scene under an
orthographic camera shows alone. No capability says this yet, and `threert check` does not find it.

`id` is the project's own word, and a way says nothing of what the HUD looks like. A page has any elements, and
`ui.components` has any tree of PocketJS's components with its own gestures: neither needs `@threert/hud`, which is one
ready HUD for one kind of game.

Without `hud`, a project with `html` has the one way `page`. `threert check --host videocore` then says:

```text
error  html: videocore has none of its ways to show its HUD (page needs ui.html). It draws components:
       @threert/hud makes a HUD of them (docs/HUD.md) [hud.unavailable]
```

| Code | |
| --- | --- |
| `hud.unavailable` | the host can do none of the ways |
| `hud.varies` | what a way needs is there on some devices only (a note) |
| `hud.undeclared` | the project says nothing of a HUD, and the host draws no HTML (a note) |

## Written once: @threert/hud

[`packages/hud`](../packages/hud) has a HUD for games with two sticks and some buttons. The game gives it data:

```ts
import type { Hud } from "@threert/hud";

export const hud = (game: Game): Hud => ({
  left: { label: "Run", icon: "m5 7 5 5-5 5m8-10 5 5-5 5", run: () => game.toggleRun(), pressed: () => game.running },
  top: [{ label: "Night", icon: "M21 14A9.2 9.2 0 0 1 10 3a9.2 9.2 0 1 0 11 11Z", run: () => game.night(), pressed: () => game.dark }],
  bottom: [{ label: "Tour", run: () => game.tour(), pressed: () => game.touring }],
  title: () => game.place,
});
```

Each way has a small entry of its own that shows this data:

```ts
import { mountHud } from "@threert/hud/html";          // a page
const { pad, sync } = mountHud(hud(game));
// Once a frame: game.advance(dt, pad.move, pad.look); sync();
```

```tsx
import { mount } from "@pocketjs/framework";           // components
import { onFrame } from "@pocketjs/framework/lifecycle";
import { Pad } from "@threert/hud";
import { HudView } from "@threert/hud/components";
const pad = new Pad();
mount(() => {
  onFrame(() => game.advance(1 / 30, pad.move, pad.look));
  return <HudView hud={hud(game)} pad={pad} />;
});
```

| What is the same in both | Where |
| --- | --- |
| The places, for three shapes of a screen | `layout.ts` |
| What a finger does. **It belongs to what it came down on until it lifts**, and a button acts when it lifts on the button. | `pad.ts` |
| Colours and sizes | `theme.ts` |

- **The sticks stand still.** A thumb takes a stick by touching it, and a finger beside a stick is the scene's.
- **Nothing fades.** What the HUD has is on the screen for as long as the game says so.
- **A button that is on says so.** `pressed` is asked before every frame, so it does not matter who switched it.
- `exit` adds a button in the corner. It is for a host with no way out of its own.

### Shapes

`wide` is a phone or a handheld held in both hands, and a desk's screen. `square` is a foldable that is open, or a second
screen; the thumbs are higher there. `tall` is a phone in one hand. The size decides, so a foldable changes its layout when
it opens. A game that wants another arrangement for one of them gives a function for it, and keeps the others:

```ts
import { standard, type Layout } from "@threert/hud";

const square: Layout = (hud, view) => {
  const placed = standard(hud, view);
  return { ...placed, sticks: placed.sticks.map(s => ({ ...s, y: view.height / 2 })) };
};
hud.layouts = { square };
```

Write another *way* in `threert.json` when a HUD needs something from the host. Write another *layout* when only the
places differ.

## A host with ui.components

[`hosts/videocore`](../hosts/videocore/threert.host.json) is the first: threert-vc4 on a Raspberry Pi CM0. Its program has a
PocketJS runtime in the game's thread. The script's frame ends in a draw list; the program turns that into triangles over
one atlas picture and draws them last in the scene's own pass, so the HUD costs one draw and no copy of the screen. The
atlas gets only the tiles that changed, and a HUD at rest makes no new list.

Two programs there have a HUD: the showcase of three.js scenes, whose buttons are in
[`console/vc4/app/hud.tsx`](../console/vc4/app/hud.tsx), and the walk through Edinburgh, whose game says what its controls
are for every platform. In both, the scenes are a module of their own and the HUD imports them.

An app for such a host is compiled by PocketJS's compiler, which bakes the letters it uses. It reads class names and text
from modules outside `node_modules`, so threert-vc4's `tools/app.ts` copies `packages/hud` beside the app it compiles.

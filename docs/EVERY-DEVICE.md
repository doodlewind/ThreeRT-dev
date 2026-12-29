# Writing a game that runs on every device

A game is written once, in three.js. A browser and ThreeRT's own clients run it as it is. A PlayStation 3, a PlayStation Vita
and a Raspberry Pi cannot: they have no time for a JavaScript renderer, no compute shaders, and a few operations for a pixel.
For them the game is taken apart by [one tool](PREPARE.md): what stands still is worked out before, what moves is drawn by
programs that ThreeRT has for each device, and the game's own script is compiled.

This page is what a game has to keep to for that. **None of it names a device, and all of it is ordinary three.js.** A game that
keeps to it needs no line of code for a console. Where it does not, only that part is missing there.

| | Write it like this | What cannot be carried over |
| --- | --- | --- |
| [What stands still](#1-what-stands-still) | `static = true` | A shape that only a shader knows |
| [What moves](#2-what-moves) | A body, moved by its object or its bones | A shape that a compute shader writes every frame |
| [Many of a kind](#3-many-of-a-kind) | Places from a seed, on the CPU | Places that are only in a storage buffer |
| [Light](#4-light) | three.js's lights, and what switches them | Light that a shader adds by itself |
| [Rules](#5-rules-apart-from-drawing) | A script that draws nothing | Rules inside a material or a render loop |
| [What needs a strong GPU](#6-what-needs-a-strong-gpu) | An axis that can be let go | A picture that is wrong without it |

## 1. What stands still

```ts
city.static = true;                                  // three.js's own flag, for all below it
describe(walls, { surface: "stone" });               // whatever is drawn as one
describe(leaves, { crowd: true });                   // many small loose parts seen as one
describe(sign, { glow: 3, group: "street" });        // it lights others, with the lamps of the street
```

The tool sees `position`, `normal`, `uv` and `color` of a geometry, the matrices of an `InstancedMesh`, and of a material what
`MeshStandardMaterial` has: `color`, `map`, `emissive`, `roughness`, `metalness`, `opacity`. So:

- **Shape is in the geometry.** Terrain whose height a vertex shader makes is flat for the tool. Work the height out in
  TypeScript, once, and let the shader read the same:

  ```ts
  export const height = (x: number, z: number) => 4 * noise(x * 0.01, z * 0.01);   // the rules, the tool and the picture ask this
  for (let i = 0; i < position.count; i++) position.setY(i, height(position.getX(i), position.getZ(i)));
  ```

- **Give a material of nodes a plain one beside it**: the colour or the map that it has on average. The browser draws the
  nodes, the tool reads the rest.

  ```ts
  const stone = new MeshStandardNodeMaterial({ name: "stone", map: stonePicture, roughness: 0.9 });
  stone.colorNode = weathered(texture(stonePicture), positionWorld);                    // three.js draws this
  ```

  *Still to be built:* recording what any material looks like into a picture, on the computer that prepares the scene. Then a
  still thing may have any shader, WGSL too, and this rule goes.

## 2. What moves

```ts
describe(car, { body: "car" });
describe(walker, { body: "walker", poses: { count: 12, seconds: 1.23, set: (n) => pose(walker, n / 12) } });
```

A body is prepared once for wherever it gets to. It goes with the matrix of its object; what bends has poses, which `set` makes by
bones or by anything else that moves its corners. A wheel is a body of its own, that hangs on the car.

**Shading of what moves is TSL.** ThreeRT's compiler turns graphs of nodes into programs for the RSX, the SGX and the QPUs. It cannot
read text:

```ts
// This can be translated: every node is known.
const worn = Fn(([base, wear]: [Node, Node]) => mix(base, base.mul(0.6), smoothstep(0.3, 0.7, wear)));

// This cannot: it is a string for one kind of GPU.
const worn = wgslFn(`fn worn(base: vec3f, wear: f32) -> vec3f { … }`);
```

Loops with a fixed number of rounds become long programs, and ones without cannot be drawn on a chip of 2005. A pixel there has
time for one to three pictures and some dozens of operations.

## 3. Many of a kind

Grass, trees and stones are drawn by each device in its own way, so it has to know where they are. A seed is enough:

```ts
// In a module that draws nothing.
export function trees(seed: number): Placed[] {
  const random = mulberry32(seed), all: Placed[] = [];
  for (let i = 0; i < 4000; i++) { const x = random() * 800, z = random() * 800; all.push({ x, y: height(x, z), z, turn: random() * 6.28, size: 0.8 + random() * 0.4, kind: i % 5 }); }
  return all;
}
// The browser may copy them into a storage buffer and cull them there with a compute shader. It must not be the only one who knows.
```

*Still to be built:* a way to say `describe(trees, …)` for so many of them that a file cannot have each one's triangles. Today they are
prepared as an `InstancedMesh` like everything that stands still, and leaves and grass as a `crowd`.

## 4. Light

```ts
describe(sun, { moves: { at: [8, 11, 14, 16.8], towards: (hour) => directionOfTheSun(hour) } });
describe(lamp, { changes: "power", group: "street" });
describe(sky, { sky: { zenith: ({ y }) => Math.max(0, y), horizon: ({ y }) => (y >= 0 ? 1 - y : 0) } });
```

Light is worked out by its causes, for each vertex: how much it gets of the sky, of the sun at each place of its path, of each
group of lamps. The hour, the weather and a switch change a few numbers after that. What nobody describes stays right and costs more,
or is not there on a small device. Light that a shader invents (`emissiveNode` with a time in it, a volume that is marched) is seen
in a browser only.

## 5. Rules apart from drawing

```ts
// play.ts: no three.js in here, and nothing that draws.
import { still, type Play } from "@threert/three/play";
import { simulate, start } from "./simulation.ts";

const play: Play = (world) => {
  const state = start(), car = still(0);
  const picture = { eye: { x: 0, y: 1.6, z: 0 }, yaw: 0, pitch: 0, fov: 55, at: 11, shown: [car] };
  return {
    picture,
    advance(seconds, pad) {
      simulate(state, seconds, pad.move, world.inside, world.floor);     // the same modules as in the browser
      car.x = state.car.x; car.y = state.car.y; car.z = state.car.z; car.yaw = state.car.yaw;
      picture.eye.x = state.eye.x; picture.eye.z = state.eye.z; picture.yaw = state.yaw;
    },
  };
};
export default play;
```

[One simulation](SIMULATION.md), and what is to be seen of it as plain numbers. The browser puts those numbers into its three.js objects,
a console into its own lists. The same recording gives the same state on all of them, and a tool checks that.

Two rules make it possible to compile the script: it takes the time from `advance`, never from a clock, and chance from a seed, never from
`Math.random()`.

## 6. What needs a strong GPU

Compute passes, volumes, temporal antialiasing, ray tracing: use them, and declare that they can go.

```json
{ "axes": [{ "name": "clouds", "relieves": ["gpu"], "steps": ["marched", "a picture"], "rank": [2] }] }
```

The [quality controller](STATS.md) finds the level on a device that three.js runs on. Where it does not, ThreeRT's own parts are in
their place: fog, glow, exposure, wet ground that mirrors, rain, the shadows of the sun. So the picture must be right with the last step.

- **three.js as it comes.** A patch to three.js itself, or code that reaches into `renderer.backend`, is there in one browser and
  nowhere else. What is missing is a change to three.js or to ThreeRT.
- **One main camera.** Say where it can be: `describe(camera, { within: { area, floor, eyes: [1.2, 2.2] } })`. The nearer to the ground and
  the smaller the area, the finer everything can be.

## Where the code of each device is

One game, [EdinburghRT](https://github.com/threert/EdinburghRT), on four devices. All of it can be read, and in none of it is a line for
this pair of a game and a device:

| Device | What the game brings | What draws it |
| --- | --- | --- |
| GeForce RTX 5070, Windows | [`walk/`](https://github.com/threert/EdinburghRT/tree/main/walk) as it is | ThreeRT's hybrid renderer: [`packages/three/src/hybrid`](../packages/three/src/hybrid), on [`gpu/`](../gpu) and [`webgpu/`](../webgpu) |
| PlayStation 3 | Its facts ([`tools/prepare.ts`](https://github.com/threert/EdinburghRT/blob/main/tools/prepare.ts)), what it looks like (`walk/look.ts`) and its script (`walk/shown.ts`, on `walk/simulation.ts`) | [`console/ps3/native`](../console/ps3/native) on the RSX and the SPUs, with the materials of [`console/still/app`](../console/still/app) |
| PlayStation Vita | The same three | [`console/vita/still`](../console/vita/still) on GXM, with the same materials |
| CardputerZero, a Raspberry Pi CM0 | The same three, and its HUD (`walk/hud.tsx`) | [`threert-vc4`](https://github.com/threert/threert-vc4): control lists and QPU programs for VideoCore IV without a GL driver, with the same materials |

`node console/still/make.ts <ps3 | vita | videocore> <prepared scene> <app.ts> <out>` makes each of the last three.

## How to see how far a game is

```sh
node console/still/app/declare.ts my/app.ts out/city out/still     # what is it that an app has to say, and what is missing
node console/state/replay.ts my/replay.ts out/replay               # does the script give the same without a browser
```

If a console shows something wrong although the game keeps to this page, that is a fault or a gap in ThreeRT. It is mended there, for
all games. It is never a reason for code for that console in the game ([the rule](../AGENTS.md)), and a
[port by hand](PORTS.md) is the last thing to think of.

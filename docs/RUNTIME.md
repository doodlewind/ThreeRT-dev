# Scene runtime on the render node

> Split note (2026-11-10): this engine was extracted from `taichi-dev/serverless-agent-test` (main `42a51d6`). The serverless parts this document describes — `cloud/` (gateway, rooms, render pool), `render-node/`, `render-container/` and the deploy scripts — stay in that repository.

ThreeRT's goal is that an agent writes script-like code and gets a UE-quality world it can play at 60 fps. The
measure is how good the final work is for a given creative intent, so the platform does not need a cross-engine
interchange format. An early comparison with a UE 5.8 session built to the same brief showed where expressiveness comes
from: code. The UE session's look came from Custom-HLSL materials, a C++ Director ticking every frame and gameplay switching material parameters. A field in
a scene schema is a ceiling.

So there is no scene document. The scene code runs where the scene is rendered, in the renderer's embedded JS
runtime, and drives the engine directly, the way a UE game drives its actors:

```
 Room (authority) ── committed game state ──┐
 handlers, OCC, log (state only)            ▼
                          ┌────────────── render node (threert-render) ───────────────┐
 game code ─────────────▶ │ ScriptHost (QuickJS): setup() builds the Three-like scene  │
 (bundle, by hash)        │   frame(f) derives it from the state, every frame          │
                          │   SceneBinding ──▶ engine API (__engine natives)           │
                          │ World (engine objects) ── changes ──▶ LiveCore             │──▶ pixels
                          │   parameters: GPU table entries in place (µs)              │
                          │   structure:  rebuild from the world (in memory)           │
                          └────────────────────────────────────────────────────────────┘
```

* **The unit of distribution is the game code.** Locally a bundle (`tools/bundle-game.ts`: game + `@threert/scene`
  + `@threert/gameplay` + the node host in one script); in the cloud the agent's ES module plus the shared runtime
  module. A node builds the scene from it (deterministic per room seed).
* **The world is the game state.** Handlers change `tx.state` only (OCC, log, replay). They never touch the scene.
* **What lives only where the engine is has its own handlers.** The physics world exists on the node that owns the
  scene, so an event that needs it (a click that casts a ray and adds a body) is handled there: `on[type](world, ev)`,
  a world handler, changes the scene as the event arrives (World handlers, below).
* **The scene is a function of the state.** `frame(f)` (an actor's Tick on a UE client) reads the committed state and
  sets the scene: transforms, visibility, `power`, light and material parameters, the environment, the camera, objects
  added or removed, plus animation (flicker, ramps). It runs every frame in Play, and with `dt = 0` after setup and
  after every commit. After setup or a replaced state `f.snap` is true: the scene shows the state settled, so a render
  of any room state is right.
* **No interchange format.** Nothing is exported. The UE ground truth for a level comes from that level in UE
  (`ue5/capture.ts`); the old IR → UE adapter is gone.

## Pieces

| Piece | Where | What |
|---|---|---|
| Engine API | `packages/scene/src/engine.ts` (`Engine`), `renderer/src/script.rs` (`__engine` natives) | Handles (u32) for geometries (typed arrays), textures (asset path, encoded image or RGBA8 pixels), material-function code, materials, objects (group / mesh / model / light / camera) and their transform, visibility, power, light / camera parameters; the environment and render settings. Descriptors are JSON-shaped (`renderer/src/desc.rs`). |
| Scene binding | `packages/scene/src/engine.ts` `SceneBinding` | Keeps the engine in step with a DSL scene. Objects report their own changes (core.ts change tracking: transforms, visibility, power, shadow flag, mesh geometry / material, add / remove), so a sync visits only what changed. Lights, cameras and materials are compared against what was last sent. |
| World | `renderer/src/world.rs` | The engine's objects, resources, environment and settings, and what changed since the last commit: parameter changes (power, light / material parameters, environment, camera) or structural ones. Asset paths must stay inside the asset root (game code is untrusted on nodes). |
| Live commit | `renderer/src/live/edits.rs` `LiveCore::commit`, `tables.rs`, `live/state.rs` | Parameter changes rewrite GPU table entries in place (materials, lights, object power, emitter CDF), and so does hiding or showing a volume, a light without a card or a particle system that is not light-sampled by its own `visible`. Where what an object draws landed is its proxy (`scene::Retained::proxies`: its object-table entry and how its geometry is held, with its record), for what the build placed and what an edit placed alike; edits in place read and keep it. What is not the scene's data is held beside it and derived whole from the world, by the same function at load and on an edit (`live/state.rs`): the view's state (`ViewState`: the scene camera's lens, depth of field and exposure, which camera is the scene's, the render preset) and the environment (`Environment`: wetness, rain, fog or a background, appearing or going with another variant of the kernel; its sky, baked and put in place by `apply_sky`). What the edits of a commit change above the triangles (instances moved, meshes built again, triangles re-transformed) is built once at its end, every BLAS named and the TLAS in one call (`gpu::TopBuild`, `LiveCore::build_top`). Anything structural rebuilds the GPU scene from the world, in memory; history survives, validated per pixel. The view's size is the view's: `LiveCore::resize` makes the buffers that follow it again (`live/targets.rs`) and leaves the scene's data and the radiance cache; the window (`play`) follows its size and its display's density, the headless runner takes `{"cmd":"resize"}`. |
| Scene runtime | `renderer/src/script.rs` `ScriptHost` | QuickJS (rquickjs) with no I/O (no fs, network or timers; what needs the outside is asked of the app, "The host channel"). Loads a bundle (one script) or ES modules (`game.js` + `threert-runtime.js`, the cloud layout). Memory capped at 1 GiB. Time budgets: setup 120 s, event 1 s, frame 50 ms; the interrupt handler aborts overruns. Every entry ends by running the promise jobs it left, inside its budget ("Promises", below). The time the engine spends inside a voxel call (`voxelExplode`, `voxelEdit`, `voxelFrame`) is the engine's, not the script's: the deadline moves by it as measured, up to 250 ms an entry; past that it counts against the script, and a voxel call made after the deadline throws "interrupted" at once. A prelude adds `TextEncoder`, `structuredClone`, `atob` and `console`. On macOS a bundle runs on the system's JavaScriptCore instead (its JIT; `renderer/src/jsc_host.rs`), with the same host API and the same time budgets, the engine's time in a voxel call lent as above, and the same cap on memory kept less closely (JavaScriptCore has no limit to set: the heap's size is read every tenth of a second of the script's running, and a script over the cap is ended there, so it can be over by what it allocates in that time); `THREERT_JS=quickjs` chooses QuickJS there, and ES modules run in QuickJS everywhere. What a script calls is one table for both engines (`renderer/src/hostfn.rs`: the engine API and the `__host_*` globals, each function once; an engine is how a call's arguments are read and its result returned), so the two cannot differ in what a function does, in what it throws, or in which calls lend the engine's time. |
| Node host | `packages/gameplay/src/node-host.ts` | `globalThis.__threert`: `setup(room, seed)`, `event(type, payload, ts)` (local authority: execute + commit), `commit(writes, seq)` / `setState(state, seq)` (room authority), `state()`, `frame(dt, now)`, `hostMessages(list, ts)` (the app's messages), `sync()` (the engine follows the scene once more: after an entry's promise jobs), and the editor's `outline()`, `inspect(name)`, `edit(name, path, value)`. |
| World handlers | `packages/gameplay/src/world.ts` | `on[type](world, ev)`: an event handled on this node, changing the scene at once. `WorldContext`: `scene`, `camera`, read-only `state`, `object(id)`, `time`, `now`, `random()`, `emit(type, payload)`. |
| Frame scripts | `packages/gameplay/src/frame.ts` | `FrameContext`: `time`, `dt`, `snap`, `now`, read-only `state`, `scene`, `camera`, `object(id)`, `random()`, `input`. |
| Host channel | `packages/gameplay/src/host.ts`, `input.ts`, `hud.ts`; `renderer/src/host.rs`, `script.rs` (`__host_post`, `GameSession::take_posts` / `host_messages`) | Messages between game code and the app that embeds the engine: the app's input every frame (`f.input`), sockets and HTTP the app owns (`net.*`), the HUD the app draws (`hud.set`), how the game was opened (`launch`). See "The host channel" below. |
| Game session | `renderer/src/script.rs` `GameSession` | A runtime + its live view: events, clicks (CPU pick → `click {target, point, ray: {origin, direction}}`, with `instanceId` on an `InstancedMesh`; `ray` is the view ray, for a `Raycaster`), frame script, the physics world's ticks, editor edits, each followed by a commit. Shared by `play`, `live` and the playground. |
| Physics | `renderer/physics-core` (`Physics` on Rapier, `bridge::Bridge`), `renderer/src/physics.rs`, `packages/scene` (`Object3D.physics`, joints, `Raycaster.intersectPhysics`, `Shapecaster`) | The session's physics world, made by the first physics call (none: nothing runs). The engine steps it at 1 / 60 s after the frame script (at most 5 ticks a frame; offline renders step to their scene time) and places the objects of the bodies that moved: instances, so a move is a TLAS transform. Scripts cannot step it. See "Physics" below. |

### Promises

QuickJS has no event loop of its own: a promise's callbacks are jobs that somebody has to run. The runtime runs them
at the end of every entry into the script (`ScriptHost::enter`: the loading of the bundle, setup, an event, a frame,
a batch of host messages, `commit` / `setState`, `seek`, an editor call), until none is left: a `.then` callback, the
code after an `await`, and the jobs those queue in turn. That is when a browser runs them: when the script that was
called has returned.

```ts
// A request as a promise (what a library makes of `net.fetch`): the app's answer is a later message.
const answers = new Map<string, (m: HostEvents["net.fetched"]) => void>();
host.on("net.fetched", (m) => answers.get(m.id)?.(m));
const fetched = (id: string, url: string) =>
  new Promise<HostEvents["net.fetched"]>((resolve) => {
    answers.set(id, resolve);
    host.post({ t: "net.fetch", id, url });
  });

async function load(url: string, scene: Scene) {
  const m = await fetched("level", url);        // goes on in the entry of the batch that brings `net.fetched`
  scene.add(build(JSON.parse(m.body)));         // in the engine when that entry returns
}
host.on("launch", (m, world) => void load(String(m.params.level), world.scene));   // the listener returns no promise
```

- **A promise resolves at the end of the entry that resolved it.** `Promise.resolve(x).then(f)` in a frame script
  runs `f` in that frame, before the frame's physics ticks and its commit; so does the code after an `await` of a
  promise that is settled by then, in a frame script, a handler, a world handler, a listener or setup.
- **There are still no timers and no I/O**, so nothing resumes on its own. A promise only the app can settle (the
  request above) stays pending through the frames in between, and its awaiter runs in the entry that settles it: a
  host message, an event, a frame. One that nothing settles never goes on.
- **The jobs run when the entry's own code is over**, not inside it. For the code after an `await` the event has
  ended: `Math.random` and `Date` are the host's again, a `world` shows the state as it was, and its `emit` throws
  (the handler's emits were taken when it returned; start a state transaction while a handler or a listener runs,
  for example in the listener that hears the answer). The scene is the scene: what the jobs changed in it goes to the
  engine when they have run (the runtime calls the node host's `sync()` after them; the entry's own sync came
  before), so the commit that follows the entry applies it.
- **`setup`, handlers, world handlers and host listeners return no promise themselves.** An `async` function as one
  of them is the error it was (`handlers must be synchronous`, `world handlers must be synchronous`, `host listeners
  must be synchronous`), and an `async` setup is one now too (`setup must be synchronous: it returns { scene, camera
  }, not a promise`): setup is not awaited, a scene is built when it returns. What any of them starts and does not
  wait for (`void load()`, a `.then`) runs as above; from setup that is at the end of the setup entry, and may add to
  the scene setup returned. A frame script's return value is not looked at.
- **Inside the entry's budget.** The deadline of the entry holds for its jobs: one that spins is interrupted, and a
  chain that never ends (`const again = () => Promise.resolve().then(again)`, an `async` loop of awaits) is ended
  when the time is up. The entry then fails as one that overran does (`interrupted`). The jobs not run stay queued
  and run after the next entry, so a chain that queues itself for ever fails every entry until the script stops it.
- **Errors.** What a callback throws rejects its promise. A promise rejected that nothing has handled when the
  entry's jobs have run is reported once, as an error line with its reason: `unhandled rejection: TypeError: ... (at
  ...)` in the game's log (stderr `[game error]`, the log sink), and for an event in the event's log (`✗ unhandled
  rejection: ...`). At most eight an entry by their reasons; the rest are counted. One that gets its handler later
  in the same entry (a `catch` added by a later job, an `await` in a `try`) is not reported; one handled in a later
  entry was.
- **In a browser** (`renderer/web`, the three.js view) the page's engine runs the jobs, at the same point, so game
  code behaves the same there. Nothing calls `sync()` after them: what they changed in the scene goes to the engine
  with the next entry's sync (the next frame's, where frames run).
- Checked: `renderer/src/script.rs` tests (a `.then` chain and an `await` in a frame, an event and a batch of host
  messages run within the entry, and what they changed is synced after them; a promise a later host message resolves;
  a chain that never ends; rejections reported once), `packages/gameplay/test/promises.test.ts` (the node host's
  `sync`, `emit` after the handler, what stays synchronous), and `node tools/host-echo.ts` (`games/host/echo.game.ts`
  awaits its page as the promise above, in `live`, `play` and Chrome).

## Entry points

```
threert-render play <bundle.js> [--assets DIR]          native window; keys / clicks go to the game
                    [--launch JSON] [--hud-log] [--sensitivity N]     the host channel: input, sockets, the HUD printed
threert-render live <bundle.js> [--assets DIR]          headless 60 fps; {"cmd":"event"} / {"cmd":"click"} on stdin
                    [--launch JSON]                     {"cmd":"host","messages":[..]} in, {"host":[..]} lines out
threert-render render <bundle.js> -o out.png [--state s.json] [--camera {position,target,fov}] [--time t] [--preset p]
threert-render serve                                    JSON-lines jobs {game, runtime?, assets, room, seed, state, ...}
threert-render setup <bundle.js>                        setup cost in the runtime
threert-render edit-check <bundle.js> --events [...]    in-place edits == a fresh build
node tools/bundle-game.ts <game.ts | scene.ts>          a scene module (default export () => {scene, camera, options})
node tools/build-scenes.ts                              bundles every catalog entry to out/bundles/<id>.js
```

`serve` keeps one runtime per (code version, room, seed): the first job of a room runs setup, later ones only apply
the job's state (`setState`, settled by the frame script). A job whose scene reads files that are not under the asset
root yet fails with `missing: [...]`; the node fetches them and retries.

## World handlers

A handler is a transaction on the JSON state and may run in a room, where there is no scene and no physics world; the
scene then follows the state in `frame`. For an event whose point is the scene itself, that is a detour: a click that
adds a box had to be recorded in the state by a handler and acted on by the frame script. A world handler is the
event's handler on the node that owns the scene:

```ts
export default defineGame({
  state: {},
  setup,
  on: {
    click(world, ev) {
      raycaster.set(new Vector3(...ev.ray.origin), new Vector3(...ev.ray.direction));
      const hit = raycaster.intersectPhysics()[0];
      if (!hit) return;
      const box = new Mesh(geometry, wood);
      box.position.copy(hit.point).addScaledVector(hit.normal, 1.5);
      box.physics = "dynamic";
      world.scene.add(box);                      // in the engine, with its body, when the handler returns
      world.emit("placed", { by: ev.player });   // a state transaction, if the game keeps a score: handlers.placed
    },
  },
});
```

- **Where:** on the node that owns the scene and the physics world (`play`, `live`, an app embedding the engine: wherever events
  arrive at a node). Not in a room.
- **When:** as the event arrives, synchronously, before the engine's next physics tick. What it changed goes to the
  engine through the scene binding when it returns: no commit, and `frame` is not run again for it.
- **The context** (`world`): `scene`, `camera`, the committed `state` (read-only), `object(id)`, `time` (the frame
  clock, s), `now` (the event's time, ms), `random()` (the event's own stream; `Math.random` and `Date` in the handler
  are the event's too), `emit(type, payload)`, which starts a state transaction (`handlers[type]`), and `input` (what
  the player holds, for a game that asked for input: "Input", below).
- **With `handlers[type]` for the same event:** the world handler runs first, on the state as committed before the
  event; then the handler's transaction; then what the world handler emitted, in order; then the frame script shows
  the new state. A room that is the authority runs `handlers` on its own, so neither may rely on the other having run.
- **`keys`** map to either; `describe()` lists them as `on`; a game of world handlers only needs no `handlers`.
- **Synchronous**, as handlers are: a world handler returns no promise (an `async` function as one is an error).
  What it starts with promises runs when the event is over ("Promises", above): the scene it changes there is
  synced, but `world.emit` throws.
- **A world handler that throws** does not stop the world, as a frame script that throws does not: what it had changed
  is synced, the event's handler and the next tick run all the same, and the error is in the event's log.
- **In a room:** they do not run. A node that follows a room gets committed state, not events; an event with a world
  handler only, sent to a room, is an error there that says so. Who owns the physics when a room is the authority is
  not decided (ROADMAP § 6 step 9); today world handlers are for a node that is its own authority.
- **What they add is not in the game state.** A state restored on another node (`setState`, a render of a room's
  state, `f.snap`) does not bring it back. Every change they make passes through the scene binding, which is where it
  will be logged and replayed from (step 9); until then, keep in the state what must survive a restore.
- **Queries and the scene's queue** (this holds for the frame script too):
  - What a script changes in the scene (`scene.add`, a move, `physics = ...`, an impulse) reaches the engine when the
    script returns. A query in the same handler asks the engine as it was before: it does not see the box the handler
    just added.
  - A query sees everything the engine has been told, with or without a physics tick since: the next event's query
    sees that box, also when no frame passed between the two events, and a body moved by a script is found where it
    was put.
- An event with neither a handler nor a world handler is the error it was.

## Physics

Scene code describes bodies on objects, three.js style; the engine owns the world (ROADMAP § 6 step 7).

```ts
const crate = new Mesh(new BoxGeometry(0.5, 0.5, 0.5), wood);
crate.position.set(0, 3, 0);
crate.physics = "dynamic";                       // or { type, shape, density | mass, friction, restitution, ccd, ... }
scene.add(crate);                                // in the scene it has its body; scene.remove(crate) ends it

const frame = new Mesh(new BoxGeometry(0.1, 2, 0.1), wood), door = new Mesh(new BoxGeometry(1, 2, 0.05), wood);
frame.physics = "fixed";
door.physics = "dynamic";
door.position.set(0.55, 0, 0);
scene.add(frame, door, new HingeJoint(frame, door, { anchorA: new Vector3(0.05, 0, 0), anchorB: new Vector3(-0.5, 0, 0), limits: [-1.5, 1.5] }));

raycaster.set(origin, direction);                // or setFromCamera
const hit = raycaster.intersectPhysics()[0];     // { object, point, normal, distance }
if (hit) hit.object.applyImpulse(new Vector3(0, 40, 0), hit.point);
crate.position.y;                                // the body's pose, read when asked
crate.position.set(0, 5, 0);                     // a write moves the body there
```

- Bodies: `"dynamic"`, `"fixed"`, `"kinematic"` (moved by the script through its `position` / `quaternion`; it pushes
  dynamic bodies). The collider comes from the mesh's geometry (`BoxGeometry` a box, `SphereGeometry` a sphere,
  `CapsuleGeometry` a capsule, any other its convex hull, or its triangles for a fixed body) and the object's scale;
  `shape` overrides it. An object that is not a mesh takes a shape with sizes. A hidden object keeps its body.
- Methods of the object: `applyImpulse(impulse, point?)`, `applyTorqueImpulse`, `applyForce` / `applyTorque` (for the
  frame's ticks: call them every frame they act), `setLinearVelocity`, `setAngularVelocity`, `getLinearVelocity`,
  `getAngularVelocity`, `sleeping`. `scene.gravity` is the world's.
- Joints are objects: `FixedJoint`, `HingeJoint`, `SliderJoint`, `BallJoint`, `RopeJoint` (`anchorA` / `anchorB` in
  each object's space, `axis` in the first object's, `limits`, `motor`, `length`). They hold while they and both their
  objects are in the scene, and join the objects as they are turned when made (limits count from there).
- A `physics` no body can be made from (a flat geometry's hull, a size of 0, a number out of its bounds) throws from
  the sync once, names the object, and leaves it without a body until `physics` is set again.
- Game code is untrusted, so the engine checks every number (in `physics-core`, whoever calls it) and refuses a call
  with one outside its bounds, with the reason:

  | what | bound |
  | --- | --- |
  | positions (bodies, static colliders, joint anchors, impulse points, query origins, trimesh vertices) | within ±100 km |
  | sizes (half extents, radii) | 1 mm to 10 km; a capsule under 1 mm long is its sphere |
  | a collider's offset on its body, a convex hull's points | within ±10 km; a hull holds at least 1 mm³ |
  | velocities set by a call | 10 km/s, 1,000 rad/s (Rapier itself caps what a body reaches at 400 m/s) |
  | impulses, forces | 10⁶ N s (N m s), 10⁸ N (N m) |
  | a collider's mass, density | 0, or 1 g to 10,000 t; 0, or 1 g/m³ to 100 t/m³ |
  | gravity scale, gravity | ±100, ±1,000 m/s² a component |
  | damping, friction, restitution | 0 to 1,000, 0 to 1,000, 0 to 1 |
  | joint limits, a rope's length | within ±100 km (rad for a hinge), min ≤ max; 0 to 100 km |
  | a motor | ±10 km/s (rad/s), damping 0 to 10⁹, a force from 0 |
  | rotations, axes, directions | finite and not zero (any size: they are normalized) |
  | a query's reach | cut to 1,000 km |
  | counts | 20,000 bodies, 40,000 colliders and joints; a trimesh 1 M triangles, a hull 4,096 points, all shapes 4 M points and triangles; 256 hits a ray; 8,192 contacts held between frames (the oldest go) |

  A triangle mesh is for fixed bodies only; a joint joins two different bodies; queries take a box, sphere or capsule.
- What the simulation itself drives out of bounds is taken out of the physics world after a tick, with its colliders
  and joints. The object stays in the scene where its body last put it, without a body until its `physics` is set
  again:
  - A body more than 1,000 km from the origin left the world (it fell off the level; free fall gets there in 42
    minutes, Rapier capping a body at 400 m/s). Nothing is wrong: its object gets an `outofworld` event (before the frame
    script, as contacts do), and the game decides: `scene.remove(object)`, or put it back and set `physics` again.
  - A body whose pose or velocity is no longer finite is an error (the simulation blew up): the next sync throws once,
    naming the object and why.
- A frame script (or its sync) that throws does not stop the world: in a window and in `live` the error is printed,
  the scene is synced as the script left it, and that frame's physics ticks and commit are made all the same (so the
  next frame reads the bodies' new poses). A `serve` job with frames fails with the error.
- A call the engine refuses changes nothing (an impulse with a torque whose point is out of bounds applies neither).
- A tick has no time bound yet: thousands of bodies made at one point take seconds (ROADMAP § 6 step 7, Open).
- Queries: `Raycaster.intersectPhysics({ exclude })` (every body the ray passes through, nearest first, with the
  surface's normal) and `Shapecaster` (`overlap()`, `sweep(direction)`) for a box, sphere or capsule. They see the
  world as the engine has it, with or without a tick since the last change; what the running script itself changed
  reaches the engine when it returns (World handlers, above).
- Contacts (`physics.contacts`): once a frame, `contactstart` / `contactend` events on the two objects
  (`event.other`) and one `contacts` event on the scene with the whole batch. They come before the frame script when
  the game has one, and every frame without one too (a game of world handlers, or listeners added in `setup`): a
  scene with bodies has the node host run every frame.
- Cost: a body moves its object in the engine; no script runs for it. Poses reach the script only when read: the first
  read of a frame fetches one typed array of every body's pose, each object then takes its seven numbers on its own
  first read. Numbers: ROADMAP § 6 step 7.
- The engine call under it is `__engine.physics(op, args)` (JSON; `renderer/physics-core/src/bridge.rs` lists the
  calls, `faults` and `state`'s `{ removed }` among them) and `__engine.physicsPoses()`.
- **Voxels** (ROADMAP § 6 step 8; docs/VOXEL.md "Voxel bodies"): a voxel level collides without a `physics` on
  anything. Its objects are fixed colliders of their voxels and what an edit cuts loose is a dynamic body, both of
  the engine's own shape (`physics_core::Shape::Voxels`: parry's voxel shape; a collider's cells are changed where
  it is by `Physics::edit_voxels`, at a cost by the cells that change). Rays, shape casts and contacts report them
  like any collider. They are **the engine's bodies**: their ids are from 2^30 up, scene code cannot make or remove
  one (`body`, `collider` and `remove` refuse those ids, and a `collider` on one of those bodies is refused too: the
  engine edits and splits them by their cells), and can name one in every other call. **A voxel body is an object
  to scene code** (ROADMAP § 6 step 10 a; docs/VOXEL.md "Voxel bodies as objects"): `voxelBodies()` (`packages/voxel`)
  returns `VoxelBody` objects, the same object for the same body, with the physics methods every body has (sent at
  once), its pose, contacts on request and its own edits; joints take it as one of their objects; a hit of
  `Raycaster.intersectPhysics` or of a `Shapecaster` on it has it for its `object` and carries `collider` and `body`.
  **On the voxel level `hit.object` is `engineColliders` (in no scene, `physics` null) and there is no `body`.** So
  hello world's test for something fixed, `hit.object.physics?.type === "fixed"`, does not find the level: it is
  `hit.object === engineColliders`. A level that collides is in the physics world, and the queries ask it, whether or
  not any scene object has `physics`; contacts with it reach a body's listeners with `other: engineColliders`.
  `voxelImpulse(body, impulse, point?)` (step 8's call by id) is kept, deprecated. A joint's parameters (limits,
  motor, a rope's length) change in place (`joint_set`); a joint may hold to the voxel level (`engineColliders`: the
  world's anchor, a fixed body with no collider); a joint on a voxel body or the level follows the cell its anchor is
  in when bodies are cut (its `bodyA` / `anchorA`, or `bodyB` / `anchorB`, then name the part it is on), and is
  `broken` (a "broken" event) when that cell is carved or its body goes. An explosion's blast pushes the bodies near
  it, and kicks the parts it cuts loose (`push`; docs/VOXEL.md "Joints, the level's anchor and the blast", step 10
  c1). A voxel shape's limits: cells of 1 cm to 100 m, at most 2^24
  cells, each within 2^20 cells and 100 km of the shape's origin.
  - Two things the world does itself for voxel shapes, because Rapier 0.36 and parry 0.31 do them wrongly
    (`physics-core/src/world.rs` has the tests): rays are walked cell by cell (parry's ray misses every cell when it
    lies on a plane of the lattice and runs along it), and a ball against voxels goes through parry's general voxel
    contacts (its own function for that pair makes Rapier's solver panic when a contact goes). Neither touches a
    world without voxel shapes: step 7's worlds end in the bits they did.
  - Cost: asleep, nothing. While they move, Rapier's step on one thread: 1.4 ms a tick for a hundred jagged pieces
    of 200 voxels in a heap, under 0.5 ms for one building part of 96 k voxels landing. On the benchmark level
    (hardware traversal) one thread holds 60 fps to about a hundred large bodies moving at once (the step is then
    10–13 ms).
  - **Natively the world is stepped by Rapier's parallel solver**, in a pool of the physics' own: 4 threads, or the
    machine's performance cores when it has fewer; `THREERT_PHYSICS_THREADS` sets another count, and 1 (0, off) is
    sequential. It gives the sequential build's bits (which are wasm32's) at a third of the step's time: about
    450–500 bodies moving in a frame, and a level's cap of 300 voxel bodies (`maxBodies`) by measurement. wasm32
    is sequential. How far "the bits do not depend on the thread count" was checked, and what was not: docs/VOXEL.md
    "Voxel bodies", ROADMAP § 6 step 8 "Open".
  - **A step is waited for with a kick** (`physics.rs` `in_pool`): Rapier's parallel step, made on a pool's worker,
    can strand a job on that worker's deque and wait for it for good (about once in 10^5 steps when steps are
    microseconds apart). While the step is out, the waiting thread injects an empty job into the pool every 0.5 ms,
    which wakes a worker that then takes the stranded one. The frame log's `physics.kicks` counts them (long steps
    get a few; they change nothing). `THREERT_PHYSICS_KICK=off` waits without, to reproduce the hang;
    `cargo run --release --example physics_fuzz` is the CPU check, with a watchdog.
  - Ids in a call (`body`, `collider`, `skip`, ...) are whole numbers however they are written: scene code hands
    back an id it read from an answer as a double.

## The host channel

A script has no I/O and no timers, and the engine draws the scene and nothing else. What a game needs beyond that
belongs to the app that embeds the engine: the keys and the pointer, sockets, a HUD over the picture, how the game
was opened. The host channel is how the two talk: messages, JSON objects with a string `t`, queued one way and
handed over in batches the other.

```ts
import { defineGame, host, hud } from "@threert/gameplay";

host.on("launch", (m) => host.post({ t: "net.open", id: "room", url: `wss://example.org/rooms/${m.params.room}` }));
host.on("net.messages", (m, world) => {          // on the node that owns the scene, like a world handler
  for (const text of m.list) world.emit("remote", JSON.parse(text));   // a state transaction: handlers.remote
});

export default defineGame({
  pointer: "look",                               // this game reads input and owns its camera
  frame(f) {
    yaw -= f.input.look.dx;
    if (f.input.pressed("Mouse0")) host.post({ t: "net.send", id: "room", data: JSON.stringify({ fire: true }) });
    hud.set({ crosshair: { style: "cross" }, items: [{ type: "text", anchor: "top-left", label: "Score", text: String(f.state.score) }] });
  },
  ...
});
```

- **Script → app:** `host.post({ t, ... })` (`packages/gameplay/src/host.ts`) queues the message's JSON text through
  the native `__host_post`. The queue holds 1,024 messages of at most 1 MiB each until the app takes them
  (`GameSession::take_posts`); past that `post` returns false and the message is dropped, and where no app is there
  at all (a test, a page that set no `__host_post`) it returns false too. A session nobody drains (`render`, `serve`)
  keeps the first 1,024 and nothing else.
- **App → script:** the app hands a batch to the session (`GameSession::host_messages`), one script entry for the
  batch (the node host's `hostMessages(list, ts)`), under an event's time budget (1 s). Each message goes to the
  listeners added with `host.on(type, fn)`, in the order they were added; `on` returns the function that removes the
  listener.
- **Listeners run like world handlers** ("World handlers", above): on the node that owns the scene, with the same
  context as their second argument (`scene`, `camera`, the committed `state`, `object(id)`, `time`, `now`,
  `random()`, `emit`, `input`). What they change in the scene reaches the engine when the batch returns, once.
  What they `emit` are state transactions, run after the batch's listeners, followed by the frame script as after
  any event. A listener that throws does not stop the batch: the error is logged and the next listener runs. A
  listener returns no promise; the code after an `await` it started runs at the end of the batch's entry, or of the
  later entry that settles what it waits for ("Promises", above).
- **The same object is `globalThis.__threert_host`** (`{ post, on, launch }`), for a library that does not import
  `@threert/gameplay`. A second copy of the package in one runtime finds the first's channel.
- **It is not one of the four channels** of "The runtime's shape" below: those are between the script and the
  engine. This one is between the script and the app, and the engine only carries it.
- **Every family below is optional.** An app implements what it has; a message it does not know is ignored, both
  ways. A game must go on without an answer (the socket that never opens, the HUD nobody draws), and must not
  expect one within a frame.

Messages a game posts:

| `t` | fields | what the app does |
| --- | --- | --- |
| `net.open` | `id`, `url`, `protocols?` | opens a WebSocket (`ws:` / `wss:`) the game calls `id`; answers `net.opened`, or `net.closed` if it cannot |
| `net.send` | `id`, `data` | sends the text `data`; before `net.opened`, once the socket is open; to a socket that is gone, nothing |
| `net.close` | `id`, `code?`, `reason?` | closes it (1000 unless `code` is 3000–4999); answers `net.closed` |
| `net.fetch` | `id`, `url`, `method?`, `headers?`, `body?` | one HTTP request (`GET` unless `method`); answers `net.fetched` |
| `hud` | `hud` | draws the HUD it describes ("HUD", below). `hud.set` posts it; a game does not post it by hand |
| `audio.*` | below | plays sound ("Sound", below), with the engine's `audio` module. `audio.play` and the rest post them |
| `files.*`, `store.*` | below | reads what the player picked, keeps the game's files on the device ("Files", below); each request answered once |
| `assets.fetch`, `assets.cancel` | below | downloads a file into the asset root's `cache/`, which `readAsset` then reads ("Assets", below) |

Messages an app sends:

| `t` | fields | when |
| --- | --- | --- |
| `net.opened` | `id` | the socket is open |
| `net.messages` | `id`, `list: string[]` | the text messages that arrived on `id` since the last frame, in order: one batch a socket a frame |
| `net.closed` | `id`, `code`, `reason` | the socket closed (the close frame's code; 1005 without one), or failed (1006, `reason` says why) |
| `net.fetched` | `id`, `status`, `body`, `error?` | the response's status and body as text; `status` 0 and `error` when the request failed |
| `launch` | `params: { room?, name?, ... }`, `caps?: string[]` | once, after setup: how the app opened the game. Kept as `host.launch` (`{}` before it comes, and for an app that sends none); `caps`, the families of requests the app answers (`"files"`, `"store"`, `"assets"`), as `host.caps` (`[]` before, and for an app that lists none) |
| `files.picked`, `files.data`, `store.*` | below | the answers to `files.*` and `store.*` ("Files", below) |
| `assets.fetched` | below | the answer to an `assets.fetch` ("Assets", below) |
| `hud.choose` | `item`, `row` | the player clicked or tapped a row of a selectable HUD table ("HUD", below) |
| `input` | below | once a frame, before the frame script, to a game that asked for input. The node host keeps it; it has no listeners |

`id` is the game's own name for a socket or a request (a string); the app's answers carry it back. Messages are text:
a binary WebSocket frame is dropped. Which addresses a game may reach is the app's decision, not the engine's.

**What an app does** (Rust: whoever holds the `GameSession`; `renderer/src/view.rs` is the example to read):

1. After the scene is built: `session.host_messages(&mut core, &[host::launch_message(params)])`, or
   `launch_message_with_caps(params, &services.caps())` for an app that answers `files.*` / `store.*`.
2. Every frame, before `session.frame`: one `host_messages` with the frame's `input` message (if the game asked:
   `session.host.pointer()` is `Some("look")` or `Some("free")`) and what its services have for the game (a
   `net.messages` batch a socket, answers). An empty batch is no entry at all.
3. After the frame: `session.take_posts()`, each message to whatever implements its family.
4. For a game with `pointer`: leave the camera alone (a commit makes the view follow the scene's camera, and the
   game moves that) and give up its own keys and pointer gestures. For `"look"`: capture the pointer on a click
   (that click is not the game's), let go on Esc and when the window loses the keyboard, and send the motion as
   `dx` / `dy`.
5. A game without `pointer` gets no `input` and is shown as before: the app's own camera controls, `keys` and
   clicks as discrete events. `keys` and (unless the pointer is captured for look) clicks work for every game.

The apps in this repository:

| app | input | `net.*` | `launch` | HUD | sound | files, store |
| --- | --- | --- | --- | --- | --- | --- |
| `threert-render play` (`view.rs`) | keys by physical position, mouse buttons, wheel; the pointer captured for `"look"` (a click; Esc lets go, Esc again quits) | WebSockets and HTTP on a thread each (`src/net.rs`: tungstenite and ureq on rustls; text frames of at most 1 MiB, bodies of at most 4 MiB, 16 sockets, 32 requests at once), any address; `assets.*` into `<--assets>/cache/` | `--launch '{"room":"K7Q4MZ"}'`; `caps: ["assets", "files", "store"]` | not drawn; `--hud-log` prints each description | played (`audio` feature) | `--pick` and `--store` (`src/userfiles.rs`) |
| `threert-render live` (`live/session.rs`) | whatever the driver sends | none: the driver is the app (`assets.*` too: it writes the file under `--assets` and answers) | `--launch`, `--caps files,store,assets` | on stdout with every other post | on stdout: the driver's | the driver's; `--store` is where `user:` assets are |
| the three.js view (`tools/three/view.ts`, `host.ts`, `hud.ts`) | keyboard, mouse, the Pointer Lock API | `WebSocket`, `fetch` (the browser's rules: same-origin policy, CORS) | the page's query (`?room=K7Q4MZ&name=Ada`); no `caps` | DOM over the canvas | Web Audio by the same rules (`audio.ts`) | none |

- `live` speaks the channel as JSON lines, so a game's use of it is testable without a window: on stdin
  `{"cmd":"host","messages":[{"t":"net.opened","id":"room"}, ...]}`, on stdout one line `{"host":[...]}` with what
  the game posted since the last one. `play` takes the same command and writes `{"type":"host","messages":[...]}`.
- The sockets of `play` are in the binary and behind the `net` cargo feature (on by default). The library has no
  network in it; a program that embeds it and wants its dependency graph without the three crates sets
  `default-features = false`, as `renderer/web` does. A build without the feature answers every `net.open` and
  `net.fetch` with a failure that says so.
- The three.js view has three.js for the picture and the engine's own physics for the rest (`tools/three/physics.ts`):
  the world and the physics as a wasm32 module (`renderer/examples/physics_scene.rs`: the code `__engine` runs
  natively, without the renderer and without wasm-bindgen), which `node tools/three/open.ts <game>` builds for a
  game whose source names the physics. Bodies move and `intersectPhysics` / `Shapecaster` answer as in the renderer.
  Without the module the view is the baseline it was: bodies stay where the scene put them.
- Checked: `packages/gameplay/test/host.test.ts` (the channel, input, the HUD's change detection, in Node),
  `files.test.ts` (files, store, caps, base64, `sliced`);
  `renderer/src/host.rs` and `script.rs` tests (the queue's bounds, a batch's delivery, the input message);
  `node tools/host-echo.ts` (`games/host/echo.game.ts` in `live` with the script as the app, in `play` against a
  WebSocket and HTTP server on the machine, and in the three.js view in Chrome); `node tools/fps-arena.ts` and
  `node tools/three-arena.ts` (below).
- Not built: the channel in the engine's own page (`renderer/web/www`: its `main.ts` sets no `__host_post` and sends
  no input); binary socket messages; gamepads and touch in the three apps above (the `input` message has their
  fields).

### Input

A game that reads input says so in its definition, and `describe()` reports it:

```ts
defineGame({ pointer: "look", ... })     // or "free"
```

| `pointer` | the app | the camera |
| --- | --- | --- |
| left out | sends no input; its own controls work as before | the app's (orbit, fly), following the game's when a handler moves it |
| `"free"` | sends input every frame; the pointer stays free, `input.pointer` is where it is; a click is still a `click` event | the game's |
| `"look"` | the same, and captures the pointer: its motion is `input.look`; no `click` events | the game's |

Game code reads it as `f.input` in the frame script and `world.input` in world handlers and host listeners
(`packages/gameplay/src/input.ts`):

| | |
| --- | --- |
| `input.down(key)` | the key is held |
| `input.pressed(key)`, `input.released(key)` | it went down / up since the last frame |
| `input.axis(negative, positive)` | -1, 0 or 1 from two keys |
| `input.move` | `{ x, y }`: the app's move stick if its last message had one, else W A S D; x right, y forward, never longer than 1 |
| `input.look` | `{ dx, dy }`, radians to turn this frame: right and down are positive |
| `input.button(n)` | mouse button `n` is held (0 left, 1 middle, 2 right); the same as `down("Mouse<n>")`, and `pressed("Mouse0")` is its edge |
| `input.pointer` | `{ u, v }`, 0..1 from the picture's top left; (0.5, 0.5) while captured |
| `input.wheel`, `input.captured` | wheel notches this frame (away from the player is positive); the app holds the pointer |

The message, every field optional but `t`:

| field | |
| --- | --- |
| `keys: string[]` | every key held now |
| `pressed`, `released: string[]` | keys (and `"Mouse<n>"`) that went down / up since the last message. Left out: derived from how `keys` and `buttons` changed, which misses a tap shorter than a frame |
| `buttons: number[]` | mouse buttons held now |
| `u`, `v` | the pointer |
| `dx`, `dy` | look since the last message, radians |
| `wheel` | notches since the last message |
| `captured` | the pointer is captured |
| `move: [x, y] \| null` | a move stick (gamepad, touch), each -1..1; `null` or left out: none, and `input.move` is the keys' (the one field a message does not keep from the message before: an app with a stick sends it every frame) |

- **Keys are named by their place on a US keyboard**, not by what the layout prints (W A S D stay where they are on
  AZERTY): `"A"`–`"Z"`, `"0"`–`"9"`, `"Space"`, `"Shift"`, `"Ctrl"`, `"Alt"`, `"Meta"`, `"Tab"`, `"Enter"`,
  `"Escape"`, `"Backspace"`, `"Left"`, `"Right"`, `"Up"`, `"Down"`, `"F1"`–`"F12"`, `"Minus"`, `"Equal"`,
  `"BracketLeft"`, `"BracketRight"`, `"Semicolon"`, `"Quote"`, `"Comma"`, `"Period"`, `"Slash"`, `"Backslash"`,
  `"Backquote"`. Either shift key is `"Shift"`. (The discrete `keys` of a game are matched by the character typed,
  as they were.)
- **Look is an angle, not counts.** The app turns its device into radians: a mouse at 0.0025 rad a count (a point on
  macOS, a CSS pixel in a browser) times the player's sensitivity (`play --sensitivity`, the view's `?sensitivity=`),
  a stick's rate times the frame's time. A game applies `dx` / `dy` as they are, and sensitivity is the app's
  setting, where the player's other settings are.
- **A gamepad or a touch screen** sends `move` for its move stick, its look in `dx` / `dy`, and its buttons under
  the names of the keys they stand for (`"Space"` for jump, `"Mouse0"` for fire): a game written for the keyboard
  needs nothing more.
- **Edges last one frame:** from the input message that brought them to the end of the next frame script, so a world
  handler that runs between the two sees them too. Two messages before one frame add up (their edges, their look,
  their wheel). A frame without a message: what was held stays held, nothing is pressed or released, `look` and
  `wheel` are 0.
- **Input is not state.** It is this node's, read by the frame script and world handlers; nothing of it is committed
  or replayed. What a room must agree on goes through `world.emit` (a handler) or to the app's socket.

`games/fps/arena.game.ts` is the reference: a first-person walk with mouse look, a capsule the frame script moves by
shape sweeps (`Shapecaster.sweep`: stop a skin short of what is met, slide along it with what is left, so a long
frame cannot pass a wall), a jump, targets tagged by the view ray (`Raycaster.intersectPhysics`), and its HUD.
Checked on numbers in the renderer with scripted input (`node tools/fps-arena.ts`: `live`, lockstep), on the same
numbers on three.js with the engine's physics in Node (`tools/three/test/physics.test.ts`), and in Chrome with the
events a keyboard and a mouse send (`node tools/three-arena.ts`).

### HUD

The engine draws no text. A game describes its HUD and the app draws it its own way (`packages/gameplay/src/hud.ts`):

```ts
hud.set({
  crosshair: { style: "cross", gap: 0.3 },
  items: [
    { type: "text", anchor: "top-left", label: "Ammo", text: "24 / 90", size: "large" },
    { type: "bar", anchor: "bottom-left", label: "Health", value: 0.72, tone: "good" },
    { type: "list", anchor: "top-right", lines: [{ id: "k17", text: "Ada tagged Lin", ttl: 4 }] },
    { type: "table", anchor: "center", title: "Round 2", columns: ["Player", "Score"], rows: [["Ada", 7], ["Lin", 5]], highlight: 0 },
  ],
  message: { title: "Round 2", subtitle: "Tag every target" },
});
hud.flash("damage", 1.2);        // the player was hit from 1.2 rad clockwise of straight ahead
```

- **The description is the whole HUD.** What is not in it is not shown. A game calls `hud.set` every frame with what
  the frame shows; `{ t: "hud", hud }` is posted only when the description differs from the last one posted (compared
  as canonical JSON), and `set` says whether it was.
- **Nine anchors:** `top-left`, `top`, `top-right`, `left`, `center`, `right`, `bottom-left`, `bottom`,
  `bottom-right`. Items of one anchor stack in their order.
- **Items:**

  | `type` | fields | |
  | --- | --- | --- |
  | `text` | `text`, `label?`, `tone?`, `size?` (`small`, `normal`, `large`) | a figure or a line, with a small label over it |
  | `bar` | `value` (0..1), `label?`, `text?`, `tone?` | health, a reload, a round's time; `text` is a figure beside it |
  | `list` | `lines: (string \| { text, tone?, ttl?, id? })[]` | short lines, newest last. A line with `ttl` is shown that many seconds from when the app first got it (the same `id`, or the same text), then left out, whether or not the game still lists it |
  | `table` | `columns`, `rows`, `title?`, `highlight?`, `selectable?`, `id?` | a scoreboard: listed while it is to be seen (`f.input.down("Tab")`); `highlight` is the row to set apart. A `selectable` table is a menu (below); `id` names it, unique among the tables |
- **`crosshair`:** `style` (`dot`, `cross`, `circle`), `gap` (0..1: how far it opens, a weapon's spread), `tone?`.
  **`message`:** `title`, `subtitle?`, `tone?`, at the picture's centre.
- **`flash`** is the one event: `hud.flash(kind, angle?)` posts the HUD as last set with `flash: { kind, angle?, n }`,
  `n` one more each time. An app plays it when `n` changes: `hit` (a hit marker at the crosshair), `kill`, `damage`
  (the player was hit; `angle`, radians clockwise from straight ahead, is where from).
- **Tones** say what a value means, for the app to colour: `default`, `good`, `warn`, `bad`, `accent`, `dim`.
- **Menus: selectable tables.** A table with `selectable: true` is a menu the player can click (with the pointer
  free) or tap. The app makes each row a target and, when one is chosen, sends `{ t: "hud.choose", item, row }`:
  `item` is the table's `id` (a string), or its index in `items` when it has none (a number); `row` is the row's
  index in `rows`. The game takes it with `host.on("hud.choose", (m, world) => ...)` like any message of the app, and
  decides what it means; a choice changes nothing by itself (the game moves its `highlight`, opens what was chosen).
  Keys and a gamepad drive the same menu through the game's own `highlight`, so a menu works on a keyboard, a
  gamepad and a touch screen alike. With the pointer captured for look there is nothing to click: a game that wants
  clicks shows its menu with the pointer free (`pointer: "free"`, or the player lets go with Esc), and an app on a
  touch screen has no capture to begin with. `threert-render play` draws no HUD: with `--hud-log` it prints each
  selectable table and the stdin line that chooses a row (`{"cmd":"host","messages":[{"t":"hud.choose","item":"maps",
  "row":0}]}`); the three.js view makes the rows clickable (`tools/three/hud.ts`). Rust apps:
  `host::hud_selectables(hud)` lists them, `host::hud_choose_message(item, row)` is the message.

  ```ts
  hud.set({ items: [{ type: "table", anchor: "center", id: "maps", title: "Maps", columns: ["Map", "Size"],
    rows: maps.map((m) => [m.name, m.size]), highlight: current, selectable: true }] });
  host.on("hud.choose", (m) => { if (m.item === "maps") open(maps[m.row]); });
  ```
- **Text is text.** An app shows a game's strings as they are, never as markup.
- A scene built anew in the same runtime posts its first description whatever the last one was.

### Sound

Unlike the HUD, sound is not left to each app: a shot is to sound the same in ThreeRT for macOS, on a Steam Deck and
on an Android handheld. The game names a file and a place (`packages/gameplay/src/audio.ts`); the engine's library
decodes, places and mixes it (`renderer/src/audio`, the `audio` feature, on by default and in the clients), and an
app only hands it the messages and the camera. The device is the one part that differs a platform.

```ts
import { audio } from "@threert/gameplay";

setup() { audio.preload(["assets/sounds/shot.ogg"]); ... }       // decoded ahead, off the frame
frame(f) {
  if (fired) audio.play("assets/sounds/shot.ogg", { at: muzzle, gain: 0.9, pitch: 0.97 + 0.06 * rng(), falloff: 8 });
  audio.play("assets/sounds/tick.wav");                            // no `at`: in the player's head
  audio.play("assets/sounds/fire.ogg", { at: brazier, loop: true, key: "brazier" });   // then audio.move / audio.stop
}
```

- **Messages** (script → app; nothing comes back):

  | `t` | fields | |
  | --- | --- | --- |
  | `audio.play` | `sound`, `at?` `[x, y, z]`, `gain?` (0..4, 1), `pitch?` (0.25..4, 1), `loop?`, `key?`, `falloff?` (m, 2) | starts a sound |
  | `audio.stop` | `key?`, `fade?` (s, 0.05) | fades out the sounds of `key`, or all of them |
  | `audio.move` | `key`, `at` | moves the sounds of `key` |
  | `audio.preload` | `sounds` | decodes these files on a thread of their own |
- **Files.** A sound is a file of the game, named as the scene names its files (`assets/sounds/shot.ogg`, relative to
  the package; nothing outside it): WAV (PCM or float), Ogg Vorbis, MP3, FLAC, at any rate, one or two channels, at
  most ten minutes. A package carries everything under `assets/`. Decoded once (by Symphonia: the same samples on
  every platform), kept until the game closes; a file that is missing or unreadable is said once in the log and then
  plays nothing.
- **The listener** is the camera the frame was drawn from: its position, forward and right. A game sends nothing for
  it.
- **Placing** (`renderer/src/audio/mix.rs`): a sound at `at` keeps its level out to `falloff` metres, then falls as
  falloff / distance (−6 dB a doubling) and fades out between 100 and 120 m. It is panned by its direction from the
  listener's forward, with equal power and never more than 80 % to one side, and comes back towards the middle within
  `falloff`. Far and behind it is duller: a one-pole low pass from 18 kHz, divided by 1 + distance / 40 m, halved
  behind. Without `at` a sound is in the middle at its own gain.
- **Limits:** 32 plays a frame (more are dropped), 48 voices at once (the quietest one-shot goes), 8 of one file (its
  oldest goes). Levels ramp over each block; a stop fades. The app's volume, then a soft limiter above −2 dB.
- **Presentation only.** Play sounds from the frame script and from host listeners, never from a handler: handlers
  are replayed and verified, and a sound is not state. A node with no app (a test, a render node) drops the posts.
- **Apps:** each message the game posts goes to `audio::Audio::post` (it answers false for what is not `audio.*`), and
  once a frame `Audio::listener(camera)`. The device opens on the first sound and closes with the game (`close`) or
  while the app is in the background (`set_paused`; loops go on where they were, one-shots in between are dropped);
  `set_volume` is the app's own control. Devices (`renderer/src/audio/out.rs`): Core Audio and WASAPI by cpal, ALSA's
  `default` on Linux and AAudio on Android, both loaded at run time, so a Linux or Android build links no sound
  library and is silent, not broken, where there is none. `threert-render play` plays a game's sound the same way.
  The three.js view plays it on Web Audio by the same numbers (`tools/three/audio.ts`, held to mix.rs by
  `tools/three/test/audio.test.ts`; its low pass is a biquad, the one difference), resumed on the page's first key or
  click as browsers require. The engine's library in a browser (wasm32) has no `audio` module.

### Assets

A game that streams files it does not ship (a globe's tiles, a place's models) asks the app to download them into its
asset root, then reads them as any asset (`readAsset`, "Streaming: reading assets and adding them in place", below).
The files stay there across runs: that directory is the game's offline cache.

| game → app | app → game |
| --- | --- |
| `{ t: "assets.fetch", id, url, path, sha256? }` | `{ t: "assets.fetched", id, path, status, size, cached, error? }` |
| `{ t: "assets.cancel", id }` | nothing: the request is forgotten |

- `path` is relative to the asset root, starts with `cache/`, and has no `.` or `..` parts, backslashes or `:`.
  `url` is `http://` or `https://` (an app may allow less: a client allows what its network policy does).
- `status`: the HTTP status. 200: the body is at `path` (written to `<path>.part`, then renamed), `size` bytes.
  Another status (204, 404, ...): nothing written, `size` 0. 0: the request failed, `error` says why (the address,
  the path, the network, a body over 64 MiB, a body whose sha256 is not `sha256`).
- `cached: true`: the file was there already, from the same `url`, or with the same `sha256` (hex, either case);
  nothing was downloaded. The app keeps what it knows of a file beside it (`AssetFetcher`: `.<name>.fetched`, JSON).
- At most 16 downloads are under way; more wait in the order they came. A canceled request that waits is taken out;
  one under way stops and its partial file is removed. Neither is answered.
- An app that answers them lists `"assets"` in `launch.caps`.
- **The library's piece** (`renderer/src/assets.rs`, cargo feature `assets`, on with `net` and so by default):
  `AssetFetcher::new(asset_root)` is a `HostServices` (`post`, `poll`, `caps` = `["assets"]`) for any app that holds a
  `GameSession`: route the game's `assets.*` posts to it, add what `poll` returns to the frame's batch, list its caps
  in `launch`. `https://` only by default; an app with a network policy gives its check of an address
  (`with_policy`) and its own HTTP agent (`with_agent`: its resolver, its proxy, its redirects). `counts()` and
  `pending()` for a status page.
- `play` uses it with `http://` allowed too, into `<--assets>/cache/`. `live`: the driver is the app; it writes under
  the same `--assets` and answers. Checked: `assets.rs` tests (a server on the machine: the download, `cached` by
  address and by hash, a wrong hash, a 404, the default policy's refusal of http, 24 requests at once, a cancel,
  paths out of the cache).

### Files

A game may let its player bring content they own: OpenStrikeRT, for one, plays Counter-Strike 1.x maps from the
player's own copy of that game, converted to RT maps. Such files never leave the player's device. The player picks
them, the game reads and converts them inside its sandbox, keeps the result in the app's storage on that device, and
shows it as an asset. Nothing is uploaded, published or sent to other players.

```ts
import { GLTFModel } from "@threert/scene";
import { files, host, sliced, store } from "@threert/gameplay";

host.on("launch", () => { canImport = files.available() && store.available(); });   // the app's caps

async function importMaps() {                                        // from the frame script (a menu's button)
  const picked = await files.pick({ mode: "folder", accept: [".bsp", ".wad"], title: "Your Counter-Strike folder" });
  if (!picked) return;                                               // the player closed the picker
  for (const e of picked.entries.filter((e) => e.path.endsWith(".bsp"))) {
    const bsp = await files.read(picked.pick, e.path);               // Uint8Array, the whole file (or { offset, length })
    jobs.push({ name: e.path, job: sliced(convert(bsp)) });          // convert: a generator, it yields often
  }
}
function frame() {                                                   // the game's frame script
  const r = jobs[0]?.job.step(8);                                    // 8 ms of conversion this frame
  if (r?.done) { void store.write(`maps/${slug}/map.glb`, r.value as Uint8Array); jobs.shift(); }
}
scene.add(new GLTFModel(store.uri("maps/de_x/map.glb")));            // "user:maps/de_x/map.glb"
```

Two families of requests on the host channel (`packages/gameplay/src/files.ts` wraps them as promises). Binary data
travels as base64 strings. `id` is the game's name for the request; every request gets exactly one answer with the
same `id`.

- **Capabilities.** An app that answers them lists them in the `launch` message: `{ t: "launch", params, caps:
  ["files", "store"] }`. `host.caps` is that list: `[]` until launch, and for an app that sends none. A game must not
  wait for an answer of a family the app did not list: `files.available()` / `store.available()` say whether it did,
  and the package refuses a request of an unlisted family at once (a `HostRequestError` with `reason:
  "unsupported"`), without posting it. `caps` comes after setup, so a game asks in its `launch` listener or later.

**`files.*`: what the player picked (read only).**

| game → app | app → game |
| --- | --- |
| `{ t: "files.pick", id, mode: "folder" \| "files", accept?: string[], title?: string }` | `{ t: "files.picked", id, ok: true, pick, name, entries: [{ path, size }] }` or `{ t: "files.picked", id, ok: false, reason }` |
| `{ t: "files.read", id, pick, path, offset?, length? }` | `{ t: "files.data", id, ok: true, data, offset, size }` or `{ ..., ok: false, reason }` |

- `accept`: lower-case extensions with the dot (`[".bsp", ".wad", ".rad"]`); a file matches without regard to case.
  No `accept`: every file.
- `mode: "folder"`: the player chooses a folder; `entries` are the matching files under it, recursively (at most 6
  levels, at most 4,000 entries, hidden files and directories left out), `path` relative to the folder with `/`
  separators. `mode: "files"`: the player chooses one or more files; `entries` are those, `path` = the file's name.
- `pick` is an opaque string naming the grant; `name` is what to show (the folder's or the file's name). A grant
  lasts for the game session (until the game is closed or reloaded).
- `reason`: `"canceled"` (the player closed the picker), `"busy"` (a picker is already open), `"unsupported"`,
  `"denied"`, or a sentence.
- `files.read`: `path` must be one of the grant's entries (anything else: `ok: false, reason: "denied"`). Without
  `offset` and `length`, `data` is the whole file in base64. With them (whole numbers of bytes; `offset` 0 by default,
  `length` to the end by default) it is `length` bytes from `offset`, fewer where the file ends first; an `offset`
  past the end is `reason: "out of range"` (at the end: no bytes). The answer's `offset` is where `data` starts and
  `size` is always the whole file's size. At most 64 MiB at once (`reason: "too large"`): a larger file is read in
  parts. Read only what is needed: a 38 MB texture archive for its directory and a few textures is a few small reads,
  where the whole of it is 50 MB of base64 in one message and a frame of a tenth of a second.
- `files.pick(o)` resolves to `{ pick, name, entries }`, or `null` when the player canceled; `files.read(pick, path,
  { offset?, length? }?)` to the bytes. Any other `ok: false` rejects with a `HostRequestError` whose `reason` is the
  app's.
- **The pointer while the picker is open.** A picker is the app's own window or sheet over the game, and the game
  cannot let go of the pointer itself: an app that has the pointer captured for look releases it when it opens a
  picker (as when the window loses the keyboard: everything held is let go), and the player captures it again with a
  click once the picker is closed.

**`store.*`: the app's own storage for this game (read and write, persistent, local).**

| game → app | app → game |
| --- | --- |
| `{ t: "store.write", id, path, data?: base64, text?: string }` | `{ t: "store.done", id, ok, reason? }` |
| `{ t: "store.read", id, path, as: "text" \| "base64" }` | `{ t: "store.data", id, ok: true, text? / data?, size }` or `{ ..., ok: false, reason: "absent" \| ... }` |
| `{ t: "store.list", id, prefix?: string }` | `{ t: "store.listed", id, ok: true, entries: [{ path, size }] }` |
| `{ t: "store.remove", id, path }` | `{ t: "store.done", id, ok, reason? }`: a file, or a directory and everything in it |

- `path`: relative, `/`-separated, segments of `[A-Za-z0-9._-]`, no `.` or `..` segment, no leading `/`, at most 200
  characters. Directories are made as needed. The package checks a path before it posts anything (a `TypeError`);
  the app checks it again (`ok: false`).
- `store.write` takes `data` (bytes in base64) or `text` (written as UTF-8), a file of at most 64 MiB. Writes are
  atomic: a temporary file beside the file, renamed over it, so a reader sees the old file or the new one.
  `store.read` with `as: "text"` answers `reason: "not text"` for a file that is not UTF-8. `store.list` lists the
  files (not directories) whose path starts with `prefix` (a plain string: `"maps/"` is everything under maps),
  sorted by path. `store.remove` of nothing is `ok: true`.
- One storage per game identity: a published app by its name (`openstrike`), a development project by its project
  id. It survives app updates and new versions of the game, is never uploaded, and is removed with the game's data.
- Quota: 1 GiB per game (a write past it: `ok: false, reason: "quota"`).
- `store.write(path, bytes | text)`, `store.read(path)` (bytes, or `null` when absent), `store.readText(path)`,
  `store.list(prefix?)`, `store.remove(path)`; `store.uri(path)` is `"user:" + path`.

**Assets from the store: `user:` URIs.** A stored file is an asset of the scene under the URI `user:<path>`:
`new GLTFModel("user:maps/de_dust2/map.glb")`, a texture's file, a procedural asset, a voxel level's objects, a sound
(`audio.play("user:sounds/x.wav")`) likewise. The engine resolves `user:` against the store's directory the app gave
it (`threert_render::files::set_user_root`, before the scene is built; `files::asset_path` is the one place every
reader of a scene's files goes through), and a path after `user:` must be a store path, so nothing outside the store
is reached. Without a user root a `user:` asset is missing, as a missing file is. `GameSession::files()` lists `user:`
assets with the rest: an app that fetches a scene's files from elsewhere (a browser page, a client that downloads a
package) leaves them out, they are on the device. The browser builds have no store: a `user:` asset is missing there.

**Large messages.** A `store.write` carries a whole file: its post may be up to 96 MiB of JSON text (any other message
stops at 1 MiB), and the queue holds at most 192 MiB. In the engine's runtime the package's base64 is native
(`__host_base64_encode` / `__host_base64_decode`, in `script.rs`): a 64 MiB `files.data` reaches a listener and is
decoded in about 130 ms of an entry's 1 s (measured on a Mac by `script.rs` `files_cross_the_host_channel_as_base64`). In Node it
is `Buffer`'s, in a page `atob` / `btoa`.

**Long work: `sliced(job)`.** A conversion takes longer than a frame. `sliced(iterator)` runs a generator's work a
slice at a time: `job.step(ms)` calls `next()` until `ms` milliseconds have passed (at least once) or the job has
ended, and returns `{ done, value }`: the last value yielded (its progress) while it runs, the value it returned once
it is done (and from then on). A job that throws ends; its step throws. Steps are timed by the runtime's monotonic
clock (`performance.now()`), not `Date.now()`, which is the event's fixed time inside listeners and handlers. A step
stops only between two `yield`s: yield often.

- **Requests are presentation**, as sound is: post them from the frame script and from host listeners (and the code
  after their `await`s), never from a handler, which is replayed and verified. What the player picked and what the
  game stored are this device's; nothing of it is state a room agrees on.

**The apps.** `threert-render play` answers both families for development and tests (`src/userfiles.rs`: the work on
a thread of its own, one request after another in the order they were posted, the answers taken once a frame):

```sh
threert-render play game.js --assets games/openstrike \
  --store /tmp/openstrike-store \
  --pick "$HOME/Games/cstrike,$HOME/Downloads/de_x.bsp"
```

- `--store <dir>`: the game's store (default `<assets>/.threert/store`), also the user root of `user:` assets.
- `files.read` with `offset` / `length` reads only that part (`Grant::read_range`).
- `--pick <dir|file>[,<dir|file>...]` answers `files.pick` requests in order with those paths instead of a dialog: a
  folder for `mode: "folder"`; a file, or a folder standing for the files in it (not below), for `mode: "files"`.
  After the last one each pick is `"canceled"`; with no `--pick` at all each is `"unsupported"`. The launch lists
  `caps: ["files", "store"]` either way.
- On stdout (`{"type":"host","messages":[...]}`) a `store.write`'s `data` / `text` is its length (`dataLength`).
- `threert-render live` is driven by a program that is the app: `--caps files,store` lists what that program answers
  (it answers on stdin with `{"cmd":"host","messages":[...]}`), and `--store <dir>` is where the engine reads `user:`
  assets from.
- An app that embeds the engine's library can take `threert_render::userfiles` as it is: `Store` (paths, quota,
  atomic writes), `Grant` (a folder's or files' entries; reads inside it), `Requests` (the messages' answers, with a
  `Picker` that asks the player) and `UserFiles` (all of it as `HostServices`, on its thread), and
  `files::set_user_root` with the game's store directory.
- Checked: `renderer/src/userfiles.rs` tests (paths refused: `..`, absolute, bad characters, too long; the quota;
  atomic writes under a concurrent reader; `--pick` answers in order; `files.read` refused outside the grant, and in
  parts (a file past 64 MiB read by ranges); hidden
  files, depth and count bounds), `files.rs` (`user:` models and sounds from the store, never outside it, missing
  without a root), `script.rs` (base64 natively, the size bounds, a 64 MiB file within a budget), `host.rs` (caps in
  `launch`, services as one), `packages/gameplay/test/files.test.ts`; and `games/host/files.game.ts` in `play`
  (picked a folder, read a model from it, converted it across frames, stored it, shown from the store; a second run
  shows it from the store without asking).

## Stream textures

A texture whose pixels the app replaces while the scene runs: a screen in the scene that shows what a program
draws, a camera, a video. The scene describes it once, by name and size:

```ts
import { MeshStandardMaterial, StreamTexture } from "@threert/scene";

const picture = new StreamTexture("screen", 640, 360);          // black until the first picture arrives
const panel = new MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: picture, emissiveIntensity: 300 });
```

and the app that embeds the engine hands over pictures by that name:

```rust
core.write_stream("screen", 640, 360, &rgba)?;                  // LiveCore, before the frame's `render`
```

- **Nothing is rebuilt.** A stream's identity in the texture pages is its name and size, not its pixels
  (`texpack::stream_key`), so `texpack::set_key` does not change with a picture. `Gpu::write_stream` writes the
  texture's padded rect (its content, its gutters as `pack` fills them, every mip level: `texpack::patch`) into
  its place with `queue.write_texture`. A 640 x 360 picture is about 1.4 MB of texels a frame.
- **The last picture is kept** (`Gpu.streams`): pages that are packed again for another texture set show it, not
  the picture the scene was described with.
- **A size other than the texture's** is resized to it (the packer shrinks a power-of-two texture of 512 or more
  by its gutters).
- **For a picture that changes every frame, emit it from a material function** (docs/MATERIAL_FUNCTIONS.md):
  emission from a function keeps the live view's short history, so the screen shows this frame's picture and
  not a blend of the last sixteen.
- The script side has no call for it: pictures come from the app (`write_stream`), not through the script
  runtime. A script's own `DataTexture` with `needsUpdate` is another texture under its number: written over the
  old one where it is as large, else placed as a new one ("What comes in place", below).

## What comes in place

An edit rewrites what it touches and nothing else; the scene is built again from the world only for what is listed
at the end. `THREERT_EDIT_LOG=1` says where a rebuild was decided, and a frame's log has its reason (`fallback`).

- **Textures.** The pages keep where each texture lies and what they have free (`texpack::Atlas`). A texture a
  material first names is decoded, placed among them (a shelf it fits, a new shelf, a new layer) and written there,
  every level; its two rows go into the texture table (`Gpu::place_texture`, `LiveCore::place_textures`). Pages
  without room become a texture with a layer more or a longer side, and what they held is copied there on the GPU.
  New pixels of the same size go over the old ones, unless another texture has the same slot.
- **Textures and materials freed.** The world counts the models of each file (`World::models`). When a file's last
  model leaves, the commit retires the file's materials: their entries name nothing and the next file's materials
  take them (`Retained::free_materials`). Every texture slot that no material of the table names is then freed
  (`LiveCore::retire_models`, `Gpu::free_textures`). Its slot and its room in the pages go to the next texture placed:
  - the smallest free rect that holds it, the rest of the rect cut off (`texpack::Atlas::free`, `place`);
  - a layer's free room is made again from what it holds, so it does not depend on the order textures came and went:
    free columns at a shelf's end go back to the shelf, and empty last shelves go.

  This happens before the commit places what it adds, so a GLB place that replaces another takes the entries, the
  slot and the room the other left, and places that come and go do not grow the pages. Textures a world material
  names stay, as long as the material is in the world. Checked: `texpack` tests (2,000 places of 256–2,048 texels,
  ten at a time, with the pages as the first 200 left them; 10,000 rounds of arbitrary sizes after the first 1,000
  without growth) and `models_that_come_and_go_do_not_grow_the_pages` (twelve GLB files one after another: the same
  two entries, the same slot, the same pages, the picture a build's).
- **Materials.** A new one, its maps and its function with it; a material given other maps, another function or
  none. (Not one that is a particle's, `transparent`, or has vertex colours: those say where triangles are kept.)
- **Material functions.** The scene keeps its functions by number, and one that comes takes the next
  (`LiveCore::set_functions`). The kernel with them is another module.
- **The kernel's variant.** A feature a scene first uses (fog, glass, a clear coat, a texture, a cutout or a
  function on an instance), and other functions, are another variant of the kernel, which the driver compiles for
  half a second to tens of seconds. The view runs the kernel it has while the scene's is made on another thread
  (`Gpu::warm_kernel`, `LiveCore::choose_kernel`), and takes it at a frame's start once every pipeline a frame
  asks of it is there. Until then what the new variant draws is missing: a material of a function the old kernel
  has not is drawn as one without, fog comes a moment late. In lockstep (benchmarks, tests) and in a browser,
  which has no thread to give, the frame makes its kernel itself and waits.
- **Models.** A still model the scene has not got: its materials are made as the build makes them, its textures
  placed in the pages, its mesh made in the edit's room (`LiveCore::place_models`, `make_mesh`).
- **Lights.** A light that is an entry of the light table alone (not a rect light with a card, not the
  atmosphere's sun) comes, goes and changes its kind or its shadow in place: the table is listed in a build's
  order, sorted, grown where it is full, and the kernel's counts follow.
- **Volumes.** The media table is made whole from the world, as a build makes it (`LiveCore::set_media`): a volume
  that comes, goes, is set again or is moved where it stood still. A volume function that comes takes the next
  number; the kernel's count of media and its media features follow (a scene's first volume is another variant).
- **Density grids.** The grids follow the volumes that name them (`Gpu::put_grids`). A new grid, another size,
  another program or a program's code has the atlas and the programs' pass made again, and what the programs had
  simulated is copied on the GPU to the grids that are the same still; new parameters make nothing again. A
  program's pass is compiled in the frame it comes in.
- **Groups and cameras.** A new group, and a camera that is not the scene's, draw nothing.
- **A planet's altitude.** `SkyAtmosphere.altitude` (m) says the scene's ground is a globe about a floating origin and
  how high the viewer is above it, from the street to low orbit. The sky is baked from there (above the atmosphere's
  top: black space and the air's limb), its horizon dipped and black below it (`sky::Horizon::Planet`), and aerial
  perspective runs over the sphere straight below the camera (pathtrace.wgsl `aerial_planet`, its reference and tests
  in `sky.rs` `aerial_columns`), so that from high up the haze thins instead of lying at sea-level density around the
  camera. A new altitude alone is not another sky (`Changes::altitude`): the haze takes it at once, and the sky is
  baked again in place as for a moving sun, on the worker thread, once it is 5 % (at least 250 m) from the altitude
  it was baked for (`LiveCore::move_altitude`).

Still a rebuild: particle systems that come or go, and their functions and programs; a geometry function; a posed model the scene has not got, and any new model under software traversal (its room does
not grow); a material that becomes a particle's or gets vertex colours; a rect light's card that comes, goes or takes
another size (its colour is in place, and a movable one's move); as many shadow-casting
local lights as bring the light tiles or take them away; the scene's first instance, procedural object, instance
colours or vertex colours (the kernel's data is laid out for them); the atmosphere's sun shown or hidden.

## Streaming: reading assets and adding them in place

A game that streams its world as the camera moves (a city of baked cells: [threert/TokyoRT](https://github.com/threert/TokyoRT))
reads files under the asset root as it goes and adds what they hold without rebuilding the scene.

- **`readAsset(path, offset?, length?)`** (`@threert/scene`; `__engine.readAsset`): a file under the asset root as an
  `ArrayBuffer`, whole or `length` bytes from `offset` (relative paths, no `..`). Native renderer only. The root is the
  host's `--assets`.
- **The script's heap** is 1 GiB; `THREERT_SCRIPT_MB` sets another size (a resident city keeps its cells' arrays).
- **The script's objects are few and acyclic.** QuickJS frees an object when its last reference goes; only reference
  cycles wait for its cycle collector, which walks every object there is (a streamed city's ~0.5 M: ~45 ms, a frame
  lost). A scene object is 8 JS objects (an instanced mesh 13): what most never use (`up`, `tags`, `userData`,
  `customData`, `matrix`, `matrixWorld`, an empty `children`) is made when first asked for, and its transform's parts
  and instance tables reach it through one `WeakRef`, not a back-pointer each. The first collection waits for 256 MB
  of heap (`THREERT_SCRIPT_GC_MB`), then QuickJS's own rule (the heap half as large again).
- **The binding syncs what changed.** Objects added under a parent or taken from one since the last sync are bound or
  dropped with their subtrees; the graph is walked whole only at the first sync. A world removes a childless object
  without looking for its children (`World::remove` keeps a count of each object's children).
- **`preloadModel(uri, nodeSets?)`** (`@threert/scene`; `__engine.preloadModel`): parses a GLB under the asset root on
  a worker thread (its buffers, images and tangents into the process's parse cache) and reads the triangles of each
  node set given (the `nodes` of the still `GLTFModel`s of it to come). A model of it added a few frames later goes in
  without that work in its frame's commit: TokyoRT's far tiles, ~80 k triangles and 13 models each, from 30-90 ms of
  commit to ~10.
- **In place:** a new mesh (any geometry) with materials the scene has; a still model, of a file the scene has or not,
  without material functions or with functions the scene's kernel has (its materials are made in place as a build
  makes them); moving or showing an object the build placed as an instance; new materials without textures that
  neither emit nor are glass.
- **Rebuilds:** a new group (place the meshes themselves under groups the scene made); a posed model with material
  functions, or a model with a function the scene's kernel has not; a material with textures or a function that the
  scene has not seen (make every material at setup, and put each on a mesh, out of sight if need
  be); showing an object that was hidden when the scene was built or rebuilt (move it out of sight instead of hiding
  it); a model of nodes the file lacks (it draws nothing and has no instance to hide).
- **Emitters cost the commit**: each commit that adds or removes emitting triangles writes the emitter CDF and the
  light tree's dynamic part over every emitter of the scene. (A power or a material edit does not: the GPU makes
  the weights again in that frame.) Add a cell's emitting meshes together, and draw far lights
  with unlit materials (`MeshBasicMaterial`, or glTF `KHR_materials_unlit`, whose emission is then what it shows): they
  are seen and light nothing.
- **Instances cost what changed.** An `InstancedMesh` adds its copies as TLAS instances, in place, all of them
  sharing its geometry's BLAS; a TLAS build writes only the instances that changed since the last one
  (`renderer/third_party/wgpu-core/PATCH.md`; upstream wgpu wrote every one, every commit), and a frame validates the
  TLAS's distinct BLASes, not its instances. Place repeated things (a city's windows, grates, street models) as one
  `InstancedMesh` a piece and material a cell: their triangles once, a few objects a cell. TokyoRT's Shinjuku
  streams 470,000 instances at a commit of 4.9 ms.
- `THREERT_EDIT_LOG=1` prints where an edit or a world change decided on a rebuild.

## The runtime's shape: Rust owns the world, the script engine is a guest

Decided by the user on 2026-11-10, with the measurements below.

- **Scripts are three.js-style TypeScript and nothing else.** An object is a `Mesh`; `mesh.physics = "dynamic"` and
  `scene.add(mesh)` put it in the physics world. No world, no step, no sync loop in the script.
- **Rust is the main runtime.** It owns the scene, the physics world, the voxel data and the fixed 1 / 60 s tick. The
  script decides what to add, push and remove, and when.
- **The boundary is four channels**, and it is the contract that stays when the script engine changes:

  | channel | direction | when | for |
  | --- | --- | --- | --- |
  | commands | script → Rust | queued in the script, sent once when it returns (the scene binding's sync) | many small writes (`scene.add`, impulses, joints) in a defined order; what step 9 logs |
  | poses | Rust → script | one table (7 floats a body), fetched at most once a tick; an object takes its own seven on first read | thousands of bodies move, the script reads a few; a body nobody reads costs the script nothing |
  | events | Rust → script | batched, once a frame | contacts, bodies that left the world: no polling |
  | queries | script ⇄ Rust | at once | rays, overlaps, sweeps: the script needs the answer to go on |

  A body's pose goes from the physics to the renderer (instance record, TLAS) without passing through the script.
- **The script engine can be swapped; the `Engine` interface is not tied to one.** Natively it is QuickJS embedded in
  the Rust application, as now, and nothing in the design needs a JIT.
- **On the web: layout C.** The Rust engine (scene, Rapier, voxels) is compiled to wasm, and the gameplay TypeScript
  runs in the browser's own JS engine, calling the wasm module's exports: the same game code and the same four
  channels, with the `Engine` interface implemented by the wasm exports and a thin layer of JS ("The engine in a
  browser" below: built, and measured in Chrome on the physics hello world). The layouts considered:

  | layout | what | why not / why |
  | --- | --- | --- |
  | A | everything in one wasm module: QuickJS compiled in beside the Rust engine | the same structure as native and a sandbox for free; scripts 1.5–1.8× slower than natively, heavy script code 190–478× slower than Rust, a C toolchain in the build; built and run in Node only (below) |
  | B | three.js as the runtime in the browser, physics in JS | physics, voxel edits and every later system written twice, and no determinism shared with the native build |
  | **C** | Rust engine in wasm, scripts in the browser's engine | **chosen.** One Rust engine, a pure Rust build, a call across the boundary costs about 1 ns, heavy script code about 3× Rust. The binding's glue is written a second time (wasm exports + thin JS), and isolating the script (a Worker or an iframe) is ours to do |
- **Heavy computation has standard ways out of the script**, because QuickJS is an interpreter (natively too):
  1. the engine's own operations in Rust (voxel edits, meshing, connectivity, procedural geometry, physics queries):
     one call from the script;
  2. WGSL program contracts (geometry functions, GPU particles, density-grid programs): the game gives a piece of
     shader, the engine runs it on the GPU;
  3. a wasm compute module the game brings (arrays in, arrays out): **not built**; it waits for a real need.

  A script's time is in the frame log, so an author sees when their TypeScript is the cost.

### The measurements behind it (runtime probe, 2026-11-10)

Conditions: Apple M5 Pro, macOS 26.5, rustc 1.96, release profile as the renderer's; rquickjs 0.12.2 (QuickJS-ng
0.15.1); **Node 24.21 (V8 13.6) stands in for a browser, and nothing was run in a real browser**; single-threaded,
medians, on a machine another agent was using (load 3–5): differences under about 10 % are noise, and ratios are worth
more than the milliseconds. The harness and the full report are not in the repository (a copy of the report is kept
beside the checkout, `out/runtime-probe/REPORT.md`).

| crossing the boundary | native QuickJS | QuickJS in wasm (in Node) | V8 calling a wasm export |
| --- | ---: | ---: | ---: |
| a call with no argument | 18 ns | 26 ns | 1.2 ns (3.0 ns without V8's inlining of the call) |
| a call with three f64 | 37 ns | 67 ns | 0.9 ns (3.6 ns) |
| reading 1,000 bodies' poses from one table | 0.096 ms | 0.148 ms | 0.005 ms |
| reading 10,000 bodies' poses from one table | 0.94 ms | 1.48 ms | 0.051 ms |
| reading 10,000 poses, a call and a new array per body | 4.24 ms | 4.18 ms | not measured |

One table is 4.5× cheaper than a call per body, which is why poses are a table. Of QuickJS's 0.94 ms for 10,000
poses, the script's own read loop is 0.97 ms (the same within noise): the interpreter reading the numbers is the
cost, not the crossing. For orchestration, all three are enough in a 16.67 ms frame.

| the same algorithm, ms (× native Rust) | heightfield 256², mesh | greedy mesh of 64³ voxels |
| --- | ---: | ---: |
| Rust, native | 0.58 (1×) | 1.25 (1×) |
| Rust in wasm32, in Node | 0.65 (1.1×) | 1.92 (1.5×) |
| JS in V8, warmed up | 1.64 (2.8×) | 4.05 (3.2×) |
| JS in native QuickJS | 171 (295×) | 135 (108×) |
| JS in QuickJS in wasm | 273–277 (472–478×) | 237–238 (190×) |
| JS in Boa (a JS engine in Rust), native | 696 (1,202×) | 696 (557×) |

Every configuration produced the same output hash. A 64³ mesh in QuickJS is 8 to 14 frames: hence the ways out
above, natively as much as on the web. Authoring is checked natively (QuickJS), so under layout C a script is only
ever faster for a player than it was for its author.

Building a script engine into the wasm module (layout A), as far as it was taken:
- rquickjs does not build for `wasm32-unknown-unknown` with plain cargo (no libc headers for the target). It builds
  for `wasm32-wasip1` (wasi-sdk, fetched by its build script), and into one `wasm32-unknown-unknown` module beside
  wasm-bindgen with a recipe (QuickJS's C compiled by wasi-sdk's clang, wasi-libc linked, five WASI imports shimmed in
  JS): 1.2 MB, run in Node, same hashes.
- Boa builds for `wasm32-unknown-unknown` with one feature (10.4 MB) and is 4–8× slower than QuickJS.
- Not verified by the probe: a real browser; wgpu in the same module as a script engine; the software BVH traversal's
  frame rate in a browser (WebGPU has no hardware ray queries: the web's largest unknown, whichever layout).

## The engine's library in a browser (wasm32)

Layout C's first half: `renderer/` builds as a library for `wasm32-unknown-unknown` (CI builds it). Natively nothing
changed: the same sources, the same shaders, byte-identical renders. What runs it in a page (the exports, the JS
`Engine`, the canvas) is `renderer/web`, the step after this one.

- **The native shell stays native:** the window (`view`, winit), the embedded script runtime (`script`, rquickjs: a
  browser runs the game's TypeScript in its own engine), the denoiser (OIDN), image comparison, the headless runner
  (`live::run`: stdin commands, frame log, snapshots), the offline render (`Gpu::render`) and the snapshot readbacks.
  They are not compiled for wasm32.
- **The GPU comes from futures:** `Gpu::new_async()`; the native `Gpu::new()` blocks on it. A browser resolves them
  from its event loop, and nothing in the library may block there.
- **Time** is `web_time::Instant`: std's natively (a re-export), `performance.now()` in a browser, where std's panics.
- **Files** (`files.rs`): the library's reads go through one module. Natively the file system, as before. In a
  browser the page fetches what the scene names (`World::files`) and hands the bytes over (`files::provide`) before
  the scene is built; the two presets are compiled in. A glTF's external buffers and images are still read from disk
  by the glTF crate: only GLB files (everything in one file) load in a browser.
- **Waiting for the GPU.** wgpu's `poll(wait)` returns at once in a browser, and a buffer is mapped only after the
  page's event loop turned. The 30 places that wait:

  | where | what | in a browser |
  | --- | --- | --- |
  | `LiveCore::render`: at most two frames in flight | waits for the oldest submission | no wait (the page's frame callback paces) |
  | `LiveCore::render`: GPU timestamps (`harvest`) | mapped asynchronously, read a later frame | works as it is |
  | `LiveCore::render`: without timestamp queries, a frame timed by waiting for it | wait | reads ~0: dynamic resolution needs the `timestamp-query` feature there, or a fixed scale |
  | `LiveCore::render`: `THREERT_PROFILE` | wait + map | not reachable (no environment) |
  | `repose`, `repose_groups`, `edit_geometry`: `THREERT_PROFILE_BLAS` | wait | not reachable |
  | `Gpu::upload`: after the uploads, and after the BLAS builds | wait | no wait; hardware RT is not in a browser |
  | `Gpu::render`, `render_translucent` (offline), `read_hdr`, `read_signals`, `read_ev100`, `live::run`'s snapshots | wait + map + read | native only |
- **Threads:** none in a browser. Scene builds (BVH, texture pages, model loading) run on the one thread (rayon falls
  back to it). The dynamic sky's bake thread cannot start, so a sky whose sun moves keeps the sky it was built with.
- Checked: the library's wasm32 build in CI; the physics' recorded hashes in the renderer's wasm32 graph
  (`tools/physics-determinism.ts`). Not yet run in a page: that is `renderer/web`'s to show.

## The engine in a browser (`renderer/web`)

Layout C's second half: the physics hello world runs in Chrome (2026-11-11), the same game file and the same numbers
as natively. Measured on hello world only; larger scenes, and scenes that edit themselves, wait for the two-level
tree (ROADMAP § 6).

- **The module** (`renderer/web`, a `cdylib` for `wasm32-unknown-unknown`, wasm-bindgen): the engine's world, the
  voxels, the physics and the live view. Its exports are of two kinds:
  - the engine API: one export for each function the native runtime installs as `__engine` (`hostfn.rs` `engine`), under the same name. Both call the same code (`renderer/src/api.rs`); a descriptor crosses as
    JSON text, an array as a typed array;
  - the session, what `GameSession` and the native window do around the script: `start` (the GPU from futures, the
    view of the world the setup built, shown on a canvas), `frameBegin` / `frameEnd` around the node host's `frame`
    (the scene's time and sway; then the physics' ticks, the commit, the frame), `click` (the pick and the event's
    payload with the view ray), `commit`, `tick` (a frame's end with no view).
- **The page** (`renderer/web/www`): `engine.ts` makes `__engine` of the exports (typed against `packages/scene`'s
  `Engine`); `main.ts` loads **the game bundle the native runtime loads** (`tools/bundle-game.ts`, unchanged), calls
  the node host as `GameSession` does, and sends the canvas' clicks down the same path. `node tools/build-web.ts
  [game.ts] --serve` builds and serves it (needs the wasm-bindgen CLI of the crate's version).
- **The merged binding layout** (`renderer/src/merged.rs`). WebGPU gives a stage 8 storage buffers by default; the
  kernel binds 21. (The live passes need none of it: each has a layout of its own, of the bindings its entry point
  uses, `renderer/src/live/layout.rs` from live.wgsl as build.rs reads it, and none binds more than eight, a unit
  test's check; a page binds them as natively.) There is one source: pathtrace.wgsl declares the views of its
  tables and its group-1 buffers in an `@if(merged) { .. } @else { .. }` block each (WESL's conditional
  translation, "The kernel's source"), and the kernel reads and writes them only through functions each block
  declares (`material_at`, `cache_acc_add`, `refl_store`, ...).
  - The scene's tables are the sections of one buffer on every device ("The scene's tables"). Here the kernel has
    no views of them and reads its seven tables from the buffer whole: no second copy of a table, nothing copied a
    frame, no kernel compiled when one grows.
  - The kernel's seven group-1 buffers (the radiance cache, what the live passes read of a trace, the light tiles'
    lists) are ranges of one buffer (`heap::Live`): the cache's atomic words at fixed places (its size is the
    kernel's own constant), then the vec4 arrays as the sections of one array of the buffer's length, each found by
    an offset in the parameters. No length is the source's: a view of another size, or an offline render, is the
    same kernel (until 2026-11-15 the lengths were constants of the source, and each view compiled its own). What
    the live passes read of it starts at multiples of 256 bytes, so they bind those ranges as buffers of their own.
  - The merged block declares none of the buffers by its own name, so a read or write that goes past the functions
    does not compile in it (naga names the line). A test reads the merged variants with naga: valid WGSL, 8 storage
    buffers for the kernel (21 as written), the struct's members where the Rust side puts them.
  - Until 2026-11-14 the browser's kernel was written from the native one as text: a scanner of WGSL in merged.rs
    found every use of the thirteen names, followed the locals that shadowed them through their scopes, and rewrote
    each use (the uniform tables and the loop guard were made the same way).
  - `THREERT_MERGED=1` runs it natively (software traversal, the device held to 8).
- **The loop guard** (`@if(guard)` in pathtrace.wgsl, gpu.rs `guard_loops`). The kernel's traversals follow indices they read from buffers and end only on
  sound data. On 2026-11-11 two dispatches that did not return took this machine's display down (WindowServer's
  watchdog; software traversal under the atomic tests, at two scenes without a triangle; the cause below is likely,
  not confirmed). A page's shader runs on the
  player's GPU beside everything else, so **a browser's kernel always has the guard**: every loop body counts the
  invocation's iterations and leaves past a limit (65,536; a page can set it). The count is put at the start of
  every loop body, the scene's functions' too, by a pass over the variant's syntax tree (WESL's, as a compiler
  instruments code); its declarations and the limit (a WESL constant) are in the source. No formula changes, but the image is
  not bit-identical to the kernel's without the guard: the compiler arranges the arithmetic of the functions it is in
  differently (hello world, one sample: 354 of 43,200 numbers differ, by at most 2 × 10⁻⁷ of their value). What it
  stops it counts: the count is read back without waiting (`LiveCore::guard_trips`, the page's `guardTrips()`, the frame log), an offline
  render in which it moved is an error, and anything but 0 means wrong pixels, and a bug in what the kernel was given
  (the guarantee is the data's: "What the kernel trusts"). Natively `THREERT_LOOP_GUARD=<limit>`
  sets it; with nothing set a kernel with units has it (65,536; `THREERT_LOOP_GUARD=0` takes it out) and every other
  kernel has none, as before ("Software traversal with units"). The live passes need none: their loops are counted
  loops over constants and clamped parameters.
- **A tree over nothing** (`bvh.rs`). A node with `count: 0` is an interior node to the kernel, and the one-node tree
  of a scene without triangles had itself and the bytes after its buffer for children. It is now a leaf of triangle
  0, which an empty vertex buffer's zeros make a triangle without area; a procedural object without boxes is left out
  under software traversal. A test walks the kernel's loop on the CPU with every read checked. That read is certain;
  **that it is what kept the two dispatches from returning is not confirmed**: the sequence that hung, run again on
  a build without the fix and with the guard, passed (the bytes after the buffer ended the walk that time; a hang
  needs them to be a box the ray meets and a count or child indices that do not end).
- **What a browser does not have.** Hardware ray queries, so software traversal: no particles of either kind and no
  translucency pass. Edits in place it has had since the step after this one, for model instances ("Software
  traversal with units" below; before it every added object and every frame a body moved rebuilt the scene). The
  denoiser (OIDN, offline only), the offline render, snapshots and the profile's readbacks. The dynamic sky's bake
  thread (a sky whose sun moves keeps the sky it was built with).

Checked without a GPU:
- `tools/web-engine.ts` (CI): the module in Node (V8), `__engine` made by the page's code, the game bundle, the
  physics hello world's five clicks (as view rays) and frames, and the native test's checks; the engine API one for
  one with `hostfn.rs` `ENGINE_FUNCTIONS` (natively, in the page's `__engine`, in the module's exports).
- The generator's and the guard's tests (naga), the tree walk, the web crate's wasm32 build (CI).

### Measured in a browser (2026-11-11)

This section is the build before units (every instance flattened). With units a frame in which a body moves costs
the page 0.84 ms and none rebuilds the scene: "Software traversal with units", "Measured", below.

Three things first:
- **A frame in which a rigid body moves cost the page 16.7 ms, 16.4–16.6 of it rebuilding the scene** (p50; natively
  under software traversal 9.0 ms, under hardware traversal nothing). The CPU side alone filled a 60 fps frame. It
  is what the next step, in-place edits under software traversal, was for.
- **The browser's image is not bit-identical to the native one.** A browser's kernel has the loop guard, and the
  kernel with the guard differs from the kernel without it in the last bits (rounding: 354 of 43,200 numbers of a
  one-sample hello world, by at most 2 × 10⁻⁷ of their value). Natively the guard is off by default, so native
  renders are what they were (the catalog is byte-identical to main). The game's numbers (the physics, the clicks)
  are the native run's exactly.
- **The first frame waits about 1.4 s for a kernel the browser has not compiled, and opening the view takes 1.1 s, of
  which the sky's bake on the page's one thread is 1.09 s.**

Apple M5 Pro, Chrome 157.0.8103.40 driven by Playwright (`node tools/web-hello.ts`; a Chrome of its own profile),
its WebGPU adapter `apple` / `metal-3`, not a fallback adapter (the machine's GPU). The adapter allows 10 storage
buffers a stage; the device was asked for 8 and got 8. Loop guard on (65,536; its count 0 in every run below).
1280 × 720 traced at half (the dynamic resolution's floor), other applications holding 15–40 % of the GPU. The runs
and their order are in `out/web-probe/gpu-runs.md` (kept beside the checkout).

**The scripted test** (`tools/physics-hello.ts`'s: 822 frames in lockstep, five clicks at the same view
coordinates through the page's click path, the same checks): passes at 640 × 360 and at 1280 × 720, after a first
step of 14 frames at 160 × 90. **The report and the clicks' log are the native run's, number for number**: boxes at rest at (−1.0002, 0.2498, −0.3052),
(−1.0109, 0.7481, −0.2996), (−1.0023, 1.2475, −0.3001), the kicked one at (1.7011, 0.2499, 1.6092), 0.913 m along the
kick (0.917 predicted), all asleep. The same ticks give the same bits: nothing to explain away. A real mouse click on
the canvas adds its box 1.1–1.3 cm from where it was aimed (a mouse lands on whole pixels). The canvas against a
native live snapshot of the same frame count ± 1: 1.2 of 255 a channel, mean.

**Frame times**, ms p50 / p95, the same five clicks in real time, content at 60 fps (two runs; the second's figures):

| | still | a body moves |
| --- | --- | --- |
| frame interval | 16.67 / 17.29 | 16.67 / 25.0 |
| the page's own time in a frame | 0.29 / 0.81 | 16.7 / 18.0 |
| of it: the node host's `frame` (script) | 0.08 / 0.20 | 0.05 / 0.08 |
| engine calls made by the script | 1 a frame (not timed apart: the table below) | the same |
| physics: step and scene sync, in wasm | 0.02 / 0.06 | 0.06 / 0.12 |
| commit | 0.005 / 0.01 | 16.5 / 17.7 |
| of it: **rebuilding the scene** (software traversal, every frame a body moves) | 0 | **16.5 / 17.7** |
| recording the frame (the passes, the canvas) | 0.16 / 0.46 | 0.09 / 0.12 |
| GPU | 6.6 / 8.2 | 6.1 / 8.1 |
| of it: the trace | 2.1 / 2.8 | 1.7 / 2.7 |

- Still, a frame is the GPU's 6.6 ms and 0.3 ms of the page. Natively, the same view under software traversal:
  6.9–8.0 ms of GPU (trace 1.5–1.7), so the browser's frame is the native one within the noise of this machine;
  hardware traversal 4.7 (1.0).
- **Every frame in which a body moves spends the whole 16.7 ms rebuilding the scene** in the page (natively under
  software traversal: 9.0 ms, on every core; hardware traversal: nothing, the body's instance moves in place). The
  interval holds 60 fps at p50 and slips at p95. This is the cost hello world ships with until software traversal
  edits in place.
- A click that adds a box: pick 0.03–0.3 ms, the handler 0.4–1.6 ms, the commit 16.6–24.1 ms (a rebuild; natively
  under software traversal 8.8–10.7 ms, under hardware traversal 0.2–0.6 ms in place after the first box).

**Opening the view:** the module fetched and instantiated 21–65 ms; `setup` 7.4–8.1 ms (28 engine calls); `start`
1.13 s, of which **1.08 s is the sky's bake on the page's one thread** (natively 37–40 ms on every core) and 3–4 ms
the adapter and the device. **The first frame:** its work done on the GPU 26 ms after it was recorded when the
browser has compiled the kernel before; **1.43–1.44 s** with a kernel it has not (measured by giving the page a guard
limit it had not had, a new constant in the kernel's source; a fresh browser profile is not enough, the system keeps
compiled shaders across profiles). The live passes' own first compile was not separated.

**The boundary in Chrome** (`?bench=1`; a world of 10,000 objects with a body each, ticked once), ns a call, the best
of five runs; beside it the same module in Node 24 (`tools/web-engine.ts --bench`):

| call | Chrome 157 | Node 24 |
| --- | ---: | ---: |
| `visible(id, bool)` | 38 | 39 |
| `power(id, number)` | 39 | 40 |
| `transform(id, Float32Array(10))` | 54 | 55 |
| `customData(id, [4])` | 95 | 98 |
| `material(id, desc)` (JSON) | 1,190–1,200 | 1,410 |
| `object(id, desc)` (JSON) | 790–800 | 910 |
| `physics("state", { body })` (JSON both ways) | 1,490–1,520 | 1,590 |
| `physics("impulse", { body, impulse })` | 590 | 610 |
| `physics("ray", …)` in that world | 1,700–1,740 | 1,860 |
| `physicsPoses()` for 10,000 bodies, not read (70,000 floats copied out) | 20,000–21,600 | 25,100 |
| 1,000 bodies' poses fetched and read | 0.05–0.07 ms | 0.05 ms |
| 10,000 bodies' poses fetched and read | 0.30–0.32 ms | 0.30 ms |

The runtime probe's "a call costs about 1 ns" was an empty export; these are the engine's own calls, with the work
they do (a lookup, the change sets, for a descriptor its JSON). A scalar call is 40 ns, a descriptor about a
microsecond, 10,000 poses 0.3 ms (QuickJS natively: 0.94 ms). One finding beside the boundary: a physics query
tests every collider added since the last tick one by one, so in a world that has never ticked a ray over 1,000
bodies costs 42 µs (after a tick: 1.7 µs over 10,000).

**Natively, the merged layout and the guard** (hello world, software traversal): offline, the merged layout's bytes
are the layout's as written (with the guard in both; and without it in both); live, the scripted test's report in
the merged layout with the guard is the hardware run's number for number. Their cost on this scene is inside the
run-to-run spread (GPU ms a frame p50, each twice: as written 8.0, 6.9; merged 6.3, 7.0; as written + guard 7.1,
6.1; merged + guard 10.2, 6.7): a 106-triangle frame is not where a trace's cost shows.

**Size:** the module 7.34 MiB (gzip 2.28 MiB, brotli 1.51 MiB; no `wasm-opt`), wasm-bindgen's JavaScript and the
page's 105 KiB (brotli 17 KiB), hello world's bundle 230 KiB (brotli 53 KiB).

**Not measured:** any scene but hello world in a browser; Safari and Firefox (nothing Chrome-only was written:
WebGPU through wgpu, default limits except buffer sizes, timestamp queries only if the adapter has them). Measured
since, natively (below, "Software traversal with units"): the merged layout's and the guard's cost on a scene whose
trace is the frame (Kabukichō, a street demo since removed), and the atomic tests under software traversal as a
suite, in both layouts.

## Software traversal with units (in-place edits without ray queries)

ROADMAP § 6 steps 7b and 7c. **Status: runs natively and in Chrome on this machine's GPU** (2026-11-11; every run
with the loop guard, which stopped nothing). Step 7b brought the edits and the memory; a still frame then paid for
them (the trace 37 % / 71 % / 16 % longer on the three scenes below), and step 7c took that cost out.

**Where units are used.** Wherever software traversal is (since 2026-11-25): a session, a browser and an offline
render alike. Until then an offline render flattened every instance into world-space triangles (the line drawn
on 2026-11-11, to keep its bytes main's while units were new), and `THREERT_UNITS` chose; what follows that names
the flattened scene or the variable is of that time. Since the same day no triangle is in world space: the tree
over the scene's own triangles and its walk (the still scene's, in what follows) are gone, and the units are all
software traversal walks. An instance of a mesh without a tree is no unit and is not
drawn: a particle system's (its pass is hardware traversal's), a mesh with a vertex that is not a number (said).
A scene with more instances than the top tree holds (262,144) draws none of them, and says so.

**What a still frame costs** (software traversal, live, 1280 × 720 traced at half, this machine, guard on in both
columns; "Measured: the still frame" at the end of this section has every step between the two):

| scene | the trace: units as in step 7b → **now** / flat | frame GPU: 7b → **now** / flat | 60 Hz (16.7 ms) |
| --- | --- | --- | --- |
| hello world (natively) | 1.42 → **0.73** / 0.99 ms | 4.60 → **3.92** / 4.33 ms | held |
| the voxel level (10,459 units) | 7.83 → **4.17** / 4.54 ms | 11.16 → **7.52** / 7.87 ms | held |
| Kabukichō (352 units) | 13.98 → **11.8** / 12.2 ms | 17.4 → **15.2** / 15.6–15.9 ms | **held again** (a frame every 16.64 ms; step 7b: 17.3) |

With units the trace is now a little below the flattened scene's on these three, and on the catalog's small models;
on the two largest single models it is 4 % (`bistro`) and 13 % (`zero-day`) above. Most of what was taken out was
not traversal: it was arrays set to zero for every ray ("The stack", below).

**Not run**: a kernel with units without the guard; a pile of bodies at rest on one another on the GPU (no game
makes one yet; counted on the CPU, below); anything but hello world in a browser.

**What there was.** Software traversal (a browser's only one) walked one flat tree over every triangle in world
space. Instances were written out into it (`flatten_instances`), so adding or moving anything rebuilt the scene, and a
level of placed meshes held every placement's triangles. The kernel already shades a hit on an instance (`Hit.inst`
names a record with the instance's rows; hardware traversal fills it), and already walks a second level for
procedural objects (`trace_procs`: the ray into the object's space, a tree of its own).

**What there is now.** Under software traversal an instance stays an instance: a **unit**.
- **A mesh's tree** is built once over its triangles in model space, where they already are (the pool hardware
  traversal builds its BLASes from; under software traversal the mesh's triangles are put in its tree's order, a
  cutout triangle carrying its flag). Its nodes sit in the mesh trees' range of the node buffer; a tree is relocatable
  (child indices count from its root, leaf triangles from its mesh's first).
- **A unit** is the instance's kernel record (160 B), as under hardware traversal, with three of its unused words
  filled: its mesh tree's root; whether it casts shadows; whether it is placed by a translation alone (the ray then
  keeps its direction and only its origin moves: 8,308 of the voxel level's 10,459 units).
- **The top tree** is over the units' world boxes, one unit a leaf. A unit's box is its mesh's tree's bounds under the
  unit's transform, read when the top tree is made (so a mesh written again where it was moves its units' boxes with
  it). It is written whole into its own range of the node buffer whenever a unit is added, moved or removed (as the
  TLAS is built under hardware traversal). Its root and the number of units reach the kernel in two words of the
  frame's parameters (`Params.motion.z`, `.w`, as bits; no binding, no buffer more).
- **How the top tree is made** (`units::Kept`). By the surface-area heuristic (binned, one unit a leaf, its depth held
  to 18 whatever the boxes are): median splits by centres, what step 7b had, put a wall and the lamp beside it in
  halves that both span the wall, and a ray read 82 top nodes to enter 2 units on the voxel level (62 now). Such a
  build is 3.8 ms for 10,000 units, so it is seldom made over all of them. The units are two sets: the **settled**,
  which are where a build over all last had them (or less than their own size from there), whose tree is that
  build's, kept, its boxes brought up to date (0.45 ms for 10,000) and leaves taken out as units go; and the
  **loose**, which have come since or travelled (pieces thrown, bodies in flight), whose own small tree is built
  whenever one of them comes, goes or travels on. The top tree is a root over the two (one level more: 19). One
  tree is built over all when the settled tree's nodes have grown past 1.3 times their area at the build, when the
  loose at rest are an eighth of the units, or when the scene is small (64 units: a build is microseconds). Tried
  and left out: putting a new unit into the one tree leaf by leaf; after a few thousand pieces had flown, rays
  through the piles read several times what a built tree costs them.
- **The kernel** walks the top tree; at a
  unit it takes the ray into the unit's space (as `trace_procs` does) and walks the mesh's tree. **The top tree and
  the units' trees are walked by one loop**, each turn a node of whichever tree the ray is in: a GPU runs a group of
  rays through a loop together, and with a unit's walk as a loop inside the top walk's, a ray that had left a unit
  waited at every unit for the slowest of its group (1.5 ms of the voxel level's 6.8). The top tree's root's box is
  tested first: a ray that meets no unit reads one node, and a scene of one unit has no tree to walk. The hit it
  returns is the hit hardware traversal returns (the triangle, the record), so nothing after the traversal differs.
- **The unit walk is `shaders/trace_units.wgsl`**, in the kernel under `@if(units)` (`F_UNITS`, a source feature,
  as vertex colours are; gpu.rs `KernelVariant::flags`): the file's walk and the call in `trace`. A scene without
  units has none of it; hardware traversal's kernel never does.
- **A mesh that deforms** (a posed skinned model's) is a unit too. Its tree has the shape of a tree built once over
  its model's bind pose, one shape for every placement of the model (the skinning pass's corners and each such
  mesh's triangles are in that tree's order), and the boxes of its pose. A new pose places the model's corners on
  the CPU, takes the boxes again (`units::refit`: a leaf's from its triangles, an interior node's from its
  children), and writes the nodes where they lie; the pass writes the triangles. Made again for a pose, a tree
  costs sixty times as much (a character of 13,744 triangles, one core: 3.0 ms against 0.05) and walks 4 to 11 %
  shorter by its nodes' areas.

**Edits in place.** The edits that hardware traversal makes in place go through one type (`gpu::Top`: the TLAS and
its BLASes, or the units), so the engine's path is the same under both traversals (`live/edits.rs` `move_instances`,
`update_instanced`, `edit_geometry`):

| edit | under software traversal with units |
| --- | --- |
| a unit moves (a rigid body's box, a piece of debris) | its record and the top tree |
| an instance of a mesh the scene has is added or removed | a record in the edit room, the top tree |
| a mesh of its own is added (a new chunk, a new box) | its triangles and attributes into the edit room in its tree's order, its tree into the mesh range, a record, the top tree |
| a mesh of its own changes (a voxel edit: the chunks it touched) | those meshes' trees made again (the old tree's nodes given back and filled), their records; no other unit is read |
| a mesh is removed | its record cleared, its tree given back and filled, the top tree |
| a skinned model takes a new pose | its mesh's tree's boxes written where they lie (the shape kept), its triangles by the skinning pass, the top tree |
| a skinned model is hidden, shown or removed | its record, the top tree (shown: skinned as it is posed then) |

The scene is rebuilt, as before this step, by: the first instanced mesh of a scene that has none (its kernel has no
unit walk: one rebuild, as hardware traversal's first instance is); an edit of a procedural object; a skinned
model added (hardware traversal adds it in place); **room that is
full** (the edit room and the tree ranges are sized at the build, a quarter of the scene and at least 65,536
triangles and 1,024 records, and do not grow under software traversal: under hardware traversal they do; what an
edit replaces stays behind until the next rebuild, under both; a scene with units and no geometry of its own to
edit gets the records and object entries alone, so an instance of a mesh it has is added in place and a mesh it
has not rebuilds it); a top tree that is refused (below). The edit log names the reason (`rebuild (edit room:
records (software traversal's does not grow))`).

**Why the loops end.** A walk follows indices it reads, so the trees are checked on the CPU where they are written
(`units.rs`): every child index is greater than its parent's and inside its tree's range, a leaf's triangles inside
its mesh's and at most 16, a top leaf's record a unit's. A tree that fails is not uploaded: the scene is rebuilt.
A unit's record names its mesh's tree by its root, so a top tree is refused while a shown unit's record names a root
that is not its mesh's tree now (freed, or placed again elsewhere), or a unit sits past the kernel's records. Room
not yet used, and a tree given back, hold leaves that end (`units::FILL`), not zeros (zeros are an interior node
whose children are nodes 0 and 1). With no unit shown the count is 0 and the kernel does not enter the top range.

**The stack.** One stack of 64 entries for an invocation of a kernel with units: a private variable of the module.
Why not a walk's own: an array a function declares is set to zero each time the function is
entered, whatever the ray then meets, and a ray's walk is entered many times a pixel. The unit walk's own 64 words
cost hello world 0.3 ms a frame, Kabukichō 0.75 and the voxel level 0.55 (and the 48 of the still scene's walk,
while there was one, 0.36, 1.1 and 1.5 more). A walk reads only what it pushed, so what an earlier ray left is never
read. A unit's walk pushes above what the
top walk has pending. The top tree is at most 19 deep (a built tree 18, which holds 2^18 units, the most a scene is
given units for; a root over two of them). That leaves 45 for a mesh tree. Binned SAH is not balanced: measured on
the CPU, its trees over the catalog's models are 17 deep for 37 k triangles, 20 for 502 k, 22 for a 31 k-triangle
building of Kabukichō, and 42 for the 5.86 M triangles of `zero-day` (a balanced tree there is 21), which as part of
a flattened scene fitted a stack of 48. A mesh tree deeper than 45 is built again by median splits, whose
depth is log2(triangles / 4): a worse tree to walk, never a wrong one. A push past the stack is dropped (geometry
missed, never a hang), and the builders' bounds mean it is not reached; `the_builders_keep_their_depths` holds them
to it.

**Checked on the CPU** (`units.rs`, `lib.rs` `units_tests`; no GPU):
- the kernel's walks transcribed line for line (a test compares the transcription's source lines with the
  shaders'), with every buffer read through an accessor that refuses an index outside its buffer and every loop
  iteration counted;
- random scenes and random sequences of adding a mesh, adding, moving and removing units, removing a mesh: after each
  step, for closest, shadow and any-hit rays, no read outside a buffer, an end within the nodes there are, and the
  closest hit brute force over every triangle finds;
- a scene prepared with units (`prepare_live`, what a session uploads) against the same scene flattened, ray for ray:
  a hit where there was one, at the same distance to 2 × 10⁻⁴ (a unit's triangles are met in its own space), and
  the same shadow rays blocked;
- broken trees (a child at or before its parent, a cycle, a range outside, a leaf over 16, a record that is no unit)
  refused; a record naming a tree that is gone refused;
- the top tree's rule: kept while units move a little, the loose units' tree built when units come, go or travel,
  one tree over all when the settled one costs too much or the loose have come to rest; whichever it is, a tree
  `check_top` accepts, within a quarter of a built tree's cost through 200 frames of thrown pieces
  (`a_top_tree_is_kept_while_units_only_move`); the random edits above run through the same rule;
- what a ray reads, counted (`units_cost.rs`, measurements, not tests: `units_cost` over a bundle's scene with units
  and flattened; `units_pile`, pieces of debris thrown onto a scene);
- the sources handed to wgpu for every scene without units: the hashes main had then (a test of that step, since
  removed; `every_kernel_variant_is_valid` prints the default variants' hashes); the guarded, merged kernel with
  units is valid WGSL in 8 storage buffers;
- an offline render of a scene with instances: no unit, no `F_UNITS`, and the triangle and node bytes the flattened
  scene has, unless `THREERT_UNITS=1` (`an_offline_render_has_no_units_unless_told`);
- the guard's default: a kernel with units has it at 65,536 with nothing set and none at `THREERT_LOOP_GUARD=0`, a
  kernel without units is the source it was (`a_kernel_with_units_has_the_loop_guard`; naga validates the guarded
  kernel with units as written).

**The loop guard.** A browser's kernel always has it (gpu.rs `guard_loops`). **Natively a kernel with units has it with
nothing set** (65,536 iterations an invocation; `THREERT_LOOP_GUARD=0` takes it out, `=<limit>` sets another): what
hung on 2026-11-11 is not confirmed, the unit walk is new, and no kernel with units has run without it. A native
kernel without units has none unless `THREERT_LOOP_GUARD` says so, as before (its source and every existing byte
unchanged); whether all of native software traversal gets it is not decided here. Every GPU run of a kernel with
units so far had it (8,192 or 65,536), and it stopped nothing in any of them. On Kabukichō it costs the flattened
kernel 1.2 ms of trace a frame (11 %; below). What it does when it stops something is unchanged: an offline render
is an error, a live session counts it in the frame log (`guard`; `null` while the scene's kernel has none, as
before a scene's first unit), and `tools/test-render.ts` fails a run in which it stopped a live test's frames.
Under software traversal as written the guard's count has its binding and buffer whether or not the scene's kernel
names it (not at `THREERT_LOOP_GUARD=0`), so a scene's first unit brings the guard without another layout.

### Measured (step 7b, 2026-11-11)

(As step 7b left it: the top tree by median splits, a stack of the unit walk's own, two nested loops. What a still
frame costs now is in "Measured: the still frame" after this.)

Apple M5 Pro; natively `THREERT_HWRT=0` with `THREERT_LOOP_GUARD` 65,536 unless said; "flat" is the same build with
`THREERT_UNITS=0` (every instance flattened: main's kernel, and main's bytes on the catalog); live views 1280 × 720
traced at half. These runs were made while an offline render had units by default too; the offline figures with units
below are what `THREERT_UNITS=1` gives now. Run again with the defaults as they are (nothing set but
`THREERT_HWRT=0`): the last paragraph of this section. The runs, their order and their limits are in
`out/web-probe/gpu-runs-b.md` (kept beside the checkout). Other applications held part of the GPU throughout; figures
are p50, two launches where a spread is given.

**Hello world in Chrome** (`tools/web-hello.ts --frames`; Chrome 157, the page's guard), ms p50 / p95:

| | units | flat (the section above) |
| --- | --- | --- |
| a frame in which a body moves: the page's time | **0.84 / 1.07** | 16.73 / 17.99 |
| of it the commit | 0.08 / 0.10 | 16.49 / 17.68 (the rebuild) |
| frames that rebuilt the scene | 0 of 1,173 | 295 of about 1,180 |
| a click that adds a box: commit | the first 31.6 (one rebuild, into the kernel with units), then **0.79, 0.73, 0.64** | 18.5–24.1 |
| the trace, still / a body moves | 2.55 / 2.66 | 2.08 / 1.72 |
| frame GPU, still / a body moves | 6.59 / 6.73 | 6.60 / 6.15 |

The scripted test passes (640 × 360 and 1280 × 720), its report and clicks the native run's number for number; it
now checks that no frame rebuilds the scene and that only the first box's click does.

**Hello world natively** (`tools/physics-hello.ts`, merged layout): every check passes, the two that software
traversal failed among them (the commits `rebuild, in place × 4`; one rebuild). A frame in which a body moves:
commit 0.02 ms (flat 8.65), frame CPU 4.6 ms (8.9); a click's commit 0.25–0.35 ms in place (9.1–9.6). The trace is
1.40–1.42 ms where flat's is 1.01–1.04 (**+0.38 ms, 37 %**, the same with one box as with four: every ray reads the
top tree where the still scene is a ground and a wall).

**The voxel level** (10,459 units of 6,410 meshes; flattened, 13.2 M triangles):

| | units | flat |
| --- | --- | --- |
| triangle data (vertices, attributes, nodes) | **310.9 MiB** | 2,098.2 MiB |
| trees built at load (`bvh_ms`) | 333 ms | 5,378 ms |
| first frame after | 5.2 s | 11.6 s |
| an explosion (0.5–4 m; 4–20 chunk meshes placed) | **2.5–4.5 ms, in place** (1.8–2.0 of it the trees) | 6.9–7.9 s (the scene rebuilt) |
| still frame: the trace | **7.85 ms** | 4.58 ms |
| still frame: GPU | 11.2 ms | 7.9 ms |

The still frame is where units cost: **+71 % trace**. The level is 10,459 placed chunks side by side and stacked,
whose boxes touch and overlap, under a top tree built by median splits; flattened they are one SAH tree. Not done:
a better top tree (SAH), a unit whose transform is the identity walked without transforming the ray. Not measured:
a pile of debris (boxes that overlap deeply), explosions until the room is full.

**Kabukichō** (352 units of 19 building meshes):

| | units | flat |
| --- | --- | --- |
| offline, 320 × 180, 64 spp: the trace (units: `THREERT_UNITS=1`) | 394.8 ms | 336.2 ms (units +17 %) |
| trees built (`bvh_ms`) | 89 ms | 1,635 ms |
| triangle data | 55.0 MiB | 634.1 MiB |
| live, guard on: frame GPU / the trace | 17.18 / 13.88 ms | 15.35 / 12.01 ms (units **+1.87 ms, 16 %**) |
| the same in the merged layout | 17.44 / 14.10 ms | 15.66 / 12.28 ms |
| first frame, second launch | 1.55 s | 3.3 s |

With units the view misses 60 Hz on this machine (frame interval 17.2–17.5 ms; flat 16.65). The images are not the
same bytes as flat's (a unit's ray is intersected in model space, and the emitter table follows the triangles'
order): at 64 spp the means are 0.69371 and 0.69395, 20-pixel blocks 0.5 % apart (p50), unbiased; hardware
traversal's image of the same render is as far from both.

**The guard and the merged layout on a scene whose trace is the frame** (Kabukichō flat, main's kernel, live; frame
GPU / the trace, ms): as written 14.11 / 10.78; merged 14.29 / 10.91; as written with the guard 15.35 / 12.01;
merged with the guard 15.66 / 12.28. **The guard: +1.23 ms of trace (11 %). The merged layout: +0.13 ms, with the
guard +0.27.** (On hello world both were inside the spread.) A kernel with units was not run without the guard.

**The atomic tests under software traversal** (170, a family a command, guard on; the first whole run of the suite
under software traversal on this machine; made while offline tests had units too): 147 pass and 23 fail, as written
and in the merged layout alike, **and the same 23 fail on main's build, with the same values**:
- particles, which software traversal does not draw (docs/MATERIAL_FUNCTIONS.md: they need ray queries):
  `particles/count-zero`, `emissive-spark`, `emissive-spark-nominal`, `emissive-unsampled`, `follow-emitter`,
  `hidden-in-place-live`, `instance-data`, `lit-normal`, `lit-orientation`, `motion-repose`, `node-custom`,
  `quad-placement`, `shown-in-place-live` (13; `particles/burst-not-yet` expects nothing drawn and passes);
  `gpu-particles/beside-particles`, `plane`, `voxels`, `voxels-live`, `voxels-side` (5); `translucent/depth`,
  `translucent/order`, `translucent/systems` (translucent particles);
- `volume/lighting`, `volume/lighting-offline` (6 for 1): their subject is one translucent particle in front of a
  6-nit wall, so these two are the same missing particles: the region reads the wall;
- `surface/windows` (0.3934 for 0.4234): not explained. Its scene is one plane with the library's facade windows
  and no instance, so its kernel on this branch is main's source byte for byte.
The last three are in ROADMAP "Known issues"; they are the other line's to fix. The suite found one fault of units:
`voxel/cut-falls-live` drew a falling part cut off at the box it had before it fell (a unit kept the bounds its
mesh had when added; now the box is the tree's, above). Before that the first GPU run found another: a scene of
units alone drew a mesh's first triangle at the origin (the still leaf, above). Both have CPU tests now.

**How each kind of edit went** (the atomic edit tests one by one, the edit log): instances added, moved and removed,
a model's second copy, a new mesh, vertex colours, emitters added and removed: in place. A rebuild, with its reason
in the log: 1,100 specks added to a scene with room for 1,024 records; a procedural object edited or moved.

**With the defaults as they are now** (units live and in a browser, flat offline, the guard with units; run after
the rule above was built in):
- Hello world natively with nothing set but `THREERT_HWRT=0` (`tools/physics-hello.ts`): every check; the commits
  `rebuild, in place × 4`; 812 of 823 frames' kernel has the guard (the eleven before the first box have a kernel
  without units, and the log's `guard` is `null`), and it stopped nothing.
- The catalog offline under software traversal, `THREERT_UNITS` not set: **23 of 23 bundles byte-identical to main**
  (HDR and PNG, 320 × 180, 4 spp). Both builds ran with `THREERT_LOOP_GUARD=65536`, as every GPU run of this step;
  that the kernel without the guard is main's too is the source hashes' test.
- `cargo test --release` whole (78 pass), the atomic tests under hardware traversal (170 pass), and the scripted
  test in Chrome (every check, the guard 0 in 826 frames, no frame rebuilt, the report the native run's): as before.
- Not run again: the perf smoke and the catalog under hardware traversal (18 of 23 identical; `bistro`,
  `bistro-slice`, `bistro-district`, `zero-day`, `zero-day-animated` differ from main in 1,884 / 133 / 80 / 9,507 /
  8,850 of 57,600 pixels, and main from main in 1,782 / 1,095 / 125 / 7,988 / 10,426: ROADMAP "Known issues",
  hardware traversal's ties). Hardware traversal's sources, layouts and buffers are not touched by the rule.

### Measured: the still frame (step 7c, 2026-11-11)

The same machine, settings and tools as above (software traversal, live, 1280 × 720 traced at half, guard 65,536;
p50; Kabukichō two launches of `tools/bench-layout.ts`). Each row is a build with one more change; "flat" is the
last build with `THREERT_UNITS=0`. The runs and their order: `out/web-probe/gpu-runs-c.md` (kept beside the
checkout).

| the trace, ms | hello world | the voxel level | Kabukichō |
| --- | --- | --- | --- |
| flat | 0.99 | 4.54 | 12.2 |
| step 7b | 1.42 | 7.83 | 13.98, 13.93 |
| the top tree by surface area | 1.43 | 6.90 | 14.25, 14.21 |
| + every top node's own box tested when the walk comes to it (taken out again) | 1.42 | 7.43 | 14.34, 14.24 |
| + a unit placed by a translation alone keeps the ray's direction | 1.41 | 7.39 | 13.94, 14.01 |
| + the unit walk uses the still walk's stack: one array zeroed a ray, not two | 1.13 | 6.84 | 13.24, 13.17 |
| + one loop for the top tree and the units' trees | 1.09 | 5.30 | 13.31, 13.02 |
| + the stack is the module's: none zeroed a ray | **0.73** | **4.17** | **11.83, 11.75** |

Tried and left out: the still tree in the same loop as the other two (the voxel level 5.47 for 5.30, Kabukichō 14.7
for 13.2); two other forms of the loop guard's count (at most 3 % of hello's trace, nothing on Kabukichō: the
guard's 1.2 ms there is not its form). In Chrome (`tools/web-hello.ts --frames`) hello's trace is 1.81 ms still and
1.75 with a body moving (step 7b: 2.55 and 2.66).

**The catalog's scenes with models, live with units** (the last frames of 120 in lockstep compared by
`threert-render compare`):

| scene (units) | the trace, units / flat | the picture against flat's |
| --- | --- | --- |
| `khronos-clearcoat` (1) | 1.84 / 2.11 ms | ΔE 0.01, SSIM 1.0000 |
| `khronos-metal-rough` (1) | 2.27 / 2.68 | ΔE 0.02, SSIM 1.0000 |
| `khronos-transmission` (1) | 5.28 / 5.37 | ΔE 0.03, SSIM 0.9999 |
| `instancing` (1,000, all moving) | 3.39 / 7.89; flat rebuilds the scene every frame (276 ms of CPU a frame; units 6.5) | offline at one instant, 64 spp: ΔE 0.37, SSIM 0.995 |
| `bistro` (1 unit of 2.83 M triangles) | 23.1 / 22.2 | ΔE 0.69, SSIM 0.990 |
| `zero-day` (1 unit of 5.87 M) | 14.5 / 12.8 | ΔE 1.20, SSIM 0.963: the scene's own spread, see below |
| `zero-day-animated` (4,181) | posed in place since 2026-11-20: 16.3 ms at 1280 × 720, half scale, a frame's commit 1.2 ms (before: every frame rebuilt the scene, 2.9 s) | – |

`zero-day`'s picture: two runs of the flat kernel are ΔE 0.11 apart, so units' 1.20 is not noise of one kernel.
Offline at 1,024 spp the three traversals are as far from one another: units against flat ΔE 0.97, hardware
traversal against flat 0.87, hardware against units 0.91 (mean luminance within 0.3 %): speckle on the scene's
fine and coincident geometry (ROADMAP "Known issues"), nothing missing or misplaced.

**The voxel level under edits.** An explosion's commit (0.5–4 m, in place): 2.6–3.9 ms, of it the trees 0.7–1.4
(step 7b: 2.5–4.5 and 1.8–2.0). An explosion a frame for ten seconds (433 edits) does not fill the default room
(triangles 2.23 M of 2.36 M, records 10,516 of 13,073). With a fifth of the room it fills four times: each time
the scene is rebuilt in **0.48–0.64 s** (flattened, every explosion is 7 s), the room is laid out again around the
scene as it then is, and the edits after it are in place again; the last frame is the never-full run's, identical,
and against hardware traversal's of the same run ΔE 0.07, SSIM 0.9997.

**Debris as units.** Twenty explosions in a second throw 8,192 voxel cubes, each an instance for 4 s (the `debris`
game): with all of them in flight the trace is 4.19–4.30 ms against 4.11–4.13 without (**+2–4 %**); the CPU's
instance updates are 2.2–2.4 ms a frame, about 1.6 of it the top tree (the loose units' tree built each frame; one
build over all three times in 277 frames). Pieces at rest on one another cost a ray more than pieces in flight;
counted on the CPU (`units_pile`: lumps of 36 triangles in eight piles on the level): 1,000 pieces +15 % of the bytes
a pixel reads, 4,000 +43 %, 16,000 +76 %, a ray past a pile entering 2.2 / 2.8 / 4.0 units; the top tree in a frame
of flight 0.9 / 1.3 / 2.5 ms. **So step 8 has room for a few thousand debris bodies**, and what bounds it first is
the CPU's update of the instances, not the trace.

**The merge gate**: the catalog offline under software traversal with nothing set, 24 of 24 bundles byte-identical to
main; `cargo test --release` whole (79 pass); the atomic tests under hardware traversal (170 pass) and the 29 with
units under software traversal; hello world natively and in Chrome (every check, the guard 0, no frame rebuilt).

## The kernel's source

The path-tracing kernel is one WESL module: `pathtrace.wgsl`, then `records.wgsl`, `sample.wgsl`,
`trace_units.wgsl`, `trace_hw.wgsl` and `translucent.wgsl` (gpu.rs `KERNEL_FILES`), every device's and scene's variant in it under WESL's conditional
translation (`@if(flag)` on a declaration or a statement, `@if(flag) { .. } @else { .. }` on a block of
declarations). wesl-rs (WESL's compiler in Rust, natively and in a browser alike) makes a kernel's WGSL from a
variant (gpu.rs `KernelVariant`, `kernel_wgsl`): the traversal (`hwrt`), a device's switches (`strict`,
`cutout_lite`, `cutout_lite2`, `last_direct`, `last_sun`, `light_pick`), software traversal's units (`units`), the binding layout (`merged`, the browser's; `whole_tables`, Android's) and the loop guard (`guard`).
pathtrace.wgsl's head names them; a flag the source names that a kernel is not given is an error. A scene's other
features are bits of `FEAT`, a pipeline-overridable constant: one kernel source for all of them (`OBJECT_STRIDE`
too is an override, from F_TINT).
- The numbers a variant is compiled for are WESL constants, which the source imports (`import constants::..`; gpu.rs
  `KernelVariant::constants`): the loop guard's count's words and its limit. One the source imports and is not
  given is an error.
- The kernel reads its tables and its group-1 buffers only through functions (`material_at`, `instance_at`,
  `cache_acc_add`, `refl_store`, ...), declared once in each layout's block, so a layout is its declarations and
  nothing else of the kernel knows which it is in.
- The loop guard's count goes into every loop by a pass over the variant's syntax tree (gpu.rs `guard_loops`).
- What more than one shader reads or writes is declared once, in `records.wgsl`: a triangle's attributes as a hit
  has them (`TriAttr`), a sample of the trace (`Pixel`), the light tiles' constants. The file is part of the kernel, of the
  particle passes and of the live passes (build.rs reads it with live.wgsl). The particle passes take the object
  table's stride as a pipeline constant, as the kernel does (until 2026-11-15 gpu.rs rewrote a line of their text).
- The kernel's bind group layouts are written in one place (gpu.rs `kernel_layout_entries`), and a test holds them
  to what every variant's source declares, kind and access (`the_kernels_layouts_are_its_declarations`).
- Still as text: a scene's material, volume and geometry functions, between their markers in pathtrace.wgsl.
- Until 2026-11-14 the variants were patches of the source at anchors, whole lines of code found and replaced (gpu.rs
  `kernel_base`, `kernel_switches`, `kernel_source`). For every combination of the flags, 2,304, the Metal source naga
  wrote from the patched kernel and from the one with `@if` was the same, two rewrites allowed for: the light pick's
  emitters and environment take their conditions from a local (a statement is under `@if` whole, and those blocks are
  long), and vertex and instance colours multiply the base colour in turn rather than in one expression (the same
  products, in the same order).
- WESL's parser is the specification's grammar, as strict as a browser's (Chrome's Tint); naga, wgpu's front end, is
  not. Through it the scene library's surface materials did not compile: their hash read `a * b ^ c * d`, which WGSL
  forbids (a bitwise operator's operands are unary expressions) and which naga took. The same in the particle passes.
  So they never compiled in a browser either; fixed 2026-11-14 with the parentheses in the order naga read them, and
  the shader files outside the kernel are held to the grammar by a unit test (gpu.rs
  `the_other_shaders_are_wgsl_as_the_specification_writes_it`). A scene's own functions go through WESL with the
  kernel: WGSL a browser would refuse is refused natively too.
- The repository's Rust is pinned (`rust-toolchain.toml`, 1.100.0): wesl-rs 0.6 asks for 1.97.1 or newer, and the
  determinism checks' recorded hashes are of one compiler.

## The scene's tables

The kernel's read-only scene data other than triangles is two storage buffers, each a row of sections
(`renderer/src/heap.rs`):
- `tables` (group 0, binding 4), vec4s (`Table`): the light tree's nodes, materials, lights, the light groups'
  spheres, the emitter CDF with its guide table, the texture pages' rects, objects, instance records, media, the
  GGX and glass energy tables, and the emitters' triangles (`GpuEmitterTri`: the light list's own world-space
  copies, so a light sample reads no placement; what moves an emitter after the load is copied again on the GPU,
  `emitter_fill.wgsl`). The emitters' weights, their cumulative table, its guide, the tree's powers and the
  table's header (the total, the share outside the tree) are made on the GPU too, in the frame after anything
  they depend on changed (`emitter_weights.wgsl`).
- `words` (binding 5), 32-bit words (`Stream`): the environment's CDF, the procedural geometry's data, the vertex
  colours, the instances' rows, and the triangles' indices ("The scene's triangles" below) (`env_cdf_at`,
  `pword`, `vcolor_word`, `tri_indices`). Integers are read as integers, not through a float's bits.

`Params::table_first` and `word_first` name each section's first element and are written with the parameters
(`Uploaded::place`). What a scene has more of is another section, not another binding.
- **One buffer, two ways to read it.** The renderer makes, writes and grows one tables' buffer on every device.
  The seven tables read at every hit or light (materials, lights, the emitter CDF, texture rects, objects,
  instances, media) are bound again as typed arrays over their sections (bindings 12 to 18; merged.rs
  `TABLE_VIEWS`), and the kernel reads them as it would buffers of their own. In the merged layout, a browser's,
  which has no binding for the views, the kernel reads all seven from the buffer whole: a record made of its vec4s
  from the section's offset.
- **Why the views.** Reading everything from the buffer whole natively cost 3 to 5 % of the trace on an Apple M5
  (1440p at 0.375, hardware traversal; Bistro 8.57 -> 8.98 ms, Zero Day 9.52 -> 9.98, lamp-rooms 3.79 -> 3.92). By
  timing variants: the offset fetched from the parameters before every read 0.16 ms of Bistro's 0.41 (as a pipeline
  constant it is free, but a table that grows then compiles a pipeline; read once into private variables it is
  not), records made of vec4s instead of read as structs 0.08, the rest not found in any one change. With the views:
  Bistro +0.07 ms (0.8 %), Zero Day +0.04, lamp-rooms -0.08.
- A heap's first section is at element 0 whatever grows, so it is read with no offset: the light tree and the
  environment's CDF, the two read most that have no view (with an offset: Bistro +0.15 ms, Zero Day +0.13).
- A section starts at a multiple of 256 bytes, so it can be bound as a buffer of its own: the views, and the
  particle passes' objects (read-write).
- A section that outgrows its room (materials or emitters added while the game runs, an edit's objects or records)
  gets more in a new buffer, the rest copied on the GPU (`Heap::grow`), and the bind groups that hold the buffer
  are made again (`Gpu::rebind_scene`: the kernel's and the particle passes'). No kernel is compiled for it.
- Until 2026-11-15 each table was a buffer of its own; the light groups rode after the lights, the light tree after
  the emitter CDF, the procedural data after the environment's CDF and the vertex colours after the previous
  vertices; and a browser's kernel had seven tables as the sized arrays of a struct, a second copy of each made
  every frame, and was compiled again when a table doubled. The count of bindings is as it was: 22 buffers and
  acceleration structures a stage natively, 28 of Metal's 29 with the translucency pass (29 with the loop guard's).
  (`finish`'s records are the kernel's 23rd and a frame's camera hits its 24th. The translucency pass binds of
  group 1 what it reads, the radiance cache, the light tiles' lists and the camera hits: 26 buffers, 27 with the
  loop guard's.)
  (Hardware traversal no longer binds software traversal's trees, a placeholder there; the light tiles' lists took
  the binding.)

## The scene's triangles

Vertices and indices, one layout for hardware and software traversal (`renderer/src/indexed.rs`):
- **Vertices.** `vertices` (binding 1): a record of 48 bytes a vertex, (position, u), (normal, v), (tangent, hand;
  a hand of 0: none). The BLASes are built from this buffer too (stride 48).
- **Triangles.** Three indices each, a section of `words` (`Stream::Indices`): what a hit reads, and the BLASes'
  index buffer. A mesh's indices count from the mesh's first vertex, which its instances' records carry
  (`info.z`).
- **A triangle is a mesh's, and has nothing else of its own.** Which section of its mesh it is in, its hit says (`Hit.part`):
  the geometry of the BLAS it was hit in, or under software traversal its tree's leaf. Its instance's row for
  the section has the material and where the section's triangles and emitters start; its instance's record has
  its object and whether its mesh deforms (`INST_DEFORMS`). A light sample is told its emitter's section by the
  light list's record (64 bytes). The record a pixel is left to `finish` by has 16 bits for it (`MESH_SECTIONS`).
- **Software traversal's leaves** (`leaves`, binding 2; `indexed::Leaf`). A tree keeps its triangles itself, as an
  acceleration structure does: 48 bytes each, in the triangles' order, (v0, id), (v1 - v0, id), (v2 - v0, -). A
  candidate's test reads nothing else. The ids: its section of its mesh, and its index in
  the section (a tree has a mesh's triangles in its own order). Written at the build and where an edit places a
  mesh; after the skinning pass a pass takes a posed mesh's again from its vertices (`leaf_gather.wgsl`).
- **A hit reads** its triangle's indices and its three vertices' records (`tri_data(triangle, instance, part)`).
- **What shares.** Corners equal bit for bit in position, normal, UV and tangent are one vertex: each mesh within
  itself, a skinned mesh by its model's corners.
- **Particle systems.** A system is a mesh of the pool, four vertices and two triangles a particle, and one
  instance that places nothing (`scene::particle_mesh`, `INST_PARTICLES`): its pass writes the vertices in the
  world and their previous positions, and its BLAS is built again after the passes, with the TLAS
  (`Gpu::build_particles`). A particle has an object of its own, from the instance's on: a hit's is its
  triangle's index in the mesh / 2 past it (kernel feature `F_PART`). A system the lights are sampled by has an
  emitter a triangle among its instance's, weighed by half the particle's nominal area and taken again from the
  vertices every frame. A translucent system's instance is hidden from the scene's TLAS and is an instance of
  the translucency pass's own. Under software traversal the passes do not run.
- **Tangents.** A vertex's own: the tangent at a hit is its triangle's three vertices' there, the hand its first
  vertex's, placed by its instance (`hit_tangent`; read only where a frame is asked, by a normal map or a
  function). A model's file gives them; a primitive of a file that has UVs and no tangents has them made where it
  is loaded, a corner each, by the algorithm normal maps are baked against (`tangents.rs`, MikkTSpace; a vertex
  whose corners come out apart, at a mirrored texture's seam, is a vertex for each). Geometry that is no file's and
  has no tangents (a scene's own geometries, a light's card) has its frame made where it is hit, from its
  triangle's edges, its UVs and its first normal.
- **Motion.** `prev_verts` (binding 6): the vertices that move as they were the previous frame, whole records (a
  copy on the GPU has no stride; the kernel reads their positions): the deforming meshes', each where its record
  says (`n2.w`).
- **Edits.** A mesh an edit places takes a run of triangles and a run of vertices (`EditState::tris`, `verts`);
  both rooms grow by a copy on the GPU. A mesh changed in place keeps its run where the new vertices fit.
- **Bytes.** A triangle was 144 bytes for the kernel (48 its vertices, 96 its attributes) and 36 more as the BLAS's
  input; it is its three indices, 12, and its share of the vertices' 48 each. Vertices a triangle as measured:
  Tokyo 1.17, Zero Day 1.03, a crowd of skinned walkers 0.98, small scenes of smooth models 0.5 to 0.7, a voxel
  level's meshes 1.88 (a face's four corners are no other face's). With the BLASes, on the GPU: Tokyo 6.4 GB ->
  3.9, Zero Day 1.6 -> 0.95.
- **The BLASes are compacted** (2026-12-02; `Gpu::upload`). A build allocates a structure's worst case. A mesh that
  does not deform is built once: its BLAS, traced fast as before, is copied when it is built into a structure of
  the size the build then reports, and the one it was built in is freed. A city of 1,248 meshes and 23 million
  triangles 2,401 MB -> 1,129, a street of one mesh and 2.8 million 293 -> 137, a small scene 6.4 -> 2.8; one mesh
  of 5.9 million triangles 608 -> 489 (an M4, Metal). The builds go in batches as before and a batch is compacted
  before the next is built: what is held at once is the compacted ones and one batch as built. A deforming mesh's
  (a posed skinned model's, a particle system's) is rebuilt every pose and stays as built; so does a mesh an edit
  makes. wgpu builds no compacted structure again: a mesh of the build whose geometry an edit rewrites where it lies
  takes a new BLAS first, built fast as an edit's (`Gpu::renew_mesh`). The frame's time and the scene's loading are
  what they were. `tri_blas_mb` is still what the builds allocate: wgpu does not say what a structure was compacted
  to. `THREERT_BLAS_COMPACT=0` leaves every BLAS as built.
- The build still flattens a file's indexed geometry and finds the sharing again (1.2 s on Tokyo's 23 M
  triangles): carrying a file's indices through is a later step.
- Under hardware traversal the kernel binds one buffer fewer than it did (a triangle's attributes were a second
  one): the translucency pass's pipeline, which was at Metal's 29 buffers a stage, is at 28. Under software
  traversal the leaves take that place: a browser's merged layout uses all eight of its storage buffers, as it did.

## Random numbers

`shaders/sample.wgsl`: shuffled, Owen-scrambled Sobol (Burley 2020; Cycles' Sobol-Burley), four dimensions padded by
dimension ids. Each decision at a path vertex has an id (`rng_dim`: path, vertex, slot `D_*`; `rng_sub`: a loop's
iteration or a light), which seeds the scramble: one id's samples are stratified over the sample index (the sample
offline, the frame live; 16 bits), ids are uncorrelated.
- Offline: Sobol for every draw. Live: only the camera path's first vertex; loops, later vertices and the training
  paths use a hash, as NVIDIA's RTXPT (all-Sobol cost 2.1 ms of Bistro's 8.4 ms live trace; this costs nothing
  measurable).
- Offline RMSE against the other sampler at 4096 spp (320 x 180, no denoiser): x0.29-0.46 at 16-256 spp (Cornell
  box, Light Room, Bistro), x1 at 1 spp; means within 0.01 %. `sample.rs` checks the (0, m, 2)-net property and the
  shader against itself on the GPU.
- The loop guard leaves counted loops (`for (var i = N; i < M; i++)`, literals) alone, as Tint does.

## Light tiles

Live, a scene with more than 8 shadow-casting local lights (`gpu::F_LISTS`) guides their resampling by what the last
frame found (pathtrace.wgsl "Light tiles", live.wgsl `light_tiles`):
- A camera hit's resampled shadow ray that reaches its light reports the light (the direct buffer's fourth
  component).
- `light_tiles`, the live passes' first, makes each 8 x 8 tile's reports a list: the lights reported, each once,
  ascending, in a buffer of their own (64 vec4s a tile; the kernel's group 1 reads it). The tile grid shifts by a
  pixel offset each frame.
- The next frame's paths read the list of the tile their camera hit was seen in then (its point, moved back by its
  motion, through that frame's camera; the nearest tile's when it was off screen). They take 2 candidates from it at
  a vertex the camera sees and 1 past it, spread over the list without repeats, beside the uniform candidates (8 and
  3), which then stand for the lights the list lacks. Each candidate is weighed by the lights it stands for: the estimate is the same sum whatever a list holds.

## How live differs from offline

One kernel renders both (`override LIVE`). Where a live path gathers other light than an offline one, it is one of
two kinds.

**Approximations**: shortcuts a live trace takes to stay in its frame. Each is a bit of the pipeline constant
`APPROX` (pathtrace.wgsl `A_*`, gpu.rs), so a kernel without one has no code for it. Offline has none; a live view
has all (`gpu::A_LIVE`) unless `THREERT_APPROX=<bits>` says otherwise (`0`: the offline estimator's rays in a live
view, the way to hold a live picture to the offline one).

| bit | what a live ray does | its bias (a test pair, `-live` / `-live-exact`) | exact costs the trace |
|---|---|---|---|
| 1 `A_GLASS_SHADOWS` | shadow rays to the analytic lights and the sky pass glass in full, untinted | light under tinted glass 4.3 x (`shadow/glass-tint`) | a glass scene +34 % (khronos-transmission 5.20 -> 6.97 ms) |
| 2 `A_MEDIA_SHADOWS` | only homogeneous media dim shadow rays: smoke and fire cast no shadow | light behind optical depth 1: e x (`shadow/medium`) | the Bistro slice +0.84 ms (9 %), the fire scene +0.10 |
| 4 `A_CUTOUT_PATHS` | cutouts are opaque to rays past a camera hit's own, off mirror paths | a camera hit's own light is whole (`sky/cutout-clear-live`: its samples take the share those rays cannot bring, `light_mis`); what a cutout lights sends nothing on (`sky/cutout-bounce`: black) | Bistro +1.63 ms of 8.54 |
| 8 `A_CUTOUT_EMITTERS` | at a camera hit, emitters' shadow rays ask a cutout's map (its triangles' cells, solid or hole, made once from its alpha: renderer/src/cutout.rs) in one query and read no texture; a cutout without maps (a material whose function may change its opacity; one whose material or texture was edited since the maps were made; a mesh an edit wrote) is opaque to them | a camera hit's light past a cutout is whole (`shadow/cutout-emitter-live`, `shadow/cutout-emitter-side-live`); a cell is two texels wide, sixteen on Bistro's widest cards, and offline by the maps its foliage reads 0.9999 and 0.9994 of the light the alpha test gives | Bistro's frame +14 % (16.0 -> 18.2 ms at the street's first view, 17.9 -> 20.6 over its walk) |
| 16 `A_FAR_EMITTERS` | the light tree proposes no emitter beyond 120 m; without a tree, the emitter cull (60 m, 120 m in view) | panels 150 m up: 3 % of their light (`light/emitter-far`); Kabukichō's and Tokyo's shots unchanged | Tokyo from the air 4.7 -> 9.2 ms; the 3 x 3 district +0.15 |
| 32 `A_CUTOUT_DEEP` | of the cutouts a ray that sees (a camera ray, a mirror path's) meets, the eighth stands whole: the alpha is asked of the seven before it alone. Without it hardware traversal asks sixteen, then finds nothing, and software traversal asks every one (under hardware traversal every cutout passed is a ray query started again, which is what this bounds) | behind ten clear cards a glow is not seen (`cutout/deep`); Bistro's street view: 0.26 % of the picture's pixels off by more than 8 of 255, all in the trees' crowns, ΔE against the offline render 3.11 -> 3.13 | Bistro +1.1 ms of 20.3 (the output's guides 2.70 -> 3.35 ms, the camera hits 0.87 -> 1.33) |
| 64 `A_PATH_REG` | normal-map mip variance widens microfacet roughness, secondary non-mirror bounces apply a roughness floor, `first_hit` and `guides` chain through up to four clear dielectric glass interfaces (single-sheet, solid two-face slabs, and double-glazed windows, rolling back curved lenses and gating bent-refraction history under motion) while splitting deterministic outer Fresnel reflection, and on `PipelineTier::Native` (`THREERT_TIER=native\|web`) 1-spp camera hits run two-pass spatiotemporal direct-light reservoir reuse (`direct_temporal` -> `direct`, `THREERT_LIGHT_REUSE=0` disables), two-pass first-bounce diffuse indirect reservoir reuse (`indirect_temporal` -> `indirect_spatial`, `THREERT_INDIRECT_REUSE=0` disables), and 9-tap joint-denoiser specular resolve | sub-texel normal sparkles, near-field diffuse indirect noise, and secondary fireflies softened; interior depth and 3D motion behind architectural glass replace the pane's | 1-spp diffuse indirect and specular boiling on streets/interiors, and storefront glass ghosting in motion |

Measured 2026-11-15 and 16 with the loop guard on. Bistro held still, ΔE against the offline render: 1.82 as
shipped, 1.66 without the two cutout bits (+3.5 ms; Zero Day, with few cutouts, +0.3).
The emitters' row is of 2026-12-02 (an M4 at half resolution). Until then every cutout was opaque to those rays: an
emitter behind a clear card read black, and beside Bistro's potted bushes and its hedge the picture had 0.78 and 0.71
of the offline render's light for 0.97 and 0.99.
The deep cutouts' row is of 2026-12-05 (an M4 at half resolution, the output composed from its own guides: a camera
ray for every output pixel, so the queries a tree's crown asks are five times what they were). Timed over parts of
the frame, the camera hits' pass was 0.26 ms on the picture's left half and 1.09 on the right, where the trees are:
of that frame the queries past a cutout were 2.4 ms in all (camera rays 1.5, the shadow rays that test the alpha
0.9). Two ways to answer a cutout's alpha with its map (cutout.rs: a cell all there, all gone, or a part) were
measured first and are not in the kernel: the map in the query's candidate loop, with the triangles of a cell that
is a part taken as hits to test, was slower than the queries it saved (the guides' pass 3.34 -> 5.84 ms, the camera
hits 1.35 -> 3.39: every cutout triangle along the whole ray comes back as a candidate); the map in front of the
alpha test, the queries as they are, saved nothing (3.41, 1.35): what costs is a query started again, not the
texture read.
Two more were removed that day: a single-query shadow ray past cutouts (it saved nothing: Bistro 10.13 ms with it,
10.09 without, Tokyo +0.05) and the switch for the sampler below.

**The live architecture**, not switches: the path ends in the radiance cache at its first bounce that is not through
glass; the cache term, its training (4 x) and each sample (256) are clamped beside the kernel's own clamp; at most
4 bounces; a camera ray's media are marched and composited after the trace with isotropic in-scatter from the
cache's voxels, and later segments meet homogeneous media alone; depth of field is a post pass; translucent
particles are lit from the cache's voxels; past a camera hit's own decisions the sampler is a hash, not Sobol
(variance only). A camera ray's fog has three parts: its ambient light is light seen directly (the emission
signal, unfiltered: as the surface's light it was divided by the surface's albedo and filtered with it), as the
aerial haze is; its attenuation and its sampled scattering from lights are still the path's.

A live frame's paths are two passes of the kernel. `first_hit` traces every pixel's camera ray, once a frame (one
jitter, no lens: the frame's samples share it), and leaves the hit (`first_hits`, 32 bytes a traced pixel:
distance, barycentrics, triangle, instance, part) and its motion vector, which needs no material. `main` starts
each path from that record and evaluates the surface there once; the guides that need the material (albedo, normal,
roughness) stay its to write. What needs this frame's depth and motion before the lighting has its place between
the two. Both layouts; an offline render is one pass. Measured before it was written, twelve heavy clips: the
split alone +0.4 % of a frame's GPU time, within the runs' spread (two of them +2 %, not explained); with the
first pass evaluating the surface too, for the guides, +5 %.

The lights a camera hit resamples have a pass of their own after the paths, `direct`: the emitters, and the local
lights past those a camera hit sums exactly (more than eight that cast shadows). `main` leaves the surface it
evaluated there in the first pass's buffer, after the hits and the chains (`surf_store`, 64 bytes a traced pixel:
its place, its colour and the path's weight as they are, its normals and its material's numbers in fewer bits), and
takes the rest of the hit's direct light itself: the directional lights, the local lights summed exactly, the sky.
The pass lights that surface with the same estimators and the sample's own numbers, and adds the diffuse and the
specular part to the pixel's signals. The frame says when it runs (`Params::jitter.w`): in a scene that has such
lights; and while none of them is on, the paths leave no surface and the pass returns at once. Both layouts, no
buffer more. `THREERT_DIRECT_PASS=0`: the paths light the hit themselves (A/B).

Measured on twelve clips against the build before, the two alternated (an M4, 960 × 540): the pictures as they were
(ΔE against offline, the change from a frame to the next and the detail the same on each), and a frame's GPU time:
a night street with its crowd −14.3 %, a city into the night −7.2 %, a hall of small emitters, a room of neon
tubes, a colour lab and a gallery −4.1 to −4.2 %, a jeweller's window −1.3 %, a still room of 768 lamps +1.4 %;
four without such lights, or with theirs off by day, 0.0 to +1.5 %. With many such lights a frame is shorter for
the pass (why was not measured); what the split costs is the surface written and read and a dispatch, so it is
taken only where there is something to resample. Every sampled light in the pass, tried first with the surface as 112
bytes, cost a sunlit garden 8.8 % of its frame (no such light at all), a house by day 8.6 % (its lamps off) and a
softbox over glass 5.8 % (one light, summed exactly, its shadow ray through the glass). The same split of all of a
camera hit's direct light was tried and left on 2026-11-07, when it cost a district of signs 4 % (docs/ROADMAP.md).

A pixel on a mirror has the surface the mirror shows. Where the camera hit has a mirror's lobe alone (roughness
under 0.025, metalness 1, no glass, no coat), `first_hit` follows the reflection, through 8 mirrors at most and all
but one of a path's bounces (the surface shown is lit and has its bounce), and records the chain (`Chain`, 96 bytes more a traced pixel in a scene with a
mirror): the hit the last mirror shows and where its ray starts, the chain's transform, the way to its last
mirror, what the mirrors and the segments that end at one leave of the light (the mirrors' Fresnel reflectance;
the fog's and the haze's attenuation, water's between mirrors) and the light they add (a mirror's own emission,
the fog's and the haze's ambient light). `main` starts its path at the surface shown, in the camera hit's place:
the guides (its distance the whole way along the camera ray; its normal and its motion vector as the pixel sees
them, turned by the chain; its albedo times the chain's weight), the light seen directly, the signals' split, the
path's end in the cache a bounce later; each mirror takes one of the path's bounces. So the filters, the
reprojection and the upscaler take a mirror as a window onto what it shows. The camera's own hit stays in the
record: the translucency pass and the media read its distance, since a mirror hides what is behind it.

The material decides: one whose own roughness and metalness say a mirror (`mirror_possible`; a scene with such a
material has the feature `F_MIRROR`, and another scene's kernel none of this code). Only there does the first pass
read a surface's textures and function; a material that is a mirror by its texture or its function alone is not
followed, nor is procedural geometry. A curved mirror's motion vectors are a flat one's, and a mirror's own
motion is not in them. The segment the last
mirror shows is `main`'s first: a mirror pixel's sampled fog scattering is that segment's, and the camera's own
segment has the fog's attenuation and ambient light alone. `main` reads the chain's record where it reads the
camera hit and again after its loop, for the guides: on twelve heavy clips with the feature forced on that is
0.9 % of a frame, where the record held through the loop was 5 % and `main` walking the chain itself 3 %.

Where a path ends in the cache, `main` takes only what a warm voxel holds. The pixels with more to trace there (a
training path, a cold voxel's estimate, a reflection hit's lights) leave a record of 96 bytes, and a second pass
of the kernel, `finish`, traces them after each sample and adds their light to the pixel, one invocation a record.
They are few and scattered: traced in `main` they held their SIMD groups, and their code cost every pixel (the
trace 9 to 15 % faster without, Kabukichō 7). The records' buffer follows the traced size. The layout as written
only; the merged one ends its paths in `main`.

The radiance cache is held to numbers by the `cache/*` tests (a bounce off a lit floor, the same off a coated one
and with the floor on a voxel face, two bounces in a view's first frame, a lit ground seen in a mirror, a furnace
box, a corner): within 2 % of the offline or analytic value. A lookup whose voxel has too few samples reads the
levels beside it, then the ones two and four levels coarser, which every training sample is added to as well; with
none of them it traces its light there. Two limits are known and held by tests so that they are seen to move:

- `cache/slit-live`: light in a gap narrower than a voxel reads 14 % bright. A path ends in the cache however short
  its last segment; other caches of this kind go on tracing below about a voxel and a half (SHaRC), which is right
  here and cost Bistro's trace 15 to 22 % in this kernel.
- The cache holds no directions: it takes a mirror for a diffuse reflector of what falls on it (the ground before a
  sunlit mirror wall 5 % bright), and a surface seen in a reflection takes the sky's light from it, unshadowed
  below a voxel's size.

Three more, measured on whole scenes against the offline render in linear radiance (2026-11-27), held by no test:

- A path's end reflects the cache's irradiance as light from the whole hemisphere. Where a low sun on a polished
  floor throws its beam at a wall, a daylight interior's bounced light reads 0.80 to 0.89 (the picture 3 % dark).
  Ending the path a bounce later brings the picture to 0.98, for 13 to 24 % of a frame.
- A live path has 4 bounces at most, whatever a scene's preset asks. A jeweller's window that asks for 8 reads
  3.8 % dark: 2.2 for the bounces, 1.0 for the live indirect clamp, 0.7 for the cache.
- The upscaler's history of a sky seen directly lags a sky that changes fast: in a time-lapse that dims it 1 % a
  frame the picture reads 4 % bright, and comes down in 64 to 128 frames once the clock is held.
  (Measured before the history came to hold 8 samples while the lighting changes, 2026-11-29: that time-lapse's ΔE
  against offline went from 2.32 to 1.91 with it; the 4 % has not been measured again.)

## Live rendering settings

The native `play` and `live` commands, `serve` live jobs and the browser take four settings, one for each gap
between what a frame affords and what is shown (renderer/src/live/rendering.rs):

| setting | the gap | ThreeRT's own | vendor technology it maps |
|---|---|---|---|
| `quality` | rays: the render resolution every later stage works from | dynamic resolution | (a budget, not a technique) |
| `reconstruction` | noise, then pixels | denoiser + the output composed from its own guides, or a temporal upscaler | DLSS SR / RR, MetalFX, FSR, XeSS |
| `frameGeneration` | frames shown per frame rendered | none | MetalFX frame interpolation (`2x` on macOS 26+ / iOS 26+ Apple silicon); DLSS FG, FSR FG, XeSS FG not yet integrated |
| `latency` | input to photon | one frame queued instead of two | Reflex, Anti-Lag 2, XeLL |

Each is a request: the renderer runs what the device supports, and the status says what ran and why not the rest
(nothing falls back silently). Neural techniques are not a setting of their own: a neural denoiser or upscaler is a
reconstruction method, a neural radiance cache would be a lighting option, neural texture compression an asset format.

```sh
node tools/bundle-game.ts scenes/neon-reflections.ts
renderer/target/release/threert-render play out/bundles/neon-reflections.js \
  --quality performance --reconstruction metalfx-denoised,metalfx,builtin --latency on
```

### Reconstruction: two contracts

A path tracer's frame needs two jobs before post: remove the samples' noise, then bring the image to the output size
from the history of earlier frames. Vendor technology takes over the second job or both, so there are two kinds of
provider, which read different signals:

- an **upscaler** (`UpscaleProvider`) reads ThreeRT's *denoised* HDR image, depth, motion, a reactive mask and the
  jitter, and replaces the upscaling;
- a **joint denoiser** (`JointProvider`) reads the *noisy* traced lighting and the surface guides it needs to tell
  lighting from texture (diffuse and specular albedo, normal, roughness, specular hit distance, an overlay of what has
  no noise to remove), and replaces both. ThreeRT's denoiser does not run.

| `--reconstruction` | denoise | upscale |
|---|---|---|
| `builtin` (default) | ThreeRT | ThreeRT: the output composed from guides of its own (below) |
| `builtin-upscaler` | ThreeRT | ThreeRT's temporal upscaler (what `builtin` runs at scale 1) |
| `fsr` | ThreeRT | AMD FidelityFX Super Resolution **1** (spatial EASU + RCAS; also on WebGPU) |
| `metalfx` | ThreeRT | Apple's temporal scaler (macOS 13+, iOS 16+) |
| `dlss` | ThreeRT | NVIDIA DLSS Super Resolution; DLAA at scale 1 (x86-64 Windows/Linux, RTX on Vulkan, feature `dlss`) |
| `metalfx-denoised` | Apple's temporal denoised scaler: both (macOS 26+ on Apple silicon, iOS 26+) | |
| `dlss-rr` | NVIDIA DLSS Ray Reconstruction: both (as `dlss`) | |
| `off` | none | none: each frame's samples as traced, without history (the joint denoisers' input; for comparison) |
| `custom:<id>` | a provider an embedding host registered, of either kind | |
| `auto` | the best this device runs: `metalfx-denoised`, `metalfx` on a Mac or an iPhone; `dlss-rr`, `dlss` with DLSS; else `builtin` | |

A list (`dlss-rr,dlss,fsr`) is an order of preference; `builtin` ends every list. `quality` presets are the vendors'
ratios exactly (`ultra-performance` is a third: 640 pixels across 1080p, the smallest input DLSS takes, where a typed
`--scale 0.333` gives 639 and DLSS reports itself unsupported). Diagnostic views use `builtin` (they show the traced
grid's buffers, through the upscaler's passes). A provider that fails while encoding a frame falls back to `builtin`
from that frame on.

A provider says which render scales it takes (`scale_range`: MetalFX scales its output up to 3x the input, so a third
and up; DLSS from its modes' input ranges). Under dynamic resolution (`quality: auto`) the governor does not go below
the range of the method that runs, nor below that of the first method asked for that did not run for the scale alone:
it goes up to it, and from there the method runs. (A 2560 x 1440 view that dynamic resolution held at a quarter never
ran MetalFX before.)

### ThreeRT's own: the output composed from its guides

Under a render scale of 1 a frame has two grids, and `builtin` gives each what it is for (live/frame.rs `decoupled`):

- **The output grid has the camera's rays.** Every frame the kernel's `guides` pass traces the camera's ray for
  every *output* pixel, at the frame's place in the pixel (8 places): the surface's distance, colour and normal, and
  the light that is the pixel's own (what it sees directly, a sky, the directional lights' direct light with their
  shadow ray). A mirror's pixel has the surface it shows.
- **The traced grid has the lighting.** Its samples stand at their pixels' centres (no jitter), so each keeps one
  surface, and one texel of it, while the camera holds still, and the denoisers' histories are of one place.
- **`gcompose`** gives each output pixel the denoised irradiance and specular light of the traced samples around it
  that lie on its surface (by its plane and its normal), times its own colour, plus its own light, behind the medium
  the traced samples' rays were marched through.
- **`gupscale`** keeps the output's history: a frame counts by where its guide lay in the pixel at rest and whole
  when the pixel moves; `track`, `judge` and `reject` judge the history as they judge the upscaler's.
- **Thin things** (live.wgsl `Thin`): a thing thinner than two output pixels that a guide saw is recorded with its
  distance and carried by the two cameras while the guides of the frames after miss it (`gcarry`): its light goes
  with it and not with what is behind it, and is not cut by the clamp in motion.

`builtin-upscaler` is the frame as it was before: the camera's rays at the render resolution alone, one jitter for
every ray, and the temporal upscaler (`judge`, `reject`, `upscale`, the thin features' locks). At scale 1 the two
grids are one and `builtin` runs those passes too. Both run with ray queries and with software traversal.

What it costs is the guides: a camera ray an output pixel (Bistro at 1280 × 720 and half resolution on an M4: 3.3 ms
of a frame of 20.5; the output's passes take 1.7 ms where the upscaler's took 0.8), and 60 bytes an output pixel more
of buffers (the guides 32, the composition 16, the thin things' records 12; 16 more where the scene has media: 55 MB
at 1280 × 720). docs/ROADMAP.md § 1a has what it gives for that.

### TypeScript

```ts
import { rendering, type RenderingStatus } from "@threert/scene";

rendering.set({ quality: "performance", reconstruction: ["metalfx-denoised", "dlss-rr", "builtin"], latency: "auto" });
const status: RenderingStatus | undefined = rendering.status();
// status.reconstruction: { requested, active, denoise, upscale, fallback, skipped: [{ method, reason, detail }] }
```

`set` changes the settings it is given, from the next frame; it returns `true` when a renderer binding took the
request (not a support check) and throws a `TypeError` for an unknown setting or value. `status()` is the last frame's:
for each setting what was requested and what ran; for reconstruction also who denoised and who upscaled, and each
method tried before the one that ran with its reason (`unavailable`: not in this build or platform; `unsupported`: the
device, OS or size; `provider-error`; `diagnostic-view`) and a sentence of detail. `fallback` is the first method's
reason (`null` when it ran, or for `auto`). These are device-local view settings, not scene state, and are not
replicated. A runtime without the live renderer binding returns `false` from `set` and `undefined` from `status`.

### NVIDIA DLSS setup

Install [NVIDIA DLSS SDK 310.9.1](https://github.com/NVIDIA/DLSS/tree/v310.9.1), the Vulkan SDK, and Clang
(including libclang for bindgen). Set `DLSS_SDK` and `VULKAN_SDK` to their SDK directories, then build:

```sh
cargo build --release --locked --manifest-path renderer/Cargo.toml --features dlss
WGPU_BACKEND=vulkan THREERT_DLSS=1 renderer/target/release/threert-render \
  play out/bundles/neon-reflections.js --quality performance --reconstruction dlss-rr,dlss
```

NVIDIA's matching runtime libraries (`nvngx_dlss`, and `nvngx_dlssd` for Ray Reconstruction) must be discoverable.
For distribution, follow the
[DLSS wrapper's deployment instructions](https://github.com/bevyengine/dlss_wgpu/tree/b35069de8640bfae383e65a46b7d16058b2994d2#distributing-your-app).
The engine does not bundle NVIDIA's SDK or runtime.

### Apple MetalFX

The temporal scaler requires a supporting Metal device and macOS 13 or iOS 16 or later. Build with the macOS / iOS 26
SDK or newer to include the denoised scaler, which also requires macOS 26 or iOS 26 at runtime (an iPhone 17 Pro Max
runs both). The framework is loaded at run time, so one binary runs on systems without it. A plain temporal scaler
can keep its history across dynamic resolution changes inside its supported range (its inputs are textures of the
output's size); the denoised scaler starts a new history when input dimensions change.

In the scene viewer, press `M` to switch between `builtin` and `auto` (on a Mac, MetalFX's joint denoiser) and `N`
to step through every method this platform has. The title bar shows the method that ran and the render scale. Games
that handle keyboard input keep their key bindings. `tools/denoise-demo/live.sh` opens Kaleido (a mirror hall lit
only by hundreds of glowing orbs) for this comparison; `tools/denoise-demo/record.ts` and `video.ts` record it.

For smooth surfaces and glass, secondary ray queries put the reflected and transmitted surfaces in the joint
denoiser's guides (pathtrace.wgsl `surface_guides`); a mirror's pixel already has the surface it shows ("The live
architecture"). Directly visible sky and emission-dominated pixels are the
overlay, with the bypass mask 1 on them. Exposure, bloom, depth of field and motion blur process the reconstructed
HDR image on the GPU.

### Native controls and custom providers

Set `THREERT_RECONSTRUCTION` for a native process that embeds `LiveCore`, call `LiveCore::set_rendering` (or
`set_reconstruction`), or send `{"cmd":"rendering","reconstruction":["metalfx-denoised","builtin"],"quality":"balanced"}`
to a running `live` or `play` session (`{"cmd":"reconstruction","mode":"fsr"}` is the same with one setting). Launch
flags (`--quality`, `--reconstruction`, `--frame-generation`, `--latency`) set the initial values. Viewer `stats` have
the whole status under `rendering`, and `reconstruction`, `requested_reconstruction` and `reconstruction_fallback`;
the `live --frame-log` records the method each frame ran and its fallback. Live `serve` jobs accept `reconstruction`
(a method, a list or `auto`) and a numeric `scale`.

An embedding host implements `UpscaleProvider` or `JointProvider` (renderer/src/live/reconstruction.rs documents
every texture: format, units, conventions) and calls `LiveCore::register_upscaler("custom:my-scaler", provider)` or
`register_joint_denoiser`, then selects it from Rust or TypeScript. IDs after `custom:` are 1–48 lowercase ASCII
letters, digits, or hyphens. `prepare` answers `Prepared::Ready` (with the input textures' size, which may exceed the
input for a provider that takes a varying input) or `Prepared::Unsupported(reason)`, which goes to the status. The
provider writes full-output HDR on the live GPU, on the encoder or in a native command buffer it returns; the engine
still owns packing the signals, post-processing and presentation.

Run `node tools/bench-metalfx.ts` after building the release binary to compare the three MetalFX/built-in paths
against 256-spp offline references for a still camera and a lateral move. It saves the frames, frame timings and
image metrics under `out/metalfx/` and checks which implementation actually ran.
Use `--scene glass` for the refraction workbench or `--scene cornell` for the Cornell box.
On an Apple M1 running macOS 27.2.1, the glass camera move scored 0.909 SSIM with the built-in path,
0.944 with MetalFX temporal and 0.940 with joint denoising.
On the Cornell box the built-in path scored highest for both camera poses.

A frame's GPU time is read from its first pass to its last under every method, the provider's work between them
(Metal times a pass by a pair of stamps, read right a frame after the pass: the passes before a provider and those
after it are a pair each, resolved in the next frame). On an
Apple M5 Pro at 960 × 540, half scale, still (2026-11-27; a room of lamps / a night street with a crowd): built-in
2.30 / 4.11 ms, FSR 2.08 / 3.82, MetalFX temporal 2.39 / 4.13, joint denoising 2.64 / 4.36. (Until then a
provider's frame read as its trace and the provider's command buffer: the passes of ours around it were lost, and
the dynamic resolution steered by that. And every frame's time was its slot's previous use, four frames old.)

## The post chain

`renderer/src/post.rs` (offline: `post::finish`, and the reference) and the last passes of
`renderer/shaders/live.wgsl` (`lum_down` .. `post`) take scene-linear radiance in nits (Rec.709 primaries, D65) to
8-bit sRGB. The settings are a preset's `post` block (`desc::PostPreset`), the camera's exposure and depth of field.
Their names follow Unreal's Post Process Volume settings and mean what its public documentation says, so a scene's
look can be compared with the same settings in Unreal; the methods are ours, from public sources, with the free
constants fitted to measurements of the look the presets ask for (`renderer/examples/post_check.rs` is the check;
licences in `THIRD_PARTY_NOTICES.md`).

In the order a pixel goes through it:

| Step | Settings | What it does | From |
|---|---|---|---|
| Exposure | camera `setManualExposure(ev100)` / `setAutoExposure(compensation, minEv100, maxEv100)`; `autoExposure.lowPercent`, `highPercent`, `histogramLogMin`, `histogramLogMax`, `speedUp`, `speedDown` | Manual: scale 2^-EV100 (EV100 0 shows 1 nit as 1.0). Auto: a 64-bin histogram of the log2 luminance of the frame at quarter resolution, within the histogram range (what is outside is not counted); the average luminance between the two percentiles is exposed as middle grey (0.18) x 2^compensation, the average held within what `minEv100` .. `maxEv100` expose as middle grey. Live, the exposure moves to that target at `speedUp` (the scene got brighter) / `speedDown` EV per second, exponentially within the last 1.5 stops, and snaps on a reset. | own design after the settings' documented meaning |
| Depth of field, motion blur | camera `dof`; `motionBlur.amount`, `max`, `targetFps` | Live passes on the exposed-to-be image (`dof`, `mblur`). The lens is a thin lens: circle of confusion r_inf (1 - s / z), at most 2.5 % of the width. The blur is `amount` of a frame's motion, of a frame at `targetFps` when that is set. | thin-lens optics; own design |
| Local exposure | `localExposure.highlightContrast`, `shadowContrast`, `detailStrength`, `blurredLuminanceBlend`, `blurredLuminanceKernel` | Log luminance is split into a base (an edge-aware blur at quarter resolution, blended with a wide Gaussian of `blurredLuminanceKernel` % of the width) and the detail left over; the base's distance from middle grey (x auto exposure's compensation) is scaled above / below it, the detail by `detailStrength`. All 1: off. | Durand & Dorsey 2002 |
| Bloom | `bloom.intensity`, `threshold`, `sizeScale`, `sizes`, `tints` | Added to the picture: `intensity` x 0.175 x the sum over up to six stages of `tints[k]` x a Gaussian blur of standard deviation 0.1 x `sizes[k]` x `sizeScale` percent of the width, of what blooms (everything under a negative threshold; else from the threshold, in exposed luminance, to one unit above it). Offline each Gaussian is taken to its own shape. Live they are a weighted sum of the levels of a 1/4 .. 1/128 pyramid (each stage as the two levels around its width; wider ones summed on the coarsest level; a five-pixel kernel of the output for stages under about two pixels): 12 small passes after `lum_down`. Next to a light hundreds of times brighter than its surroundings the live glow ends a few pixels sooner than offline. | own design; pyramid: Burt & Adelson 1983 |
| Lens dirt | `lensDirt` (scalar `intensity`, or `{ intensity, tint, scale }`; 0 = off) | A deterministic 256 x 256 tileable procedural bokeh-smudge mask (`post::lens_dirt_mask`, shared between offline and live `dirt_tex`) illuminated by the bloom glow and added to exposed radiance. | own design |
| Lens flare | `lensFlare` (scalar `intensity`, or `{ intensity, threshold, ghostDispersal, haloRadius, chromaShift }`; 0 = off) | Four symmetric chromatic ghosts projected through the screen centre plus an aspect-corrected circular halo, sampled from the bloom glow, soft-thresholded in exposed radiance and weighted smoothly to zero toward the corners. | own design |
| Custom post (`PostFunction`) | `scene.post.shader` (one or up to eight chained `PostFunction` bindings; live) | Runs user-authored WGSL bodies (`renderer/shaders/post_fx.wgsl`) on the scene-linear HDR frame right before `post`, with bilinear reads of `color(uv)`, `bloom(uv)`, `velocity(uv)` and `depth(uv)`, plus `i: PostIn` (`px`, `size`, `uv`, `aspect`, `time`, `dt`, `frame`, `exposure`, `rain`, `wetness`) and up to 8 `vec4` parameters (`$Name`). Compiled and dispatched lazily; scenes without one pay nothing. | own design |
| Vignette | `vignette` | cos^4 of the field angle, whose tangent at the corner is 1.425 x the setting (0.4: the corners at 57 %). | cos^4 law |
| Chromatic aberration | `chromaticAberration` (0 .. 5) | Red is read from a picture magnified by 0.2 % a unit about the centre, blue from one reduced by as much. | own design |
| Colour grading | `colorGrading.whiteTemp`, `whiteTint`, `saturation`, `contrast`, `shadowsGain`, `highlightsGain` | White balance: Bradford adaptation from the illuminant of that temperature (CIE daylight locus from 4000 K, Planckian below 3000 K; the tint shifts it across the locus) to the 6500 K white. Then, on scene-linear ACEScg: saturation about the luminance, contrast as a power about 0.18, gains weighted to shadows (luminance under 0.09) and highlights (from 0.5, whole from 1). Scalar or RGB; 1 = none. | CIE 15, Krystek 1985, Lam 1985; own design |
| Tone curve | `colorGrading.expandGamut`, `blueCorrection` | The Academy's reference rendering for an sRGB display (ACES 1.x RRT + ODT: its "glow" and "red modifier", per-channel tone scale in ACEScg between its 0.96 and 0.93 desaturations) with a tone curve of our own, two logistic branches in log exposure (`post::ToneCurve`: toe a power law to black, shoulder closing on 1.04). In front of it: the gamut expansion (bright saturated colours re-read in a wider gamut, by `expandGamut`), and the Academy's blue-light-artifact fix by `blueCorrection`, undone after the curve. Live this and the grading are a 48^3 table over log2 exposure (-10.5 .. 6.5 stops). | ACES 1.3 reference transforms (AMPAS licence); curve and expansion fitted |
| Film grain | `filmGrain` (0 .. 1) | Zero-mean luminance noise on the encoded value, strongest in the mid-tones, new each frame (`THREERT_NO_GRAIN=1`: none). | own design |

Measured against the previous release's look (its tables and seven reference pictures): the neutral ramp within 0.0004
in sRGB-encoded value, 6 657 colours at a mean CIE dE2000 of 0.19 (99th percentile 1.1), the grading tables at 0.17 ..
0.26, the pictures at 0.12 .. 0.39 (99th percentile under 1.9). `node tools/post-live.ts` puts the live passes against
`post::finish` of the same frame (mean dE2000 0.15 .. 0.57 on the seven scenes at 960 x 540).

## The temporal response of the live denoiser

The live view traces about one path a pixel and accumulates: the diffuse irradiance in `dtemporal`, the specular
light in `stemporal` (`live.wgsl`; the section "The response of the histories" there has the rules, their sources
and what was tried). A frame bounds every history (`L.misc.y`: `HISTORY_LIVE`, 24 frames, while the scene's
lighting changes, 4096 once it has settled); within that, each pixel's history has a length of its own.

- **In motion.** A history that moves over the grid is resampled bilinearly every frame, and each resampling blurs
  it a little (Karis 2014 calls it reprojection diffusion): a tap at a fraction f of a pixel is a two-point kernel
  of variance f (1 - f) pixels². The length is bounded so that the blur gathered stays under a budget
  (`moving_frames`; `MOVE_BLUR`, `SPEC_MOVE_BLUR` pixels²: 64 and 32 frames at half a pixel a frame and faster, more
  below). Holding still, nothing bounds. The bound trades blur for noise; what a reflection needs in a move of the
  camera is not this bound but the parallax's (below).
- **Animated shading** (signs, screens): `ANIM_FRAMES` for the diffuse history.
- **While the lighting changes** (`L.mode.z`: something moved or was edited in the last 45 frames), a change chart
  per pixel, and a drift. The renderer cannot trace last frame's path again with its random numbers (the temporal
  gradient of Schied et al. 2018), so what it has is each frame's sample against the pixel's own history, and the
  question is a control chart's: has the mean of a noisy stream shifted. The chart is an exponentially weighted
  moving average watched against a band of its own deviations (NIST e-Handbook of Statistical Methods § 6.3.2.4),
  with three choices made for one-sample path tracing:
  - The reading is the sample's *share* against the history, s / (s + h') per channel: 0 for a dark sample, about a
    half at the history's level, towards 1 far above it. A sample is heavy-tailed (most are dark, a few carry the
    light); a share is bounded, so no single sample moves the chart by more than a fixed step, and a run of dark
    samples on a pixel lit by rare bright ones reads as what it is, the usual.
  - The residual is taken from the pixel's own running mean of that share (its level), so it has mean 0 while the
    lighting holds, whatever the surface, and residuals of neighbouring pixels can be pooled.
  - Pooled by recursion: each frame the average is read from the pixel itself and four pixels at distance √5 around
    where it was, and this frame's residual is added with weight 1/8. About 250 residuals stand behind a pooled
    value (a pixel's own average has 15), over a radius of a few pixels and about eight frames.

  The chart signals when the pooled average leaves a band (`CHART_K` of its deviations, from the residuals' pooled
  mean square; at least `CHART_FLOOR`), and the response is Schied et al.'s blend rule (their eq. 15): the weight a
  becomes a + drop (1 - a). The diffuse chart is kept per channel (a red sign switched off beside a white lamp
  moves the red channel's share far more than the luminance); the specular one on the mean of the three.

  **The drift.** A chart whose level follows the history sees a change and then gets used to it: under a light that
  falls a little every frame (a dusk) the shares settle at a lower level, and the history trails the light by its
  whole length for as long as the fall lasts. What does not get used to it is the plain relative residual
  (l - h) / h of the luminance, whose mean is 0 for a history that is the samples' mean and minus the lag for one
  that trails. It is pooled as the chart's average is, each pixel's weighted by how far its samples can be trusted
  (1 / (1 + cv²), cv their relative deviation), and the response is not a shorter history but a moved one: each
  frame the history is scaled by 1 + `DRIFT_GAIN` × the pooled residual, less what the pixel's noise allows the
  pooled value to be by chance. The lag goes and the noise stays that of a full history. The same factor goes to
  the specular history of rough surfaces. Pixels lit by rare bright samples are left out (a bounded mean of a
  skewed sample is biased; their weight is small): there the frame's bound alone follows.

  The state of both lasts in `diffuse_fast` (diffuse) and `diffuse_mom`.z (specular) and is kept up while the
  lighting is settled too, when nothing responds: with `L.mode.z` 0 the diffuse history is the plain mean of its
  frames, and a still view converges on the offline render.

`stemporal` adds what a reflection needs:

- **Where the history is.** A reflection's image does not move with the surface that shows it but by the depth of
  what is reflected (Stachowiak 2015). The history is read where the surface point was and, when the two differ by
  a quarter pixel or more, where the point at the surface's distance plus the reflection's hit distance along the
  view ray was (the image in a plane mirror; for a surface that moved, carried by twice its move along its normal).
  This frame's nine samples around decide: each history counts by its distance from their mean in YCoCg, in bands
  of `SPEC_GAMMA` deviations (Karis 2014's neighbourhood box, as a mean and deviations), times what the roughness
  says beforehand (the reflection's place on a mirror, the surface's from roughness 0.6).
- **How long.** Besides the frame's and the motion's bound: by the parallax, the distance between those two places
  a frame (none in a camera turn), so that the history has not slid against what it shows by more than
  `SPEC_SLIDE` pixels, more with roughness² (a blurred image hides a slide). Where the sample has no hit distance,
  the parallax of a far reflection is assumed; rough surfaces are bound too (a lamp's highlight on wet stones
  slides with the view); on a mirror a share of it counts, and little where the reflection's history was found in
  its place and agrees. While the lighting changes, also by roughness: shortest (`SPEC_LIVE_GLOSS`) where a
  reflection is sharp and the filter already reaches, longer on a mirror (`SPEC_LIVE_MIRROR`), the frame's bound on
  rough surfaces.
- **What it follows** while the lighting changes: the chart. The history is not held to this frame's nine samples
  there, nor where a reflection moves against its surface: at one sample a pixel, a band around nine of them cut
  light that comes by rare bright samples and flickered with them, for nothing the chart does not follow (measured
  below).
- **On animated shading** (waves), always: the neighbourhood's band. The surface holds still and its normal does
  not, so each frame reflects another thing, which the chart does not say: the history is clamped into the nine
  samples' mean ± (`SPEC_GAMMA` deviations + `SPEC_REL` of its own level). Where the light comes by rare bright
  samples, nine dark ones say nothing against a history that holds their mean; the chart's level knows those pixels
  (their mean share is far below a half), and there the band is wider by `SPEC_ANIM_RARE` of the history's level: a
  glint that has moved on is not a rare sample, a glint under a stopped clock is. While the lighting changes, a
  history the clamp raises (all nine samples above it) has its level set to a steady one, and a pixel takes the
  highest level among the pixels its chart pools from.
- **The filter's reach** (`sfilt*`): `SPEC_REACH` × roughness² traced pixels (the lobe's width): none on a mirror,
  all three passes from roughness 0.25.

**Measured** on the integrated tree, 2026-11-24 (this machine; the previous release, the tree with the first
version of these rules, and now). `test-render`: 271 of 271 pass. The two wall-clock shots (the Bistro move and the
volumes) vary with what else the GPU is doing (the volumes shot, this build, four runs that evening: 0.33 to
0.37 at its first frame, and once 0.52 under another session's load); the others run in lockstep and repeat.

`node tools/bench-ghosting.ts --quick --check` (passes; excess ΔE / p95 excess / trail px):

| | previous | first version | now |
|---|---|---|---|
| turn-mid ground | 0.85 / 2.8 / 5 | 0.92 / 2.79 / 4 | 0.87 / 2.82 / 6 |
| strafe-mid ground | 1.6 / 3.9 / 5 | 1.37 / 3.26 / 5 | 1.38 / 3.41 / 5 |
| turn-return+0.5s all | 1.13 / 3.74 / 10 | 1.13 / 3.65 / 9 | 1.13 / 3.77 / 10 |
| strafe-return+0.5s all | 1.25 / 3.97 / 10 | 1.22 / 3.74 / 9 | 1.22 / 3.95 / 10 |
| stop+0.1s ground | 1.34 / 3.38 / 6 | 1.49 / 3.83 / 5 | 1.36 / 3.53 / 5 |

`node tools/bench-object-ghosting.ts --repeat 3` (ΔE / p95 / trail px over the swept band):

| | previous | first version | now |
|---|---|---|---|
| device-slide mid | 1.78 / 6.10 / 31 | 1.86 / 6.74 / 31 | 1.79 / 6.58 / 31 |
| device-slide end | 1.97 / 6.23 / 29 | 1.75 / 6.85 / 29 | 1.79 / 6.72 / 29 |
| device-slide end+0.1s | 0.95 / 3.38 / 15 | 1.05 / 4.02 / 22 | 1.03 / 3.79 / 23 |
| device-slide end+0.3s | 0.70 / 1.86 / 3 | 0.73 / 1.99 / 3 | 0.70 / 1.89 / 3 |
| device-lift mid | 2.39 / 12.26 / 121 | 2.19 / 10.75 / 119 | 2.17 / 10.72 / 117 |
| device-lift end | 0.96 / 2.60 / 14 | 0.94 / 2.80 / 14 | 0.92 / 2.71 / 14 |
| device-lift end+0.1s | 0.74 / 1.85 / 7 | 0.72 / 1.99 / 6 | 0.71 / 1.80 / 6 |
| device-lift end+0.3s | 0.52 / 1.20 / 2 | 0.52 / 1.33 / 2 | 0.50 / 1.09 / 2 |
| orb-throw mid | 13.12 / 29.26 / 645 | 10.31 / 24.21 / 399 | 9.25 / 23.32 / 346 |
| orb-throw end | 10.21 / 30.77 / 436 | 8.84 / 28.67 / 399 | 7.35 / 23.51 / 295 |
| orb-throw end+0.1s | 5.23 / 15.98 / 173 | 5.48 / 14.68 / 281 | 3.75 / 10.62 / 97 |
| orb-throw end+0.3s | 2.96 / 9.03 / 155 | 3.71 / 9.28 / 191 | 1.96 / 5.72 / 59 |
| walker-run mid | 0.35 / 1.07 / 15 | 0.40 / 1.07 / 39 | 0.39 / 1.07 / 33 |
| walker-run end | 0.44 / 1.09 / 29 | 0.48 / 1.11 / 28 | 0.47 / 1.09 / 28 |
| walker-run end+0.1s | 0.35 / 1.07 / 21 | 0.38 / 1.09 / 15 | 0.37 / 1.08 / 17 |
| walker-run end+0.3s | 0.29 / 0.93 / 6 | 0.32 / 1.06 / 4 | 0.30 / 0.94 / 3 |

`node tools/bench-temporal.ts --shot edit` (ΔE 32 frames after the switch / luminance over the settled frame's at 32 frames / frames until within 2 % for good, 0: never in 256):

| | previous | first version | now |
|---|---|---|---|
| lamp off, pool | 1.39 / 1.137 / 128 | 0.59 / 1.032 / 64 | 0.6 / 1.032 / 64 |
| lamp off, bounce | 1.03 / 1.177 / 128 | 1.2 / 1.215 / 256 | 0.75 / 1.081 / 64 |
| lamp off, room | 0.96 / 1.015 / 32 | 1.08 / 1.034 / 64 | 0.85 / 1.012 / 32 |
| lamp on, pool | 0.93 / 0.977 / 64 | 0.48 / 0.992 / 16 | 0.43 / 0.993 / 16 |
| lamp on, bounce | 2.61 / 0.758 / 0 | 2.04 / 0.819 / 0 | 1.64 / 0.857 / 256 |
| lamp on, room | 1.42 / 0.955 / 128 | 1.35 / 0.965 / 64 | 1.05 / 0.975 / 64 |
| sign off, signfloor | 1.37 / 1.058 / 64 | 0.8 / 0.972 / 128 | 0.9 / 0.972 / 128 |
| sign off, room | 1.23 / 1.029 / 64 | 1.19 / 1.022 / 64 | 1.14 / 1.006 / 32 |
| sign on, signfloor | 3.53 / 0.836 / 256 | 0.8 / 0.97 / 64 | 0.88 / 0.964 / 64 |
| sign on, room | 2.28 / 0.931 / 128 | 1.12 / 0.968 / 64 | 1.14 / 0.97 / 64 |

`node tools/bench-temporal.ts --shot water` (still ΔE / moving ΔE, at scene times 6, 7, 8 s):

| | previous | first version | now |
|---|---|---|---|
| water, time held | 1.67 / 1.55 / 1.45 | 0.68 / 0.66 / 0.62 | 1.36 / 1.28 / 1.2 |
| water, running | 4.62 / 4.71 / 4.48 | 7.08 / 6.99 / 6.77 | 4.15 / 4.11 / 4.13 |
| reflections, time held | 3.08 / 3.01 / 2.77 | 1.16 / 1.16 / 1.11 | 3.22 / 3.04 / 2.88 |
| reflections, running | 13.35 / 12.9 / 12.25 | 20.57 / 20.7 / 20.67 | 12.45 / 12.03 / 11.6 |

`node tools/bench-temporal.ts --shot foliage` (still ΔE / moving ΔE, at scene times 6, 7, 8 s):

| | previous | first version | now |
|---|---|---|---|
| plants, time held | 0.21 / 0.22 / 0.22 | 0.22 / 0.22 / 0.22 | 0.22 / 0.22 / 0.22 |
| plants, running | 0.9 / 0.92 / 0.95 | 0.83 / 0.85 / 0.88 | 0.88 / 0.9 / 0.93 |
| ferns, time held | 0.23 / 0.23 / 0.23 | 0.24 / 0.24 / 0.24 | 0.24 / 0.24 / 0.23 |
| ferns, running | 1.03 / 1.14 / 0.99 | 0.93 / 1.04 / 0.9 | 0.98 / 1.08 / 0.94 |

`node tools/bench-temporal.ts` --shot volumes (ΔE / p95 at move20, move40, move59, 0.5 s after the stop):

| | previous | first version | now |
|---|---|---|---|
| ΔE | 0.33 / 0.36 / 0.37 / 0.22 | 0.42 / 0.56 / 0.56 / 0.32 | 0.33 / 0.36 / 0.36 / 0.22 |
| p95 | 1.04 / 1.12 / 1.08 / 0.82 | 1.32 / 1.99 / 1.79 / 0.84 | 1.03 / 1.12 / 1.06 / 0.82 |

`node tools/bench-temporal.ts` (the Bistro move) (ΔE / p95 at move20, move40, move59, 0.5 s after the stop):

| | previous | first version | now |
|---|---|---|---|
| ΔE | 2.45 / 2.51 / 2.47 / 2.08 | 1.84 / 1.91 / 1.81 / 1.44 | 1.89 / 1.97 / 1.93 / 1.55 |
| p95 | 7.69 / 7.97 / 7.83 / 6.56 | 6.07 / 6.18 / 5.83 / 4.45 | 6.4 / 6.53 / 6.5 / 5.05 |

`node tools/bench-window.ts` (ΔE / p99 against offline, or for the dusk against the same moment held):

| | previous | first version | now |
|---|---|---|---|
| still-bistro, held | 1.81 / 13.62 | 1.83 / 13.93 | 1.83 / 13.92 |
| still-rooms, held | 0.63 / 1.82 | 0.59 / 1.79 | 0.59 / 1.77 |
| still-rooms-wide, held | 0.77 / 1.99 | 0.77 / 2 | 0.76 / 1.95 |
| still-glass, held | 1.28 / 27.19 | 1.27 / 26.89 | 1.27 / 26.87 |
| rooms-turn, last | 0.89 / 3.44 | 0.92 / 3.94 | 3.32 / 0.9942 |
| rooms-turn, stop1 | 0.88 / 3.33 | 0.91 / 3.81 | 3.22 / 0.9944 |
| rooms-turn, stop6 | 0.87 / 3 | 0.9 / 3.43 | 2.9 / 0.995 |
| rooms-turn, stop30 | 0.89 / 2.5 | 0.93 / 2.77 | 2.44 / 0.9954 |
| rooms-turn, settled | 1.03 / 2.36 | 1.05 / 2.39 | 2.31 / 0.9957 |
| slice, 40.5 s | 6.05 / 23.22 | 4.6 / 25.53 | 24.71 / 0.8425 |
| tokyo-dusk, 6 s, skyline | 1.35 / 11.56 | 1.79 / 14.98 | 1.26 / 11.35 |
| tokyo-dusk, 6 s | 1.12 / 8.46 | 2.61 / 16.02 | 1.11 / 8.52 |
| tokyo-dusk, 7 s, skyline | 0.86 / 8.49 | 1.18 / 10.96 | 0.86 / 8.81 |
| tokyo-dusk, 7 s | 0.6 / 5.46 | 1.44 / 10.27 | 0.61 / 5.48 |
| tokyo-dusk, 8 s, skyline | 0.31 / 3.87 | 0.51 / 5.39 | 0.4 / 4.95 |
| tokyo-dusk, 8 s | 0.5 / 5.81 | 0.87 / 6.65 | 0.5 / 5.66 |
| tokyo-turn, last, tower | 2 / 33.29 | 1.99 / 33.22 | 33.24 / 0.9268 |
| tokyo-turn, last | 2.43 / 35.84 | 2.4 / 35.69 | 35.69 / 0.9142 |
| tokyo-turn, stop1, tower | 1.9 / 31.18 | 1.89 / 31.13 | 31.16 / 0.9336 |
| tokyo-turn, stop1 | 2.3 / 34 | 2.27 / 33.82 | 33.82 / 0.9225 |
| tokyo-turn, stop6, tower | 1.66 / 26.59 | 1.64 / 26.61 | 26.64 / 0.9506 |
| tokyo-turn, stop6 | 1.9 / 28.41 | 1.87 / 28.24 | 28.24 / 0.9443 |
| tokyo-turn, stop30, tower | 1.41 / 22.21 | 1.4 / 22.35 | 22.38 / 0.9647 |
| tokyo-turn, stop30 | 1.51 / 22.94 | 1.48 / 22.79 | 22.78 / 0.9607 |
| tokyo-turn, settled, tower | 1.39 / 22.25 | 1.38 / 22.29 | 22.27 / 0.9656 |
| tokyo-turn, settled | 1.37 / 21.43 | 1.34 / 21.37 | 21.34 / 0.9656 |
| tokyo-orbit, last, tower | 3.95 / 51.11 | 3.98 / 50.49 | 50.49 / 0.8647 |
| tokyo-orbit, last | 2.29 / 35.2 | 2.28 / 35.08 | 35.08 / 0.9131 |
| tokyo-orbit, stop1, tower | 3.8 / 49.36 | 3.82 / 49.2 | 49.36 / 0.875 |
| tokyo-orbit, stop1 | 2.16 / 33.39 | 2.15 / 33.29 | 33.31 / 0.9213 |
| tokyo-orbit, stop6, tower | 3.14 / 41.65 | 3.16 / 41.73 | 41.59 / 0.9183 |
| tokyo-orbit, stop6 | 1.77 / 27.28 | 1.76 / 27.2 | 27.2 / 0.9449 |
| tokyo-orbit, stop30, tower | 2.64 / 36.45 | 2.64 / 36.03 | 36.19 / 0.9409 |
| tokyo-orbit, stop30 | 1.4 / 22.1 | 1.39 / 22.01 | 22.05 / 0.9608 |
| tokyo-orbit, settled, tower | 2.52 / 35.5 | 2.51 / 35.38 | 35.38 / 0.9455 |
| tokyo-orbit, settled | 1.28 / 20.67 | 1.26 / 20.64 | 20.64 / 0.9659 |

What is still worse than the previous release, and why it is left: the dragged device's p95 at the middle and the
end of its slide and its row 0.1 s after (the errors there are the screen's text copies and the strip the device
uncovers, which the upscaler owns: with every rule of this section switched off the same rows read p95 6.84 at
the end and 4.07 after); the runner's rows by 0.01 to 0.04 and its trail at mid-run (33 px for 15; 42 with the
rules off); the dusk's skyline at 8 s (the diffuse and specular signals alone read 0.12 and 0.04 there, and the row
does not move with the frame bound, 0.40 to 0.42 from 16 to 32 frames: what differs is in the directly seen sky and
lamps); the slice's p99 (24.7 for 23.2, its mean 4.99 for 6.05); the mid-turn on the street (0.87 for 0.85) and
0.1 s after the stop there (1.36 for 1.34); and
the frames until the floor beside the switched-off sign stays within 2 % (128 for 64: the histories the chart cut
are 1 to 3 % low until the rare bright samples have come in again, where the previous release was 6 % high at 32
frames).

**2026-11-27**, the specular history's band taken off everything but animated shading (before → after, this
machine, one run): `bench-object-ghosting --scene orb`, ΔE at mid / end / +0.1 s / +0.3 s 9.48 / 8.30 / 4.67 / 2.94
→ 9.44 / 7.45 / 4.30 / 2.90, trail 334 / 393 / 121 / 63 → 326 / 233 / 63 / 40 px. `bench-temporal --shot edit`:
'lamp on, bounce' stays within 2 % from 128 frames for 256, the floor beside the sign reads ΔE 0.79 at 32 frames
for 0.9 (off) and 0.88 (on), the other rows within 0.03. `--shot water` and `bench-ghosting --quick --check`: the
same numbers. With the band off on animated shading too (not taken), the water's reflections, time held / running
at 6 s: 1.16 / 20.58 for 3.22 / 12.45.

The GPU time of the two passes on Bistro night (1280 × 720, scale 0.5; rounds the project's own check called
quiet; the machine's GPU was shared, and its clock runs at two speeds, so compare within a round), still / on the
perf smoke's move: `dtemporal` 0.11 / 0.14 ms (the first version in this tree: 0.11 / 0.14 to 0.19), `stemporal`
0.12 to 0.13 / 0.19 ms (0.13 / 0.16 to 0.18) with rough surfaces still held to their neighbourhood in a move; with
that dropped, in rounds under another session's load: 0.14 to 0.15 moving (the first version in the same rounds:
0.15).


## Moving objects in the live view

The live view's histories (the irradiance and specular ones on the traced grid, the upscaler's colour on the output
grid) follow a moving object by its motion vectors (`motion_in`), and four rules keep it from leaving copies of
itself where it was (`live.wgsl`; measured by `node tools/bench-object-ghosting.ts`: a dragged device, a light thrown
over a polished floor, a character running over a sunlit floor, the camera still):

- **What it uncovers starts again.** The g-buffer says whether a surface is a moving object's that crossed a traced
  sample this frame (`GB.moves`; one that moved less, a leaf in the wind or a far walker, is left to a still edge's
  rules: counted as moving, wind-blown foliage flickered 4.5 times as much and a crowd twice). A sample
  whose own surface stands still and lies behind the moving surface that was nearest there a frame ago is uncovered,
  and its history goes (`judge`; in every output pixel its verdict reaches, `upscale`, where what went was moving: a
  still scene's jitter finds a gone edge now and then, and dropping it whole there flickered). Before, the band behind a
  moving edge kept a line of the object's colour a frame (the nearest of the nine samples there is still the object,
  so the band reprojected with it, and the clamp in motion kept its colour).
- **Locks go with it.** A thin feature's lock on a moving surface is not carried by the two cameras (`lock_carry`),
  and a carried lock that lands on a moving surface is dropped (`track`): a moving screen's text left copies of
  itself for a jitter sequence.
- **Reflections follow what moves past them.** While the lighting is live (a moving object sets it), a still
  surface's specular history is held to this frame's neighbourhood and to its change chart ("The temporal response
  of the live denoiser", `stemporal`): a light carried past a polished floor left its reflection along its path.
- **Where the light changed, the history waits for it.** While the lighting is live, a traced sample whose light
  jumped since the previous frame (by `LIGHT_CHANGE` of itself and `LIGHT_FLICKER` times its own flicker: a shadow's
  edge passed, a lamp's pool moved) starts its flicker count again (`track`), and the output pixels around it hold
  their history to this frame's samples until it has settled (`LIGHT_SETTLE` frames, `upscale`). The floor under a
  running character stands still, so nothing else clamped it: its sun shadow left a line of its edge a frame, rippling
  behind it.

![A character running over a sunlit floor, before (left) and after (right): the ripples its shadow's edge left behind](images/shadow-ghosting.jpg)

![Before and after: a dragged device's edge lines and text copies, a thrown light's trail and its streak in the floor's reflection](images/object-ghosting.jpg)

A traced sample's noise is not taken for a change (2026-11-29): `reject` corrects and drops the upscaler's history by
the mean distance of the 5 × 5 samples around a traced pixel from the history's range, counted by its own standard
error (not under 2, in full from 4). A path tracer's sample lies outside that range by its noise; the mean of the
nine nearest, taken from about one standard error, wrote it into the history wherever the light is sparse (a night
street with a crowd: the picture's 4 × 4 block means changed 1.39 from a frame to the next where the scene's own
change is 0.54, now 1.01; docs/ROADMAP.md § 1a, the entry of that date, has the measurements and what the
thresholds trade against). And while the lighting is live the upscaler's history holds 8 samples for 16 (`UP_LIVE`),
as the denoiser's do, but for a thin feature's.

Not covered: a change of the light too small or too noisy for the change chart and the drift, and any change
where the light comes by rare samples, trail by the frame's bound (`HISTORY_LIVE`; the upscaler's history by
`UP_LIVE`). A fast light's effect on diffuse
lighting (a shadow it casts) still lags by the two to four frames the chart needs, and the band just uncovered
starts from this frame's samples (more aliased for a frame or two, as any disocclusion).

## Glass

A transmissive material (`transmission`, `ior`, `roughness`) is a rough dielectric interface, Walter et al. 2007
with GGX (pathtrace.wgsl "The dielectric"): light reflects off a microfacet or refracts through it by the exact
Fresnel reflectance there. Reflection and transmission both have a value and a density, so lights are sampled
through frosted glass, on both sides of it, and weighed against the BSDF's rays. Total internal reflection is
reflection and is not tinted.

- Below roughness 0.05 the transmission is a delta lobe: what lies behind a clear pane is seen straight (the path
  loop's `through`: no clamp, the live specular signal). The reflection keeps its microfacet lobe.
- Single scattering loses energy as the roughness grows (leaving glass of roughness 0.6 at 45 degrees: R + T =
  0.74). With energy compensation the interface is scaled by 1 / (R + T) from a table (Turquin 2019, as Cycles:
  16 x 16 x 8 x 2 values over the cosine, the roughness, the index and the side; lib.rs `glass_energy_lut`, a
  section of the scene's tables).
- Shadow rays cross glass straight, weighed by a share of their own (`glass_at`), as before.
- Not yet: thin walls (a single sheet refracts as a solid's face), absorption by distance, the radiance scaling
  by the indices' ratio squared (it cancels over a closed solid; Cycles and glTF's formula leave it out too).

Held by `glass/*`: one interface in a white sky from either side against a quadrature over microfacet normals
done apart, with compensation 1, a lamp seen through frosted glass against the BTDF's integral, a frosted sphere
in a furnace.

## What the kernel trusts

The kernel follows indices it reads from buffers and loops over counts it is given; it checks none of them (a
check on every read would cost the trace, and naga's and Tint's own guards do not help: a clamped index can land on
a real node and close a cycle, and their loop bound is 2^64 iterations). That a walk ends and reads only what is
there is the data's to guarantee, as in the references (pbrt-v4, Embree, Cycles, three-mesh-bvh, Falcor; DXR and
Vulkan for what a driver is given): the builders hold the invariants by how they build, what enters the engine is
made finite where it enters, and the structural checks run in tests and debug builds. The loop guard ("The engine
in a browser") is the last line, not the guarantee: a count above zero is a bug in what follows here.

| what the kernel walks | built by | what holds it |
|---|---|---|
| a mesh's tree (software traversal), a procedural object's boxes' tree | bvh.rs `build_tris`, `build_boxes` | children after their parent and inside the tree (so a walk that goes down and pops what it pushed reaches each node at most once and ends, whatever the boxes say); every node reached once; leaves of 1 to 16 items inside the items; boxes finite (an item whose box is not is in no leaf, after every leaf's range, its index kept); no deeper than the kernel's stack (48: where the levels left could not finish the split the surface-area heuristic wants, the median); `check_tree` in tests and debug builds |
| the units' trees, the top tree | units.rs | the same, checked at every build and edit (an incremental path, cheap per unit) |
| the light tree | ltree.rs | children after their parent; median splits, so the depth is log2 of the entries, within the path codes' 26 bits; leaves of 1 to 4 entries (the child word's two bits); every entry's code leads to its leaf; `LightTree::check` after every build, growth and refit in tests and debug builds. Its walks end by their bounds whatever the data (`LT_PATH_BITS`, the code's depth, four entries) |
| the emitter CDF's searches | lib.rs | binary searches end on any data (the interval shrinks); the guide table's entries are the CDF's |
| counts (lights, emitters, directional lights, media, procedural objects, bounces) | lib.rs `prepare`, live/edits.rs | the lengths of the arrays uploaded with them; media at most `MAX_MEDIA` |
| a medium's delta tracking | world.rs `set_object`, packages/scene `VolumeMesh` | the majorant a finite number > 0 (an infinite one never steps: the walk through the volume would not end) |

Where what is built from enters, it is finite:
- **geometry**: `World::set_geometry` refuses positions that are not finite (as it refuses indices out of range);
  procedural boxes must be finite with min <= max (procasset.rs `check_boxes`); density grids and their sources
  finite (as before);
- **transforms** are kept as set (a script may set NaN), and a world matrix that is not finite places its object at
  a point (`World::world_matrix`), as a hidden instance is placed (`scene::instance_world`): what it draws is not
  seen, and nothing built from it gets a number that is not finite;
- **the hardware acceleration structures' vertices**: a triangle with a vertex that is not finite (what overflows on
  the way) is given to them as three vertices at the origin (indexed.rs `share`): DXR and Vulkan leave such a vertex
  undefined behaviour and define a degenerate triangle as never hit; its index stays.

Measured (2026-11-14, the one tree software traversal then had over a whole scene): Bistro 18 levels,
Kabukichō 26, the Kabukichō district 33: a stack of 48 changes none of them. A tree of boxes spaced in powers of two
is as deep as SAH makes it unheld, and no deeper than asked held (bvh.rs `a_tree_is_no_deeper_than_its_stack`).
Garbage in (NaN and infinite vertices, values near f32's limit, a thousand copies of one triangle, a needle;
emitters likewise) makes trees the checks pass and the kernel's walk ends on (`garbage_in_makes_a_tree_the_kernel_walks`,
`garbage_in_makes_a_tree_the_kernel_reads`).

## Android (Adreno): what a phone's Vulkan driver needed

The engine's library builds for `aarch64-linux-android` and runs under an Android client on Vulkan with ray queries.
On Qualcomm's Adreno 740 (Snapdragon 8 Gen 2, Android 13; an AYN Thor handheld) the renderer as written did not
draw correctly: a model's textures came out as another table's numbers, emissive objects lit nothing, Light Room was
black. What follows is what fixed it there, on this engine's current source, and it has run on the device ("Checked
on the device" below). All of it is off on every other platform unless asked for: with nothing set the device, its
layout and its kernels' source are what they were (`gpu.rs` `the_options_default_to_the_device_as_written`).

**The figures in the two tables are the original author's, measured on that handheld with the engine at `b646a20`,**
on scenes that are not all at hand. What was measured again on this source, on the same handheld, is under "Checked
on the device", and differs where it says so.

- **The tables read whole** (`GpuOptions::table_views`, `THREERT_TABLE_VIEWS=1|0`; default 0 on Android, 1
  elsewhere; kernel flag `whole_tables`). Since 2026-11-15 (#89) the kernel's seven typed tables are views of their
  sections of the tables' buffer, each a binding of its own (12 to 18, merged.rs `TABLE_VIEWS`). The Adreno 740
  driver read the storage views wrong (checked on the device, 2026-11-16, ThreeRT for Android 0.5.0 at `3d2297e`):
  - `materials` (binding 12): every scene in a blown-out colour cast (OpenStrikeRT's Foundry pink, Range green, the
    weapon and the soldiers one colour). Reading the materials alone from the buffer whole drew right.
  - `emitters` (14): with the materials read whole, the first frame after an emissive object's power changed in a
    scene with no other emitters on (a muzzle flash in Range, or in an imported map: what a map switch in practice
    with bots leads to) did not end: `kgsl … gpu timeout`, the host thread blocked for good. Copied into a buffer of
    its own at offset 0 each frame, the emitters' table hung the same: the binding, not its sharing a buffer with
    `tables` or its offset. Read whole: no hang.
  - Without the views the kernel reads all seven from `tables` (binding 4) by the offsets in the parameters
    (`Params::table_first`), as the merged layout does (pathtrace.wgsl `@if(merged || whole_tables)`). On the
    device the frame cost what it did with the uniform copies (below; Foundry at 249 × 140, one bounce: 52 ms read
    whole, 51 ms with the copies and the other three read whole). `THREERT_TABLE_VIEWS=1` on the device brings back
    the views, for A/B.
  - Elsewhere the views stay; `THREERT_TABLE_VIEWS=0` reads the tables whole on any device, to the same image bit
    for bit (`live::instanced_tests::the_tables_read_whole_render_what_the_views_do`, offline and live after a power
    edit).
- **Uniform tables** (removed 2026-11-25). The first way round the same driver: four of the tables (`tex_info`,
  `objects`, `instances`, `media`) copied each frame into uniform buffers of 64 KiB, which bounded them (409
  instance records). With the tables read whole no platform had them by default, and they went; the records
  below that name them and `THREERT_UNIFORM_TABLES` are of that time.
- **The kernel's other storage buffers stay as they are**, each for its reason:

  | buffer | size | decision |
  |---|---|---|
  | `tables` (4) and, with the views, `materials` (12), `lights` (13), `emitters` (14) | megabytes in a lit scene | storage: the device drew right with materials, lights and emitters as storage buffers of their own (bindings 4 to 6, before #89) and reads them right from `tables` whole; not as the views (above) |
  | `words` (5): the environment's CDF, the procedural geometry's data, vertex colours | megabytes | storage; the environment's light sampling is off on Android, below |
  | `vertices` (1), `leaves` (2), `nodes` (3), `prev_verts` (6) | per vertex, per triangle, per node | storage (megabytes) |
  | `accum` (11), group 1 (radiance cache, the trace's outputs, a frame's camera hits, `finish`'s records, the loop guard's count) | per pixel, per cache entry | written by the kernel: cannot be uniform |
  | group 2, the translucency pass (`timg`, `vpts`, `vcount`, `tlow`) | per pixel | written by the pass |
  | the particle passes' `systems`, `spawns`, `grid`; the grid programs' `srcs` | small, read-only | storage: other shaders, of eleven bindings at most and no acceleration structure; not known to misread (the fix on the device left them alone) |
  | the live passes (`live.wgsl`: 25 storage buffers, `ae_bins` and `ae_state` among them; at most eight a pass) | per pixel; two tiny | storage: written by the passes; the device showed their output right |

  Two of these are what a device run should look at first: `prev_verts` (binding 16 then, after the acceleration
  structure's) feeds the motion vectors of moving objects; `words` holds the procedural geometry (voxel worlds) and
  the vertex colours.
- **The kernel's switches** (`gpu::KernelSwitches`; flags of the kernel's conditional translation, `@if` in its source, as a scene's features are: "The kernel's source" below):

  | switch | default | what it does | on the device |
  |---|---|---|---|
  | `THREERT_KERNEL_STRICT` | Android: 1 | a ray query with a ray that is not finite, or a length that is negative or NaN, is not made (the ray misses): the kernel's two and the translucency pass's; `env_pdf` does not form the index before the first entry | the odd such ray faulted the GPU's MMU thousands of times a second and doubled the trace |
  | `THREERT_ENV_NEE` | Android: 0 | 0 = a baked environment map (an HDRI, a `SkyAtmosphere`) is not light-sampled, at load and when a dynamic sky is baked again; the sky lights through the paths' own rays, the sun is a directional light as ever | its reads of `env_cdf` went to the wrong memory: tens of thousands of GPU page faults a second, a trace up to twice as slow |
  | `THREERT_CUTOUT_LITE` | Android: 1 | hardware traversal: 1 = shadow and any-hit rays take alpha cutouts as opaque; 2 = camera rays also step through at most 4 cutouts | a map with cutout foliage: the trace 235 ms, 41 ms without cutouts |
  | `THREERT_LAST_DIRECT` | Android: 1 | the path's last vertex (at the bounce limit, past the camera hit) takes its direct light | with one bounce and no radiance cache (which cost 30-60 % more trace) sunlit ground lit nothing and interiors were black |
  | `THREERT_LIGHT_PICK` | 0 | past the camera hit, the directional lights and one of the other kinds (local lights, emitters, the sky), weighted by their number: two shadow rays a vertex instead of four; unbiased, noisier | a handheld's host sets it with `THREERT_LAST_DIRECT` |
  | `THREERT_LIGHT_TILES` | Android: 0 | a scene with more than `RIS_EXACT` shadow-casting local lights has no light tiles (`F_LISTS`, #87): its lights are resampled unguided, as before the tiles (not a flag of the source: the scene's feature is left off, gpu.rs `light_tiles_on`) | OpenStrikeRT's Foundry, 249 × 140, one bounce, the tables read whole: 48 ms with the tiles, 31 ms without (30 fps, the 0.4 clients' rate); `THREERT_LIGHT_PICK=1` instead: 38 ms |

  The kernel is compiled with wgpu's loop bounding and no other runtime check (ROADMAP § 1a, "The kernel's loops
  are bounded"). `THREERT_CHECKED` = 0 (none), 1 (every check) or a mask (2 bounds, 4 loop bounding, 8 ray-query
  initialization) tells a driver's fault from the kernel's.
- **The pipeline cache** (`GpuOptions::pipeline_cache`, `THREERT_PIPELINE_CACHE=<directory>`; `pipeline_cache.rs`).
  The driver compiles a kernel variant for about ten seconds. With a directory given, the device has a wgpu
  `PipelineCache` (Vulkan only), every compute pipeline of the engine is made with it, and it
  is saved after a kernel variant, a scene's passes and the live passes are compiled. Opening a game a second time
  went from 10.6 s to 0.4 s (the author's; on this source a scene's pipelines compile for 16 to 31 s the first time
  and are there in under a second from the cache, below).
  - One file per adapter, named by wgpu's key (backend, vendor, device). wgpu's header in the data holds the driver's
    cache identity: after a driver update the data is not used and the next save replaces the file.
  - The data is sealed (a magic, its length, its SHA-256): a file cut short or damaged is not handed to the driver.
  - Two processes may share the directory: a save writes a file of its own name and renames it over the old one. The
    last save wins; what the other compiled meanwhile is compiled again by whoever misses it.
  - The directory may be deleted at any time. A file past 256 MiB is not read.
- **What a client sets.** `Gpu::new()` reads the environment, so an Android client that sets
  `THREERT_PIPELINE_CACHE` to a directory of its own before opening the device has everything above. In code:
  `Gpu::new_with(GpuOptions { pipeline_cache: Some(dir), ..GpuOptions::from_env() })` (`from_env` is the platform's
  defaults under the environment; `GpuOptions::default()` has no switch on).
- **What the device affords.** The author's figure for `b646a20` was 640 × 360 at 30 fps with one or two bounces
  (a tenth of the rays an iPhone 15 Pro traces). This source does not reach it: the trace costs 0.42 to 0.65 µs a
  traced pixel at one bounce whatever the scene, which is 249 × 140 to 333 × 187 traced at 30 fps ("Checked on the
  device").
- **Dynamic resolution by the clock** (`THREERT_GOVERN_CLOCK=1|0`, default on Android; `live/mod.rs`
  `govern_resolution`). The render scale was governed in frames (a check every 30th, the urgent one after the first
  120), which is twice a second and 2 s only at 60 frames a second. A scene opens at its full scale, on this GPU at
  about 6 frames a second, so it was a slide show for 25 s. With the clock it is at its frame rate 3 s after its
  first frame.
- **Not carried over from the original change:** it also sorted bind group layout entries and bind group entries by
  binding, for a driver thought to mind their order. wgpu puts both in binding order itself before its backend sees
  them (wgpu-core 30 `bgl::EntryMap::from_entries`, `Device::create_bind_group`), so the sort changed nothing; a test
  holds wgpu to it (`wgpu_takes_bind_group_entries_in_any_order`).

**Checked on the device** (AYN Thor: Snapdragon 8 Gen 2, Adreno 740, Android 13, driver 0676.53; 2026-11-13, this
source under ThreeRT for Android 0.4.0, which sets `THREERT_PIPELINE_CACHE` and nothing else):

- **It draws right.** The live view's frame (the client's `POST /screenshot`, 1280 × 720 or 960 × 540, 32 to 88
  frames of history) against the same scene's picture from a Mac (the published cover, same camera): mean absolute
  difference per channel, of 255: Material balls 0.8, Light Room 1.3 (it was black), Damaged Helmet 1.6 (its
  textures were another table's numbers), Boutique Showroom 3.0 (its shelf strips and spots light the room).
  OpenStrikeRT's hall from the place its page's picture was taken: the same walls, pillars, crates, signs, tube
  lights, the sun through the skylight on the floor, the furnace's glow; soldiers and their weapons (instanced,
  posed) are whole and in their teams' colours. No GPU fault in the kernel log (`dmesg`, kgsl) in any run.
- **The bounds.** OpenStrikeRT (104,898 triangles, 271 objects) with nine bots stays inside the uniform tables:
  the renderer's warning does not appear.
- **The pipeline cache works.** A first open, after the package is on the device: OpenStrikeRT 31 s, Boutique
  Showroom 18 s, Material balls 16 s (kernel variants and the live passes compiling). The same after a restart of
  the app: 0.9 s, 1.7 s (1.1 s of it the scene's setup), 0.5 s.
- **What a frame costs.** GPU time at 640 × 360 traced (scale 1), one bounce, Android's defaults: Hello (31,362
  triangles) 101 ms, Material balls (217,730) 96 ms, Sunlit room (6,400) 149 ms, Boutique Showroom (131,200)
  139 ms, OpenStrikeRT 146 ms; with ray tracing off (the camera ray alone) OpenStrikeRT still takes 90 ms. Of
  Material balls' frame at 1280 × 720 out, 416 × 234 traced: the trace 40.7 ms, every other pass together 9 ms
  (upscale 1.7 ms, the denoisers 4 ms); at 960 × 540 out the others take about 5 ms. So the trace is the frame,
  it goes with the pixels traced and not with the scene, and 30 fps is 249 × 140 (OpenStrikeRT, the showroom) to
  333 × 187 (Material balls, two bounces) under a 960 × 540 view; 40 fps is 249 × 140 to 291 × 164 under
  853 × 480 (36 to 37 fps reached); 60 fps is 192 × 108 to 224 × 126 under 640 × 360 (54 to 58 reached).
- **The switches, one at a time** (OpenStrikeRT, 640 × 360 traced, one bounce; 146 ms as shipped; one run each):
  `THREERT_LIGHT_PICK=1` 137 ms; `THREERT_LAST_DIRECT=0` 116 ms; `THREERT_UNIFORM_TABLES=0` 135 ms (so the uniform
  tables and their index clamps cost about 8 %); `THREERT_KERNEL_STRICT=0` 151 ms (no slower with the guard, and no
  fault without it in these scenes); `THREERT_CACHE=0` with the light pick 135 ms (Material balls: 96.9 against
  96.5 ms: the radiance cache costs nothing measurable here; `THREERT_ADAPTIVE_CACHE=0` reverts the cache's
  crevice/ray-cone multi-level sizing, tangent-plane bilinear filtering, and dual-timescale resolve to fixed
  nearest-voxel lookups for A/B comparison; `THREERT_ADAPTIVE_GUIDES=0` disables edge- and shadow-coherency-adaptive
  analytic projection and directional-shadow culling in decoupled output `guides` for A/B comparison; `THREERT_ADAPTIVE_DIRECT=0`
  disables prior-history-adaptive candidate scaling, disocclusion boost, and visibility-first emitter shading in
  two-pass direct reservoir resampling for A/B comparison; `THREERT_ADAPTIVE_FINISH=0` disables the specular ray-cone
  footprint hit-lighting shortcut and pre-packed deferred surface/cache handoff in `paths`/`finish` for A/B comparison;
  `THREERT_FAST_BOUNCE=0` disables simplified non-mirror secondary material shading, stochastic single-probe tangent-plane
  cache lookups, early low-throughput diffuse bounce Russian roulette, and pre-visibility sky sample gating for A/B
  comparison; `THREERT_ADAPTIVE_INDIRECT=0` disables temporal-confidence spatial gating, periodic static-surface visibility
  amortization, and deferred winner validation in two-pass diffuse indirect reservoir resampling for A/B comparison;
  `THREERT_SUBGROUPS=0` disables subgroup wave coalescing and early-outs
  in the path-trace and live passes for A/B comparison). None of them is the factor of four to the author's
  figure.
- **Hardware against software traversal** (`THREERT_HWRT=0`, same size and bounce): Sunlit room 78 ms against
  149 ms and Material balls 74 against 96 are faster without ray queries; OpenStrikeRT is 336 against 146. A ray
  query has a high fixed cost on this driver; ray queries stay the default. (Raster primary visibility, an
  experiment since removed, read 136 against 149 ms in the Sunlit room.)
- **Not looked at on the device:** voxel worlds and procedural geometry (then `env_cdf`'s second half), particles, media,
  a map with cutout foliage (`THREERT_CUTOUT_LITE`'s figures are the author's), `THREERT_ENV_NEE=1`, and the
  motion vectors of moving objects (`prev_verts`): soldiers were looked at standing, not frame by frame in motion.

**Checked on a Mac** (Apple M3 Max, Metal, 2026-11-13; main `f69b1bc` against this change):
- The atomic tests (`npm run test:render`, 187), run in full on main's build, on this build, and on this build
  with `THREERT_UNIFORM_TABLES=1` (the last two twice): every test passes in every run but `geometry/grow-live`
  (below). Their HDR outputs, byte for byte: all 126 offline renders are identical in all five runs. Of the 60 other
  live tests, 41 gave the same bytes in every run, with the uniform tables and without. The other 19 differ between
  two runs without the uniform tables, and by as much as with them (18 of them run three or four more times both
  ways: about as many differing numbers and as large a relative difference, 10⁻⁶ to 0.6 by test).
- Under software traversal (`THREERT_HWRT=0`) the same 24 tests fail with and without the uniform tables (particles,
  translucency: hardware traversal's), and 173 of 187 outputs are identical. The other 14 are live tests: 13 of them
  differ from run to run without the uniform tables too, and `animation/shared-pose-live` was identical both ways
  when run again.
- With the uniform tables and `THREERT_KERNEL_STRICT=1`: the 126 offline renders are still main's bytes. With all of
  Android's defaults: 187 pass, and 117 of the 126 are main's bytes (nine differ as the last vertex's direct light
  and the unsampled sky intend).
- `geometry/grow-live` adds 1,100 `dynamicGeometry` objects in a frame and often stops at the script's deadline
  ("interrupted") on this machine while other jobs run: on main's build in 4 of the 7 times it was run, on this
  build more often than not, whatever is set. Where it ran, it passed under hardware traversal in every configuration. Its 1,102 instance
  records are past the uniform tables' 409, which the renderer says; under software traversal with the uniform
  tables its centre reads 1 (the sky) instead of 0.5, both times it was run. That is the bound above, at work: a
  scene past it is not drawn right with the uniform tables.
- `cargo test --release` passes as written, with `THREERT_UNIFORM_TABLES=1`, and with all of Android's defaults.
  `live::the_uniform_tables_render_what_the_tables_do` renders a scene offline on a device with and without the
  uniform tables to the same bytes and reads the uniform buffers back against their tables, before and after an
  edit in place.
- The library checks for `aarch64-linux-android` (NDK 27.1, `cargo ndk -t arm64-v8a --platform 29 check --release
  --lib --features "winit/android-native-activity rquickjs/bindgen"`, with `LIBCLANG_PATH` and the NDK sysroot for
  bindgen) and for wasm32.
- Not checked here: the pipeline cache against a driver (Metal has none: its file handling is tested, its wgpu
  calls only compile), and anything on an Adreno.

## Correctness

Checked when the runtime landed, on the reference scenes and on Kabukichō, the UE-port street demo of the time (since
removed from the repository).

* `threert-render edit-check` builds the GPU tables both ways for a list of events: edited in place, and built fresh
  from the edited world. For Kabukichō (three moods, closing time, the gate, rain) materials, lights, object power, the
  emitter distribution and wetness / rain were bit-identical, and none of the edits was structural.
* Every reference scene and Kabukichō rendered from their bundles like they did from the old IR packages (same
  triangle, light, emitter and texture counts; at 64 spp mean ΔE 0.0 (material-grid, bit-identical) to 0.99, and
  1.43 for Kabukichō, where the error map is sampling noise only). The six UE cameras (`render --camera`) framed
  identically.
* The port still matched every UE actor (2,158 shapes, 0.0000 m).
* Playground UI test (`threert-playground --uitest`): 14/14, including Play / Stop in Light Room.
* Cloud: `node cloud/test/e2e-local.ts` and `play-smoke.ts` pass (rooms hold state only; nodes run the game code
  against the room's state; a cold job fetched code, runtime and the missing asset, then rendered; a warm event →
  PNG takes 124 ms with 0.5 ms of script).
* Live temporal bench (`tools/bench-temporal.ts --scale 1` on Kabukichō, same converged references as PR #9):
  camera motion unchanged (ΔE 5.29–6.25 vs 5.21–6.38); 4 s after closing time ΔE 4.00 vs 3.90. The earlier closing
  shots differed by design: each sign group then stayed lit until its staggered delay and flickered off, like the UE
  Director, where before the handler switched every group off at once.

## Measurements (Apple M5, 1280×720, on Kabukichō: 4.0 M triangles, 2,665 objects, 147 lights)

| | IR patches (PR #8) | no IR |
|---|---:|---:|
| Scene setup in QuickJS | 345–381 ms (IR + generated GLBs / PNGs) | 255–266 ms (engine calls, no encoding) |
| Gameplay event → scene updated | patch 0.01–4.8 ms | handler + frame(0) + sync 6–13 ms; commit in place 0.00–0.45 ms |
| Frame script (a port of the UE level's C++ Director) + sync + commit, per frame | 0.12–1.1 ms (presentation writes) | 0.4–0.8 ms average, 2.1 ms max (7–8 ms before change tracking) |
| Generated-texture scene setup (glb-asset) | — | 43 ms (732 ms when DataTexture still encoded PNG in JS) |
| One-shot render of another room state (`serve`, warm, 640×360, 16 spp) | 0.88 s | 1.23 s (3.6 ms script) |
| Live open (playground) | 5.2 s | 5.8 s (setup 0.26 s, build 3.1 s, texture pages 1.3 s, upload 1.7 s) |

QuickJS is about 8× slower than V8 for this kind of code. It matters for setup-heavy content (large procedural
geometry in JS), where the runtime could move to V8 (deno_core) behind the same `ScriptHost` interface.

## Next

1. **Movable objects without rebuilds.** Transforms and visibility become TLAS instance updates for objects that
   scripts move (UE Mobility = Movable), e.g. the UE session's crowd (46 walkers, 14 loiterers) and vehicles. They
   are structural today: fine for small scenes or occasional changes, not every frame on a big street.
2. **Warm room sessions on nodes.** `serve` keeps runtimes per room already; a node could also keep the GPU scene of a
   room between jobs and apply state changes in place, as the live view does.
3. **Images decoded beside the frames.** A texture or a model that comes in place is decoded on the frame's
   thread (five 2048 x 2048 images: 0.2 s); the object could wait for a worker instead, as it waits for its kernel.
4. **UE references for the simple scenes** came from the removed IR adapter (cached in out/ue). New ones need either
   the scenes rebuilt in UE by hand or an engine-API binding on the UE side (the scene code driving UE actors).
